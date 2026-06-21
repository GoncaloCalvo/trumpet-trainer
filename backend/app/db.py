"""SQLite engine + session wiring.

M5 keeps persistence deliberately small: one SQLite file on disk, one Piece
table (see models.py). The relational shape from MDD §7 (User / Session /
MissEvent) is intentionally NOT built here — that's M6 (accounts & stats).
"""
from __future__ import annotations

from pathlib import Path

from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, sessionmaker

# storage/ holds both the DB and the MusicXML blobs; gitignored.
STORAGE_DIR = Path(__file__).resolve().parent.parent / "storage"
STORAGE_DIR.mkdir(parents=True, exist_ok=True)

DB_PATH = STORAGE_DIR / "trumpet.db"

engine = create_engine(
    f"sqlite:///{DB_PATH}",
    # SQLite + a threaded ASGI server: allow cross-thread use of connections.
    connect_args={"check_same_thread": False},
)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)


class Base(DeclarativeBase):
    pass


def get_db():
    """FastAPI dependency: a request-scoped session, always closed."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
