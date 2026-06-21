"""OMR engine seam (M7): PDF/image -> MusicXML via Audiveris.

Audiveris (MDD §5.2) is the chosen OMR engine. It's a Java application invoked
as a subprocess — not pip-installable, so it isn't a Python dependency and
isn't checked into the repo. This module is the ONLY Audiveris-specific seam:

  - the command is configurable via `TT_AUDIVERIS_CMD` (falling back to
    `audiveris` on PATH), so nothing is hardcoded; and
  - `recognize()` takes an injectable `runner` so the whole job pipeline can be
    exercised with a fake engine when Audiveris isn't installed.

The engine output is fed through the SAME music21 validation/normalization that
plain uploads use (`musicxml.parse_and_normalize`), so an OMR result can never
hand the renderer a file that would crash it (NFR-4).

NFR-2: only score *images* ever pass through here — never audio.
"""
from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Callable

from .musicxml import InvalidMusicXML, ParsedScore, parse_and_normalize

# Audiveris is slow to start (JVM + OCR model load) and per-page recognition
# adds up; give a generous ceiling rather than hanging a worker thread forever.
OMR_TIMEOUT_SEC = 300

# Inputs Audiveris can read (F-3). PDF is the common case; images for photos
# of a page.
ALLOWED_OMR_SUFFIXES = {".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"}


class OmrError(Exception):
    """OMR failed: bad input, engine error, or no score recognized."""


class OmrEngineUnavailable(OmrError):
    """Audiveris isn't configured/installed — distinct so the API can hint."""


# A runner takes (input_path, out_dir) and returns the produced score file.
Runner = Callable[[Path, Path], Path]


def audiveris_command() -> list[str]:
    """Resolve the Audiveris launcher into an argv list.

    `TT_AUDIVERIS_CMD` may be a bare path to the launcher (e.g. a Windows
    `Audiveris.bat`, which can contain spaces) or a full command line. A path
    to an existing file is used verbatim; otherwise it's tokenized.
    """
    raw = os.environ.get("TT_AUDIVERIS_CMD")
    if not raw:
        return ["audiveris"]
    if Path(raw).is_file():
        return [raw]
    return shlex.split(raw, posix=False)


def _find_export(out_dir: Path) -> Path | None:
    """Locate the score Audiveris exported (it may nest under a book folder)."""
    for pattern in ("*.mxl", "*.musicxml", "*.xml"):
        matches = sorted(out_dir.rglob(pattern))
        if matches:
            return matches[0]
    return None


def run_audiveris(input_path: Path, out_dir: Path) -> Path:
    """Run Audiveris in batch, exporting MusicXML into `out_dir`.

    Returns the path to the produced score file. Raises OmrEngineUnavailable if
    the engine can't be launched, OmrError otherwise.
    """
    cmd = audiveris_command()
    exe = cmd[0]
    if not Path(exe).is_file() and shutil.which(exe) is None:
        raise OmrEngineUnavailable(
            f"OMR engine not found ('{exe}'). Install Audiveris and set "
            "TT_AUDIVERIS_CMD to its launcher path (or put it on PATH)."
        )

    argv = [*cmd, "-batch", "-export", "-output", str(out_dir), str(input_path)]
    try:
        proc = subprocess.run(
            argv, capture_output=True, text=True, timeout=OMR_TIMEOUT_SEC
        )
    except subprocess.TimeoutExpired as exc:
        raise OmrError(
            "OMR timed out — the page may be too large or complex."
        ) from exc
    except OSError as exc:  # launcher vanished mid-flight, permissions, etc.
        raise OmrEngineUnavailable(f"Could not launch OMR engine: {exc}") from exc

    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip()[-500:]
        raise OmrError(f"OMR engine failed (exit {proc.returncode}). {tail}")

    produced = _find_export(out_dir)
    if produced is None:
        raise OmrError(
            "OMR produced no score — the image may be blank or unreadable."
        )
    return produced


def recognize(
    data: bytes, filename: str, runner: Runner = run_audiveris
) -> ParsedScore:
    """PDF/image bytes -> validated, normalized MusicXML (ParsedScore).

    `runner` is injectable so tests can substitute a fake engine. The default
    shells out to Audiveris.
    """
    suffix = Path(filename).suffix.lower()
    if suffix not in ALLOWED_OMR_SUFFIXES:
        raise OmrError(
            f"Unsupported file type '{suffix}'. Allowed: "
            f"{', '.join(sorted(ALLOWED_OMR_SUFFIXES))}."
        )

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        in_path = tmp / f"input{suffix}"
        in_path.write_bytes(data)
        out_dir = tmp / "out"
        out_dir.mkdir()

        produced = runner(in_path, out_dir)
        score_bytes = produced.read_bytes()
        # Same gate as plain uploads (NFR-4): music21 must be able to read it.
        try:
            return parse_and_normalize(score_bytes, produced.name)
        except InvalidMusicXML as exc:
            raise OmrError(f"OMR output was not valid MusicXML: {exc}") from exc
