"""Persistence models.

M5 slice of MDD §7. Only `Piece` is built. The rest of the §7 model is
deferred:

    User      { id, email, passwordHash, createdAt }          -> M6
    Session   { id, userId, pieceId, tempoPct, ... stats }    -> M6
    MissEvent { sessionId, noteIndex, count }                 -> M6

`ownerId` is present now (nullable) so uploads can be tied to a user in M6
without a migration; in M5 everything is anonymous (ownerId is None).
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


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
