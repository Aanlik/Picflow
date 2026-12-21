import asyncio
import secrets
import time
import uuid
import json
import logging
import re
import stat
from collections import Counter
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError

from .filenames import normalize_filename
from .client import ApiError
from .files import FINAL_EXTENSIONS, RAW_EXTENSIONS, Stability, index_files, match_raw, materialize, resolve_raw_override, resolve_uploaded_source, safe_file, safe_name, sha256, snapshot, stem_key
from .models import Delivery, Error, Photo, Project, SyncRun, Withdrawal, now
from .state_backup import atomic_json
from .storage_layout import (
    DELIVERY_ROOT_DIRECTORIES,
    FINAL_DIRECTORY,
    HISTORY_DIRECTORY,
    SELECTED_DIRECTORY,
    project_folder_name,
)

STAGES = ["SELECTING", "EDITING", "DELIVERED", "ARCHIVED"]
logger = logging.getLogger(__name__)
ORPHAN_SNAPSHOT_INTERVAL = 3600
PENDING_SNAPSHOT_NAME = re.compile(r"pending-[0-9a-f]{32}\.(?:jpg|jpeg|png)")


def sweep_orphan_snapshots(history, referenced, cutoff):
    if history.is_symlink() or not history.is_dir():
        return 0
    root = history.resolve(strict=True)
    protected = {Path(value).resolve() for value in referenced if value}
    removed = 0
    for folder in root.iterdir():
        if not (folder.name.isascii() and folder.name.isdecimal()):
            continue
        try:
            if not stat.S_ISDIR(folder.lstat().st_mode):
                continue
            for candidate in folder.iterdir():
                if not PENDING_SNAPSHOT_NAME.fullmatch(candidate.name):
                    continue
                info = candidate.lstat()
                if stat.S_ISREG(info.st_mode) and info.st_mtime < cutoff and candidate not in protected:
                    safe_file(candidate, root)
                    candidate.unlink()
                    removed += 1
        except FileNotFoundError:
            # The editor may have removed the folder or file already.
            continue
        except (OSError, ValueError) as error:
            logger.warning("Could not clean Bridge temporary files in %s: %s", folder, error)
    return removed



class MaintenanceError(ValueError):
    pass


def delivery_marker(filename, digest, suffix):
    tail = f".__bridge_{digest}{suffix}"
    stem = Path(filename).stem.encode()[:240 - len(tail.encode())].decode(errors="ignore")
    return safe_name(stem + tail)


def index_source_roots(roots, extensions, exclude_dirs=None):
    """Merge indexes from independently mounted roots; a missing source must
    not prevent matching files from healthy siblings."""
    merged = {}
    unavailable = []
    seen = set()
    for root in roots:
        try:
            if root.is_symlink():
                raise OSError(f"素材目录不能是符号链接: {root}")
            if not root.is_dir():
                raise FileNotFoundError(f"素材目录不可用: {root}")
            index = index_files(root, extensions, exclude_dirs)
        except OSError as exc:
            unavailable.append((root, str(exc)))
            continue
        for key, files in index.items():
            target = merged.setdefault(key, [])
            for file in files:
                resolved = file.resolve()
                if resolved not in seen:
                    target.append(file)
                    seen.add(resolved)
    return merged, unavailable


class Engine:
    def __init__(self, config, sessions, client):
        self.config, self.sessions, self.client = config, sessions, client
        self.lock = asyncio.Lock()
        self.maintenance_until = 0
        self.maintenance_token = None
        self.maintenance_reason = None
        self.checkpoint_info = None
        self.stability = Stability(config.stable_seconds)
        self.changed_finals = set()
        self.wake = asyncio.Event()
        self.next_snapshot_sweep = {}
        self.rebase_layout_paths()
        with sessions() as s:
            for p in config.projects:
                row = s.scalar(select(Project).where(Project.event_id == p.event_id))
                if row is None:
                    s.add(Project(event_id=p.event_id, name=p.name))
                else:
                    row.name = p.name
            s.commit()
        self.recover_pending_project_folder_renames()
        with sessions() as s:
            s.commit()
            # A crash between request and response must enter reconciliation,
            # never blindly repeat the mutation on restart.
            for row in s.scalars(select(Delivery).where(Delivery.state == "UPLOADING")):
                row.state = "UNKNOWN"
                row.updated = now()
            s.commit()
            configs_by_event = {project.event_id: project for project in config.projects}
            for project in list(s.scalars(select(Project))):
                cfg = configs_by_event.get(project.event_id)
                if cfg is None:
                    continue
                for photo in list(s.scalars(select(Photo).where(Photo.project_id == project.id))):
                    self.prune_successful_snapshots(s, cfg, photo)
            s.commit()

    def rebase_layout_paths(self):
        journal = self.config.projects_file.with_name("layout-migrations.json")
        if not journal.exists():
            return
        with self.sessions() as s:
            for record in json.loads(journal.read_text()):
                project = s.scalar(select(Project).where(Project.event_id == record["event_id"]))
                if project is None:
                    continue
                old, new = Path(record["old"]), Path(record["new"])
                def rebased(value):
                    if not value:
                        return value
                    try:
                        return str(new / Path(value).relative_to(old))
                    except ValueError:
                        return value
                for photo in s.scalars(select(Photo).where(Photo.project_id == project.id)):
                    photo.selected_path = rebased(photo.selected_path)
                    photo.upload_snapshot_path = rebased(photo.upload_snapshot_path)
                    for delivery in s.scalars(select(Delivery).where(Delivery.photo_pk == photo.id)):
                        delivery.snapshot = rebased(delivery.snapshot)
                    task = s.scalar(select(Withdrawal).where(Withdrawal.photo_pk == photo.id))
                    if task:
                        task.snapshot = rebased(task.snapshot)
            s.commit()

    def _project_name_journal(self):
        return self.config.projects_file.with_name("project-name-migrations.json")

    def _read_project_name_journal(self):
        journal = self._project_name_journal()
        if not journal.exists():
            return []
        if journal.is_symlink():
            raise ValueError("项目名称迁移记录不能是符号链接")
        payload = json.loads(journal.read_text(encoding="utf-8"))
        if not isinstance(payload, list):
            raise ValueError("项目名称迁移记录格式无效")
        return payload

    def _write_project_name_journal(self, records):
        atomic_json(self._project_name_journal(), records)

    def _project_config_payload(self, renamed_event_id, new_name, new_root):
        payload = []
        for project in self.config.projects:
            selected = new_root / SELECTED_DIRECTORY if project.event_id == renamed_event_id and new_root else project.selected
            final = new_root / FINAL_DIRECTORY if project.event_id == renamed_event_id and new_root else project.final
            history = new_root / HISTORY_DIRECTORY if project.event_id == renamed_event_id and new_root else project.history
            payload.append({
                "name": new_name if project.event_id == renamed_event_id else project.name,
                "event_id": project.event_id,
                "raw": str(project.raw),
                "raw_dirs": [str(raw) for raw in project.raw_dirs],
                "selected": str(selected),
                "final": str(final),
                "history": str(history),
            })
        return payload

    @staticmethod
    def _rebase_path(value, old_root, new_root):
        if not value:
            return value
        try:
            return str(new_root / Path(value).relative_to(old_root))
        except ValueError:
            return value

    def _rebase_project_workspace(self, event_id, old_root, new_root, new_name):
        with self.sessions() as session:
            project = session.scalar(select(Project).where(Project.event_id == event_id))
            if project is not None:
                project.name = new_name
                for photo in session.scalars(select(Photo).where(Photo.project_id == project.id)):
                    photo.selected_path = self._rebase_path(photo.selected_path, old_root, new_root)
                    photo.upload_snapshot_path = self._rebase_path(photo.upload_snapshot_path, old_root, new_root)
                    for delivery in session.scalars(select(Delivery).where(Delivery.photo_pk == photo.id)):
                        delivery.snapshot = self._rebase_path(delivery.snapshot, old_root, new_root)
                    withdrawal = session.scalar(select(Withdrawal).where(Withdrawal.photo_pk == photo.id))
                    if withdrawal is not None:
                        withdrawal.snapshot = self._rebase_path(withdrawal.snapshot, old_root, new_root)
            session.commit()

    @staticmethod
    def _directory_has_entries(path):
        if not path.exists():
            return False
        if path.is_symlink() or not path.is_dir():
            raise ValueError(f"项目交付路径不是普通文件夹：{path}")
        return next(path.iterdir(), None) is not None

    def _complete_project_folder_rename(self, record, cfg):
        event_id = int(record["event_id"])
        old_root = Path(record["old"])
        new_root = Path(record["new"])
        new_name = str(record["name"]).strip()
        delivery_root = self.config.delivery_root
        if delivery_root.is_symlink() or not delivery_root.is_dir():
            raise ValueError("NAS 项目交付根目录不可用，名称同步已暂缓")
        root_resolved = delivery_root.resolve(strict=True)
        for candidate in (old_root, new_root):
            try:
                relative = candidate.relative_to(delivery_root)
            except ValueError as error:
                raise ValueError("项目交付文件夹必须位于统一项目交付根目录中") from error
            if not relative.parts or any(part in {"", ".", ".."} for part in relative.parts):
                raise ValueError("项目交付文件夹路径无效")
            parent = candidate.parent
            if parent.is_symlink() or not parent.resolve(strict=True).is_relative_to(root_resolved):
                raise ValueError("项目交付文件夹包含符号链接或越出挂载根目录")
            if candidate.is_symlink() or (candidate.exists() and not candidate.is_dir()):
                raise ValueError("项目交付文件夹不是普通目录")

        source_existed = bool(record.get("source_existed"))
        if old_root != new_root:
            same_directory = old_root.exists() and new_root.exists() and old_root.samefile(new_root)
            new_has_data = self._directory_has_entries(new_root)
            # Validate managed children before moving the project root. If an
            # old workspace contains a symlink, leave the whole tree where it
            # is and keep the journal pending for an operator to resolve.
            if old_root.exists():
                for directory in (SELECTED_DIRECTORY, FINAL_DIRECTORY, HISTORY_DIRECTORY):
                    child = old_root / directory
                    if child.is_symlink() or (child.exists() and not child.is_dir()):
                        raise ValueError(f"项目工作目录不是普通文件夹：{directory}")
            if old_root.exists():
                if new_root.exists() and not same_directory:
                    if new_has_data:
                        raise ValueError(f"目标项目文件夹已有内容，未合并或覆盖：{new_root.name}")
                    new_root.rmdir()
                old_root.rename(new_root)
            elif new_root.exists():
                if not source_existed and new_has_data:
                    raise ValueError(f"目标项目文件夹已有内容，不能确认归属：{new_root.name}")
            elif source_existed:
                raise ValueError(f"项目原目录和目标目录都不存在，已停止自动迁移：{old_root.name}")
            else:
                new_root.mkdir(parents=False, exist_ok=False)

            for directory in (SELECTED_DIRECTORY, FINAL_DIRECTORY, HISTORY_DIRECTORY):
                child = new_root / directory
                if child.is_symlink() or (child.exists() and not child.is_dir()):
                    raise ValueError(f"项目工作目录不是普通文件夹：{directory}")
                child.mkdir(exist_ok=True)

        self._rebase_project_workspace(event_id, old_root, new_root, new_name)
        atomic_json(self.config.projects_file, self._project_config_payload(event_id, new_name, new_root))
        cfg.name = new_name
        cfg.selected = new_root / SELECTED_DIRECTORY
        cfg.final = new_root / FINAL_DIRECTORY
        cfg.history = new_root / HISTORY_DIRECTORY
        pending = [item for item in self._read_project_name_journal() if int(item.get("event_id", -1)) != event_id]
        self._write_project_name_journal(pending)

    def _recover_project_folder_rename(self, record, cfg):
        if cfg is None:
            return
        self._complete_project_folder_rename(record, cfg)

    def recover_pending_project_folder_renames(self):
        try:
            records = self._read_project_name_journal()
        except Exception as error:
            logger.error("Unable to read project-name migration journal", extra={"error": str(error)})
            return
        configs = {project.event_id: project for project in self.config.projects}
        for record in records:
            try:
                self._recover_project_folder_rename(record, configs.get(int(record.get("event_id", -1))))
            except Exception as error:
                logger.warning("Project delivery-folder rename remains pending", extra={
                    "event_id": record.get("event_id"), "error": str(error),
                })

    def sync_project_name(self, cfg, new_name):
        """Rename this project's shared NAS workspace after a Picflow rename."""
        new_name = str(new_name or "").strip()
        if not new_name:
            raise ValueError("Picflow 项目名称为空，未更改 NAS 文件夹")
        pending = next((item for item in self._read_project_name_journal()
                        if int(item.get("event_id", -1)) == cfg.event_id), None)
        if pending:
            self._recover_project_folder_rename(pending, cfg)

        # Older explicit per-project Compose mounts cannot be renamed safely:
        # changing their host path would invalidate the bind mount itself.
        if cfg.event_id in self.config.project_delivery_mounts:
            if cfg.name != new_name:
                cfg.name = new_name
                atomic_json(self.config.projects_file, self._project_config_payload(cfg.event_id, new_name, None))
                with self.sessions() as session:
                    row = session.scalar(select(Project).where(Project.event_id == cfg.event_id))
                    if row is not None:
                        row.name = new_name
                    session.commit()
            return

        root = self.config.delivery_root
        old_root = cfg.selected.parent
        try:
            relative = old_root.relative_to(root)
        except ValueError:
            # Preserve manually configured legacy paths outside the shared
            # writable root; only auto-mounted workspaces follow project names.
            if cfg.name != new_name:
                cfg.name = new_name
                atomic_json(self.config.projects_file, self._project_config_payload(cfg.event_id, new_name, None))
                with self.sessions() as session:
                    row = session.scalar(select(Project).where(Project.event_id == cfg.event_id))
                    if row is not None:
                        row.name = new_name
                    session.commit()
            return
        if not relative.parts:
            raise ValueError("项目工作区不能直接使用项目交付根目录")

        new_root = root / project_folder_name(new_name)
        if old_root == new_root and cfg.name == new_name:
            return
        for other in self.config.projects:
            if other.event_id != cfg.event_id and other.selected.parent == new_root:
                raise ValueError(f"另一个 Picflow 项目已使用同名交付文件夹：{new_root.name}")
        if (new_root != old_root and new_root.exists()
                and not (old_root.exists() and new_root.samefile(old_root))
                and self._directory_has_entries(new_root)):
            raise ValueError(f"目标项目文件夹已有内容，未覆盖或合并：{new_root.name}")

        record = {
            "event_id": cfg.event_id,
            "name": new_name,
            "old": str(old_root),
            "new": str(new_root),
            "source_existed": old_root.exists(),
        }
        records = self._read_project_name_journal()
        records = [item for item in records if int(item.get("event_id", -1)) != cfg.event_id]
        records.append(record)
        self._write_project_name_journal(records)
        self._complete_project_folder_rename(record, cfg)

    def require_writable(self):
        from .checkpoints import refresh
        refresh(self)
        if self.maintenance_until > time.monotonic():
            raise MaintenanceError("正在备份或恢复精修状态，请稍后重试")

    def set_stage(self, event_id, stage):
        self.require_writable()
        if stage not in STAGES:
            raise ValueError("无效阶段")
        with self.sessions() as s:
            p = s.scalar(select(Project).where(Project.event_id == event_id))
            if p is None:
                raise LookupError("项目不存在")
            if stage == "ARCHIVED" and p.stage != "ARCHIVED":
                p.previous_stage = p.stage if p.stage in {"SELECTING", "EDITING", "DELIVERED"} else "SELECTING"
            elif stage != "ARCHIVED":
                p.previous_stage = None
            p.stage = stage
            if stage in {"EDITING", "DELIVERED"}:
                p.has_entered_editing = True
            s.commit()
        self.wake.set()

    def restore_stage(self, event_id):
        self.require_writable()
        with self.sessions() as s:
            p = s.scalar(select(Project).where(Project.event_id == event_id))
            if p is None:
                raise LookupError("项目不存在")
            if p.stage == "ARCHIVED":
                p.stage = p.previous_stage if p.previous_stage in {"SELECTING", "EDITING", "DELIVERED"} else "SELECTING"
                p.previous_stage = None
                s.commit()
            stage = p.stage
        self.wake.set()
        return stage

    def current_version(self, s, photo):
        return int(s.scalar(
            select(func.max(Delivery.version)).where(
                Delivery.photo_pk == photo.id,
                Delivery.state == "SUCCESS",
            )
        ) or 0)

    def output_folder(self, cfg, version, *, create=False):
        folder = cfg.final / f"V{int(version)}"
        if folder.is_symlink():
            raise ValueError("成片版本目录不能是符号链接")
        if create:
            folder.mkdir(parents=True, exist_ok=True)
        if folder.exists():
            safe_file_parent = cfg.final.resolve()
            if not folder.is_dir() or folder.resolve().parent != safe_file_parent:
                raise ValueError("成片版本目录越界或不是普通目录")
        return folder

    def prepare_next_version_folder(self, event_id, photo_id, expected_current_version=None):
        self.require_writable()
        cfg = next((item for item in self.config.projects if item.event_id == event_id), None)
        if cfg is None:
            raise ValueError("项目尚未绑定")
        with self.sessions() as s:
            project = s.scalar(select(Project).where(Project.event_id == event_id))
            if project is None:
                raise ValueError("项目尚未同步")
            photo = s.scalar(select(Photo).where(Photo.project_id == project.id, Photo.photo_id == photo_id))
            if photo is None:
                raise ValueError("照片尚未同步到 Bridge")
            current = self.current_version(s, photo)
            if expected_current_version is not None and int(expected_current_version) != current:
                raise ValueError("成片版本已更新，请刷新后重试")
            version = current + 1
            folder = self.output_folder(cfg, version, create=True)
            try:
                relative = folder.relative_to(self.config.delivery_root_for(event_id))
                host = self.config.delivery_host_root_for(event_id)
                shown = Path(host) / relative if host else folder
            except ValueError:
                shown = folder
            return {"version": version, "folder": str(shown)}

    def record_error(self, s, project, message):
        # No response bodies or credentials in persistent logs.
        message = str(message)
        if s.scalar(select(Error).where(Error.project_id == project.id, Error.message == message, Error.resolved == False)) is None:
            s.add(Error(project_id=project.id, message=message))

    async def cleanup_orphan_snapshots(self, cfg):
        now_monotonic = time.monotonic()
        if now_monotonic < self.next_snapshot_sweep.get(cfg.event_id, 0):
            return
        self.next_snapshot_sweep[cfg.event_id] = now_monotonic + ORPHAN_SNAPSHOT_INTERVAL
        try:
            # Protect every database reference, including old/failed tasks and
            # user uploads. IDs of photos no longer in the DB may still have
            # genuinely orphaned Bridge staging files.
            with self.sessions() as session:
                referenced = list(session.scalars(select(Delivery.snapshot).union_all(
                    select(Withdrawal.snapshot), select(Photo.upload_snapshot_path),
                )))
            removed = await asyncio.to_thread(
                sweep_orphan_snapshots, cfg.history, referenced, time.time() - ORPHAN_SNAPSHOT_INTERVAL,
            )
            if removed:
                logger.info("event %s: cleaned %s orphaned Bridge temporary snapshots", cfg.event_id, removed)
        except (OSError, ValueError, SQLAlchemyError) as error:
            logger.warning("event %s: Bridge temporary-file cleanup skipped: %s", cfg.event_id, error)

    async def sync(self, event_id=None):
        async with self.lock:
            outcomes = []
            from .checkpoints import refresh
            refresh(self)
            if self.maintenance_until > time.monotonic():
                return {"success": False, "blocked": True, "projects": [], "error": self.maintenance_reason or "正在执行维护"}
            for cfg in self.config.projects:
                if event_id is not None and cfg.event_id != event_id:
                    continue
                await self.cleanup_orphan_snapshots(cfg)
                name_sync_error = None
                try:
                    metadata = await self.client.project_metadata(cfg.event_id)
                    expected_root = self.config.delivery_root / project_folder_name(metadata["event_name"])
                    path_needs_rename = (
                        cfg.event_id not in self.config.project_delivery_mounts
                        and cfg.selected.parent != expected_root
                    )
                    if metadata["event_name"] != cfg.name or path_needs_rename:
                        try:
                            self.sync_project_name(cfg, metadata["event_name"])
                        except Exception as error:
                            name_sync_error = f"Picflow 项目名称已更新，但 NAS 文件夹同步失败：{error}"
                except Exception as error:
                    logger.warning("Unable to read current Picflow project name", extra={
                        "event_id": cfg.event_id, "error": str(error),
                    })
                with self.sessions() as s:
                    project = s.scalar(select(Project).where(Project.event_id == cfg.event_id))
                    if project is None:
                        outcomes.append({"event_id": cfg.event_id, "success": False, "photos_processed": 0,
                                         "error_count": 1, "errors": ["Bridge 中不存在此项目记录"]})
                        continue
                    if project.stage == "ARCHIVED":
                        outcomes.append({"event_id": cfg.event_id, "success": False, "photos_processed": 0,
                                         "error_count": 1, "errors": ["项目已归档，未执行同步"]})
                        continue
                    withdrawal_failed = await self.resume_withdrawals(cfg, s, project)
                    run = SyncRun(project_id=project.id)
                    s.add(run)
                    s.commit()
                    failed = withdrawal_failed or bool(name_sync_error)
                    if name_sync_error:
                        self.record_error(s, project, name_sync_error)
                    photos_processed = 0
                    try:
                        # Use a complete, unfiltered snapshot: filtering green
                        # would hide cancellations. Fetch all pages before any
                        # filesystem change so an API failure cannot delete RAW.
                        remote = await self.client.photos(cfg.event_id)
                        photos_processed = len(remote)
                        project.connected = True
                        # The writable delivery workspace may live inside the shoot
                        # folder, but contains selected RAW copies and final
                        # JPEGs. Never index those as camera originals.
                        raw_index, unavailable_raw_roots = await asyncio.to_thread(
                            index_source_roots, cfg.raw_dirs, RAW_EXTENSIONS, DELIVERY_ROOT_DIRECTORIES
                        )
                        for missing_root, detail in unavailable_raw_roots:
                            failed = True
                            message = f"RAW 素材目录不可用（{missing_root}）：{detail}"
                            self.record_error(s, project, message)
                            logger.warning("event %s: %s", cfg.event_id, message)
                        counts = Counter()
                        for item in remote:
                            source_name = normalize_filename(item.get("source_filename") or "")
                            try:
                                counts[stem_key(source_name)] += 1
                            except ValueError:
                                # The per-photo pass records the invalid filename.
                                continue
                        for item in remote:
                            photo = s.scalar(select(Photo).where(Photo.project_id == project.id, Photo.photo_id == item["id"]))
                            if photo is None:
                                photo = Photo(project_id=project.id, photo_id=item["id"], source_filename=item.get("source_filename") or "")
                                s.add(photo)
                                s.flush()
                            photo.external_missing = False
                            photo.remote_present = True
                            try:
                                pending = s.scalar(select(Withdrawal).where(Withdrawal.photo_pk == photo.id, Withdrawal.state != "SUCCESS"))
                                if pending:
                                    continue
                                source = normalize_filename(item.get("source_filename") or "")
                                if not source:
                                    raise ValueError("Picflow 缺少 source_filename，拒绝使用可变文件名")
                                safe_name(source)
                                if photo.source_filename and normalize_filename(photo.source_filename) != source:
                                    # Before any materialization, there is no local mapping to
                                    # protect. Adopt the authoritative immutable source name.
                                    # Never rebind an edited/delivered source implicitly.
                                    if photo.selected_path or photo.raw_path or photo.delivery_hash or photo.upload_snapshot_path:
                                        raise ValueError("source_filename 发生变化，请人工检查映射")
                                photo.source_filename = source
                                if not photo.upload_source_key and item.get("upload_source_key"):
                                    photo.upload_source_key = item["upload_source_key"]
                                photo._fallback_source_key = item.get("fallback_source_key")
                                photo.remote_filename = item.get("original_filename")
                                # Picflow's internal Bridge route always merges
                                # client marks, so photographer triage cannot
                                # select a RAW file.
                                was_selected = photo.selected
                                retouch_selected = item.get("retouch_selected")
                                # Older Picflow projects expose no independent
                                # workflow field until their legacy green picks
                                # have been migrated. Keep those picks intact
                                # during that one-time compatibility window.
                                photo.selected = (item.get("color_label") == "green") if retouch_selected is None else bool(retouch_selected)
                                withdrawal = s.scalar(select(Withdrawal).where(Withdrawal.photo_pk == photo.id))
                                deleted_delivery = bool(withdrawal and withdrawal.state == "SUCCESS" and withdrawal.delete_delivered)
                                if photo.selected and not was_selected and not photo.delivery_hash and (
                                    deleted_delivery or (project.last_sync is not None and project.stage in {"EDITING", "DELIVERED"})
                                ):
                                    # Reselecting a deleted delivery is additional even
                                    # after the photographer rolled the project back.
                                    # A retained delivery remains delivered instead.
                                    photo.added_during_editing = True
                                elif photo.selected and photo.delivery_hash and not photo.added_during_editing:
                                    # Keeping the existing selection remains a
                                    # completed delivery, not another active task.
                                    photo.added_during_editing = False
                                photo.cancelled = not photo.selected and (was_selected or photo.cancelled or bool(photo.selected_path))
                                if not photo.upload_source_key and not photo.raw_override and counts[stem_key(source)] != 1:
                                    raise ValueError("Proof stem 冲突，无法唯一映射 RAW/FINAL")
                                await self.selection(cfg, project, photo, raw_index, session=s)
                                photo.error = None
                            except (OSError, ValueError) as exc:
                                failed = True
                                photo.error = str(exc)
                                self.record_error(s, project, f"照片 {photo.photo_id}: {exc}")
                            s.commit()
                        # Retain local work and history. Only explicit NAS tombstones
                        # are inactive; unexpected disappearances still need review.
                        missing_ids = getattr(remote, "external_missing_ids", ())
                        ids = {p["id"] for p in remote}
                        for photo in s.scalars(select(Photo).where(Photo.project_id == project.id)):
                            if photo.photo_id not in ids:
                                photo.remote_present = False
                                photo.external_missing = photo.photo_id in missing_ids
                                if photo.external_missing:
                                    continue
                                photo.error = "Picflow 中照片缺失，已保留待精修 RAW"
                                failed = True
                                self.record_error(s, project, f"照片 {photo.photo_id}: {photo.error}")
                        failed = await self.finals(s, cfg, project, counts, ids) or failed
                        project.last_sync = now()
                    except Exception as exc:
                        # An unavailable remote prevents both selection changes
                        # and final mutations. Scheduler continues next cycle.
                        failed = True
                        project.connected = False
                        self.record_error(s, project, exc)
                    run.success, run.finished = not failed, now()
                    run_errors = list(s.scalars(
                        select(Error.message).where(Error.project_id == project.id, Error.resolved == False)
                        .order_by(Error.id.desc()).limit(20)
                    ))
                    if not failed:
                        for error in s.scalars(select(Error).where(Error.project_id == project.id, Error.resolved == False)):
                            error.resolved = True
                    s.commit()
                    outcomes.append({
                        "event_id": cfg.event_id,
                        "success": bool(run.success),
                        "photos_processed": photos_processed,
                        "error_count": len(run_errors) if failed else 0,
                        "errors": run_errors if failed else [],
                    })
            return {
                "success": bool(outcomes) and all(item["success"] for item in outcomes),
                "projects": outcomes,
                "photos_processed": sum(item["photos_processed"] for item in outcomes),
                "error_count": sum(item["error_count"] for item in outcomes),
                "errors": [error for item in outcomes for error in item["errors"]][:20],
            }

    async def _uploaded_source_snapshot(self, cfg, photo):
        if photo.upload_snapshot_path:
            source = Path(photo.upload_snapshot_path)
            safe_file(source, cfg.history)
            digest = await asyncio.to_thread(sha256, source)
            if photo.upload_snapshot_hash and digest != photo.upload_snapshot_hash:
                raise ValueError("用户上传原图历史快照校验失败")
            photo.upload_snapshot_hash = digest
            return source

        if photo.selected_path:
            selected = Path(photo.selected_path)
            if selected.exists() or selected.is_symlink():
                safe_file(selected, cfg.selected)
                digest = await asyncio.to_thread(sha256, selected)
                if photo.materialized_hash and digest != photo.materialized_hash:
                    raise ValueError("待精修用户原图副本已变更，拒绝继续处理")
                return selected

        if not photo.upload_source_key:
            raise ValueError("Picflow 未提供用户上传源文件")
        return resolve_uploaded_source(photo.upload_source_key, self.config.picpeak_storage_root)

    def _work_filename(self, cfg, photo, source, is_upload):
        if photo.work_filename:
            return safe_name(photo.work_filename)
        preferred = photo.source_filename if is_upload else source.name
        candidate = safe_name(preferred or source.name)
        existing_stems = {entry.stem.casefold() for entry in cfg.selected.iterdir() if entry.is_file() or entry.is_symlink()}
        if Path(candidate).stem.casefold() in existing_stems:
            if photo.selected_path and Path(photo.selected_path).name.casefold() == candidate.casefold():
                return candidate
            stem, suffix = Path(candidate).stem, Path(candidate).suffix
            base = f"{stem}__upload_{photo.photo_id}{suffix}" if is_upload else f"{stem}__{photo.photo_id}{suffix}"
            candidate = safe_name(base)
            serial = 2
            while Path(candidate).stem.casefold() in existing_stems:
                candidate = safe_name(f"{stem}__upload_{photo.photo_id}_{serial}{suffix}" if is_upload else f"{stem}__{photo.photo_id}_{serial}{suffix}")
                serial += 1
        return candidate

    async def selection(self, cfg, project, photo, raw_index, session=None):
        if photo.selected:
            # Managed photographer uploads may have no RAW partner. Prefer a
            # real RAW when one exists; never use a fallback to hide conflicts.
            if (not photo.upload_source_key and not photo.upload_snapshot_path and not photo.raw_override
                    and not photo.delivery_hash and not raw_index.get(stem_key(photo.source_filename))
                    and getattr(photo, '_fallback_source_key', None)):
                photo.upload_source_key = photo._fallback_source_key
            is_upload = bool(photo.upload_source_key or photo.upload_snapshot_path)
            if is_upload:
                source = await self._uploaded_source_snapshot(cfg, photo)
                photo.source_kind = "UPLOAD"
            else:
                if photo.raw_override:
                    if photo.mapped_source != photo.source_filename:
                        raise ValueError("来源已变化，请重新核对人工映射")
                    source = resolve_raw_override(self.config.raw_root, cfg.raw_dirs, cfg.raw, photo.raw_override)
                else:
                    source = match_raw(photo.source_filename, raw_index, self.config.raw_root)
                photo.source_kind = "RAW"
            digest = await asyncio.to_thread(sha256, source)
            if not is_upload and photo.raw_hash and photo.raw_hash != digest:
                raise ValueError("原始 RAW SHA256 变化，停止处理")
            if is_upload and photo.materialized_hash and photo.selected_path and Path(photo.selected_path).exists() and digest != photo.materialized_hash:
                # After a replacement Picflow removes the old managed upload.
                # The already materialized work copy remains the authoritative
                # immutable input for this editing cycle.
                selected_copy = Path(photo.selected_path)
                safe_file(selected_copy, cfg.selected)
                digest = await asyncio.to_thread(sha256, selected_copy)
                if digest != photo.materialized_hash:
                    raise ValueError("Picflow 用户上传源文件已变化，待精修副本也无法校验")
                source = selected_copy
            filename = self._work_filename(cfg, photo, source, is_upload)
            dest = cfg.selected / filename
            if photo.selected_path and Path(photo.selected_path) != dest:
                raise ValueError("待精修源文件路径发生变化，请人工检查")
            if dest.exists() or dest.is_symlink():
                safe_file(dest, cfg.selected)
                if await asyncio.to_thread(sha256, dest) != digest:
                    raise ValueError("待精修源文件被修改，拒绝覆盖")
            else:
                await asyncio.to_thread(materialize, source, dest, self.config.materialize_mode)
            photo.work_filename = filename
            photo.selected_path, photo.materialized_hash = str(dest), digest
            photo.raw_path, photo.raw_hash = (None, None) if is_upload else (str(source), digest)
            # The first export has a dedicated target. Revisions are created
            # on demand by the authenticated request endpoint (V2, V3, ...).
            if not photo.delivery_hash:
                self.output_folder(cfg, 1, create=True)
        elif not photo.delivery_hash and (photo.selected_path or photo.raw_path):
            # Cancellation owns only this project's materialized working copy
            # and its RAW association. The original camera RAW in its read-only
            # source folder is never removed. A delivered image uses the
            # explicit withdrawal flow instead.
            self._remove_selected_raw(cfg, photo)
            photo.source_kind = None

    def _remove_selected_raw(self, cfg, photo):
        if photo.selected_path:
            destination = Path(photo.selected_path)
            if destination.exists() or destination.is_symlink():
                safe_file(destination, cfg.selected)
                digest = sha256(destination)
                if photo.materialized_hash and digest != photo.materialized_hash:
                    raise ValueError("待精修源文件副本已变更，拒绝自动删除")
                if photo.source_kind == "UPLOAD":
                    directory = cfg.history / str(photo.photo_id)
                    if directory.is_symlink():
                        raise ValueError("用户上传原图历史目录不能是符号链接")
                    directory.mkdir(parents=True, exist_ok=True)
                    archived = directory / ("source-original" + destination.suffix.lower())
                    if archived.exists() or archived.is_symlink():
                        safe_file(archived, cfg.history)
                        if sha256(archived) != digest:
                            raise ValueError("用户上传原图历史快照与待精修文件冲突")
                        destination.unlink()
                    else:
                        destination.rename(archived)
                    photo.upload_snapshot_path = str(archived)
                    photo.upload_snapshot_hash = digest
                else:
                    destination.unlink()
        photo.selected_path = None
        photo.materialized_hash = None
        photo.raw_path = None
        photo.raw_hash = None

    def queue_withdraw(self, event_id, photo_id, delete_delivered, operation_id=None):
        self.require_writable()
        with self.sessions() as s:
            project = s.scalar(select(Project).where(Project.event_id == event_id))
            photo = s.scalar(select(Photo).where(Photo.project_id == project.id, Photo.photo_id == photo_id)) if project else None
            if not photo:
                raise ValueError("照片尚未同步")
            task = s.scalar(select(Withdrawal).where(Withdrawal.photo_pk == photo.id))
            if task and operation_id and task.operation_id == operation_id:
                return {"processing": task.state != "SUCCESS", "deleted": bool(task.delete_delivered)}
            if not photo.delivery_hash:
                raise ValueError("照片没有已交付的精修版本")
            if task and task.state != "SUCCESS":
                if task.delete_delivered != delete_delivered:
                    raise ValueError("已有撤回任务正在处理，不能更改删除选项")
            elif task:
                task.operation_id = operation_id
                task.delete_delivered, task.state = delete_delivered, "PENDING"
                task.marker, task.snapshot, task.error = None, None, None
            else:
                s.add(Withdrawal(photo_pk=photo.id, operation_id=operation_id, delete_delivered=delete_delivered))
            s.commit()
        self.wake.set()
        return {"processing": True, "deleted": bool(delete_delivered)}

    async def withdraw_photo(self, event_id, photo_id, delete_delivered):
        # Direct engine callers wait; HTTP uses queue_withdraw and returns a
        # durable receipt before a potentially slow replacement starts.
        async with self.lock:
            self.queue_withdraw(event_id, photo_id, delete_delivered)
            cfg = next(item for item in self.config.projects if item.event_id == event_id)
            with self.sessions() as s:
                project = s.scalar(select(Project).where(Project.event_id == event_id))
                if project.stage == "ARCHIVED":
                    return {"processing": True, "deleted": bool(delete_delivered)}
                await self.resume_withdrawals(cfg, s, project)
                photo = s.scalar(select(Photo).where(Photo.project_id == project.id, Photo.photo_id == photo_id))
                task = s.scalar(select(Withdrawal).where(Withdrawal.photo_pk == photo.id))
                if task.state != "SUCCESS":
                    raise ValueError(task.error or "撤回处理中，系统会自动核对结果")
                return {"deleted": bool(delete_delivered), "current_version": self.current_version(s, photo)}

    async def resume_withdrawals(self, cfg, s, project):
        failed = False
        tasks = list(s.scalars(select(Withdrawal).join(Photo).where(Photo.project_id == project.id, Withdrawal.state != "SUCCESS")))
        for task in tasks:
            photo = s.get(Photo, task.photo_pk)
            try:
                if photo.selected_path:
                    selected = Path(photo.selected_path)
                    if selected.exists() or selected.is_symlink():
                        safe_file(selected, cfg.selected)
                        if photo.materialized_hash and await asyncio.to_thread(sha256, selected) != photo.materialized_hash:
                            raise ValueError("待精修 RAW 副本已变更，拒绝自动删除")
                if task.delete_delivered:
                    if not task.snapshot:
                        if photo.source_kind == "UPLOAD":
                            proof = None
                            if photo.selected_path:
                                candidate = Path(photo.selected_path)
                                if candidate.exists() or candidate.is_symlink():
                                    safe_file(candidate, cfg.selected)
                                    if photo.materialized_hash and sha256(candidate) != photo.materialized_hash:
                                        raise ValueError("用户上传源文件副本校验失败，拒绝恢复")
                                    proof = candidate
                            if proof is None and photo.upload_snapshot_path:
                                candidate = Path(photo.upload_snapshot_path)
                                safe_file(candidate, cfg.history)
                                if photo.upload_snapshot_hash and sha256(candidate) != photo.upload_snapshot_hash:
                                    raise ValueError("用户上传原图历史快照校验失败，拒绝恢复")
                                proof = candidate
                            if proof is None:
                                raise ValueError("找不到用户上传的原始照片，无法恢复")
                        else:
                            proof_index, unavailable_proof_roots = await asyncio.to_thread(
                                index_source_roots, cfg.proof_roots, FINAL_EXTENSIONS, DELIVERY_ROOT_DIRECTORIES
                            )
                            if unavailable_proof_roots:
                                logger.warning("event %s: %d proof source folder(s) unavailable", cfg.event_id, len(unavailable_proof_roots))
                            proof = match_raw(photo.source_filename, proof_index, self.config.raw_root)
                        directory = cfg.history / str(photo.photo_id)
                        if directory.is_symlink():
                            raise ValueError("历史目录不能为符号链接")
                        directory.mkdir(parents=True, exist_ok=True)
                        staged = directory / ("withdraw-" + uuid.uuid4().hex + proof.suffix.lower())
                        digest = await asyncio.to_thread(snapshot, proof, staged, self.config.max_bytes)
                        task.snapshot = str(staged)
                        task.marker = delivery_marker(photo.work_filename or photo.source_filename, digest, proof.suffix.lower())
                        s.commit()
                    if task.state in {"UPLOADING", "UNKNOWN"}:
                        remote = await self.client.photos(cfg.event_id)
                        current = next((row for row in remote if row["id"] == photo.photo_id), None)
                        if current and current.get("original_filename") == task.marker:
                            task.state = "CLEANUP"
                            s.commit()
                        else:
                            raise ValueError("撤回替换结果未知，已停止重复上传，请摄影师核对")
                    if task.state in {"PENDING", "FAILED"}:
                        safe_file(Path(task.snapshot), cfg.history)
                        task.state, task.updated = "UPLOADING", now()
                        s.commit()
                        try:
                            await self.client.replace(cfg.event_id, photo.photo_id, Path(task.snapshot), task.marker, source_kind="original")
                        except ApiError as exc:
                            task.state = "UNKNOWN" if exc.uncertain else "PENDING"
                            s.commit()
                            raise
                        except Exception:
                            task.state = "UNKNOWN"
                            s.commit()
                            raise
                        task.state = "CLEANUP"
                        s.commit()
                    rendered = (await asyncio.to_thread(index_files, cfg.final, FINAL_EXTENSIONS)).get(stem_key(photo.work_filename or photo.source_filename), [])
                    overrides = json.loads(photo.final_overrides or "{}")
                    if overrides:
                        siblings = s.scalars(select(Photo).where(Photo.project_id == project.id, Photo.id != photo.id))
                        shared = {str(Path(value)) for sibling in siblings for value in json.loads(sibling.final_overrides or "{}").values()}
                        rendered = list(dict.fromkeys([*rendered, *(
                            cfg.final / value for value in overrides.values()
                            if str(Path(value)) not in shared and ((cfg.final / value).exists() or (cfg.final / value).is_symlink())
                        )]))
                    deliveries = list(s.scalars(select(Delivery).where(Delivery.photo_pk == photo.id)))
                    # Preflight every file before deleting any of them.
                    for row in deliveries:
                        file = Path(row.snapshot)
                        if file.exists() or file.is_symlink():
                            safe_file(file, cfg.history)
                    for file in rendered:
                        safe_file(file, cfg.final)
                    for file in rendered:
                        file.unlink()
                    for row in deliveries:
                        Path(row.snapshot).unlink(missing_ok=True)
                        row.state, row.error, row.updated = "WITHDRAWN", None, now()
                    photo.final_overrides = None
                    photo.delivery_hash = None
                    photo.remote_filename = task.marker
                    photo.added_during_editing = False
                    photo.cancelled = False
                else:
                    # Explicit withdrawal finishes in the unselected pool;
                    # cancelled is reserved for protected in-flight work.
                    photo.cancelled = False
                    photo.added_during_editing = False
                self._remove_selected_raw(cfg, photo)
                photo.selected, photo.error = False, None
                task.state, task.error, task.updated = "SUCCESS", None, now()
                s.commit()
                if task.snapshot:
                    file = Path(task.snapshot)
                    if file.exists():
                        safe_file(file, cfg.history)
                        file.unlink()
            except Exception as exc:
                failed = True
                task.error, task.updated = str(exc), now()
                self.record_error(s, project, f"照片 {photo.photo_id} 撤回待处理: {exc}")
                s.commit()

        return failed

    async def finals(self, s, cfg, project, counts, remote_ids):
        failed = False
        # Only the settling window is transient. Once staged, Delivery
        # supplies the durable pending/uploading/failed status.
        changes = getattr(self, "changed_finals", set())
        previous_changes = {key for key in changes if key[0] == cfg.event_id}
        changes.difference_update(previous_changes)
        version_indexes = {}
        legacy_index = None
        for photo in s.scalars(select(Photo).where(Photo.project_id == project.id)):
            if s.scalar(select(Withdrawal).where(Withdrawal.photo_pk == photo.id, Withdrawal.state != "SUCCESS")):
                continue
            if not (photo.selected or photo.selected_path) or photo.error or photo.photo_id not in remote_ids:
                continue
            try:
                # Resolve every outstanding upload before considering a newer
                # FINAL version. A changed file must not bypass ambiguity.
                uncertain = list(s.scalars(select(Delivery).where(Delivery.photo_pk == photo.id, Delivery.state == "UNKNOWN")))
                blocked = False
                for previous in uncertain:
                    if photo.remote_filename == previous.marker:
                        self.success(s, cfg, photo, previous, complete_task=True)
                    else:
                        blocked = True
                if blocked:
                    self.record_error(s, project, f"照片 {photo.photo_id}: 旧版本上传结果未知，先核对 Picflow 后再重试")
                    failed = True
                    continue
                # Preserve an edit already in progress when the customer
                # withdraws before the first delivery. After delivery, a
                # withdrawal blocks new revisions until the photo is selected
                # again, while keeping the delivered image and its history.
                if photo.cancelled and photo.delivery_hash:
                    continue
                key = stem_key(photo.work_filename or photo.source_filename)
                current_version = self.current_version(s, photo)
                version = current_version + 1
                candidates = []

                async def candidates_for(target_version):
                    folder = self.output_folder(cfg, target_version)
                    if target_version not in version_indexes:
                        version_indexes[target_version] = (
                            await asyncio.to_thread(index_files, folder, FINAL_EXTENSIONS)
                            if folder.is_dir() else {}
                        )
                    found = list(version_indexes[target_version].get(key, []))
                    override = json.loads(photo.final_overrides or "{}").get(str(target_version))
                    if override:
                        return [safe_file(cfg.final / override, cfg.final)]
                    return found

                # A version folder is a live output slot. If its contents were
                # manually corrected after delivery (most commonly V1), upload
                # that change into the same slot; only an unchanged current
                # version advances the scan to V2/V3. This keeps the customer
                # facing version number aligned with the photographer's folder.
                if current_version > 0:
                    current_candidates = await candidates_for(current_version)
                    if current_candidates:
                        if len(current_candidates) != 1:
                            raise ValueError("FINAL 或 Proof 同 stem 冲突")
                        current_source = current_candidates[0]
                        safe_file(current_source, cfg.final)
                        identity = (cfg.event_id, photo.photo_id)
                        seen = getattr(self.stability, "seen", {})
                        before = seen.get(str(current_source))
                        if not self.stability.ready(current_source):
                            if before and (identity in previous_changes or before != seen.get(str(current_source))):
                                changes.add(identity)
                            continue
                        current_digest = await asyncio.to_thread(sha256, current_source)
                        if current_digest != photo.delivery_hash:
                            changes.add(identity)
                            version, candidates = current_version, current_candidates

                if not candidates:
                    version = current_version + 1
                    candidates = await candidates_for(version)
                    # Keep compatibility with projects that exported their first
                    # delivery directly into the delivery folder before version folders were
                    # introduced. A V1 export always wins when it exists alone.
                    if version == 1 and not candidates:
                        if legacy_index is None:
                            legacy_index = await asyncio.to_thread(index_files, cfg.final, FINAL_EXTENSIONS)
                        candidates = [p for p in legacy_index.get(key, []) if p.parent == cfg.final]
                if not candidates:
                    continue
                if len(candidates) != 1 or (photo.source_kind != "UPLOAD" and not photo.raw_override and counts[stem_key(photo.source_filename)] != 1):
                    raise ValueError("FINAL 或 Proof 同 stem 冲突")
                source = candidates[0]
                safe_file(source, cfg.final)
                if not self.stability.ready(source):
                    continue
                if source.stat().st_size > self.config.max_bytes:
                    raise ValueError("FINAL 超过 100MB/配置上传限制")
                digest = await asyncio.to_thread(sha256, source)
                if digest == photo.delivery_hash:
                    # The selected V folder still contains the exact latest
                    # delivered bytes. The new request is therefore already
                    # satisfied; clear the temporary "additional pick" state.
                    photo.added_during_editing = False
                    s.commit()
                    continue
                # Preserve a verified immutable snapshot BEFORE any remote
                # upload; editor may continue exporting to the same filename.
                directory = cfg.history / str(photo.photo_id)
                if directory.is_symlink():
                    raise ValueError("历史目录不能为符号链接")
                directory.mkdir(parents=True, exist_ok=True)
                staged = directory / ("pending-" + uuid.uuid4().hex + source.suffix.lower())
                digest = await asyncio.to_thread(snapshot, source, staged, self.config.max_bytes)
                changes.discard((cfg.event_id, photo.photo_id))
                if digest == photo.delivery_hash:
                    staged.unlink()
                    continue
                delivery = s.scalar(select(Delivery).where(
                    Delivery.photo_pk == photo.id,
                    (Delivery.sha256 == digest) | (Delivery.replay_digest == digest),
                ).order_by(Delivery.id.desc()))
                replay = delivery is not None and delivery.state == "SUCCESS"
                if replay and version != current_version:
                    # A stale export in a later folder must not undo a correction.
                    staged.unlink()
                    continue
                if delivery is None or replay:
                    operation = secrets.token_hex(32) if replay else digest
                    marker = delivery_marker(photo.work_filename or photo.source_filename, operation, source.suffix.lower())
                    delivery = Delivery(photo_pk=photo.id, sha256=operation, replay_digest=digest if replay else None,
                                        version=version, marker=marker, snapshot=str(staged))
                    s.add(delivery)
                else:
                    if Path(delivery.snapshot).is_file():
                        staged.unlink()
                    else:
                        delivery.snapshot = str(staged)
                    delivery.version = version
                s.commit()
                if photo.remote_filename == delivery.marker:
                    self.success(s, cfg, photo, delivery, complete_task=True)
                    continue
                if delivery.state == "UNKNOWN":
                    # Exactly-once cannot be guaranteed without upstream
                    # idempotency keys. Never retry an ambiguous upload until
                    # a human has checked the remote and requested retry.
                    self.record_error(s, project, f"照片 {photo.photo_id}: 上传结果未知，先核对 Picflow 后再重试")
                    failed = True
                    continue
                if delivery.state == "FAILED":
                    failed = True
                    continue
                delivery.state, delivery.updated = "UPLOADING", now()
                delivery.attempts += 1
                s.commit()  # durable upload intent
                try:
                    safe_file(Path(delivery.snapshot), cfg.history)
                    if await asyncio.to_thread(sha256, Path(delivery.snapshot)) != digest:
                        raise ValueError("历史快照校验失败")
                    await self.client.replace(cfg.event_id, photo.photo_id, Path(delivery.snapshot), delivery.marker)
                except ApiError as exc:
                    delivery.error, delivery.updated = str(exc), now()
                    delivery.state = "UNKNOWN" if exc.uncertain else ("PENDING" if exc.status == 429 else "FAILED")
                    self.record_error(s, project, f"照片 {photo.photo_id}: {exc}")
                    failed = True
                    s.commit()
                except Exception as exc:
                    delivery.state, delivery.error, delivery.updated = "UNKNOWN", type(exc).__name__, now()
                    self.record_error(s, project, f"照片 {photo.photo_id}: 上传结果未知")
                    failed = True
                    s.commit()
                else:
                    self.success(s, cfg, photo, delivery, complete_task=True)
            except (OSError, ValueError) as exc:
                failed = True
                photo.error = str(exc)
                self.record_error(s, project, f"照片 {photo.photo_id}: {exc}")
                s.commit()
        return failed

    def prune_successful_snapshots(self, s, cfg, photo):
        rows = list(s.scalars(
            select(Delivery).where(Delivery.photo_pk == photo.id, Delivery.state == "SUCCESS")
            .order_by(Delivery.updated.desc(), Delivery.id.desc())
        ))
        retained = {row.snapshot for row in rows[:self.config.history_keep]}
        protected = {
            row.snapshot for row in s.scalars(
                select(Delivery).where(Delivery.photo_pk == photo.id, Delivery.state != "SUCCESS")
            ) if row.snapshot
        }
        protected.update(
            task.snapshot for task in s.scalars(
                select(Withdrawal).where(Withdrawal.photo_pk == photo.id, Withdrawal.state != "SUCCESS")
            ) if task.snapshot
        )
        if photo.upload_snapshot_path:
            protected.add(photo.upload_snapshot_path)

        for old in rows[self.config.history_keep:]:
            if old.snapshot in retained or old.snapshot in protected:
                continue
            snapshot_path = Path(old.snapshot)
            if snapshot_path.name.startswith("source-original"):
                continue
            if not (snapshot_path.exists() or snapshot_path.is_symlink()):
                continue
            try:
                safe_file(snapshot_path, cfg.history)
                snapshot_path.unlink()
            except (OSError, ValueError) as exc:
                logger.warning("event %s photo %s: could not prune successful snapshot %s: %s",
                               cfg.event_id, photo.photo_id, snapshot_path, exc)

    def success(self, s, cfg, photo, delivery, complete_task=False):
        photo.delivery_hash, photo.remote_filename = (delivery.replay_digest or delivery.sha256), delivery.marker
        if complete_task:
            photo.added_during_editing = False
        delivery.state, delivery.error, delivery.updated = "SUCCESS", None, now()
        s.commit()
        self.prune_successful_snapshots(s, cfg, photo)

    def retry(self, event_id):
        self.require_writable()
        deliveries_requeued = 0
        withdrawals_requeued = 0
        with self.sessions() as s:
            photo_ids = select(Photo.id).join(Project).where(Project.event_id == event_id)
            for delivery in s.scalars(select(Delivery).where(Delivery.photo_pk.in_(photo_ids), Delivery.state.in_(["FAILED", "UNKNOWN"]))):
                delivery.state, delivery.error = "PENDING", None
                deliveries_requeued += 1
            for task in s.scalars(select(Withdrawal).where(Withdrawal.photo_pk.in_(photo_ids), Withdrawal.state != "SUCCESS")):
                if task.state in {"UNKNOWN", "UPLOADING", "FAILED"}:
                    task.state = "PENDING"
                    withdrawals_requeued += 1
                task.error = None
            s.commit()
        self.wake.set()
        return {
            "deliveries_requeued": deliveries_requeued,
            "withdrawals_requeued": withdrawals_requeued,
            "total_requeued": deliveries_requeued + withdrawals_requeued,
            "message": "没有可重试的失败任务" if deliveries_requeued + withdrawals_requeued == 0 else None,
        }

    async def loop(self):
        while True:
            self.wake.clear()
            await self.sync()
            try:
                await asyncio.wait_for(self.wake.wait(), self.config.poll_seconds)
            except TimeoutError:
                pass
