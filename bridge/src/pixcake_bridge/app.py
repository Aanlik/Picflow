import asyncio
import json
import os
import tempfile
import uuid
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlencode, urlparse

from fastapi import Depends, FastAPI, Form, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from jinja2 import Environment, FileSystemLoader, select_autoescape
from sqlalchemy import select
from watchfiles import awatch

from .client import Picflow
from .config import Config, ProjectConfig
from .filenames import normalize_filename
from .engine import Engine, MaintenanceError, STAGES
from .models import Delivery, Error, Photo, Project, SyncRun, Withdrawal, database
from . import checkpoints
from .state_backup import atomic_json
from .storage_layout import (
    DELIVERY_ROOT_DIRECTORY,
    FINAL_DIRECTORY,
    HISTORY_DIRECTORY,
    SELECTED_DIRECTORY,
    project_folder_name,
)

templates = Environment(loader=FileSystemLoader(Path(__file__).parent / "templates"), autoescape=select_autoescape())
STAGE_NAMES = {"SELECTING": "客户选片", "EDITING": "精修中", "DELIVERED": "已交付", "ARCHIVED": "已归档"}


def host_project_path(host_root, container_root, project_root):
    if not host_root:
        return None
    try:
        relative = Path(project_root).relative_to(Path(container_root))
    except ValueError:
        # Keep compatibility with manually configured legacy projects whose
        # work directory predates the dedicated delivery mount.
        relative = Path(project_root).name
    return Path(host_root) / relative


def host_delivery_path(host_root, container_root, delivery_path):
    """Translate a configured Bridge delivery directory to its NAS path."""
    path = Path(delivery_path)
    if not host_root:
        return str(path)
    try:
        relative = path.relative_to(Path(container_root))
    except ValueError:
        # Match the version-folder endpoint: paths outside the writable mount
        # cannot be translated to a NAS host path.
        return str(path)
    return str(Path(host_root) / relative)


def is_file_reference(value):
    if not value:
        return False
    try:
        path = Path(value)
        return path.is_file() and not path.is_symlink()
    except OSError:
        return False


def delivery_scope_for(raw_relative: Path, project_name: str | None = None) -> Path:
    """Return one project folder directly beneath the shared delivery mount.

    New workspaces use the Picflow project title. A source-folder fallback is
    retained only for callers that are checking legacy layouts without a name.
    """
    if project_name is not None:
        return Path(project_folder_name(project_name))
    parts = [part for part in raw_relative.parts if part not in {"", "."}]
    if parts and parts[-1].casefold() in {"raw", "01_raw"}:
        parts.pop()
    if parts:
        return Path(parts[-1])
    if project_name:
        name = Path(project_name.strip()).name
        if name not in {"", ".", ".."}:
            return Path(name)
    return Path(".")


def legacy_delivery_scope_for(raw_relative: Path) -> Path:
    """Keep old per-project bind mounts compatible with their prior layout."""
    scope = raw_relative
    if scope.name.casefold() == "01_raw":
        scope = scope.parent
    return scope


def legacy_camera_relative_path(material_relative: Path) -> Path | None:
    """Map a shared-root path back to Camera-relative only for legacy binds."""
    if not material_relative.parts or material_relative.parts[0].casefold() != "camera":
        return None
    return Path(*material_relative.parts[1:])


def has_symlink_or_non_directory_component(root: Path, relative: Path) -> bool:
    if root.is_symlink() or not root.is_dir():
        return True
    current = root
    for part in relative.parts:
        if part in {".", ".."}:
            return True
        current = current / part
        if current.is_symlink() or (current.exists() and not current.is_dir()):
            return True
    return False


def ensure_delivery_scope(root: Path, relative: Path) -> Path:
    """Create a project directory beneath the one writable delivery mount."""
    if root.is_symlink() or not root.is_dir():
        raise ValueError("统一‘项目交付’目录未挂载或不能是符号链接")
    current = root
    for part in relative.parts:
        if part in {".", ".."}:
            raise ValueError("项目交付目录路径无效")
        current = current / part
        if current.is_symlink():
            raise ValueError("项目交付目录不能经过符号链接")
        if current.exists() and not current.is_dir():
            raise ValueError("项目交付路径中存在同名文件")
        current.mkdir(exist_ok=True)
    resolved_root = root.resolve(strict=True)
    resolved_current = current.resolve(strict=True)
    if resolved_current != resolved_root and resolved_root not in resolved_current.parents:
        raise ValueError("项目交付目录越出了统一挂载根目录")
    return resolved_current


def writable_directory(path: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_dir() or not os.access(path, os.W_OK):
            return False
        flags = os.statvfs(path).f_flag
        return not bool(flags & getattr(os, "ST_RDONLY", 1))
    except OSError:
        return False


def create_app(config=None, client=None, start_workers=True):
    @asynccontextmanager
    async def lifespan(app):
        cfg = config or Config.load()
        db_engine, sessions = database(cfg.database_url)
        api = client or Picflow(cfg.base_url)
        from .state_backup import restore_state
        from .project_state import recover_detachments
        recover_detachments(cfg, sessions)
        journal = cfg.projects_file.parent / 'restore-state.json'
        if journal.exists():
            restore_state(json.loads(journal.read_text()), cfg, sessions, journal=False)
        engine = Engine(cfg, sessions, api)
        checkpoints.load(engine)
        block = cfg.projects_file.parent / 'restore-block.json'
        if block.exists():
            saved_block = json.loads(block.read_text())
            engine.maintenance_token = saved_block['token']
            engine.maintenance_until = float('inf')
            engine.maintenance_reason = saved_block['reason']
        app.state.engine, app.state.config = engine, cfg
        tasks = []
        async def watch():
            # Watch every mounted delivery root. A project-specific bind can
            # live outside the default /delivery mount, and must be observed
            # without making the Camera tree writable.
            roots = list(dict.fromkeys(
                cfg.delivery_root_for(event_id)
                for event_id in ({p.event_id for p in cfg.projects} | set(cfg.project_delivery_mounts))
                if cfg.delivery_root_for(event_id).is_dir()
            ))
            if cfg.delivery_root.is_dir() and cfg.delivery_root not in roots:
                roots.append(cfg.delivery_root)
            if roots:
                async for _ in awatch(*roots, debounce=500):
                    engine.wake.set()
        if start_workers:
            tasks = [asyncio.create_task(engine.loop()), asyncio.create_task(watch())]
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await api.close()
            db_engine.dispose()

    app = FastAPI(title="Picflow", lifespan=lifespan, docs_url=None, redoc_url=None)

    def protect_request(request: Request):
        # The integrated deployment keeps Bridge on container-local loopback
        # and does not publish its port. Picflow's authenticated backend is
        # the only intended caller; no second Bridge password is needed.
        if request.method not in {"GET", "HEAD"}:
            engine = request.app.state.engine
            checkpoints.refresh(engine)
            if engine.maintenance_until > time.monotonic() and not request.url.path.startswith('/api/state/'):
                raise HTTPException(503, '正在备份或恢复精修状态，请稍后重试')
            origin = request.headers.get("origin")
            if origin and urlparse(origin).netloc != request.headers.get("host"):
                raise HTTPException(403, "请求来源无效")
            if request.headers.get("sec-fetch-site") == "cross-site":
                raise HTTPException(403, "禁止跨站操作")

    def view(engine):
        with engine.sessions() as s:
            projects = []
            configured = {c.event_id for c in engine.config.projects}
            for p in s.scalars(select(Project).where(Project.event_id.in_(configured))):
                photos = list(s.scalars(select(Photo).where(Photo.project_id == p.id, Photo.external_missing.is_(False)).order_by(Photo.photo_id)))
                deliveries = list(s.scalars(select(Delivery).join(Photo).where(Photo.project_id == p.id, Photo.external_missing.is_(False))))
                runs = list(s.scalars(select(SyncRun).where(SyncRun.project_id == p.id).order_by(SyncRun.id.desc()).limit(5)))
                withdrawals = list(s.scalars(select(Withdrawal).join(Photo).where(Photo.project_id == p.id, Photo.external_missing.is_(False), Withdrawal.state != "SUCCESS")))
                pending_withdrawal_ids = {item.photo_pk for item in withdrawals}
                present_photo_ids = {photo.id for photo in photos if getattr(photo, "remote_present", True)}
                active_selections = [
                    photo for photo in photos
                    if photo.id in present_photo_ids and photo.selected and not photo.cancelled
                    and photo.id not in pending_withdrawal_ids
                    # Keep lifecycle counters exclusive: an existing delivered
                    # version is not also an active selection unless the client
                    # selected it again as a new task during editing.
                    and (not photo.delivery_hash or photo.added_during_editing)
                ]
                cancelled_photo_ids = {photo.id for photo in photos if photo.cancelled}
                additional_photo_ids = {photo.id for photo in photos if photo.added_during_editing}
                active_deliveries = [
                    item for item in deliveries
                    if item.photo_pk in present_photo_ids and item.photo_pk not in cancelled_photo_ids
                    and item.photo_pk not in additional_photo_ids
                ]
                successful_versions = {}
                for item in active_deliveries:
                    if item.state == "SUCCESS":
                        successful_versions.setdefault(item.photo_pk, set()).add(item.version)
                retouch_count = sum(max(0, len(versions) - 1) for versions in successful_versions.values())
                summary = {
                    "客户已选": len(active_selections),
                    "追加选片": sum(x.added_during_editing for x in active_selections),
                    "RAW已匹配": sum(x.source_kind == "RAW" and is_file_reference(x.raw_path) for x in active_selections),
                    "用户上传原图": sum(x.source_kind == "UPLOAD" and is_file_reference(x.selected_path) for x in active_selections),
                    "待精修": sum(is_file_reference(x.selected_path) and not x.delivery_hash for x in active_selections),
                    "已精修": len({x.photo_pk for x in active_deliveries if x.state == "SUCCESS"}),
                    "已同步": sum(x.id in present_photo_ids and x.selected and not x.cancelled and not x.added_during_editing and bool(x.delivery_hash) for x in photos),
                    "返修": retouch_count,
                    "取消待确认": sum(x.id in present_photo_ids and x.cancelled and is_file_reference(x.selected_path) for x in photos),
                    "异常": sum(bool(x.error) or not getattr(x, "remote_present", True) for x in photos) + sum(x.state in {"FAILED", "UNKNOWN"} for x in deliveries) + sum(bool(x.error) or x.state in {"UNKNOWN", "UPLOADING"} for x in withdrawals),
                }
                connection_state = (
                    "connected" if p.connected else
                    "syncing" if p.last_sync is None and any(run.finished is None for run in runs) else
                    "not_synced" if p.last_sync is None else
                    "disconnected"
                )
                project_config = next((c for c in engine.config.projects if c.event_id == p.event_id), None)
                host_root = engine.config.delivery_host_root_for(p.event_id)
                delivery_path = None
                if project_config and host_root:
                    mount_root = engine.config.delivery_root_for(p.event_id)
                    delivery_path = str(host_project_path(host_root, mount_root, project_config.selected.parent))
                projects.append({"project": p, "config": project_config,
                    "delivery_host_root": host_root, "delivery_host_path": delivery_path,
                    "photos": photos, "deliveries": deliveries, "summary": summary,
                    "errors": list(s.scalars(select(Error).where(Error.project_id == p.id, Error.resolved == False).order_by(Error.created.desc()).limit(30))),
                    "runs": runs, "connection_state": connection_state})
            return projects

    @app.get("/health")
    def health():
        return {"status": "ok"}

    @app.get("/", response_class=HTMLResponse, dependencies=[Depends(protect_request)])
    def dashboard(request: Request):
        cfg = request.app.state.config
        return templates.get_template("dashboard.html").render(
            projects=view(request.app.state.engine), stages=STAGES, stage_names=STAGE_NAMES,
            project_setup_ready=cfg.raw_root.is_dir() and (any(cfg.delivery_root_for(eid).is_dir() for eid in {p.event_id for p in cfg.projects}) if cfg.projects else cfg.delivery_root.is_dir()),
            delivery_host_root=cfg.delivery_host_root,
            setup_error=request.query_params.get("setup_error", ""),
            maintenance_reason=request.app.state.engine.maintenance_reason,
        )

    @app.get("/api/projects", dependencies=[Depends(protect_request)])
    def projects(request: Request):
        return [{"event_id": x["project"].event_id, "name": x["project"].name, "stage": x["project"].stage, "connected": x["project"].connected, "connection_state": x["connection_state"], "summary": x["summary"]} for x in view(request.app.state.engine)]

    @app.get("/api/projects/{event_id}/mount-status", dependencies=[Depends(protect_request)])
    async def project_mount_status(request: Request, event_id: int):
        cfg = request.app.state.config
        engine = request.app.state.engine
        raw_subdir = request.query_params.get("raw_subdir", "").strip()
        relative = Path(raw_subdir)
        ready = False
        project = next((item for item in cfg.projects if item.event_id == event_id), None)
        try:
            project_name = project.name if project else (await engine.client.project_metadata(event_id))["event_name"]
        except Exception:
            project_name = None
        if (raw_subdir and not relative.is_absolute()
                and relative.parts and ".." not in relative.parts):
            raw_path = cfg.raw_root / relative
            actual_host = cfg.delivery_host_root_for(event_id)
            no_symlink_components = not any(
                (cfg.raw_root / Path(*relative.parts[:index])).is_symlink()
                for index in range(1, len(relative.parts) + 1)
            )
            if int(event_id) in cfg.project_delivery_mounts:
                # Keep compatibility with projects that were already using a
                # dedicated writable bind mount before automatic scoping.
                # Historical project-specific binds were rooted at the host's
                # Camera directory. New material mounts use the shared
                # writable delivery root instead.
                camera_relative = legacy_camera_relative_path(relative)
                expected_hosts = (
                    {
                        os.path.normpath(str(Path(cfg.raw_host_root) / legacy_delivery_scope_for(camera_relative) / name))
                        for name in ("PixCakeDelivery", DELIVERY_ROOT_DIRECTORY)
                    }
                    if cfg.raw_host_root and camera_relative else set()
                )
                ready = (
                    raw_path.is_dir()
                    and not raw_path.is_symlink()
                    and no_symlink_components
                    and camera_relative is not None
                    and cfg.delivery_root_for(event_id).is_dir()
                    and bool(actual_host)
                    and os.path.normpath(str(actual_host)) in expected_hosts
                )
            else:
                scope = delivery_scope_for(relative, project_name)
                ready = (
                    raw_path.is_dir()
                    and not raw_path.is_symlink()
                    and no_symlink_components
                    and project_name is not None
                    and writable_directory(cfg.delivery_root)
                    and bool(actual_host)
                    and not has_symlink_or_non_directory_component(cfg.delivery_root, scope)
                )
        return {"writable_mount_ready": ready}

    # Picflow's authenticated server-side proxy uses these endpoints to render
    # the photographer workflow in the Picflow admin UI. Bridge is loopback-only
    # inside the integrated container and its port is not published to the host.
    @app.get("/api/projects/{event_id}/detail", dependencies=[Depends(protect_request)])
    def project_detail(request: Request, event_id: int):
        engine = request.app.state.engine
        if event_id not in {p.event_id for p in engine.config.projects}:
            raise HTTPException(404, "项目尚未绑定")
        entry = next((item for item in view(engine) if item["project"].event_id == event_id), None)
        if entry is None:
            raise HTTPException(404, "项目不存在")
        versions_by_photo = {}
        revisions_by_photo = {}
        with engine.sessions() as session:
            deliveries = list(session.scalars(
                select(Delivery).join(Photo).where(Photo.project_id == entry["project"].id, Delivery.state == "SUCCESS")
            ))
            pending_withdrawals = {task.photo_pk: task.error for task in session.scalars(select(Withdrawal).join(Photo).where(Photo.project_id == entry["project"].id, Withdrawal.state != "SUCCESS"))}
            for delivery in deliveries:
                current = versions_by_photo.get(delivery.photo_pk, 0)
                if delivery.version > current:
                    versions_by_photo[delivery.photo_pk] = delivery.version
                    revisions_by_photo[delivery.photo_pk] = delivery.id
                elif delivery.version == current:
                    revisions_by_photo[delivery.photo_pk] = max(
                        delivery.id, revisions_by_photo.get(delivery.photo_pk, 0),
                    )
        project_cfg = next((item for item in engine.config.projects if item.event_id == event_id), None)
        delivery_host_root = engine.config.delivery_host_root_for(event_id)
        delivery_container_root = engine.config.delivery_root_for(event_id)
        delivery_final_path = None
        if project_cfg is not None:
            delivery_final_path = host_delivery_path(
                delivery_host_root,
                delivery_container_root,
                project_cfg.final,
            )
        display_final_root = Path(delivery_final_path) if delivery_final_path else (
            project_cfg.final if project_cfg is not None else None
        )
        photos = []
        for photo in entry["photos"]:
            version = versions_by_photo.get(photo.id, 0)
            photo_deliveries = [delivery for delivery in entry["deliveries"] if delivery.photo_pk == photo.id]
            latest_delivery = max(photo_deliveries, key=lambda delivery: delivery.updated, default=None)
            photos.append({
                "photo_id": photo.photo_id,
                "source_filename": normalize_filename(photo.source_filename),
                "remote_present": bool(getattr(photo, "remote_present", True)),
                "selected": bool(
                    getattr(photo, "remote_present", True)
                    and photo.selected
                    and (not photo.delivery_hash or photo.added_during_editing)
                ) and photo.id not in pending_withdrawals,
                "withdraw_pending": photo.id in pending_withdrawals,
                "selection_cancelled": bool(photo.cancelled),
                "added_during_editing": bool(photo.added_during_editing),
                "cancelled": bool(photo.cancelled),
                "raw_matched": bool(getattr(photo, "remote_present", True) and is_file_reference(photo.raw_path)),
                "source_kind": photo.source_kind,
                "source_referenced": bool(
                    photo.selected
                    and getattr(photo, "remote_present", True)
                    and photo.id not in pending_withdrawals
                    and photo.source_kind == "UPLOAD"
                    and is_file_reference(photo.selected_path)
                ),
                "ready_for_editing": bool(getattr(photo, "remote_present", True) and is_file_reference(photo.selected_path)),
                "current_version": version,
                # Same-slot replacements (e.g. correcting V1 in place) keep
                # the displayed version but still need a fresh browser URL.
                "current_revision": revisions_by_photo.get(photo.id, 0),
                "next_version": version + 1,
                "next_version_folder": str(display_final_root / f"V{version + 1}") if display_final_root else None,
                "delivered": version > 0 and photo.selected and not photo.cancelled and not photo.added_during_editing,
                "error": bool(photo.error or pending_withdrawals.get(photo.id) or not getattr(photo, "remote_present", True) or (latest_delivery and latest_delivery.state in {"FAILED", "UNKNOWN"})),
                "error_message": photo.error or pending_withdrawals.get(photo.id) or ("Picflow 中的照片已不存在" if not getattr(photo, "remote_present", True) else None) or (latest_delivery.error if latest_delivery else None),
                "delivery_state": latest_delivery.state if latest_delivery else None,
                "change_detected": (event_id, photo.photo_id) in engine.changed_finals,
            })
        project = entry["project"]
        project_root = next((cfg.selected.parent for cfg in engine.config.projects if cfg.event_id == event_id), None)
        delivery_path = None
        if project_root is not None and delivery_host_root:
            delivery_path = str(host_project_path(delivery_host_root, delivery_container_root, project_root))
        return {
            "event_id": project.event_id,
            "name": project.name,
            "stage": project.stage,
            "connected": bool(project.connected),
            "connection_state": entry["connection_state"],
            "delivery_path": delivery_path,
            "delivery_final_path": delivery_final_path,
            "summary": entry["summary"],
            "photos": photos,
            "errors": [{"message": error.message, "created_at": error.created.isoformat() if error.created else None} for error in entry["errors"]] + ([{"message": engine.maintenance_reason, "created_at": None}] if engine.maintenance_reason else []),
        }

    @app.post("/api/projects/{event_id}/stage", dependencies=[Depends(protect_request)])
    async def update_project_stage(request: Request, event_id: int):
        payload = await request.json()
        if not isinstance(payload, dict):
            raise HTTPException(400, "阶段请求必须是对象")
        try:
            async with request.app.state.engine.lock:
                request.app.state.engine.set_stage(event_id, payload.get("stage", ""))
        except MaintenanceError as exc:
            raise HTTPException(503, str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"success": True, "stage": payload["stage"]}

    @app.post("/api/projects/{event_id}/restore", dependencies=[Depends(protect_request)])
    async def restore_project_stage(request: Request, event_id: int):
        if event_id not in {p.event_id for p in request.app.state.config.projects}:
            raise HTTPException(404, "项目尚未绑定")
        try:
            async with request.app.state.engine.lock:
                stage = request.app.state.engine.restore_stage(event_id)
        except MaintenanceError as exc:
            raise HTTPException(503, str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        return {"success": True, "stage": stage}

    @app.post("/api/projects/{event_id}/photos/{photo_id}/version-folder", dependencies=[Depends(protect_request)])
    async def prepare_version_folder(request: Request, event_id: int, photo_id: int):
        if event_id not in {p.event_id for p in request.app.state.config.projects}:
            raise HTTPException(404, "项目尚未绑定")
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        expected = payload.get("expected_current_version")
        try:
            async with request.app.state.engine.lock:
                return request.app.state.engine.prepare_next_version_folder(event_id, photo_id, expected)
        except ValueError as exc:
            status = 409 if "版本已更新" in str(exc) else 400
            raise HTTPException(status, str(exc))

    @app.post("/api/projects/{event_id}/photos/{photo_id}/withdraw", dependencies=[Depends(protect_request)])
    async def withdraw_photo(request: Request, event_id: int, photo_id: int):
        if event_id not in {p.event_id for p in request.app.state.config.projects}:
            raise HTTPException(404, "项目尚未绑定")
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        if not isinstance(payload.get("delete_delivered"), bool):
            raise HTTPException(400, "必须明确选择是否删除已交付成片")
        if payload.get("operation_id") is not None:
            try:
                uuid.UUID(payload["operation_id"])
            except (ValueError, TypeError, AttributeError):
                raise HTTPException(400, "撤回任务编号无效")
        try:
            async with request.app.state.engine.lock:
                result = request.app.state.engine.queue_withdraw(event_id, photo_id, payload["delete_delivered"], payload.get("operation_id"))
            from fastapi.responses import JSONResponse
            return JSONResponse(result, status_code=202)
        except MaintenanceError as exc:
            raise HTTPException(503, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(503, f"撤回未完成：{type(exc).__name__}")

    @app.post("/api/projects/{event_id}/sync", dependencies=[Depends(protect_request)])
    async def sync_project(request: Request, event_id: int):
        if event_id not in {p.event_id for p in request.app.state.config.projects}:
            raise HTTPException(404, "项目不存在")
        return await request.app.state.engine.sync(event_id)

    async def mapping_recovery(request, event_id, photo_id, payload=None):
        from .recovery import recover
        engine = request.app.state.engine
        try:
            async with engine.lock:
                return await recover(engine, event_id, photo_id, payload)
        except LookupError as exc:
            raise HTTPException(404, str(exc))
        except FileExistsError as exc:
            raise HTTPException(409, str(exc))
        except (ValueError, OSError) as exc:
            raise HTTPException(400, str(exc))

    @app.get("/api/projects/{event_id}/photos/{photo_id}/recovery", dependencies=[Depends(protect_request)])
    async def mapping_candidates(request: Request, event_id: int, photo_id: int):
        return await mapping_recovery(request, event_id, photo_id)

    @app.post("/api/projects/{event_id}/photos/{photo_id}/recovery", dependencies=[Depends(protect_request)])
    async def repair_mapping(request: Request, event_id: int, photo_id: int):
        payload = await request.json()
        if not isinstance(payload, dict):
            raise HTTPException(400, "修复请求必须是对象")
        return await mapping_recovery(request, event_id, photo_id, payload)

    @app.post("/api/projects/{event_id}/rescan", dependencies=[Depends(protect_request)])
    async def rescan_project(request: Request, event_id: int):
        if event_id not in {p.event_id for p in request.app.state.config.projects}:
            raise HTTPException(404, "项目不存在")
        result = await request.app.state.engine.sync(event_id)
        return {**result, "mode": "rescan"}

    @app.post("/api/projects/{event_id}/retry", dependencies=[Depends(protect_request)])
    async def retry_project(request: Request, event_id: int):
        engine = request.app.state.engine
        if event_id not in {p.event_id for p in engine.config.projects}:
            raise HTTPException(404, "项目不存在")
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        async with engine.lock:
            with engine.sessions() as session:
                project = session.scalar(select(Project).where(Project.event_id == event_id))
                if project is None:
                    raise HTTPException(404, "项目不存在")
                unknown = list(session.scalars(
                    select(Delivery).join(Photo).where(Photo.project_id == project.id, Delivery.state == "UNKNOWN")
                ))
                unknown += list(session.scalars(select(Withdrawal).join(Photo).where(Photo.project_id == project.id, Withdrawal.state.in_(["UNKNOWN", "UPLOADING"]))))
            if unknown and payload.get("confirm_unknown") is not True:
                raise HTTPException(409, detail={
                    "error": "Picflow 中核对这些照片的结果后，才能重试未知任务",
                    "code": "UNKNOWN_CONFIRMATION_REQUIRED",
                    "count": len(unknown),
                })
            result = engine.retry(event_id)
        # retry() has already persisted the pending state and woken the
        # background worker. Do not run a second full sync in this request:
        # uploads may take minutes, while the UI only needs an immediate,
        # truthful queued count.
        return {"success": True, **result}

    @app.post("/api/state/checkpoint", dependencies=[Depends(protect_request)])
    async def checkpoint(request: Request):
        from .state_backup import export_state
        engine = request.app.state.engine
        payload = await checkpoints.payload(request)
        task = checkpoints.token(payload.get('token'))
        purpose = payload.get('purpose', 'backup')
        if not isinstance(purpose, str) or purpose not in {'backup', 'restore'}:
            raise HTTPException(400, '检查点用途无效')
        async with checkpoints.locked(engine, wait_seconds=checkpoints.CHECKPOINT_WAIT_SECONDS):
            if checkpoints.cancelled(engine, task):
                raise HTTPException(409, '检查点任务已取消')
            record = engine.checkpoint_info
            if engine.maintenance_until > time.monotonic() and (
                    not record or record['token'] != task or record['purpose'] != purpose or
                    (engine.config.projects_file.parent / 'restore-block.json').exists()):
                raise HTTPException(409, '已有备份或恢复任务')
            from .project_state import recover_detachments
            recover_detachments(engine.config, engine.sessions)
            try:
                state = await asyncio.wait_for(asyncio.to_thread(export_state, engine.config, engine.sessions), timeout=3)
            except TimeoutError as error:
                raise HTTPException(503, '精修状态读取超时，请稍后重试') from error
            except ValueError as error:
                raise HTTPException(409, str(error)) from error
            if checkpoints.cancelled(engine, task) or await request.is_disconnected():
                raise HTTPException(409, '检查点请求已取消或连接断开')
            if not record:
                record = {'token': task, 'purpose': purpose, 'phase': 'prepared',
                          'expires_at': time.time() + checkpoints.PREPARED_SECONDS}
                checkpoints.save(engine, record)
            return {"token": task, "state": state}

    @app.post("/api/state/activate", dependencies=[Depends(protect_request)])
    async def activate_checkpoint(request: Request):
        engine = request.app.state.engine
        task = checkpoints.token((await checkpoints.payload(request)).get('token'))
        async with checkpoints.locked(engine):
            record = engine.checkpoint_info
            if not record or record['token'] != task or checkpoints.cancelled(engine, task):
                raise HTTPException(409, '检查点任务不存在或已取消')
            if await request.is_disconnected():
                raise HTTPException(409, '检查点确认连接断开')
            if record['phase'] != 'active':
                checkpoints.save(engine, {**record, 'phase': 'active',
                    'expires_at': None if record['purpose'] == 'restore' else time.time() + checkpoints.BACKUP_SECONDS})
        return {"success": True}

    @app.post("/api/state/cancel", dependencies=[Depends(protect_request)])
    async def cancel_checkpoint(request: Request):
        engine = request.app.state.engine
        task = checkpoints.token((await checkpoints.payload(request)).get('token'))
        # Receipt is durable before waiting: a late prepare/activate cannot revive this task.
        checkpoints.cancel_intent(engine, task)
        try:
            async with checkpoints.locked(engine):
                if engine.checkpoint_info and engine.checkpoint_info['token'] == task:
                    if (engine.config.projects_file.parent / 'restore-block.json').exists():
                        raise HTTPException(409, '恢复失败的暂停需要人工核对后解除')
                    checkpoints.clear(engine)
        except HTTPException as error:
            if error.status_code != 409 or (engine.config.projects_file.parent / 'restore-block.json').exists():
                raise
            engine.wake.set()
            return {"success": True, "processing": True}
        engine.wake.set()
        return {"success": True}

    @app.post("/api/state/renew", dependencies=[Depends(protect_request)])
    async def renew_checkpoint(request: Request):
        engine = request.app.state.engine
        payload = await checkpoints.payload(request)
        async with checkpoints.locked(engine):
            checkpoints.refresh(engine)
            if not engine.maintenance_token or payload.get('token') != engine.maintenance_token or engine.maintenance_until <= time.monotonic():
                raise HTTPException(409, '备份同步锁已过期')
            record = engine.checkpoint_info
            if record and record['phase'] != 'active':
                raise HTTPException(409, '检查点尚未确认')
            if record and record['purpose'] == 'backup' and not engine.maintenance_reason:
                checkpoints.save(engine, {**record, 'expires_at': time.time() + checkpoints.BACKUP_SECONDS})
        return {"success": True}

    @app.post("/api/state/release", dependencies=[Depends(protect_request)])
    async def release_checkpoint(request: Request):
        engine = request.app.state.engine
        payload = await checkpoints.payload(request)
        async with checkpoints.locked(engine):
            checkpoints.refresh(engine)
            if not engine.maintenance_token or payload.get('token') != engine.maintenance_token:
                raise HTTPException(409, '备份任务标识不匹配')
            (engine.config.projects_file.parent / 'restore-block.json').unlink(missing_ok=True)
            checkpoints.clear(engine)
            engine.wake.set()
        return {"success": True}

    @app.post("/api/state/block", dependencies=[Depends(protect_request)])
    async def block_checkpoint(request: Request):
        from .state_backup import atomic_json
        engine = request.app.state.engine
        payload = await checkpoints.payload(request)
        async with engine.lock:
            checkpoints.refresh(engine)
            if not engine.maintenance_token or payload.get('token') != engine.maintenance_token:
                raise HTTPException(409, '备份任务标识不匹配')
            reason = str(payload.get('reason') or '恢复状态不完整，请人工核对')[:1000]
            atomic_json(engine.config.projects_file.parent / 'restore-block.json', {'token': engine.maintenance_token, 'reason': reason})
            engine.maintenance_until = float('inf')
            engine.maintenance_reason = reason
        return {"success": True}

    @app.get("/api/state/status", dependencies=[Depends(protect_request)])
    async def checkpoint_status(request: Request):
        engine = request.app.state.engine
        # The state API is reachable only from the Picflow process over loopback.
        return {"blocked": bool(engine.maintenance_reason), "reason": engine.maintenance_reason,
                "token": engine.maintenance_token}

    @app.post("/api/state/restore", dependencies=[Depends(protect_request)])
    async def restore_checkpoint(request: Request):
        from .state_backup import restore_state
        engine = request.app.state.engine
        body = await request.body()
        if len(body) > 100 * 1024 * 1024:
            raise HTTPException(413, '状态备份超过大小限制')
        try:
            payload = json.loads(body)
        except ValueError as error:
            raise HTTPException(400, '状态备份不是有效 JSON') from error
        if not isinstance(payload, dict):
            raise HTTPException(400, '状态备份必须是 JSON 对象')
        async with engine.lock:
            checkpoints.refresh(engine)
            record = engine.checkpoint_info
            if (engine.maintenance_until <= time.monotonic() or payload.get('token') != engine.maintenance_token
                    or (record and (record['phase'] != 'active' or record['purpose'] != 'restore'))):
                raise HTTPException(409, '必须先暂停同步并建立恢复检查点')
            try:
                restore_state(payload['state'], engine.config, engine.sessions)
            except (ValueError, KeyError, TypeError) as error:
                raise HTTPException(400, str(error)) from error
        return {"success": True}

    @app.delete("/api/projects/{event_id}", dependencies=[Depends(protect_request)])
    async def unbind_project(request: Request, event_id: int, delete_delivery: bool = False):
        engine = request.app.state.engine
        cfg = engine.config
        async with engine.lock:
            engine.require_writable()
            from .project_state import detach_project, delete_project_delivery
            if delete_delivery:
                project = next((p for p in cfg.projects if p.event_id == event_id), None)
                if project is None:
                    raise HTTPException(404, "项目未绑定，无法确认 NAS 交付目录")
                try:
                    await asyncio.to_thread(delete_project_delivery, cfg, project)
                except (OSError, ValueError) as error:
                    raise HTTPException(409, str(error)) from error
            detach_project(cfg, engine.sessions, event_id)
        return {"success": True, "delivery_deleted": delete_delivery}

    @app.post("/projects", dependencies=[Depends(protect_request)])
    async def add_project(
        request: Request,
        event_id: int = Form(...),
        raw_subdir: str = Form(...),
        raw_subdirs: str = Form(""),
        auto_mount: bool = Form(False),
    ):
        cfg = request.app.state.config
        engine = request.app.state.engine
        def setup_error(message):
            return RedirectResponse("/?" + urlencode({"setup_error": message}), status_code=303)

        if (not cfg.raw_root.is_dir() or cfg.raw_root.is_symlink() or
                not cfg.delivery_root.is_dir() or cfg.delivery_root.is_symlink()):
            return setup_error("未挂载 RAW 源目录或交付目录，请检查 NAS Compose 挂载")
        if event_id < 1:
            return setup_error("Picflow 项目编号无效")
        if any(project.event_id == event_id for project in cfg.projects):
            return setup_error("这个 Picflow 项目已经绑定")

        try:
            name = (await engine.client.project_metadata(event_id))["event_name"]
        except Exception:
            return setup_error("无法读取 Picflow 项目名称，请确认项目编号和连接状态")
        if not name or len(name) > 255:
            return setup_error("Picflow 项目名称无效")

        try:
            requested = json.loads(raw_subdirs) if raw_subdirs.strip() else [raw_subdir]
            if not isinstance(requested, list) or not requested:
                raise ValueError("至少选择一个 RAW 素材文件夹")
            relative_dirs = []
            for value in requested:
                if not isinstance(value, str) or "\\" in value:
                    raise ValueError("RAW 子目录必须是已挂载只读素材目录内的相对路径")
                relative = Path(value.strip() or ".")
                if relative.is_absolute() or any(part in {"..", ""} for part in relative.parts):
                    raise ValueError("RAW 子目录必须是已挂载只读素材目录内的相对路径")
                if relative not in relative_dirs:
                    relative_dirs.append(relative)
        except (json.JSONDecodeError, TypeError, ValueError) as exc:
            return setup_error(str(exc) or "RAW 子目录列表无效")
        raw_paths = [cfg.raw_root / relative for relative in relative_dirs]
        raw = raw_paths[0]
        # Keep the project's single workspace stable regardless of the order
        # in which additional material folders were selected.
        workspace_source = relative_dirs[0]
        try:
            resolved_root = cfg.raw_root.resolve(strict=True)
            resolved_raw_paths = []
            for relative, candidate in zip(relative_dirs, raw_paths):
                if candidate.is_symlink() or any((cfg.raw_root / Path(*relative.parts[:i])).is_symlink() for i in range(1, len(relative.parts) + 1)):
                    raise ValueError("RAW 路径不能经过符号链接")
                resolved = candidate.resolve(strict=True)
                if resolved_root not in resolved.parents and resolved != resolved_root:
                    raise ValueError("RAW 目录必须位于已挂载的只读素材目录内")
                if not resolved.is_dir():
                    raise ValueError("RAW 路径不是文件夹")
                resolved_raw_paths.append(resolved)
        except (OSError, ValueError) as exc:
            return setup_error(str(exc))

        delivery_root = cfg.delivery_root_for(event_id)
        delivery_host_root = cfg.delivery_host_root_for(event_id)
        delivery_scope = delivery_scope_for(workspace_source, name)
        # Fresh project bindings always use the shared writable delivery
        # mount. The form no longer asks operators to toggle this: only an
        # explicit legacy PROJECT_DELIVERY_MOUNTS entry keeps a dedicated
        # per-project bind, whose path cannot safely follow a Picflow rename.
        use_shared_delivery_scope = event_id not in cfg.project_delivery_mounts
        if use_shared_delivery_scope:
            if not delivery_host_root or not writable_directory(cfg.delivery_root):
                return setup_error("统一‘项目交付’目录不可写，请检查 NAS Compose 挂载与权限")
            if has_symlink_or_non_directory_component(cfg.delivery_root, delivery_scope):
                return setup_error("项目交付目录包含符号链接或非文件夹，已停止自动绑定")
            project_root = cfg.delivery_root / delivery_scope
            if any(item.selected.parent == project_root for item in cfg.projects):
                return setup_error("同名项目已使用这个交付文件夹，请先调整已绑定项目名称")
            if project_root.exists() and any(project_root.iterdir()):
                return setup_error(f"项目交付目录已存在且含有文件，已停止绑定，请先检查：{project_root.name}")
            delivery_root = cfg.delivery_root / delivery_scope
        elif cfg.raw_host_root or auto_mount:
            # Legacy, explicitly configured per-project binds remain supported
            # for projects already deployed with the old Compose layout.
            camera_relative = legacy_camera_relative_path(workspace_source)
            expected_mounts = (
                {
                    os.path.normpath(str(Path(cfg.raw_host_root) / legacy_delivery_scope_for(camera_relative) / name))
                    for name in ("PixCakeDelivery", DELIVERY_ROOT_DIRECTORY)
                }
                if cfg.raw_host_root and camera_relative else set()
            )
            actual_mount = Path(delivery_host_root) if delivery_host_root else None
            if not expected_mounts or not actual_mount or os.path.normpath(str(actual_mount)) not in expected_mounts:
                return setup_error("旧版项目专属挂载路径与 Camera 项目目录不一致，请检查 NAS Compose")
        if not delivery_root.is_dir() or delivery_root.is_symlink():
            if not use_shared_delivery_scope:
                return setup_error("项目交付挂载不可用，请检查 NAS Compose 路径")

        # New shared-mount workspaces are named after Picflow's project title;
        # the read-only material path remains independent from the NAS layout.
        project_root = delivery_root
        try:
            resolved_delivery = delivery_root.resolve(strict=not use_shared_delivery_scope)
            resolved_project = project_root.resolve(strict=False)
            if project_root.is_symlink() or resolved_project != resolved_delivery:
                raise ValueError("交付目录路径不能经过符号链接或越出交付根目录")
        except OSError as exc:
            return setup_error("无法读取 NAS 交付目录")
        except ValueError as exc:
            return setup_error(str(exc))
        project = ProjectConfig(
            name=name,
            event_id=event_id,
            raw=resolved_raw_paths[0],
            raw_dirs=resolved_raw_paths,
            selected=project_root / SELECTED_DIRECTORY,
            final=project_root / FINAL_DIRECTORY,
            history=project_root / HISTORY_DIRECTORY,
        )
        try:
            # Verify the token can see this Picflow event before persisting a
            # binding that would otherwise remain permanently disconnected.
            await engine.client.photos(event_id)
            async with engine.lock:
                engine.require_writable()
                if any(p.event_id == event_id for p in cfg.projects):
                    return setup_error("这个 Picflow 项目已经绑定")
                if any(p.selected.resolve() == project.selected.resolve() or p.final.resolve() == project.final.resolve() or p.history.resolve() == project.history.resolve() for p in cfg.projects):
                    return setup_error("另一个项目已经使用这条 NAS 文件夹，请为每个项目引用独立目录")
                if use_shared_delivery_scope:
                    ensure_delivery_scope(cfg.delivery_root, delivery_scope)
                project.validate()
                current = list(cfg.projects)
                current.append(project)
                payload = [
                    {"name": p.name, "event_id": p.event_id, "raw": str(p.raw), "raw_dirs": [str(raw) for raw in p.raw_dirs], "selected": str(p.selected), "final": str(p.final), "history": str(p.history)}
                    for p in current
                ]
                cfg.projects_file.parent.mkdir(parents=True, exist_ok=True)
                with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=cfg.projects_file.parent, delete=False) as file:
                    json.dump(payload, file, ensure_ascii=False, indent=2)
                    file.write("\n")
                    tmp = Path(file.name)
                tmp.replace(cfg.projects_file)
                cfg.projects = current
                with engine.sessions() as session:
                    if session.scalar(select(Project).where(Project.event_id == event_id)) is None:
                        session.add(Project(event_id=event_id, name=name))
                    session.commit()
        except Exception as exc:
            return setup_error(f"绑定失败：请确认 Picflow API 连接、目录权限和项目编号（{type(exc).__name__}）")
        return RedirectResponse("/", status_code=303)

    @app.post("/api/projects/{event_id}/raw-sources", dependencies=[Depends(protect_request)])
    @app.post("/projects/{event_id}/raw-sources", dependencies=[Depends(protect_request)])
    async def update_raw_sources(request: Request, event_id: int):
        cfg = request.app.state.config
        engine = request.app.state.engine
        project = next((item for item in cfg.projects if item.event_id == event_id), None)
        if project is None:
            raise HTTPException(404, "项目不存在")
        payload = await request.json()
        values = payload.get("raw_subdirs") if isinstance(payload, dict) else None
        if not isinstance(values, list):
            raise HTTPException(400, "RAW 素材目录列表无效")
        resolved_dirs = []
        root = cfg.raw_root.resolve(strict=True)
        for value in values:
            if not isinstance(value, str) or "\\" in value:
                raise HTTPException(400, "RAW 子目录必须是已挂载只读素材目录内的相对路径")
            relative = Path(value.strip())
            if relative.is_absolute() or any(part in {"..", ""} for part in relative.parts):
                raise HTTPException(400, "RAW 子目录必须是已挂载只读素材目录内的相对路径")
            candidate = cfg.raw_root / relative
            if candidate.is_symlink() or any((cfg.raw_root / Path(*relative.parts[:index])).is_symlink() for index in range(1, len(relative.parts) + 1)):
                raise HTTPException(400, "RAW 路径不能经过符号链接")
            resolved = candidate.resolve(strict=False)
            if (resolved != root and root not in resolved.parents) or (candidate.exists() and not candidate.is_dir()):
                raise HTTPException(400, "RAW 素材目录必须位于已挂载的只读素材目录内")
            if resolved not in resolved_dirs:
                resolved_dirs.append(resolved)
        try:
            async with engine.lock:
                engine.require_writable()
                old_dirs = project.raw_dirs
                old_raw = project.raw
                project.raw_dirs = resolved_dirs
                if resolved_dirs:
                    project.raw = resolved_dirs[0]
                try:
                    project.validate()
                    atomic_json(cfg.projects_file, [
                        {"name": item.name, "event_id": item.event_id, "raw": str(item.raw), "raw_dirs": [str(raw) for raw in item.raw_dirs],
                         "selected": str(item.selected), "final": str(item.final), "history": str(item.history)}
                        for item in cfg.projects
                    ])
                except Exception:
                    project.raw_dirs = old_dirs
                    project.raw = old_raw
                    raise
                engine.wake.set()
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"event_id": event_id, "raw_subdirs": [item.relative_to(root).as_posix() for item in resolved_dirs],
                "delivery_workspace": str(project.final.parent)}

    @app.post("/projects/{event_id}/{action}", dependencies=[Depends(protect_request)])
    async def action(request: Request, event_id: int, action: str, stage: str = Form(""), confirm_unknown: str = Form("")):
        engine = request.app.state.engine
        if event_id not in {p.event_id for p in engine.config.projects}:
            raise HTTPException(404, "项目不存在")
        async with engine.lock:
            try:
                if action == "stage":
                    engine.set_stage(event_id, stage)
                elif action == "restore":
                    engine.restore_stage(event_id)
                elif action == "retry":
                    if confirm_unknown != "checked":
                        raise ValueError("请先核对 Picflow 中结果未知的任务")
                    engine.retry(event_id)
                elif action not in {"sync", "rescan"}:
                    raise ValueError("操作不存在")
            except LookupError as exc:
                raise HTTPException(404, str(exc)) from exc
            except ValueError as exc:
                raise HTTPException(400, str(exc))
        if action in {"sync", "rescan", "retry", "restore"}:
            await engine.sync(event_id)
        return RedirectResponse("/", status_code=303)

    return app


app = create_app()
