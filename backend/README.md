# Trumpet Trainer — Backend (M6b)

Small Python REST API: serves the bundled score library, serves a piece's
MusicXML to the practice loop, accepts user uploads (validated with
[`music21`](https://web.mit.edu/music21/)), handles **accounts** (signup / login
via JWT bearer tokens), and persists **per-session practice stats**.

Per the project's hard rules, **no raw audio ever reaches this service** — the
backend only ever sees MusicXML and *derived* stats (NFR-2). Accounts are
**optional**: logged-out practice still works; signing in ties uploads to the
account and saves session stats. OMR is **not** part of M6 (it's M7).

## Stack

- **FastAPI** + **uvicorn** — REST + auto OpenAPI docs at `/docs`.
- **SQLAlchemy** + **SQLite** — `Piece` / `User` / `Session` / `MissEvent`
  tables (`storage/trumpet.db`).
- **music21** — parse/validate uploads; reject unreadable files (NFR-4).
- **bcrypt** — salted password hashing. **PyJWT** — signed bearer tokens.
- MusicXML blobs stored on disk under `storage/pieces/`.

### Auth config

Login/signup return a JWT signed with `TT_JWT_SECRET`. In production **set that
env var** to a long random string; without it the server falls back to a known
dev secret (fine locally, insecure if exposed). Tokens are valid for 7 days.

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
| POST   | `/api/auth/signup`            | Create account → `{ token, email }`      |
| POST   | `/api/auth/login`             | Log in → `{ token, email }`              |
| GET    | `/api/auth/me`                | Current user (requires bearer token)     |
| GET    | `/api/pieces`                 | List library (bundled + your uploads)    |
| GET    | `/api/pieces/{id}/musicxml`   | Raw MusicXML for the practice loop       |
| POST   | `/api/pieces`                 | Upload `.musicxml` / `.xml` / `.mxl`     |
| POST   | `/api/sessions`               | Save a finished session's stats (auth)   |
| GET    | `/api/sessions`               | The user's session history (auth)        |

Uploads are normalized to uncompressed MusicXML on the server (so `.mxl` is
unzipped) and re-served as plain text the frontend hands straight to OSMD.
Unparseable or wrong-type files are rejected with `422`.

The piece routes take the bearer token when present: bundled pieces are public,
uploads are visible only to their owner (anonymous uploads only to the
logged-out view). `POST /api/pieces` stamps the uploader as owner when signed
in. None of the piece routes *require* auth — practice works logged-out.

The session routes **require** auth. The client (`statsRecorder`) computes the
derived figures — per-note partial-credit accuracy, longest clean streak,
duration, per-note miss tally — and POSTs them once a run ends (Stop / end of
piece / mic-off). The raw counts behind accuracy are stored too, so the metric
stays recomputable.
