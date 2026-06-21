"""Disk storage for MusicXML blobs.

The DB row holds a `musicxml_ref` filename; the bytes live here under
storage/pieces/. Kept dead simple (local disk) — cloud object storage is a
later concern, not an M5 one.
"""
from __future__ import annotations

import uuid
from pathlib import Path

from .db import STORAGE_DIR

PIECES_DIR = STORAGE_DIR / "pieces"
PIECES_DIR.mkdir(parents=True, exist_ok=True)


def save_musicxml(xml: str) -> str:
    """Persist normalized MusicXML, return the generated ref filename."""
    ref = f"{uuid.uuid4().hex}.musicxml"
    (PIECES_DIR / ref).write_text(xml, encoding="utf-8")
    return ref


def read_musicxml(ref: str) -> str | None:
    """Read stored MusicXML by ref, or None if the file is missing."""
    path = PIECES_DIR / ref
    if not path.is_file():
        return None
    return path.read_text(encoding="utf-8")
