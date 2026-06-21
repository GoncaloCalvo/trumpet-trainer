"""music21-backed validation + normalization for uploaded scores.

This is the reason the backend is Python (MDD §5.2): music21 parses and
validates MusicXML far more thoroughly than the thin Node equivalents. On
upload we:

  1. Parse with music21 — anything it can't read is rejected (422), so the
     renderer never receives a file that would later crash it (NFR-4).
  2. Normalize to uncompressed MusicXML text. Uploads may be `.mxl` (zipped);
     we always STORE and SERVE plain `.musicxml` so the frontend can fetch it
     as text and hand it straight to OSMD's `renderer.load(xml)`.
  3. Extract a title + measure count for the library listing.

Note: parsing is monophonic-agnostic here. The client builds its own note
model from the rendered score; the backend's job is "is this loadable, and
what do we call it", not melody extraction (that lands if/when stats need it).
"""
from __future__ import annotations

import tempfile
from dataclasses import dataclass
from pathlib import Path

from music21 import converter, stream


@dataclass
class ParsedScore:
    title: str
    measure_count: int
    normalized_xml: str


class InvalidMusicXML(Exception):
    """Upload could not be parsed as MusicXML."""


# Suffixes we accept (F-2). .mxl is the compressed container.
ALLOWED_SUFFIXES = {".musicxml", ".xml", ".mxl"}


def parse_and_normalize(data: bytes, filename: str) -> ParsedScore:
    """Validate + normalize an uploaded score. Raises InvalidMusicXML on junk."""
    suffix = Path(filename).suffix.lower()
    if suffix not in ALLOWED_SUFFIXES:
        raise InvalidMusicXML(
            f"Unsupported file type '{suffix}'. Allowed: {', '.join(sorted(ALLOWED_SUFFIXES))}."
        )

    # music21 parses from a path; write to a temp file preserving the suffix so
    # it picks the right reader (zip for .mxl, xml otherwise).
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(data)
        tmp_path = Path(tmp.name)

    try:
        try:
            parsed = converter.parse(tmp_path)
        except Exception as exc:  # music21 raises a variety of types
            raise InvalidMusicXML(f"Could not parse MusicXML: {exc}") from exc

        title = _extract_title(parsed) or Path(filename).stem
        measure_count = _count_measures(parsed)
        normalized_xml = _to_musicxml_text(parsed)
        return ParsedScore(title=title, measure_count=measure_count, normalized_xml=normalized_xml)
    finally:
        tmp_path.unlink(missing_ok=True)


def _extract_title(score: stream.Score) -> str | None:
    md = getattr(score, "metadata", None)
    if md is None:
        return None
    # movementName tends to be set when title isn't; try both.
    return (md.title or md.movementName or "").strip() or None


def _count_measures(score: stream.Score) -> int:
    part = score.parts.first() if hasattr(score, "parts") else None
    if part is None:
        return 0
    return len(part.getElementsByClass(stream.Measure))


def _to_musicxml_text(score: stream.Score) -> str:
    out_path = Path(score.write("musicxml"))
    try:
        return out_path.read_text(encoding="utf-8")
    finally:
        out_path.unlink(missing_ok=True)
