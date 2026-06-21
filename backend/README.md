# Trumpet Trainer — Backend (M7)

Small Python REST API: serves the bundled score library, serves a piece's
MusicXML to the practice loop, accepts user uploads (validated with
[`music21`](https://web.mit.edu/music21/)), handles **accounts** (signup / login
via JWT bearer tokens), persists **per-session practice stats**, and (M7) runs
**OMR** — scanning a PDF/image of sheet music into MusicXML via Audiveris.

Per the project's hard rules, **no raw audio ever reaches this service** — the
backend only ever sees MusicXML, score *images* (for OMR), and *derived* stats
(NFR-2). Accounts are **optional**: logged-out practice still works; signing in
ties uploads to the account and saves session stats. **OMR requires sign-in.**

## Stack

- **FastAPI** + **uvicorn** — REST + auto OpenAPI docs at `/docs`.
- **SQLAlchemy** + **SQLite** — `Piece` / `User` / `Session` / `MissEvent` /
  `OmrJob` tables (`storage/trumpet.db`).
- **music21** — parse/validate uploads *and OMR output*; reject unreadable
  files (NFR-4).
- **bcrypt** — salted password hashing. **PyJWT** — signed bearer tokens.
- **Audiveris** — external OMR engine (a Java subprocess; see below). Not a pip
  dependency and not bundled.
- MusicXML blobs stored on disk under `storage/pieces/`.

### OMR config (Audiveris)

OMR shells out to [Audiveris](https://github.com/Audiveris/audiveris), an
open-source Java OMR engine (requires a JRE). It is **not** installed by
`pip` — install it separately, then point the backend at its launcher:

```bash
# Windows (jpackage install, Audiveris 5.6+): the launcher is
#   C:\Program Files\Audiveris\Audiveris.exe
export TT_AUDIVERIS_CMD="C:\Program Files\Audiveris\Audiveris.exe"
# Older zip distributions instead ship bin\Audiveris.bat.
```

`TT_AUDIVERIS_CMD` may be a path to the launcher or a full command line; if
unset, the backend looks for `audiveris` on `PATH`. When the engine isn't
available, OMR jobs simply finish in the `error` state with a clear message —
the rest of the API is unaffected. The backend invokes it as
`<cmd> -batch -export -output <dir> <input>` and feeds the exported `.mxl`
through the same music21 validation that plain uploads use.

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
| POST   | `/api/omr/jobs`               | Scan a PDF/image → OMR job (auth)        |
| GET    | `/api/omr/jobs/{id}`          | Poll a scan's status (auth)              |
| GET    | `/api/omr/jobs/{id}/musicxml` | Preview the recognized MusicXML (auth)   |
| POST   | `/api/omr/jobs/{id}/confirm`  | Confirm a scan → owned Piece (auth)      |
| DELETE | `/api/omr/jobs/{id}`          | Discard a scan + its blob (auth)         |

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

The OMR routes **require** auth. A scan is async: `POST /api/omr/jobs` returns a
`queued` job immediately and a background task runs Audiveris (slow — JVM +
per-page recognition). The client polls `GET /api/omr/jobs/{id}` until it's
`done` or `error`. Because OMR output is **unverified** (§6.5), the result lives
on the job, not the library: the user previews it (`/musicxml`) and either
**confirms** it (→ an owned `Piece(source="omr")`, the blob adopted) or
**discards** it (job + blob deleted). Jobs are owner-scoped (others get 404).
