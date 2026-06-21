"""Seed the bundled library on first startup.

So the API is never empty: import the existing public-domain sample
(`public/scores/c-major-scale.musicxml`) as a bundled Piece if no bundled
pieces exist yet. Idempotent — safe to run on every boot.
"""
from __future__ import annotations

from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from .models import Piece
from .musicxml import parse_and_normalize
from .storage import save_musicxml

# repo_root/public/scores/c-major-scale.musicxml
BUNDLED_SOURCE = (
    Path(__file__).resolve().parent.parent.parent
    / "public"
    / "scores"
    / "c-major-scale.musicxml"
)


def seed_bundled_library(db: Session) -> None:
    already = db.scalar(select(Piece).where(Piece.source == "bundled").limit(1))
    if already is not None:
        return
    if not BUNDLED_SOURCE.is_file():
        # Don't crash startup if the sample is missing — just skip seeding.
        return

    data = BUNDLED_SOURCE.read_bytes()
    parsed = parse_and_normalize(data, BUNDLED_SOURCE.name)
    ref = save_musicxml(parsed.normalized_xml)
    db.add(
        Piece(
            owner_id=None,
            title=parsed.title,
            source="bundled",
            musicxml_ref=ref,
            measure_count=parsed.measure_count,
        )
    )
    db.commit()
