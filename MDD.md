# Trumpet Trainer — Main Design Document

## 1. Overview

A browser-based practice tool for trumpet (and other monophonic instruments). It
displays sheet music, runs a moving playhead across the score in time, listens to
the player's microphone, and **gates progress on correct pitch**: when the player
misses the expected note, the playhead either holds on that note or rewinds, so the
player cannot advance until they play correctly. The goal is enforced, focused
practice rather than passive play-along.

### 1.1 Core practice loop

1. Load a score (bundled library or user upload).
2. Player picks a section, tempo, and gating mode.
3. On start, a playhead advances over the notation at the chosen tempo.
4. The mic stream is analyzed in real time; detected pitch is compared to the
   expected note at the playhead position, within a tolerance window and a rough
   timing window.
5. **Hit** → playhead continues. **Miss** → playhead holds or rewinds per the
   configured gating mode.
6. Per-session stats (accuracy, longest streak, time-on-note) are recorded and
   saved to the user's account.

### 1.2 Non-goals (v1)

- Polyphony / chord detection (single melody line only).
- Strict rhythm grading (v1 is "rough timing": right note near the beat).
- Generating or arranging music.
- A large curated catalog (small bundled set is enough to start).
- Native mobile apps (mobile **browser** support only).

---

## 2. Target platforms

- **Desktop browsers:** Chrome, Edge, Firefox, Safari (latest 2 versions).
- **Mobile browsers:** Chrome (Android), Safari (iOS).
- Web Audio `getUserMedia` mic capture is the hard dependency. iOS Safari requires
  a user gesture to start audio and has stricter autoplay/mic rules — handled in
  the audio-init flow (see §6.4).
- Responsive layout: score reflows for narrow screens; controls collapse into a
  compact bar on mobile.

> **Known risk:** mobile mic latency and background noise are worse than desktop.
> Pitch tolerance and timing windows are user-configurable partly to absorb this.

---

## 3. Functional requirements

### 3.1 Score input
- **F-1** Ship a bundled library of public-domain MusicXML files (trumpet-suitable:
  exercises, simple melodies, hymns).
- **F-2** Let users upload their own `.musicxml` / `.xml` / `.mxl` (compressed)
  files.
- **F-3** Accept PDF/image uploads and convert to MusicXML via backend OMR
  (best-effort; see §6.5). OMR output is editable/confirmable, not assumed perfect.
- **F-4** Parse MusicXML into an internal note model: ordered notes with pitch
  (step, alter, octave), start beat, duration, and measure index.

### 3.2 Notation display
- **F-5** Render the score in the browser with a scrolling/following view.
- **F-6** Show a visible playhead/cursor at the current expected note.
- **F-7** Color feedback: current note neutral/highlighted, correctly played notes
  green, missed/held note red.
- **F-8** Auto-scroll and page-turn so the playhead stays in view.

### 3.3 Pitch detection & matching
- **F-9** Capture mic input and detect fundamental pitch in real time
  (monophonic).
- **F-10** Convert detected frequency → nearest note + cents deviation.
- **F-11** Compare to expected note. **Exact octave must match** in v1.
- **F-12** Pitch tolerance is a **configurable slider** (cents). A note counts as
  correct when detected pitch is within tolerance for a minimum sustained duration
  (debounce, to reject transients).
- **F-13** **Bb transposition toggle.** When ON, the app maps written
  (Bb-transposed) notes to sounding concert pitch before comparison, so a trumpet
  reading a written C (sounding Bb) matches correctly. When OFF, match written
  pitch as-is. Default ON for trumpet.

### 3.4 Timing
- **F-14** Rough timing only: a note is eligible to be matched within a timing
  window around its scheduled beat (window size derived from tempo; not strict
  rhythm grading).

### 3.5 Gating (configurable)
- **F-15** **Hold mode:** playhead pauses on the current note until played
  correctly.
- **F-16** **Rewind mode:** on a miss, playhead jumps back to the start of the
  current bar (or phrase — configurable granularity) and replays from there.
- **F-17** Gating mode is selectable per session.

### 3.6 Playback controls
- **F-18** Play / pause / stop / restart.
- **F-19** Tempo control (percentage of original, slow-down and speed-up).
- **F-20** Section selection (choose start/end measures or loop a range).
- **F-21** Optional reference audio (synthesized playback of expected notes) so the
  player can hear the target — toggleable, must not feed back into the mic
  matching.

### 3.7 Accounts & progress
- **F-22** User accounts (sign up / log in).
- **F-23** Persist per-piece progress and per-session stats: accuracy %, longest
  correct streak, time spent, notes missed most often.
- **F-24** Saved user uploads tied to the account.
- **F-25** Stats dashboard (history, trends) — minimal in v1, ranked lowest
  priority.

### 3.8 Priority order (from scoping)
1. Accurate pitch detection (F-9–F-13)
2. Clean scrolling score UI (F-5–F-8)
3. Tempo control / slow-down (F-19–F-20)
4. Progress tracking & stats (F-22–F-25)

Build and harden in this order. If time is short, stats degrade gracefully before
pitch/UI do.

---

## 4. Non-functional requirements

- **NFR-1 Latency:** mic-to-feedback under ~100 ms perceived; pitch analysis on a
  rolling buffer, off the main thread where possible (AudioWorklet).
- **NFR-2 No audio leaves the device:** raw mic audio is processed client-side and
  never uploaded. Only derived stats are sent to the backend.
- **NFR-3 Privacy:** clear mic-permission prompt and explanation; account data
  minimal (email + auth).
- **NFR-4 Resilience:** unsupported/edge MusicXML features should fail gracefully
  (skip with a warning, never crash the renderer).
- **NFR-5 Offline-friendly core:** the practice loop (bundled file + mic) should
  work without a round-trip to the backend mid-session.

---

## 5. Architecture

### 5.1 Shape
Client-heavy SPA with a small backend. All real-time audio and rendering is
client-side; the backend only stores files, serves the bundled library, runs OMR,
and handles accounts/stats.

```
┌────────────────────────── Browser (SPA) ──────────────────────────┐
│                                                                    │
│  UI / Controls ── Score Renderer ── Playhead/Scheduler             │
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
                                  │ HTTPS
┌──────────────────────────── Backend ──────────────────────────────┐
│  Auth/Accounts │ File storage │ Bundled library │ OMR worker │ DB  │
└────────────────────────────────────────────────────────────────────┘
```

### 5.2 Suggested stack
- **Frontend:** TypeScript + a build step (Vite). Framework optional (React is
  fine); keep the audio/render core framework-agnostic in plain TS modules.
- **Notation:** OpenSheetMusicDisplay (OSMD) over VexFlow — purpose-built for
  rendering MusicXML in the browser and exposes cursor/position APIs usable for the
  playhead.
- **Audio:** Web Audio API + AudioWorklet for capture; a pitch-detection algorithm
  suited to monophonic signals (YIN / autocorrelation — e.g. the `pitchy` library
  or a custom YIN worklet).
- **Backend:** small REST API in **Python**. Audiveris (the OMR engine) is a Java
  subprocess either way, so OMR itself isn't the deciding factor — but Python's
  `music21` makes MusicXML validation/cleanup/melody-extraction far easier than the
  thin Node equivalents. Cost: two languages in the stack (TS + Python), which is
  cheap here since the only contract between them is the REST API + MusicXML files.
- **OMR:** Audiveris (open-source) invoked as a backend job; async, returns
  MusicXML the user then confirms.
- **DB:** relational (Postgres or SQLite to start) for users, pieces, sessions.

### 5.3 Key modules (frontend)
- `noteModel` — parse MusicXML → ordered note events; the single source of truth
  for "what should sound when."
- `audioEngine` — mic capture, buffering, worklet wiring, teardown.
- `pitchDetector` — frequency → {note, cents, confidence}.
- `matcher` — expected vs detected: octave check, Bb transpose, tolerance, timing
  window, sustain debounce.
- `gatingController` — consumes match results, drives playhead (hold/rewind).
- `scheduler` — advances playhead by tempo; owns the timing windows.
- `renderer` — OSMD wrapper; cursor position, color states, scroll/page-turn.
- `statsRecorder` — accumulates per-session metrics; flushes to API.

---

## 6. Detailed design notes

### 6.1 Note model
Flatten the selected part into a list:
`{ index, midiPitch, step, alter, octave, startBeat, durationBeats, measure }`.
`midiPitch` is the **sounding** pitch after any transposition decision is applied
at match time (store written pitch; transpose in the matcher so the toggle can flip
without re-parsing).

### 6.2 Pitch matching
- Detected frequency → MIDI note number + cents.
- Correct if `detectedMidi == expectedMidi` (exact octave) **and**
  `|cents| <= tolerance` (slider value) **and** sustained ≥ `minHoldMs`.
- `confidence` gate from the detector rejects noise/silence before matching.

### 6.3 Bb transposition
- Written trumpet pitch sounds a major second lower (concert). Toggle ON →
  `expectedSounding = written - 2 semitones` for comparison (the mic hears sounding
  pitch). Toggle OFF → compare written directly. Default ON.
- Make this a single transform point in `matcher` so other transposing instruments
  can be added later by changing the offset.

### 6.4 Audio init (mobile-safe)
- Start `AudioContext` only on an explicit user gesture (Start button).
- Request mic via `getUserMedia`; show rationale before the browser prompt.
- Handle suspended contexts (iOS) by resuming on gesture; tear down on stop to
  release the mic.

### 6.5 OMR flow
- User uploads PDF/image → backend queues Audiveris job → returns MusicXML.
- Mark OMR results as **unverified**; show them in the renderer for the user to
  confirm/discard before practicing. Set expectation: clean engraved scores work
  best; handwritten/low-res may fail.

### 6.6 Gating granularity
- Hold mode: re-arm matching on the same note until success.
- Rewind mode: jump to start of current measure by default; phrase-level rewind is
  a stretch option if MusicXML phrase marks are available, else fall back to
  measure.

---

## 7. Data model (backend, initial)

- **User** `{ id, email, passwordHash, createdAt }`
- **Piece** `{ id, ownerId|null (null = bundled), title, source(bundled|upload|omr),
  musicxmlRef, createdAt }`
- **Session** `{ id, userId, pieceId, startedAt, tempoPct, gatingMode, tolerance,
  bbTranspose, accuracyPct, longestStreak, durationSec }`
- **MissEvent** (optional, for "most-missed") `{ sessionId, noteIndex, count }`

---

## 8. Open questions / deferred

- Confidence threshold tuning per device class (desktop vs mobile mic).
- Whether reference-audio playback needs echo cancellation to avoid self-matching
  (likely mute matching while reference plays, or rely on `getUserMedia` echo
  cancellation).
- Phrase detection quality from MusicXML for phrase-level rewind.
- Catalog growth and licensing review before adding any non-public-domain content.

---

## 9. Milestones

- **M1 — Pitch core:** mic capture + pitch detection + matcher proven against a
  hardcoded note sequence (no notation yet). Validates the riskiest piece first.
- **M2 — Render + playhead:** OSMD renders a bundled file; scheduler moves a
  playhead at tempo; manual (non-mic) advance.
- **M3 — Gating:** wire matcher → gating controller → playhead (hold + rewind),
  with tolerance slider and Bb toggle.
- **M4 — Controls:** tempo, section/loop, reference audio.
- **M5 — Backend:** file storage + bundled library serving + uploads.
- **M6 — Accounts & stats:** auth, session persistence, minimal dashboard.
- **M7 — OMR:** PDF/image → MusicXML, confirm-before-practice.
- **M8 — Mobile hardening:** iOS/Android browser audio, responsive layout, latency
  tuning.
