"""Persistence models.

MDD §7. M6a adds `User` and ties uploads to it via `Piece.owner_id`. The
stats half of §7 is still deferred to M6b:

    Session   { id, userId, pieceId, tempoPct, ... stats }    -> M6b
    MissEvent { sessionId, noteIndex, count }                 -> M6b

`Piece.owner_id` (nullable) predates M6: null = bundled or anonymous upload;
a user id once that user is signed in (set at upload time, see main.py).
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # Unique login identity. NFR-3: account data is intentionally minimal —
    # email + auth, nothing more.
    email: Mapped[str] = mapped_column(String, nullable=False, unique=True, index=True)
    # bcrypt hash (never the plaintext); see app/auth.py.
    password_hash: Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)


class Piece(Base):
    __tablename__ = "pieces"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # null = bundled/library; a user id once accounts land (M6).
    owner_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    title: Mapped[str] = mapped_column(String, nullable=False)
    # bundled | upload | omr  (omr is M7)
    source: Mapped[str] = mapped_column(String, nullable=False)
    # filename of the stored MusicXML under storage/pieces/
    musicxml_ref: Mapped[str] = mapped_column(String, nullable=False)
    measure_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)
