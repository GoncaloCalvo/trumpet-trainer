"""Persistence models.

MDD §7, fully realised by M6b (OmrJob added in M7):
    User      -> M6a (accounts)
    Piece     -> M5  (library + uploads); owner_id tied to a user in M6a
    Session   -> M6b (one finished practice run's derived stats)
    MissEvent -> M6b (per-note miss tally for "most-missed")
    OmrJob    -> M7  (one PDF/image scan; result confirmed into a Piece)

`Piece.owner_id` (nullable): null = bundled or anonymous upload; a user id once
that user is signed in (set at upload time, see main.py).

NFR-2: only *derived* stats are persisted here — never raw audio.
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String
from sqlalchemy.orm import Mapped, mapped_column, relationship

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


class Session(Base):
    """One finished practice run's derived stats (F-23).

    Stores the headline accuracy (per-note partial-credit blend computed on the
    client) alongside the raw counts it was derived from, so the metric can be
    recomputed or re-blended later without losing data.
    """

    __tablename__ = "sessions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id"), nullable=False, index=True
    )
    # Soft reference: pieces can be deleted later, but the session stays. Not a
    # FK so a removed piece doesn't cascade away its history.
    piece_id: Mapped[int] = mapped_column(Integer, nullable=False)
    started_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)

    # Practice settings in effect (context for the numbers).
    tempo_bpm: Mapped[int] = mapped_column(Integer, nullable=False)
    gating_mode: Mapped[str] = mapped_column(String, nullable=False)  # hold | rewind
    tolerance_cents: Mapped[int] = mapped_column(Integer, nullable=False)
    bb_transpose: Mapped[bool] = mapped_column(Boolean, nullable=False)

    # Derived stats + the raw counts behind accuracy_pct (recomputable).
    accuracy_pct: Mapped[float] = mapped_column(Float, nullable=False)
    longest_streak: Mapped[int] = mapped_column(Integer, nullable=False)
    duration_sec: Mapped[int] = mapped_column(Integer, nullable=False)
    clean_notes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_notes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total_misses: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    miss_events: Mapped[list[MissEvent]] = relationship(
        back_populates="session", cascade="all, delete-orphan"
    )


class MissEvent(Base):
    """Per-note miss tally within a session, for the "most-missed" view."""

    __tablename__ = "miss_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    session_id: Mapped[int] = mapped_column(
        ForeignKey("sessions.id"), nullable=False, index=True
    )
    note_index: Mapped[int] = mapped_column(Integer, nullable=False)
    count: Mapped[int] = mapped_column(Integer, nullable=False)

    session: Mapped[Session] = relationship(back_populates="miss_events")


class OmrJob(Base):
    """One PDF/image OMR scan (M7, F-3 / MDD §6.5).

    OMR is async (Audiveris is a slow Java subprocess): the upload creates a
    job, a background task runs the engine, and the client polls `status`.
    Output is held HERE, not in the library, until the user confirms it —
    OMR results are unverified (§6.5). On success `musicxml_ref`/`title` are
    set; confirming promotes the blob into a `Piece(source="omr")` and drops
    this row, discarding deletes both row and blob.

    NFR-2: only score *images* pass through OMR — never audio.
    """

    __tablename__ = "omr_jobs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id"), nullable=False, index=True
    )
    # queued | running | done | error
    status: Mapped[str] = mapped_column(String, nullable=False, default="queued")
    source_filename: Mapped[str] = mapped_column(String, nullable=False)
    # Set when status == error.
    error_message: Mapped[str | None] = mapped_column(String, nullable=True)
    # Set when status == done (the validated+normalized MusicXML blob ref).
    musicxml_ref: Mapped[str | None] = mapped_column(String, nullable=True)
    title: Mapped[str | None] = mapped_column(String, nullable=True)
    measure_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow)
