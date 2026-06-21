"""Trumpet Trainer backend — M5.

A small REST API (MDD §5.1): serve the bundled library, serve a piece's
MusicXML to the practice loop, and accept user uploads. No accounts, no stats,
no OMR yet (M6/M7). Critically, per NFR-2 the backend never sees raw audio —
only MusicXML and (later) derived stats.

Run: uvicorn app.main:app --reload --port 8000   (from the backend/ dir)
"""
from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, File, HTTPException, Response, UploadFile
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from .db import Base, SessionLocal, engine, get_db
from .models import Piece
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


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/pieces", response_model=list[PieceOut])
def list_pieces(db: Session = Depends(get_db)) -> list[PieceOut]:
    pieces = db.scalars(select(Piece).order_by(Piece.source, Piece.title)).all()
    return [_to_out(p) for p in pieces]


@app.get("/api/pieces/{piece_id}/musicxml")
def get_piece_musicxml(piece_id: int, db: Session = Depends(get_db)) -> Response:
    piece = db.get(Piece, piece_id)
    if piece is None:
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
        owner_id=None,  # anonymous in M5; tied to a user in M6.
        title=parsed.title,
        source="upload",
        musicxml_ref=ref,
        measure_count=parsed.measure_count,
    )
    db.add(piece)
    db.commit()
    db.refresh(piece)
    return _to_out(piece)
