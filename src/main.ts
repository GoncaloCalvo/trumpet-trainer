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
import {
  hzToMidiCents,
  measureStartIndex,
  midiToName,
  Score,
  ScoreNote,
} from "./core/noteModel";

// --- Tunables --------------------------------------------------------------
const SCORE_URL = "/scores/c-major-scale.musicxml";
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
  play: $<HTMLButtonElement>("play"),
  stop: $<HTMLButtonElement>("stop"),
  next: $<HTMLButtonElement>("next"),
  tempo: $<HTMLInputElement>("tempo"),
  tempoVal: $<HTMLElement>("tempoVal"),
  cur: $<HTMLElement>("cur"),
  curDetail: $<HTMLElement>("curDetail"),
  mic: $<HTMLButtonElement>("mic"),
  bb: $<HTMLInputElement>("bb"),
  tol: $<HTMLInputElement>("tol"),
  tolVal: $<HTMLElement>("tolVal"),
  granularity: $<HTMLSelectElement>("granularity"),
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

let score: Score | null = null;
let scheduler: Scheduler | null = null;
let gating: GatingController | null = null;
let lastFrameAt = 0;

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
  setPlayLabel();
});

els.stop.addEventListener("click", () => {
  scheduler?.stop(); // seeks to 0 (fires onStep)
  gating?.reset();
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

// --- Boot -----------------------------------------------------------------
async function boot(): Promise<void> {
  try {
    const res = await fetch(SCORE_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    score = await renderer.load(xml);

    scheduler = new Scheduler(score.notes, Number(els.tempo.value), {
      onStep: (i) => {
        renderer.goTo(i); // keep the visual cursor in lockstep with the index
        matcher.reset(); // restart sustain timing for the new note
        updatePlayhead();
      },
      onEnd: () => {
        setPlayLabel();
        els.status.textContent = "Reached the end. Press Play to replay from the top.";
      },
    });

    // Gating: feeds on matcher verdicts, drives the scheduler's playhead.
    const notes = score.notes;
    gating = new GatingController(
      currentNote,
      (i) => measureStartIndex(notes, i),
      {
        advance: () => scheduler?.gateAdvance(),
        rewindTo: (target) => {
          // Clear colouring on the stretch we're replaying, then jump back.
          const from = scheduler?.index ?? target;
          for (let i = target; i <= from; i += 1) {
            renderer.colorNote(i, NOTE_DEFAULT_COLOR);
          }
          scheduler?.gateRewindTo(target);
        },
        onState: (index, state) => renderer.colorNote(index, STATE_COLOR[state]),
      },
      { mode: selectedMode(), minMissMs: MIN_MISS_MS },
    );
    scheduler.setGated(selectedMode() !== "off");
    els.granularity.disabled = selectedMode() !== "rewind";

    renderer.goTo(0);
    updatePlayhead();
  } catch (err) {
    els.score.textContent = `Could not load score: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }
}

requestAnimationFrame(idleSweep);
void boot();
