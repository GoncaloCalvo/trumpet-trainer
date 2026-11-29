// main.ts — M3 app shell: bundled score rendered by OSMD, a playhead the mic now
// GATES. The matcher's per-frame verdict feeds the gatingController, which holds
// or rewinds the scheduler's playhead so the player can't advance past a note
// they haven't played. This file is the only place the framework-agnostic core
// (renderer / scheduler / audioEngine / pitchDetector / matcher / gating) is
// glued to the DOM.

import { Renderer, NOTE_DEFAULT_COLOR } from "./core/renderer";
import { Scheduler } from "./core/scheduler";
import { AudioEngine, PitchFrame } from "./core/audioEngine";
import { Matcher } from "./core/matcher";
import {
  GatingController,
  GatingMode,
  NoteState,
} from "./core/gatingController";
import { ReferenceSynth } from "./core/referenceSynth";
import { AuthClient, AuthUser } from "./core/auth";
import { StatsRecorder, SessionMeta } from "./core/statsRecorder";
import {
  hzToMidiCents,
  measureCount,
  measureFirstIndex,
  measureLastIndex,
  measureStartIndex,
  midiToName,
  Score,
  ScoreNote,
} from "./core/noteModel";

// --- Tunables --------------------------------------------------------------
// Scores now come from the backend library API (M5), proxied at /api in dev.
// The practice loop stays offline-friendly (NFR-5): once a piece's MusicXML is
// fetched, nothing here round-trips to the backend mid-session.
const FRAME_SIZE = 2048; // ~43 ms @ 48 kHz
const MIN_HOLD_MS = 120; // sustain a correct pitch this long before it's a "hit"
const MIN_MISS_MS = 90; // sustain a wrong pitch this long before gating reacts
const CLARITY_GATE = 0.6; // reject low-confidence YIN estimates (noise/silence)
const SIGNAL_TIMEOUT_MS = 250; // clear "detected" display when frames go quiet

// Per-note feedback colours (F-7): current = neutral, hit = green, miss = red.
// Kept in step with the --hit / --miss palette tokens in index.html so a
// notehead on the ivory sheet reads the same as the tuner verdict.
const STATE_COLOR: Record<NoteState, string> = {
  current: NOTE_DEFAULT_COLOR,
  hit: "#22c55e",
  miss: "#ef4444",
};

// Tuner needle spans ±CENTS_RANGE; detected deviation maps onto that scale.
const CENTS_RANGE = 50;

const ICON_PLAY =
  '<svg class="ico" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5.5v13l11-6.5-11-6.5Z" /></svg>';
const ICON_PAUSE =
  '<svg class="ico" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>';
const ICON_MIC =
  '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3" /></svg>';

// --- DOM ------------------------------------------------------------------
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  score: $<HTMLDivElement>("score"),
  authEmail: $<HTMLInputElement>("authEmail"),
  authPassword: $<HTMLInputElement>("authPassword"),
  loginBtn: $<HTMLButtonElement>("loginBtn"),
  signupBtn: $<HTMLButtonElement>("signupBtn"),
  authForm: $<HTMLDivElement>("authForm"),
  authUser: $<HTMLDivElement>("authUser"),
  authEmailLabel: $<HTMLElement>("authEmailLabel"),
  accountChip: $<HTMLElement>("accountChip"),
  logoutBtn: $<HTMLButtonElement>("logoutBtn"),
  authStatus: $<HTMLElement>("authStatus"),
  statsPanel: $<HTMLElement>("statsPanel"),
  statsBody: $<HTMLElement>("statsBody"),
  statsStatus: $<HTMLElement>("statsStatus"),
  library: $<HTMLSelectElement>("library"),
  upload: $<HTMLInputElement>("upload"),
  uploadName: $<HTMLElement>("uploadName"),
  uploadBtn: $<HTMLButtonElement>("uploadBtn"),
  libStatus: $<HTMLElement>("libStatus"),
  omrPanel: $<HTMLElement>("omrPanel"),
  omrFile: $<HTMLInputElement>("omrFile"),
  omrFileName: $<HTMLElement>("omrFileName"),
  omrBtn: $<HTMLButtonElement>("omrBtn"),
  omrStatus: $<HTMLElement>("omrStatus"),
  omrReview: $<HTMLElement>("omrReview"),
  omrConfirm: $<HTMLButtonElement>("omrConfirm"),
  omrDiscard: $<HTMLButtonElement>("omrDiscard"),
  play: $<HTMLButtonElement>("play"),
  stop: $<HTMLButtonElement>("stop"),
  next: $<HTMLButtonElement>("next"),
  follow: $<HTMLInputElement>("follow"),
  noteNames: $<HTMLInputElement>("noteNames"),
  tempo: $<HTMLInputElement>("tempo"),
  tempoVal: $<HTMLElement>("tempoVal"),
  cur: $<HTMLElement>("cur"),
  curDetail: $<HTMLElement>("curDetail"),
  mic: $<HTMLButtonElement>("mic"),
  bb: $<HTMLInputElement>("bb"),
  tol: $<HTMLInputElement>("tol"),
  tolVal: $<HTMLElement>("tolVal"),
  gaugeTrack: $<HTMLElement>("gaugeTrack"),
  granularity: $<HTMLSelectElement>("granularity"),
  secStart: $<HTMLSelectElement>("secStart"),
  secEnd: $<HTMLSelectElement>("secEnd"),
  loop: $<HTMLInputElement>("loop"),
  reference: $<HTMLInputElement>("reference"),
  status: $<HTMLElement>("status"),
  detNote: $<HTMLElement>("detNote"),
  detDetail: $<HTMLElement>("detDetail"),
  clarity: $<HTMLElement>("clarity"),
  needle: $<HTMLElement>("needle"),
  expNote: $<HTMLElement>("expNote"),
  expDetail: $<HTMLElement>("expDetail"),
  verdict: $<HTMLElement>("verdict"),
};

// --- State ----------------------------------------------------------------
const renderer = new Renderer(els.score);
const matcher = new Matcher({
  toleranceCents: Number(els.tol.value),
  bbTranspose: els.bb.checked,
  minHoldMs: MIN_HOLD_MS,
});
const engine = new AudioEngine();
const reference = new ReferenceSynth();
const auth = new AuthClient();
const stats = new StatsRecorder();

let score: Score | null = null;
let scheduler: Scheduler | null = null;
let gating: GatingController | null = null;
let lastFrameAt = 0;
let prevStepIndex = -1;
let currentPieceId: number | null = null; // the loaded piece (for stats sessions)
let omrJobId: number | null = null; // the OMR scan currently being previewed (M7)

function currentNote(): ScoreNote | null {
  if (!score || !scheduler) return null;
  return score.notes[scheduler.index] ?? null;
}

/** The gating mode selected in the radio group. */
function selectedMode(): GatingMode {
  const checked = document.querySelector<HTMLInputElement>(
    'input[name="gate"]:checked',
  );
  return (checked?.value as GatingMode) ?? "off";
}

// --- Playhead / expected display ------------------------------------------
function updatePlayhead(): void {
  const n = currentNote();
  if (!n) {
    els.cur.textContent = "—";
    els.curDetail.textContent = "";
  } else if (n.isRest) {
    els.cur.textContent = "rest";
    els.curDetail.textContent = `· measure ${n.measure + 1}`;
  } else {
    els.cur.textContent = n.name;
    els.curDetail.textContent = `· measure ${n.measure + 1} · ${n.durationBeats} beat(s)`;
  }
  updateExpected();
}

function updateExpected(): void {
  const n = currentNote();
  if (!n || n.isRest) {
    els.expNote.textContent = "—";
    els.expDetail.textContent = n?.isRest ? "rest" : "written —";
    return;
  }
  const sounding = matcher.expectedSoundingMidi(n);
  els.expNote.textContent = midiToName(sounding);
  els.expDetail.textContent = `written ${n.name}${
    matcher.config.bbTranspose ? " · Bb on" : " · Bb off"
  }`;
}

/** Position the tuner needle from a cents deviation (null = no signal: park it
 *  faint at centre). Live/in-tune highlighting is layered on by the caller. */
function setNeedle(cents: number | null): void {
  if (cents === null) {
    els.needle.classList.remove("live", "intune");
    els.needle.style.left = "50%";
    return;
  }
  const clamped = Math.max(-CENTS_RANGE, Math.min(CENTS_RANGE, cents));
  els.needle.style.left = `${50 + (clamped / CENTS_RANGE) * 50}%`;
  els.needle.classList.add("live");
}

// --- Mic detection per frame (passive — never advances the playhead) -------
// YIN now runs in the worklet (M8a); this receives the derived pitch estimate.
function onPitch({ frequency, clarity }: PitchFrame): void {
  lastFrameAt = performance.now();

  let detectedMidi: number | null = null;
  let detectedCents = 0;

  if (frequency > 0 && clarity >= CLARITY_GATE) {
    const { midi, cents } = hzToMidiCents(frequency);
    detectedMidi = midi;
    detectedCents = cents;
    els.detNote.textContent = midiToName(midi);
    const sign = cents > 0 ? "+" : "";
    els.detDetail.textContent = `${frequency.toFixed(1)} Hz · ${sign}${cents}¢ · clarity ${clarity.toFixed(2)}`;
    els.clarity.style.width = `${Math.round(clarity * 100)}%`;
    setNeedle(cents);
  } else {
    els.detNote.textContent = "—";
    els.detDetail.textContent = "no signal";
    els.clarity.style.width = "0";
    setNeedle(null);
  }

  // In-tune glow tracks the match verdict below; clear it unless re-armed.
  els.needle.classList.remove("intune");

  const n = currentNote();
  if (!n || n.isRest) {
    els.verdict.className = "verdict idle";
    els.verdict.textContent = n?.isRest ? "rest — nothing to match" : "—";
    return;
  }

  // Reference tone is sounding (or just decayed): the mic is hearing OUR tone, not
  // the player. Skip matching so the reference can't gate itself (F-21 hard rule).
  if (lastFrameAt < reference.silentUntilMs) {
    els.verdict.className = "verdict idle";
    els.verdict.textContent = "ref tone…";
    return;
  }

  const result = matcher.update(detectedMidi, detectedCents, n, lastFrameAt);
  els.verdict.className = `verdict ${result.status}`;
  els.verdict.textContent = {
    idle: "—",
    miss: "wrong pitch",
    holding: "holding…",
    hit: "in tune",
  }[result.status];
  // Lock the needle green while the player is on the right pitch (holding/hit).
  els.needle.classList.toggle(
    "intune",
    result.status === "holding" || result.status === "hit",
  );

  // Drive the playhead: hit advances, miss holds/rewinds (no-op when mode "off").
  gating?.feed(result, lastFrameAt);
}

function idleSweep(): void {
  if (engine.running && performance.now() - lastFrameAt > SIGNAL_TIMEOUT_MS) {
    els.detNote.textContent = "—";
    els.detDetail.textContent = "no signal";
    els.clarity.style.width = "0";
    setNeedle(null);
    els.verdict.className = "verdict idle";
    els.verdict.textContent = "—";
  }
  requestAnimationFrame(idleSweep);
}

// --- Transport controls ---------------------------------------------------
function setPlayLabel(): void {
  const playing = Boolean(scheduler?.isPlaying);
  els.play.innerHTML = `${playing ? ICON_PAUSE : ICON_PLAY}<span>${
    playing ? "Pause" : "Play"
  }</span>`;
}

function setMicLabel(label: string): void {
  els.mic.innerHTML = `${ICON_MIC}<span>${label}</span>`;
}

function updateToleranceBand(): void {
  const pct = Math.min(100, (Number(els.tol.value) / CENTS_RANGE) * 100);
  els.gaugeTrack.style.setProperty("--tol-pct", `${pct}%`);
}

els.play.addEventListener("click", async () => {
  if (!scheduler) return;
  if (scheduler.isPlaying) {
    scheduler.pause();
    setPlayLabel();
    return;
  }
  // Gating needs the mic: Play is a user gesture, so we can start it here
  // (mobile-safe audio init). If it fails, don't strand the player on a parked
  // playhead — report and bail.
  const mode = selectedMode();
  if (mode !== "off" && !engine.running) {
    const ok = await startMic();
    if (!ok) return;
  } else if (mode !== "off" && engine.suspended) {
    await engine.resume(); // re-arm a mic the browser interrupted
  }
  scheduler.play();
  // Begin recording a stats session for a gated, signed-in run. The isActive
  // guard means resuming after Pause continues the same session, not a new one.
  if (mode !== "off" && auth.isAuthed && !stats.isActive) {
    const meta = sessionMeta(mode);
    if (meta) stats.begin(meta, performance.now());
  }
  playReferenceForCurrent(); // sound the starting note (play() doesn't re-seek it)
  setPlayLabel();
});

els.stop.addEventListener("click", () => {
  void flushSession(); // persist the run that just ended (no-op if too short)
  scheduler?.stop(); // seeks to the section start (fires onStep)
  gating?.reset();
  reference.cancel(); // silence any tone + drop its mute window
  renderer.clearColors();
  setPlayLabel();
});

els.next.addEventListener("click", () => {
  scheduler?.step();
  setPlayLabel(); // step() pauses auto-play
});

els.tempo.addEventListener("input", () => {
  els.tempoVal.textContent = els.tempo.value;
  scheduler?.setBpm(Number(els.tempo.value));
});

// --- Mic controls ---------------------------------------------------------
els.tol.addEventListener("input", () => {
  matcher.config.toleranceCents = Number(els.tol.value);
  els.tolVal.textContent = els.tol.value;
  updateToleranceBand();
});

els.bb.addEventListener("change", () => {
  matcher.config.bbTranspose = els.bb.checked;
  matcher.reset();
  updateExpected();
});

// Gating mode selector. Switching mode re-arms the playhead and clears prior
// colouring so the next attempt starts clean.
document.querySelectorAll<HTMLInputElement>('input[name="gate"]').forEach((r) =>
  r.addEventListener("change", () => {
    void flushSession(); // the run under the previous mode ends here
    const mode = selectedMode();
    gating?.setMode(mode);
    scheduler?.setGated(mode !== "off");
    matcher.reset();
    renderer.clearColors();
    els.granularity.disabled = mode !== "rewind";
    setModeStatus(mode);
  }),
);

// --- Section / loop (F-20) -------------------------------------------------
/** Fill the From/To bar selects from the score's measure count. */
function populateSectionSelects(notes: ScoreNote[]): void {
  const bars = measureCount(notes);
  const opts = (sel: number) =>
    Array.from({ length: bars }, (_, m) =>
      `<option value="${m}"${m === sel ? " selected" : ""}>${m + 1}</option>`,
    ).join("");
  els.secStart.innerHTML = opts(0);
  els.secEnd.innerHTML = opts(bars - 1);
}

/**
 * Apply the chosen From/To bars to the scheduler as an index range. Keeps
 * From <= To by syncing the selects, then maps measures → note indices.
 */
function applySection(): void {
  if (!score || !scheduler) return;
  let start = Number(els.secStart.value);
  let end = Number(els.secEnd.value);
  if (end < start) {
    // Pull the other end to match so the range is never inverted.
    end = start;
    els.secEnd.value = String(end);
  }
  const startIdx = measureFirstIndex(score.notes, start);
  const endIdx = measureLastIndex(score.notes, end);
  scheduler.setRange(startIdx, endIdx);
  gating?.reset();
  matcher.reset();
  renderer.clearColors();
}

els.secStart.addEventListener("change", applySection);
els.secEnd.addEventListener("change", applySection);
els.loop.addEventListener("change", () => scheduler?.setLoop(els.loop.checked));

// --- Reference tone (F-21) -------------------------------------------------
/** Sound the current pitched note now (used when arming the reference). */
function playReferenceForCurrent(): void {
  const n = currentNote();
  if (!n || n.isRest) return;
  reference.play(matcher.expectedSoundingMidi(n), performance.now());
}

els.reference.addEventListener("change", () => {
  reference.enabled = els.reference.checked;
  if (reference.enabled) {
    playReferenceForCurrent(); // immediate feedback (this change is a user gesture)
  } else {
    reference.cancel(); // drop the mute window so matching resumes at once
  }
});

/** Turn a getUserMedia / audio failure into plain guidance (NFR-3). */
function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Microphone blocked. Allow mic access for this site in your browser settings, then try again.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No microphone found. Connect one and try again.";
    case "NotReadableError":
      return "The microphone is in use by another app. Close it and try again.";
    default:
      if (!window.isSecureContext) {
        return "Audio needs a secure context — open the app over http://localhost or https, not file://.";
      }
      return `Could not start audio: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Acquire the mic + start framing. Returns true on success. */
async function startMic(): Promise<boolean> {
  if (engine.running) return true;
  els.mic.disabled = true;
  // NFR-3: explain why we want the mic before the browser prompt appears.
  els.status.textContent =
    "Trumpet Trainer listens to gate the playhead. Audio is analysed on your device and never uploaded. Allow microphone access when prompted…";
  try {
    await engine.start({ frameSize: FRAME_SIZE, onPitch, onInterruption });
    setMicLabel("Stop mic");
    els.mic.classList.add("stop");
    setModeStatus(selectedMode());
    return true;
  } catch (err) {
    els.status.textContent = micErrorMessage(err);
    return false;
  } finally {
    els.mic.disabled = false;
  }
}

/** Mobile interruption (call/backgrounding/route change) paused or resumed audio. */
function onInterruption(suspended: boolean): void {
  if (!engine.running) return;
  if (suspended) {
    setMicLabel("Resume mic");
    els.status.textContent =
      "Mic paused — the browser interrupted audio. Tap Resume, or return to this tab to continue.";
  } else {
    setMicLabel("Stop mic");
    setModeStatus(selectedMode());
  }
}

async function stopMic(): Promise<void> {
  void flushSession(); // stopping the mic ends the practice run
  await engine.stop();
  setMicLabel("Start mic");
  els.mic.classList.remove("stop");
  els.status.textContent = "Mic stopped. Device released.";
}

els.mic.addEventListener("click", () => {
  // If a mobile interruption suspended the context, the click is the gesture
  // iOS needs to resume it rather than tear down / re-arm.
  if (engine.running && engine.suspended) {
    void engine.resume();
    return;
  }
  void (engine.running ? stopMic() : startMic());
});

function setModeStatus(mode: GatingMode): void {
  els.status.textContent =
    mode === "off"
      ? `Listening @ ${engine.sampleRate} Hz. Gating off — the playhead free-runs at tempo.`
      : `Listening @ ${engine.sampleRate} Hz. ${
          mode === "hold" ? "Hold" : "Rewind"
        } gating on — play each note to advance.`;
}

// --- Library + piece loading ----------------------------------------------
interface PieceMeta {
  id: number;
  title: string;
  source: string;
  measureCount: number;
}
let library: PieceMeta[] = [];

/**
 * Build the scheduler + gating for a freshly loaded score. Called on every
 * piece load (initial and on library switch / upload), so it fully rebuilds
 * the playhead state for the new note list.
 */
function setupScheduling(loaded: Score): void {
    score = loaded;
    scheduler = new Scheduler(loaded.notes, Number(els.tempo.value), {
      onStep: (i) => {
        // A backward jump (rewind or loop-back) replays a stretch — wipe its
        // hit/miss colouring so the new pass starts clean. Forward steps keep
        // their greens.
        if (i < prevStepIndex) renderer.clearColors();
        prevStepIndex = i;
        renderer.goTo(i); // keep the visual cursor in lockstep with the index
        matcher.reset(); // restart sustain timing for the new note
        updatePlayhead();
        // Reference tone (F-21): sound the target as the playhead arrives while
        // playing (not on a Stop seek back to the start).
        if (scheduler?.isPlaying) playReferenceForCurrent();
      },
      onEnd: () => {
        setPlayLabel();
        els.status.textContent = "Reached the end. Press Play to replay from the top.";
        void flushSession(); // reached the end → the run is complete; save it
      },
    });

    // Gating: feeds on matcher verdicts, drives the scheduler's playhead. The
    // rewind target is clamped to the active section start so a miss never jumps
    // out of the chosen range (F-20 + F-16).
    const notes = score.notes;
    gating = new GatingController(
      currentNote,
      (i) => Math.max(scheduler?.rangeStart ?? 0, measureStartIndex(notes, i)),
      {
        advance: () => scheduler?.gateAdvance(),
        // Colouring of the replayed stretch is cleared by onStep on the backward
        // jump, so here we only need to move the playhead.
        rewindTo: (target) => scheduler?.gateRewindTo(target),
        onState: (index, state) => {
          renderer.colorNote(index, STATE_COLOR[state]);
          if (state === "hit") stats.recordClear(index); // note cleared
        },
        onMiss: (index) => stats.recordMiss(index), // one wrong-note episode
      },
      { mode: selectedMode(), minMissMs: MIN_MISS_MS },
    );
    scheduler.setGated(selectedMode() !== "off");
    els.granularity.disabled = selectedMode() !== "rewind";

    // Section / loop controls reflect the loaded score.
    populateSectionSelects(notes);
    scheduler.setLoop(els.loop.checked);

    renderer.goTo(0);
    prevStepIndex = 0;
    updatePlayhead();
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Fetch a piece's MusicXML and (re)build the practice loop around it. */
async function loadPiece(id: number): Promise<void> {
  try {
    void flushSession(); // persist any in-progress run before swapping pieces
    scheduler?.stop(); // halt any running playhead before swapping scores
    els.libStatus.textContent = "Loading…";
    const res = await auth.authedFetch(`/api/pieces/${id}/musicxml`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // After this point the practice loop is fully client-side (NFR-5): no
    // further backend round-trips until the player picks a different piece.
    const xml = await res.text();
    const loaded = await renderer.load(xml);
    setupScheduling(loaded);
    currentPieceId = id;
    const meta = library.find((p) => p.id === id);
    els.libStatus.textContent = meta
      ? `Loaded “${meta.title}” — ${meta.measureCount} bar(s), ${meta.source}.`
      : "Loaded.";
  } catch (err) {
    els.score.textContent = `Could not load score: ${errMsg(err)}`;
    els.libStatus.textContent = `Could not load score: ${errMsg(err)}`;
  }
}

function populateLibrarySelect(): void {
  els.library.innerHTML = "";
  for (const p of library) {
    const opt = document.createElement("option");
    opt.value = String(p.id);
    opt.textContent = `${p.title} — ${p.measureCount} bar(s) · ${p.source}`;
    els.library.appendChild(opt);
  }
}

/** Pull the library list; optionally select + load a specific piece. */
async function refreshLibrary(
  opts: { select?: number; loadSelected?: boolean } = {},
): Promise<void> {
  try {
    const res = await auth.authedFetch("/api/pieces");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    library = (await res.json()) as PieceMeta[];
    populateLibrarySelect();
    if (library.length === 0) {
      els.libStatus.textContent = "Library is empty — upload a score to begin.";
      els.score.textContent = "No pieces in the library yet.";
      return;
    }
    const target = opts.select ?? library[0].id;
    els.library.value = String(target);
    if (opts.loadSelected !== false) await loadPiece(target);
  } catch {
    await loadOfflineFallback();
  }
}

async function loadOfflineFallback(): Promise<void> {
  try {
    const res = await fetch("/scores/c-major-scale.musicxml");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const loaded = await renderer.load(xml);
    setupScheduling(loaded);
    currentPieceId = null;
    els.library.innerHTML =
      '<option value="offline">C Major Scale — 4 bars · bundled</option>';
    els.libStatus.textContent = "Offline mode";
  } catch (err) {
    els.libStatus.textContent = `Library unavailable (${errMsg(err)})`;
    els.score.textContent = "Library unavailable — start the backend, then reload.";
  }
}

/** Upload a user score; the backend validates it (music21) before it lists. */
async function uploadPiece(): Promise<void> {
  const file = els.upload.files?.[0];
  if (!file) {
    els.libStatus.textContent = "Pick a file to upload first.";
    return;
  }
  els.uploadBtn.disabled = true;
  els.libStatus.textContent = `Uploading “${file.name}”…`;
  try {
    const body = new FormData();
    body.append("file", file);
    const res = await auth.authedFetch("/api/pieces", { method: "POST", body });
    if (!res.ok) {
      // The backend returns { detail } on a 422 (e.g. unparseable MusicXML).
      const payload = (await res.json().catch(() => null)) as { detail?: string } | null;
      throw new Error(payload?.detail ?? `HTTP ${res.status}`);
    }
    const piece = (await res.json()) as PieceMeta;
    els.upload.value = "";
    els.uploadName.textContent = ".musicxml / .xml / .mxl";
    await refreshLibrary({ select: piece.id });
    els.libStatus.textContent = `Added “${piece.title}” and loaded it.`;
  } catch (err) {
    els.libStatus.textContent = `Upload rejected: ${errMsg(err)}`;
  } finally {
    els.uploadBtn.disabled = false;
  }
}

els.library.addEventListener("change", () => {
  void loadPiece(Number(els.library.value));
});
els.uploadBtn.addEventListener("click", () => void uploadPiece());

// --- OMR: scan a PDF/image (M7, F-3 / §6.5) -------------------------------
// Async on the backend (Audiveris is slow): upload → poll → preview → confirm.
// OMR results are UNVERIFIED, so they're previewed and confirmed before they
// become a practice-able library piece. Auth-gated (the panel only shows when
// signed in), so every fetch here carries the bearer token.
const OMR_POLL_MS = 2000;
const OMR_MAX_POLLS = 180; // ~6 min ceiling before we give up polling.

interface OmrJobOut {
  id: number;
  status: "queued" | "running" | "done" | "error";
  sourceFilename: string;
  error: string | null;
  title: string | null;
  measureCount: number | null;
}

/** Clear the confirm/discard banner and forget the pending scan. */
function resetOmrReview(): void {
  omrJobId = null;
  els.omrReview.hidden = true;
  els.omrConfirm.disabled = els.omrDiscard.disabled = false;
}

/** Upload a PDF/image to OMR, then poll the resulting job to completion. */
async function scanScore(): Promise<void> {
  const file = els.omrFile.files?.[0];
  if (!file) {
    els.omrStatus.textContent = "Pick a PDF or image to scan first.";
    return;
  }
  resetOmrReview();
  els.omrBtn.disabled = true;
  els.omrStatus.textContent = `Uploading “${file.name}”…`;
  try {
    const body = new FormData();
    body.append("file", file);
    const res = await auth.authedFetch("/api/omr/jobs", { method: "POST", body });
    if (res.status === 401) return handleAuthExpired();
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { detail?: string } | null;
      throw new Error(payload?.detail ?? `HTTP ${res.status}`);
    }
    const job = (await res.json()) as OmrJobOut;
    els.omrFile.value = "";
    els.omrFileName.textContent = ".pdf / .png / .jpg / .tif";
    els.omrStatus.textContent =
      "Scan queued — recognising notation, this can take a minute…";
    void pollOmrJob(job.id);
  } catch (err) {
    els.omrStatus.textContent = `Scan rejected: ${errMsg(err)}`;
    els.omrBtn.disabled = false;
  }
}

/** Poll an OMR job until it finishes, then load the preview (or report error). */
async function pollOmrJob(jobId: number, attempt = 0): Promise<void> {
  try {
    const res = await auth.authedFetch(`/api/omr/jobs/${jobId}`);
    if (res.status === 401) return handleAuthExpired();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const job = (await res.json()) as OmrJobOut;
    if (job.status === "done") return void loadOmrPreview(jobId, job);
    if (job.status === "error") {
      els.omrStatus.textContent = `Scan failed: ${job.error ?? "unknown error"}`;
      els.omrBtn.disabled = false;
      return;
    }
    if (attempt >= OMR_MAX_POLLS) {
      els.omrStatus.textContent = "Scan is taking too long — please try again.";
      els.omrBtn.disabled = false;
      return;
    }
    els.omrStatus.textContent = `Scanning “${job.sourceFilename}”… (${job.status})`;
    window.setTimeout(() => void pollOmrJob(jobId, attempt + 1), OMR_POLL_MS);
  } catch (err) {
    els.omrStatus.textContent = `Could not check scan status: ${errMsg(err)}`;
    els.omrBtn.disabled = false;
  }
}

/** Render the OMR result for review. It is NOT a saved piece yet (currentPieceId
 *  stays null, so practice runs aren't recorded) until the user confirms. */
async function loadOmrPreview(jobId: number, job: OmrJobOut): Promise<void> {
  try {
    void flushSession(); // persist any prior run before swapping the score out
    scheduler?.stop();
    els.omrStatus.textContent = "Loading scan preview…";
    const res = await auth.authedFetch(`/api/omr/jobs/${jobId}/musicxml`);
    if (res.status === 401) return handleAuthExpired();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const loaded = await renderer.load(xml);
    setupScheduling(loaded);
    currentPieceId = null; // unverified — runs against a preview aren't recorded
    omrJobId = jobId;
    els.omrReview.hidden = false;
    els.omrBtn.disabled = false;
    const bars = job.measureCount ?? 0;
    els.omrStatus.textContent = `Preview of “${
      job.title ?? "scanned score"
    }” (${bars} bar(s)) — unverified. Confirm to add it, or discard.`;
    els.libStatus.textContent =
      "Previewing an unverified scan — confirm or discard it below.";
  } catch (err) {
    els.omrStatus.textContent = `Could not load preview: ${errMsg(err)}`;
    els.omrBtn.disabled = false;
  }
}

/** Confirm the previewed scan → it becomes an owned, practice-able piece. */
async function confirmOmr(): Promise<void> {
  if (omrJobId === null) return;
  const jobId = omrJobId;
  els.omrConfirm.disabled = els.omrDiscard.disabled = true;
  els.omrStatus.textContent = "Adding to your library…";
  try {
    const res = await auth.authedFetch(`/api/omr/jobs/${jobId}/confirm`, {
      method: "POST",
    });
    if (res.status === 401) return handleAuthExpired();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const piece = (await res.json()) as PieceMeta;
    resetOmrReview();
    await refreshLibrary({ select: piece.id }); // loads it normally (sets pieceId)
    els.omrStatus.textContent = `Added “${piece.title}” to your library and loaded it.`;
  } catch (err) {
    els.omrStatus.textContent = `Could not confirm: ${errMsg(err)}`;
    els.omrConfirm.disabled = els.omrDiscard.disabled = false;
  }
}

/** Discard the previewed scan (deletes the job + its blob) and reload a piece. */
async function discardOmr(): Promise<void> {
  if (omrJobId === null) return;
  const jobId = omrJobId;
  els.omrConfirm.disabled = els.omrDiscard.disabled = true;
  els.omrStatus.textContent = "Discarding…";
  try {
    const res = await auth.authedFetch(`/api/omr/jobs/${jobId}`, { method: "DELETE" });
    if (res.status === 401) return handleAuthExpired();
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
    resetOmrReview();
    els.omrStatus.textContent = "Scan discarded.";
    // The preview swapped the rendered score out — return to a real library piece.
    if (library.length > 0) await loadPiece(Number(els.library.value));
  } catch (err) {
    els.omrStatus.textContent = `Could not discard: ${errMsg(err)}`;
    els.omrConfirm.disabled = els.omrDiscard.disabled = false;
  }
}

els.omrBtn.addEventListener("click", () => void scanScore());
els.omrConfirm.addEventListener("click", () => void confirmOmr());
els.omrDiscard.addEventListener("click", () => void discardOmr());

els.follow.addEventListener("change", () => {
  renderer.setFollowCursor(els.follow.checked);
});

els.noteNames.addEventListener("change", () => {
  renderer.setNoteNames(els.noteNames.checked);
});

// --- Account (M6a) ---------------------------------------------------------
/** Swap the Account panel between the sign-in form and the signed-in view, and
 *  show/refresh the stats dashboard (which only exists for a signed-in user). */
function renderAuth(user: AuthUser | null): void {
  const authed = user !== null;
  els.authForm.hidden = authed;
  els.authUser.hidden = !authed;
  els.statsPanel.hidden = !authed;
  // OMR requires an account (locked with the user) — only offer it when signed in.
  els.omrPanel.hidden = !authed;
  els.accountChip.textContent = user ? user.email : "Sign in";
  if (user) {
    els.authEmailLabel.textContent = user.email;
    void refreshStats();
  } else {
    els.statsBody.innerHTML = "";
    resetOmrReview(); // any pending preview belongs to the signed-out account
  }
}

/** Run login or signup, then refresh the library so ownership takes effect. */
async function doAuth(kind: "login" | "signup"): Promise<void> {
  const email = els.authEmail.value.trim();
  const password = els.authPassword.value;
  if (!email || !password) {
    els.authStatus.textContent = "Enter an email and password.";
    return;
  }
  els.loginBtn.disabled = els.signupBtn.disabled = true;
  els.authStatus.textContent = kind === "login" ? "Logging in…" : "Creating account…";
  try {
    if (kind === "login") await auth.login(email, password);
    else await auth.signup(email, password);
    els.authPassword.value = "";
    els.authStatus.textContent = `Signed in as ${auth.currentUser?.email}. Your uploads are tied to this account.`;
    // Ownership changes what's visible — reload the list (and a piece).
    await refreshLibrary();
  } catch (err) {
    els.authStatus.textContent = `${
      kind === "login" ? "Login" : "Sign up"
    } failed: ${errMsg(err)}`;
  } finally {
    els.loginBtn.disabled = els.signupBtn.disabled = false;
  }
}

els.loginBtn.addEventListener("click", () => void doAuth("login"));
els.signupBtn.addEventListener("click", () => void doAuth("signup"));
els.logoutBtn.addEventListener("click", () => {
  stats.cancel(); // can't persist without an account — drop the in-progress run
  auth.logout();
  els.authStatus.textContent = "Signed out. Practising anonymously.";
  void refreshLibrary();
});
auth.onChange(renderAuth);

// --- Stats / sessions (M6b) ------------------------------------------------
/** Build the metadata for a stats session, or null if it can't be recorded. */
function sessionMeta(mode: GatingMode): SessionMeta | null {
  if (mode === "off" || currentPieceId === null) return null;
  return {
    pieceId: currentPieceId,
    tempoBpm: Number(els.tempo.value),
    gatingMode: mode, // already narrowed to "hold" | "rewind" by the guard above
    toleranceCents: Number(els.tol.value),
    bbTranspose: els.bb.checked,
  };
}

/** Sign off the in-progress run (if any) and persist it. Safe to call anytime. */
async function flushSession(): Promise<void> {
  const payload = stats.finish(performance.now());
  if (!payload || !auth.isAuthed) return; // nothing to save, or no account
  try {
    const res = await auth.authedFetch("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) return handleAuthExpired();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    els.statsStatus.textContent = `Saved: ${payload.accuracyPct.toFixed(0)}% accuracy · streak ${payload.longestStreak} · ${payload.totalNotes} notes.`;
    await refreshStats();
  } catch (err) {
    els.statsStatus.textContent = `Could not save session: ${errMsg(err)}`;
  }
}

/** A 401 means the stored token expired/invalidated — surface it, go anonymous. */
function handleAuthExpired(): void {
  stats.cancel();
  auth.logout();
  els.authStatus.textContent = "Your session expired — please sign in again.";
}

interface SessionMetaOut {
  id: number;
  pieceId: number;
  pieceTitle: string | null;
  startedAt: string;
  tempoBpm: number;
  gatingMode: string;
  accuracyPct: number;
  longestStreak: number;
  durationSec: number;
  totalNotes: number;
}

/** Pull the signed-in user's session history and render the dashboard. */
async function refreshStats(): Promise<void> {
  if (!auth.isAuthed) return;
  try {
    const res = await auth.authedFetch("/api/sessions");
    if (res.status === 401) return handleAuthExpired();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderStats((await res.json()) as SessionMetaOut[]);
  } catch (err) {
    els.statsBody.innerHTML = "";
    els.statsStatus.textContent = `Could not load stats: ${errMsg(err)}`;
  }
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  // Compact form so the "When" column fits the narrow stats rail.
  return d.toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Render recent sessions + per-piece bests into the dashboard panel. */
function renderStats(sessions: SessionMetaOut[]): void {
  if (sessions.length === 0) {
    els.statsBody.innerHTML =
      '<p class="hint" style="margin:0">No saved sessions yet. Practise with Hold or Rewind gating and your run is saved when you Stop or reach the end.</p>';
    els.statsStatus.textContent = "";
    return;
  }

  // Per-piece bests (best accuracy + longest streak across that piece).
  const bests = new Map<number, { title: string; acc: number; streak: number }>();
  for (const s of sessions) {
    const title = s.pieceTitle ?? "(removed piece)";
    const b = bests.get(s.pieceId);
    if (!b) {
      bests.set(s.pieceId, { title, acc: s.accuracyPct, streak: s.longestStreak });
    } else {
      b.acc = Math.max(b.acc, s.accuracyPct);
      b.streak = Math.max(b.streak, s.longestStreak);
    }
  }

  const esc = (s: string) =>
    s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`); // titles are user-supplied

  const bestRows = [...bests.values()]
    .map(
      (b) =>
        `<tr><td>${esc(b.title)}</td><td>${b.acc.toFixed(0)}%</td><td>${b.streak}</td></tr>`,
    )
    .join("");

  const recent = sessions.slice(0, 8);
  const recentRows = recent
    .map(
      (s) =>
        `<tr><td>${esc(s.pieceTitle ?? "(removed piece)")}</td><td>${s.accuracyPct.toFixed(
          0,
        )}%</td><td>${s.longestStreak}</td><td>${s.gatingMode}</td><td>${
          s.totalNotes
        }</td><td>${fmtDate(s.startedAt)}</td></tr>`,
    )
    .join("");

  els.statsBody.innerHTML = `
    <h3 class="statsH">Best per piece</h3>
    <table class="stats">
      <thead><tr><th>Piece</th><th>Best accuracy</th><th>Best streak</th></tr></thead>
      <tbody>${bestRows}</tbody>
    </table>
    <h3 class="statsH">Recent sessions</h3>
    <table class="stats">
      <thead><tr><th>Piece</th><th>Accuracy</th><th>Streak</th><th>Mode</th><th>Notes</th><th>When</th></tr></thead>
      <tbody>${recentRows}</tbody>
    </table>`;
}

// --- Studio file pickers & toolbar popovers --------------------------------
els.upload.addEventListener("change", () => {
  els.uploadName.textContent =
    els.upload.files?.[0]?.name ?? ".musicxml / .xml / .mxl";
});

els.omrFile.addEventListener("change", () => {
  els.omrFileName.textContent =
    els.omrFile.files?.[0]?.name ?? ".pdf / .png / .jpg / .tif";
});

const popovers = Array.from(
  document.querySelectorAll<HTMLDetailsElement>("details.popover"),
);
for (const menu of popovers) {
  menu.addEventListener("toggle", () => {
    if (!menu.open) return;
    for (const other of popovers) {
      if (other !== menu) other.open = false;
    }
  });
}
document.addEventListener("click", (ev) => {
  const target = ev.target as Node | null;
  for (const menu of popovers) {
    if (menu.open && target && !menu.contains(target)) {
      menu.open = false;
    }
  }
});

// --- Boot -----------------------------------------------------------------
renderer.setFollowCursor(els.follow.checked); // honour the checkbox's initial state
updateToleranceBand();
requestAnimationFrame(idleSweep);

async function boot(): Promise<void> {
  // Restore any saved session first so the very first library fetch is made
  // with the right identity (the list is filtered by owner server-side).
  await auth.init();
  renderAuth(auth.currentUser);
  await refreshLibrary();
}
void boot();
