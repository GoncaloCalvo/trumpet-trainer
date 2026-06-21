# Trumpet Trainer

> A browser-based sheet-music practice tool that **gates your progress on correct pitch**.
> The playhead won't advance until you actually play the right note — enforced, focused
> practice instead of passive play-along.

Load a score, pick a section/tempo/gating mode, and play into your mic. Trumpet Trainer
renders the notation, runs a playhead across it, listens in real time, and compares your
pitch to the expected note. **Hit → advance. Miss → hold or rewind.** All audio analysis
happens on-device; raw mic audio never leaves the browser.

![Trumpet Trainer — practice view](docs/screenshot-app.png)

<p align="center"><em>The brass cents-tuner readout: detected note, expected note, and a ±50¢ needle that locks green on a sustained correct pitch.</em></p>

---

## Why it's interesting (the engineering)

This is a **client-heavy SPA with a small Python backend**. The hard part — real-time
pitch detection and pitch-gated playback — runs entirely in the browser; the backend only
handles things a browser can't (accounts, storage, the bundled library, OMR, stats).

- **Real-time monophonic pitch detection** via a hand-written **YIN** estimator running
  in an **AudioWorklet** (off the main thread), posting `{frequency, clarity}` rather than
  raw audio frames — keeps mic-to-feedback latency low and the render thread free.
- **"Gate the clock" playback model.** The playhead *parks* on each pitched note;
  advancement is hit-driven, not time-driven. Tempo only paces rests and reference audio.
  This deliberately avoids strict-rhythm grading (a non-goal) and the latency sensitivity
  that a timed-deadline model would carry.
- **Single, well-defined transpose point.** Bb→concert transposition is applied at exactly
  one place in the `matcher` (default ON for trumpet); the note model always stores
  *written* pitch. Octave match is exact; pitch tolerance is a user-controlled cents slider
  with a sustain debounce to reject attack transients.
- **Framework-agnostic core.** The audio/render engine is plain TypeScript modules
  (`noteModel`, `audioEngine`, `pitchDetector`, `matcher`, `gatingController`, `scheduler`,
  `renderer`, `statsRecorder`) with separated responsibilities — no UI framework in the
  hot path.
- **Privacy as a hard constraint.** No raw mic audio is ever uploaded (NFR-2). The backend
  only ever sees MusicXML, score *images* (for OMR), and *derived* stats.
- **OMR with a human in the loop.** PDF/image scans go through Audiveris asynchronously;
  because OMR output is unverified, the user previews and explicitly confirms before it
  becomes a practice piece.

---

## Features

Mapped to the functional requirements in [`MDD.md`](MDD.md):

| Area | What it does | Reqs |
| --- | --- | --- |
| **Score input** | Bundled public-domain library, user upload (`.musicxml` / `.xml` / `.mxl`), and PDF/image scan via backend OMR | F-1–F-4 |
| **Notation** | OSMD rendering, following playhead, auto-scroll, per-note colour feedback (current / green hit / red miss), optional note-name overlay | F-5–F-8 |
| **Pitch & matching** | Real-time mic capture, YIN pitch → note + cents, exact-octave compare, cents-tolerance slider, Bb transpose toggle | F-9–F-13 |
| **Timing** | Rough timing (right note near the beat), not strict rhythm grading | F-14 |
| **Gating** | **Hold** (park until correct) and **Rewind** (jump to bar start on a miss), selectable per session | F-15–F-17 |
| **Playback** | Play / pause / stop / restart, tempo %, section/loop select, optional reference tone (muted from the matcher so it can't feed back) | F-18–F-21 |
| **Accounts & stats** | JWT accounts (optional — logged-out practice works), owner-scoped uploads, per-session stats (accuracy, longest streak, time, most-missed notes), inline dashboard | F-22–F-25 |

---

## Tech stack

**Frontend** — TypeScript, Vite, [OpenSheetMusicDisplay](https://opensheetmusicdisplay.github.io/)
for MusicXML rendering, Web Audio API + AudioWorklet for capture, a custom YIN pitch
detector.

**Backend** — Python, [FastAPI](https://fastapi.tiangolo.com/) + uvicorn, SQLAlchemy +
SQLite, [`music21`](https://web.mit.edu/music21/) for MusicXML validation/normalisation,
bcrypt + PyJWT for auth, and [Audiveris](https://github.com/Audiveris/audiveris) (external
Java engine) for OMR. See [`backend/README.md`](backend/README.md) for the full API and
setup.

---

## Architecture

```
┌────────────────────────── Browser (SPA) ──────────────────────────┐
│                                                                    │
│  UI / Controls ── Score Renderer ── Playhead / Scheduler           │
│        │                │                  │                       │
│        │          Note Model  ◄────────────┘                       │
│        │                │                                          │
│   Audio Engine ── Pitch Detector ── Matcher (tolerance, octave,    │
│   (mic capture)     (AudioWorklet)     Bb transpose, timing)       │
│                                          │                         │
│                                     Gating Controller              │
│                                          │                         │
│                                     Session Stats ──► API          │
└────────────────────────────────────────────────────────────────────┘
                                  │ HTTPS (MusicXML, images, stats — never audio)
┌──────────────────────────── Backend (Python) ─────────────────────┐
│  Auth/Accounts │ File storage │ Bundled library │ OMR worker │ DB  │
└────────────────────────────────────────────────────────────────────┘
```

The signal path on each mic frame: **AudioWorklet (YIN)** → `audioEngine.onPitch` →
`matcher` (transpose + tolerance + sustain) → `gatingController` → `scheduler` (advance /
park / rewind) → `renderer` (move cursor, recolour the note). Session stats are accumulated
by `statsRecorder` and POSTed once a run ends.

---

## Run it

Two processes: the Python API and the Vite dev server.

**1. Backend** (Python 3.11+)

```bash
cd backend
python -m venv .venv
.venv/Scripts/python -m pip install -r requirements.txt        # Windows
# source .venv/bin/activate && pip install -r requirements.txt # macOS/Linux
.venv/Scripts/python -m uvicorn app.main:app --reload --port 8000
```

**2. Frontend** (Node 18+)

```bash
npm install
npm run dev
```

Open the printed `localhost` URL (the mic needs a secure context — `localhost` or HTTPS,
not `file://` or a bare LAN IP). Vite proxies `/api` → the backend, so no CORS config is
needed. The bundled C-major scale is available immediately; accounts, uploads, OMR, and
stats need the backend running.

OMR is optional and needs Audiveris installed separately — see
[`backend/README.md`](backend/README.md#omr-config-audiveris). Without it, the rest of the
app works fine; scans just finish in an `error` state.

> **Mobile / iOS:** the dev server can serve HTTPS over the LAN (via
> `@vitejs/plugin-basic-ssl`) so a phone can reach the mic's secure-context requirement.
> Browse `https://<your-LAN-ip>:<port>` and accept the self-signed cert once.

### Build

```bash
npm run build      # tsc --noEmit + vite build
```

---

## Content & licensing

The bundled sample score is **public domain**. User uploads stay tied to the uploading
account and are never shared. The project does not ship any non-public-domain content.

Code is released under the [MIT License](LICENSE).
