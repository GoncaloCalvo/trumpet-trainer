"""Trumpet Trainer backend — M6a.

A small REST API (MDD §5.1): serve the bundled library, serve a piece's
MusicXML to the practice loop, accept user uploads, and (M6a) handle accounts.
Accounts are optional — logged-out practice still works; signing in adds upload
ownership (and, in M6b, saved stats). Stats persistence + OMR are still later
(M6b/M7). Critically, per NFR-2 the backend never sees raw audio — only
MusicXML and (later) derived stats.

Run: uvicorn app.main:app --reload --port 8000   (from the backend/ dir)
"""
from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

from fastapi import (
    BackgroundTasks,
    Depends,
    FastAPI,
    File,
    HTTPException,
    Response,
    UploadFile,
)
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from .auth import (
    create_access_token,
    get_current_user,
    get_current_user_optional,
    hash_password,
    verify_password,
)
from .db import Base, SessionLocal, engine, get_db
# `Session` (the ORM session type) is already bound above; alias the practice-
# session model to avoid the name clash.
from .models import MissEvent, OmrJob, Piece, User
from .models import Session as PracticeSession
from .musicxml import InvalidMusicXML, parse_and_normalize
from .omr import ALLOWED_OMR_SUFFIXES, OmrError, recognize
from .seed import seed_bundled_library
from .storage import delete_musicxml, read_musicxml, save_musicxml


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Create tables + seed the bundled library before serving requests.
    Base.metadata.create_all(bind=engine)
    db = SessionLocal()
    try:
        seed_bundled_library(db)
    finally:
        db.close()
    yield


app = FastAPI(title="Trumpet Trainer API", version="0.6.0", lifespan=lifespan)

# No CORS middleware: the Vite dev server proxies /api -> this app, so the
# browser sees one origin. If the frontend is ever served from a different
# origin in production, add CORSMiddleware here.


class PieceOut(BaseModel):
    id: int
    title: str
    source: str
    measureCount: int


def _to_out(piece: Piece) -> PieceOut:
    return PieceOut(
        id=piece.id,
        title=piece.title,
        source=piece.source,
        measureCount=piece.measure_count,
    )


def _can_access(piece: Piece, user: User | None) -> bool:
    """Visibility rule, shared by listing and serving (keep them in sync).

    Bundled is public. An upload owned by a user is visible only to that user;
    an anonymous upload (owner_id is None) is visible only to the anonymous
    (logged-out) view. Unauthorised access 404s rather than 403 so we don't
    confirm that someone else's piece exists.
    """
    if piece.source == "bundled":
        return True
    if piece.owner_id is None:
        return user is None
    return user is not None and piece.owner_id == user.id


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


# --- Accounts (M6a) --------------------------------------------------------
class AuthIn(BaseModel):
    email: str
    password: str


class AuthOut(BaseModel):
    token: str
    email: str


class UserOut(BaseModel):
    id: int
    email: str


@app.post("/api/auth/signup", response_model=AuthOut, status_code=201)
def signup(body: AuthIn, db: Session = Depends(get_db)) -> AuthOut:
    email = body.email.strip().lower()
    if "@" not in email or len(email) < 3:
        raise HTTPException(status_code=422, detail="Enter a valid email address")
    if len(body.password) < 8:
        raise HTTPException(
            status_code=422, detail="Password must be at least 8 characters"
        )
    if db.scalar(select(User).where(User.email == email)) is not None:
        raise HTTPException(status_code=409, detail="That email is already registered")
    user = User(email=email, password_hash=hash_password(body.password))
    db.add(user)
    db.commit()
    db.refresh(user)
    return AuthOut(token=create_access_token(user), email=user.email)


@app.post("/api/auth/login", response_model=AuthOut)
def login(body: AuthIn, db: Session = Depends(get_db)) -> AuthOut:
    email = body.email.strip().lower()
    user = db.scalar(select(User).where(User.email == email))
    # One generic message for both "no such email" and "wrong password" so the
    # response body doesn't reveal which emails are registered.
    if user is None or not verify_password(body.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Incorrect email or password")
    return AuthOut(token=create_access_token(user), email=user.email)


@app.get("/api/auth/me", response_model=UserOut)
def me(user: User = Depends(get_current_user)) -> UserOut:
    return UserOut(id=user.id, email=user.email)


@app.get("/api/pieces", response_model=list[PieceOut])
def list_pieces(
    db: Session = Depends(get_db),
    user: User | None = Depends(get_current_user_optional),
) -> list[PieceOut]:
    # Bundled is always listed. Uploads: your own when signed in, the anonymous
    # pool when signed out (mirrors _can_access). owner_id is null for both
    # bundled and anonymous uploads, so the source check disambiguates.
    owner_filter = (
        Piece.owner_id == user.id if user is not None else Piece.owner_id.is_(None)
    )
    stmt = (
        select(Piece)
        .where((Piece.source == "bundled") | owner_filter)
        .order_by(Piece.source, Piece.title)
    )
    pieces = db.scalars(stmt).all()
    return [_to_out(p) for p in pieces]


@app.get("/api/pieces/{piece_id}/musicxml")
def get_piece_musicxml(
    piece_id: int,
    db: Session = Depends(get_db),
    user: User | None = Depends(get_current_user_optional),
) -> Response:
    piece = db.get(Piece, piece_id)
    if piece is None or not _can_access(piece, user):
        raise HTTPException(status_code=404, detail="Piece not found")
    xml = read_musicxml(piece.musicxml_ref)
    if xml is None:
        raise HTTPException(status_code=404, detail="Score file missing")
    # text/xml so the client can fetch().text() and hand it to OSMD directly.
    return Response(content=xml, media_type="application/vnd.recordare.musicxml+xml")


@app.post("/api/pieces", response_model=PieceOut, status_code=201)
async def upload_piece(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    user: User | None = Depends(get_current_user_optional),
) -> PieceOut:
    data = await file.read()
    if not data:
        raise HTTPException(status_code=422, detail="Empty file")
    try:
        parsed = parse_and_normalize(data, file.filename or "upload.musicxml")
    except InvalidMusicXML as exc:
        # NFR-4: reject unparseable input here, before it can reach the renderer.
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    ref = save_musicxml(parsed.normalized_xml)
    piece = Piece(
        # Tied to the uploader when signed in (M6a); anonymous otherwise.
        owner_id=user.id if user is not None else None,
        title=parsed.title,
        source="upload",
        musicxml_ref=ref,
        measure_count=parsed.measure_count,
    )
    db.add(piece)
    db.commit()
    db.refresh(piece)
    return _to_out(piece)


# --- Stats / sessions (M6b) ------------------------------------------------
# Per NFR-2, only these derived numbers reach the backend — never raw audio.
class MissEventIn(BaseModel):
    noteIndex: int
    count: int


class SessionIn(BaseModel):
    pieceId: int
    tempoBpm: int
    gatingMode: str  # hold | rewind (off-mode runs aren't recorded)
    toleranceCents: int
    bbTranspose: bool
    accuracyPct: float
    longestStreak: int
    durationSec: int
    cleanNotes: int
    totalNotes: int
    totalMisses: int
    missEvents: list[MissEventIn] = []


class SessionOut(BaseModel):
    id: int
    pieceId: int
    pieceTitle: str | None
    startedAt: datetime
    tempoBpm: int
    gatingMode: str
    accuracyPct: float
    longestStreak: int
    durationSec: int
    totalNotes: int


def _session_out(row: PracticeSession, piece_title: str | None) -> SessionOut:
    return SessionOut(
        id=row.id,
        pieceId=row.piece_id,
        pieceTitle=piece_title,
        startedAt=row.started_at,
        tempoBpm=row.tempo_bpm,
        gatingMode=row.gating_mode,
        accuracyPct=row.accuracy_pct,
        longestStreak=row.longest_streak,
        durationSec=row.duration_sec,
        totalNotes=row.total_notes,
    )


@app.post("/api/sessions", response_model=SessionOut, status_code=201)
def create_session(
    body: SessionIn,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> SessionOut:
    if body.gatingMode not in ("hold", "rewind"):
        raise HTTPException(status_code=422, detail="gatingMode must be hold or rewind")
    if body.totalNotes <= 0:
        raise HTTPException(
            status_code=422, detail="A session must include at least one cleared note"
        )
    row = PracticeSession(
        user_id=user.id,
        piece_id=body.pieceId,
        tempo_bpm=body.tempoBpm,
        gating_mode=body.gatingMode,
        tolerance_cents=body.toleranceCents,
        bb_transpose=body.bbTranspose,
        accuracy_pct=body.accuracyPct,
        longest_streak=body.longestStreak,
        duration_sec=body.durationSec,
        clean_notes=body.cleanNotes,
        total_notes=body.totalNotes,
        total_misses=body.totalMisses,
        miss_events=[
            MissEvent(note_index=m.noteIndex, count=m.count) for m in body.missEvents
        ],
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    title = db.scalar(select(Piece.title).where(Piece.id == row.piece_id))
    return _session_out(row, title)


@app.get("/api/sessions", response_model=list[SessionOut])
def list_sessions(
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> list[SessionOut]:
    rows = db.scalars(
        select(PracticeSession)
        .where(PracticeSession.user_id == user.id)
        .order_by(PracticeSession.started_at.desc())
        .limit(100)
    ).all()
    # Resolve piece titles in one query (soft ref — a since-deleted piece → None).
    piece_ids = {r.piece_id for r in rows}
    titles: dict[int, str] = {}
    if piece_ids:
        for pid, title in db.execute(
            select(Piece.id, Piece.title).where(Piece.id.in_(piece_ids))
        ).all():
            titles[pid] = title
    return [_session_out(r, titles.get(r.piece_id)) for r in rows]


# --- OMR (M7) --------------------------------------------------------------
# Scan a PDF/image into MusicXML (F-3, MDD §6.5). OMR is slow (Audiveris is a
# Java subprocess), so the upload returns immediately with a queued job the
# client polls. The result is UNVERIFIED — it stays on the job until the user
# previews and confirms it; only then does it become a practice-able Piece.
# Requires auth (locked with the user): resource-intensive + F-24 ties scans to
# the account. Per NFR-2 only score *images* reach this — never audio.
MAX_OMR_BYTES = 20 * 1024 * 1024  # 20 MB — a generous ceiling for a page scan.


class OmrJobOut(BaseModel):
    id: int
    status: str  # queued | running | done | error
    sourceFilename: str
    error: str | None = None
    title: str | None = None
    measureCount: int | None = None


def _omr_out(job: OmrJob) -> OmrJobOut:
    return OmrJobOut(
        id=job.id,
        status=job.status,
        sourceFilename=job.source_filename,
        error=job.error_message,
        title=job.title,
        measureCount=job.measure_count if job.status == "done" else None,
    )


def _process_omr_job(job_id: int, data: bytes, filename: str) -> None:
    """Background worker: run OMR, then store the validated result on the job.

    Runs after the response is sent, on its own DB session (the request's
    session is long closed). Every failure path lands the job in `error` with a
    user-facing message — this must never raise out of the background task.
    """
    db = SessionLocal()
    try:
        job = db.get(OmrJob, job_id)
        if job is None:  # discarded before the worker picked it up
            return
        job.status = "running"
        db.commit()
        try:
            parsed = recognize(data, filename)
        except OmrError as exc:  # includes OmrEngineUnavailable
            job.status = "error"
            job.error_message = str(exc)
            db.commit()
            return
        except Exception as exc:  # defensive: never leave a job stuck "running"
            job.status = "error"
            job.error_message = f"OMR failed unexpectedly: {exc}"
            db.commit()
            return
        job.musicxml_ref = save_musicxml(parsed.normalized_xml)
        job.title = parsed.title
        job.measure_count = parsed.measure_count
        job.status = "done"
        db.commit()
    finally:
        db.close()


def _owned_job(job_id: int, db: Session, user: User) -> OmrJob:
    job = db.get(OmrJob, job_id)
    # 404 (not 403) for someone else's job so we don't confirm it exists.
    if job is None or job.user_id != user.id:
        raise HTTPException(status_code=404, detail="OMR job not found")
    return job


@app.post("/api/omr/jobs", response_model=OmrJobOut, status_code=202)
async def create_omr_job(
    background: BackgroundTasks,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> OmrJobOut:
    filename = file.filename or "scan"
    suffix = Path(filename).suffix.lower()
    if suffix not in ALLOWED_OMR_SUFFIXES:
        raise HTTPException(
            status_code=422,
            detail=(
                f"Unsupported file type '{suffix}'. Allowed: "
                f"{', '.join(sorted(ALLOWED_OMR_SUFFIXES))}."
            ),
        )
    data = await file.read()
    if not data:
        raise HTTPException(status_code=422, detail="Empty file")
    if len(data) > MAX_OMR_BYTES:
        raise HTTPException(status_code=413, detail="File too large (max 20 MB)")

    job = OmrJob(user_id=user.id, status="queued", source_filename=filename)
    db.add(job)
    db.commit()
    db.refresh(job)
    # Runs after the response is sent (sync task → threadpool), so the slow
    # Audiveris call doesn't block this request.
    background.add_task(_process_omr_job, job.id, data, filename)
    return _omr_out(job)


@app.get("/api/omr/jobs/{job_id}", response_model=OmrJobOut)
def get_omr_job(
    job_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> OmrJobOut:
    return _omr_out(_owned_job(job_id, db, user))


@app.get("/api/omr/jobs/{job_id}/musicxml")
def get_omr_job_musicxml(
    job_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> Response:
    job = _owned_job(job_id, db, user)
    if job.status != "done" or job.musicxml_ref is None:
        raise HTTPException(status_code=409, detail="OMR result not ready")
    xml = read_musicxml(job.musicxml_ref)
    if xml is None:
        raise HTTPException(status_code=404, detail="Score file missing")
    return Response(content=xml, media_type="application/vnd.recordare.musicxml+xml")


@app.post("/api/omr/jobs/{job_id}/confirm", response_model=PieceOut, status_code=201)
def confirm_omr_job(
    job_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> PieceOut:
    """Promote a confirmed OMR result into a practice-able Piece (§6.5)."""
    job = _owned_job(job_id, db, user)
    if job.status != "done" or job.musicxml_ref is None:
        raise HTTPException(status_code=409, detail="OMR result not ready to confirm")
    piece = Piece(
        owner_id=user.id,
        title=job.title or "Scanned score",
        source="omr",
        # The blob is adopted by the Piece; we drop the job row but keep the file.
        musicxml_ref=job.musicxml_ref,
        measure_count=job.measure_count,
    )
    db.add(piece)
    db.delete(job)
    db.commit()
    db.refresh(piece)
    return _to_out(piece)


@app.delete("/api/omr/jobs/{job_id}", status_code=204)
def discard_omr_job(
    job_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
) -> Response:
    job = _owned_job(job_id, db, user)
    # Discarding an unconfirmed result: its blob is owned by nothing else, so
    # remove it. (Confirm adopts the blob into a Piece and never reaches here.)
    if job.musicxml_ref is not None:
        delete_musicxml(job.musicxml_ref)
    db.delete(job)
    db.commit()
    return Response(status_code=204)
