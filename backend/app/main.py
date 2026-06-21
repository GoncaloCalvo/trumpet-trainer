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

from fastapi import Depends, FastAPI, File, HTTPException, Response, UploadFile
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
from .models import Piece, User
from .musicxml import InvalidMusicXML, parse_and_normalize
from .seed import seed_bundled_library
from .storage import read_musicxml, save_musicxml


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


app = FastAPI(title="Trumpet Trainer API", version="0.5.0", lifespan=lifespan)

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
