# Trumpet Trainer — Backend (M5)

Small Python REST API: serves the bundled score library, serves a piece's
MusicXML to the practice loop, and accepts user uploads (validated with
[`music21`](https://web.mit.edu/music21/)).

Per the project's hard rules, **no raw audio ever reaches this service** — the
backend only ever sees MusicXML (and, in a later milestone, derived stats).
Accounts, stats persistence, and OMR are **not** part of M5.

## Stack

- **FastAPI** + **uvicorn** — REST + auto OpenAPI docs at `/docs`.
- **SQLAlchemy** + **SQLite** — one `Piece` table (`storage/trumpet.db`).
- **music21** — parse/validate uploads; reject unreadable files (NFR-4).
- MusicXML blobs stored on disk under `storage/pieces/`.

`storage/` (DB + score files) is gitignored; it's recreated and reseeded with
the bundled sample (`public/scores/c-major-scale.musicxml`) on first start.

## Setup

Requires Python 3.11+ (developed on 3.14).

```bash
cd backend
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt   # Windows
# source .venv/bin/activate && pip install -r requirements.txt   # macOS/Linux
```

## Run

```bash
cd backend
.venv/Scripts/python -m uvicorn app.main:app --reload --port 8000
```

The frontend's Vite dev server proxies `/api` → `http://127.0.0.1:8000`
(see `vite.config.ts`), so run both: uvicorn here, `npm run dev` at the repo
root. Interactive API docs: <http://localhost:8000/docs>.

## Endpoints

| Method | Path                          | Purpose                                  |
| ------ | ----------------------------- | ---------------------------------------- |
| GET    | `/api/health`                 | Liveness check                           |
| GET    | `/api/pieces`                 | List library (bundled + uploaded)        |
| GET    | `/api/pieces/{id}/musicxml`   | Raw MusicXML for the practice loop       |
| POST   | `/api/pieces`                 | Upload `.musicxml` / `.xml` / `.mxl`     |

Uploads are normalized to uncompressed MusicXML on the server (so `.mxl` is
unzipped) and re-served as plain text the frontend hands straight to OSMD.
Unparseable or wrong-type files are rejected with `422`.
