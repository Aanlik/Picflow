from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint, create_engine, event, inspect, text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker


def now():
    return datetime.now(timezone.utc).replace(tzinfo=None)


class Base(DeclarativeBase):
    pass


class Project(Base):
    __tablename__ = "projects"
    id: Mapped[int] = mapped_column(primary_key=True)
    event_id: Mapped[int] = mapped_column(unique=True)
    name: Mapped[str] = mapped_column(String(255))
    stage: Mapped[str] = mapped_column(String(16), default="SELECTING")
    previous_stage: Mapped[str | None] = mapped_column(String(16), nullable=True)
    # Records whether the project entered editing, even if its visible stage
    # later moves back to selection. Cancellation removes only Bridge's
    # materialized work copy; the read-only camera RAW remains untouched.
    has_entered_editing: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    connected: Mapped[bool] = mapped_column(Boolean, default=False)
    last_sync: Mapped[datetime | None] = mapped_column(DateTime)


class Photo(Base):
    __tablename__ = "photos"
    __table_args__ = (UniqueConstraint("project_id", "photo_id"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id"))
    photo_id: Mapped[int] = mapped_column(Integer)
    source_filename: Mapped[str] = mapped_column(String(512))
    raw_override: Mapped[str | None] = mapped_column(Text)
    mapped_source: Mapped[str | None] = mapped_column(String(512))
    final_overrides: Mapped[str | None] = mapped_column(Text)
    external_missing: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    remote_present: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    upload_source_key: Mapped[str | None] = mapped_column(Text)
    upload_snapshot_path: Mapped[str | None] = mapped_column(Text)
    upload_snapshot_hash: Mapped[str | None] = mapped_column(String(64))
    work_filename: Mapped[str | None] = mapped_column(String(512))
    source_kind: Mapped[str | None] = mapped_column(String(16))
    selected: Mapped[bool] = mapped_column(Boolean, default=False)
    added_during_editing: Mapped[bool] = mapped_column(Boolean, default=False)
    cancelled: Mapped[bool] = mapped_column(Boolean, default=False)
    raw_path: Mapped[str | None] = mapped_column(Text)
    selected_path: Mapped[str | None] = mapped_column(Text)
    raw_hash: Mapped[str | None] = mapped_column(String(64))
    materialized_hash: Mapped[str | None] = mapped_column(String(64))
    delivery_hash: Mapped[str | None] = mapped_column(String(64))
    remote_filename: Mapped[str | None] = mapped_column(String(512))
    error: Mapped[str | None] = mapped_column(Text)


class Delivery(Base):
    __tablename__ = "deliveries"
    __table_args__ = (UniqueConstraint("photo_pk", "sha256"),)
    id: Mapped[int] = mapped_column(primary_key=True)
    photo_pk: Mapped[int] = mapped_column(ForeignKey("photos.id"))
    sha256: Mapped[str] = mapped_column(String(64))
    # Legacy unique key is the content hash on first delivery and a fresh
    # operation ID on replay. Keep the real hash for snapshot verification.
    replay_digest: Mapped[str | None] = mapped_column(String(64))
    # A photo may be re-exported in place (for example, a corrected V1).
    # Keep that replacement in the same version slot while retaining its
    # separate delivery record and immutable snapshot.
    version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    marker: Mapped[str] = mapped_column(String(512))
    snapshot: Mapped[str] = mapped_column(Text)
    state: Mapped[str] = mapped_column(String(16), default="PENDING")
    attempts: Mapped[int] = mapped_column(default=0)
    updated: Mapped[datetime] = mapped_column(DateTime, default=now)
    error: Mapped[str | None] = mapped_column(Text)


class Withdrawal(Base):
    __tablename__ = "withdrawals"
    id: Mapped[int] = mapped_column(primary_key=True)
    photo_pk: Mapped[int] = mapped_column(ForeignKey("photos.id"), unique=True)
    operation_id: Mapped[str | None] = mapped_column(String(36))
    delete_delivered: Mapped[bool] = mapped_column(Boolean)
    state: Mapped[str] = mapped_column(String(16), default="PENDING")
    marker: Mapped[str | None] = mapped_column(String(512))
    snapshot: Mapped[str | None] = mapped_column(Text)
    error: Mapped[str | None] = mapped_column(Text)
    updated: Mapped[datetime] = mapped_column(DateTime, default=now)


class SyncRun(Base):
    __tablename__ = "sync_runs"
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id"))
    started: Mapped[datetime] = mapped_column(DateTime, default=now)
    finished: Mapped[datetime | None] = mapped_column(DateTime)
    success: Mapped[bool] = mapped_column(default=False)


class Error(Base):
    __tablename__ = "errors"
    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id"))
    message: Mapped[str] = mapped_column(Text)
    created: Mapped[datetime] = mapped_column(DateTime, default=now)
    resolved: Mapped[bool] = mapped_column(default=False)


def database(url):
    engine = create_engine(url, **({"connect_args": {"check_same_thread": False, "timeout": 30}} if url.startswith("sqlite") else {}))
    if url.startswith("sqlite"):
        @event.listens_for(engine, "connect")
        def pragmas(conn, _):
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA busy_timeout=30000")
    Base.metadata.create_all(engine)
    if "operation_id" not in {c["name"] for c in inspect(engine).get_columns("withdrawals")}:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE withdrawals ADD COLUMN operation_id VARCHAR(36)"))
    if "has_entered_editing" not in {c["name"] for c in inspect(engine).get_columns("projects")}:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE projects ADD COLUMN has_entered_editing BOOLEAN NOT NULL DEFAULT FALSE"))
            conn.execute(text("UPDATE projects SET has_entered_editing = TRUE WHERE stage IN ('EDITING', 'DELIVERED', 'ARCHIVED')"))
    if "previous_stage" not in {c["name"] for c in inspect(engine).get_columns("projects")}:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE projects ADD COLUMN previous_stage VARCHAR(16)"))
    delivery_columns = {c["name"] for c in inspect(engine).get_columns("deliveries")}
    if "replay_digest" not in delivery_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE deliveries ADD COLUMN replay_digest VARCHAR(64)"))
    if "version" not in delivery_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE deliveries ADD COLUMN version INTEGER NOT NULL DEFAULT 0"))
            rows = conn.execute(text(
                "SELECT id, photo_pk, state FROM deliveries ORDER BY photo_pk, id"
            )).all()
            next_version = {}
            for row in rows:
                version = next_version.get(row.photo_pk, 0) + 1
                if row.state == "SUCCESS":
                    next_version[row.photo_pk] = version
                conn.execute(text("UPDATE deliveries SET version = :version WHERE id = :id"), {
                    "version": version,
                    "id": row.id,
                })
    with engine.begin() as conn:
        conn.execute(text("""
            UPDATE projects
            SET previous_stage = CASE
                WHEN EXISTS (
                    SELECT 1 FROM photos
                    JOIN deliveries ON deliveries.photo_pk = photos.id
                    WHERE photos.project_id = projects.id AND deliveries.state = 'SUCCESS'
                ) THEN 'DELIVERED'
                WHEN has_entered_editing THEN 'EDITING'
                ELSE 'SELECTING'
            END
            WHERE stage = 'ARCHIVED' AND previous_stage IS NULL
        """))
    photo_columns = {c["name"] for c in inspect(engine).get_columns("photos")}
    if "remote_present" not in photo_columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE photos ADD COLUMN remote_present BOOLEAN NOT NULL DEFAULT TRUE"))
        photo_columns.add("remote_present")
    for name, declaration in (
        ("external_missing", "BOOLEAN NOT NULL DEFAULT FALSE"),
        ("upload_source_key", "TEXT"),
        ("upload_snapshot_path", "TEXT"),
        ("upload_snapshot_hash", "VARCHAR(64)"),
        ("work_filename", "VARCHAR(512)"),
        ("source_kind", "VARCHAR(16)"),
        ("raw_override", "TEXT"),
        ("mapped_source", "VARCHAR(512)"),
        ("final_overrides", "TEXT"),
    ):
        if name not in photo_columns:
            with engine.begin() as conn:
                conn.execute(text(f"ALTER TABLE photos ADD COLUMN {name} {declaration}"))
    if "added_during_editing" not in {c["name"] for c in inspect(engine).get_columns("photos")}:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE photos ADD COLUMN added_during_editing BOOLEAN NOT NULL DEFAULT FALSE"))
    return engine, sessionmaker(engine, expire_on_commit=False)
