// main.ts — M3 app shell: bundled score rendered by OSMD, a playhead the mic now
// GATES. The matcher's per-frame verdict feeds the gatingController, which holds
// or rewinds the scheduler's playhead so the player can't advance past a note
// they haven't played. This file is the only place the framework-agnostic core
// (renderer / scheduler / audioEngine / pitchDetector / matcher / gating) is
// glued to the DOM.

import { Renderer, NOTE_DEFAULT_COLOR } from "./core/renderer";
import { Scheduler } from "./core/scheduler";
import { AudioEngine } from "./core/audioEngine";
import { detectPitch } from "./core/pitchDetector";
import { Matcher } from "./core/matcher";
import {
  GatingController,
  GatingMode,
  NoteState,
} from "./core/gatingController";
import { ReferenceSynth } from "./core/referenceSynth";
import { AuthClient, AuthUser } from "./core/auth";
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
const STATE_COLOR: Record<NoteState, string> = {
  current: NOTE_DEFAULT_COLOR,
  hit: "#3fb950",
  miss: "#f0533f",
};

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
  logoutBtn: $<HTMLButtonElement>("logoutBtn"),
  authStatus: $<HTMLElement>("authStatus"),
  library: $<HTMLSelectElement>("library"),
  upload: $<HTMLInputElement>("upload"),
  uploadBtn: $<HTMLButtonElement>("uploadBtn"),
  libStatus: $<HTMLElement>("libStatus"),
  play: $<HTMLButtonElement>("play"),
  stop: $<HTMLButtonElement>("stop"),
  next: $<HTMLButtonElement>("next"),
  follow: $<HTMLInputElement>("follow"),
  tempo: $<HTMLInputElement>("tempo"),
  tempoVal: $<HTMLElement>("tempoVal"),
  cur: $<HTMLElement>("cur"),
  curDetail: $<HTMLElement>("curDetail"),
  mic: $<HTMLButtonElement>("mic"),
  bb: $<HTMLInputElement>("bb"),
  tol: $<HTMLInputElement>("tol"),
  tolVal: $<HTMLElement>("tolVal"),
  granularity: $<HTMLSelectElement>("granularity"),
  secStart: $<HTMLSelectElement>("secStart"),
  secEnd: $<HTMLSelectElement>("secEnd"),
  loop: $<HTMLInputElement>("loop"),
  reference: $<HTMLInputElement>("reference"),
  status: $<HTMLElement>("status"),
  detNote: $<HTMLElement>("detNote"),
  detDetail: $<HTMLElement>("detDetail"),
  clarity: $<HTMLElement>("clarity"),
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

let score: Score | null = null;
let scheduler: Scheduler | null = null;
let gating: GatingController | null = null;
let lastFrameAt = 0;
let prevStepIndex = -1;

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

// --- Mic detection per frame (passive — never advances the playhead) -------
function onFrame(frame: Float32Array, sampleRate: number): void {
  lastFrameAt = performance.now();
  const { frequency, clarity } = detectPitch(frame, sampleRate);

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
  } else {
    els.detNote.textContent = "—";
    els.detDetail.textContent = "no signal";
    els.clarity.style.width = "0";
  }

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
    els.verdict.textContent = "♪ reference…";
    return;
  }

  const result = matcher.update(detectedMidi, detectedCents, n, lastFrameAt);
  els.verdict.className = `verdict ${result.status}`;
  els.verdict.textContent = {
    idle: "—",
    miss: "✗ wrong note",
    holding: "… in tune",
    hit: "✓ matches playhead",
  }[result.status];

  // Drive the playhead: hit advances, miss holds/rewinds (no-op when mode "off").
  gating?.feed(result, lastFrameAt);
}

function idleSweep(): void {
  if (engine.running && performance.now() - lastFrameAt > SIGNAL_TIMEOUT_MS) {
    els.detNote.textContent = "—";
    els.detDetail.textContent = "no signal";
    els.clarity.style.width = "0";
    els.verdict.className = "verdict idle";
    els.verdict.textContent = "—";
  }
  requestAnimationFrame(idleSweep);
}

// --- Transport controls ---------------------------------------------------
function setPlayLabel(): void {
  els.play.textContent = scheduler?.isPlaying ? "⏸ Pause" : "▶ Play";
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
  if (selectedMode() !== "off" && !engine.running) {
    const ok = await startMic();
    if (!ok) return;
  }
  scheduler.play();
  playReferenceForCurrent(); // sound the starting note (play() doesn't re-seek it)
  setPlayLabel();
});

els.stop.addEventListener("click", () => {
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

/** Acquire the mic + start framing. Returns true on success. */
async function startMic(): Promise<boolean> {
  if (engine.running) return true;
  els.mic.disabled = true;
  els.status.textContent = "Requesting microphone…";
  try {
    await engine.start({ frameSize: FRAME_SIZE, onFrame });
    els.mic.textContent = "Stop mic";
    els.mic.classList.add("stop");
    setModeStatus(selectedMode());
    return true;
  } catch (err) {
    els.status.textContent = `Could not start audio: ${
      err instanceof Error ? err.message : String(err)
    }`;
    return false;
  } finally {
    els.mic.disabled = false;
  }
}

async function stopMic(): Promise<void> {
  await engine.stop();
  els.mic.textContent = "Start mic";
  els.mic.classList.remove("stop");
  els.status.textContent = "Mic stopped. Device released.";
}

els.mic.addEventListener("click", () => {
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
        onState: (index, state) => renderer.colorNote(index, STATE_COLOR[state]),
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
    scheduler?.stop(); // halt any running playhead before swapping scores
    els.libStatus.textContent = "Loading…";
    const res = await auth.authedFetch(`/api/pieces/${id}/musicxml`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // After this point the practice loop is fully client-side (NFR-5): no
    // further backend round-trips until the player picks a different piece.
    const xml = await res.text();
    const loaded = await renderer.load(xml);
    setupScheduling(loaded);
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
  } catch (err) {
    els.libStatus.textContent = `Could not reach the library API (${errMsg(
      err,
    )}). Is the backend running on :8000?`;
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

els.follow.addEventListener("change", () => {
  renderer.setFollowCursor(els.follow.checked);
});

// --- Account (M6a) ---------------------------------------------------------
/** Swap the Account panel between the sign-in form and the signed-in view. */
function renderAuth(user: AuthUser | null): void {
  const authed = user !== null;
  els.authForm.hidden = authed;
  els.authUser.hidden = !authed;
  if (user) els.authEmailLabel.textContent = user.email;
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
  auth.logout();
  els.authStatus.textContent = "Signed out. Practising anonymously.";
  void refreshLibrary();
});
auth.onChange(renderAuth);

// --- Boot -----------------------------------------------------------------
renderer.setFollowCursor(els.follow.checked); // honour the checkbox's initial state
requestAnimationFrame(idleSweep);

async function boot(): Promise<void> {
  // Restore any saved session first so the very first library fetch is made
  // with the right identity (the list is filtered by owner server-side).
  await auth.init();
  renderAuth(auth.currentUser);
  await refreshLibrary();
}
void boot();
