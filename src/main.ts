// main.ts — M2 app shell: bundled score rendered by OSMD, a playhead advanced by
// the scheduler at tempo (auto + manual step), with the M1 mic readout folded in
// as a PASSIVE live display. Pitch does not gate the playhead yet — matcher →
// gating wiring is M3. This file is the only place the framework-agnostic core
// (renderer / scheduler / audioEngine / pitchDetector / matcher) is glued to DOM.

import { Renderer } from "./core/renderer";
import { Scheduler } from "./core/scheduler";
import { AudioEngine } from "./core/audioEngine";
import { detectPitch } from "./core/pitchDetector";
import { Matcher } from "./core/matcher";
import { hzToMidiCents, midiToName, Score, ScoreNote } from "./core/noteModel";

// --- Tunables --------------------------------------------------------------
const SCORE_URL = "/scores/c-major-scale.musicxml";
const FRAME_SIZE = 2048; // ~43 ms @ 48 kHz
const MIN_HOLD_MS = 120; // sustain needed before "hit" shows (display only in M2)
const CLARITY_GATE = 0.6; // reject low-confidence YIN estimates (noise/silence)
const SIGNAL_TIMEOUT_MS = 250; // clear "detected" display when frames go quiet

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
let lastFrameAt = 0;

function currentNote(): ScoreNote | null {
  if (!score || !scheduler) return null;
  return score.notes[scheduler.index] ?? null;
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

els.play.addEventListener("click", () => {
  if (!scheduler) return;
  if (scheduler.isPlaying) scheduler.pause();
  else scheduler.play();
  setPlayLabel();
});

els.stop.addEventListener("click", () => {
  scheduler?.stop();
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

els.mic.addEventListener("click", async () => {
  if (engine.running) {
    await engine.stop();
    els.mic.textContent = "Start mic";
    els.mic.classList.remove("stop");
    els.status.textContent = "Mic stopped. Device released.";
    return;
  }

  els.mic.disabled = true;
  els.status.textContent = "Requesting microphone…";
  try {
    await engine.start({ frameSize: FRAME_SIZE, onFrame });
    els.mic.textContent = "Stop mic";
    els.mic.classList.add("stop");
    els.status.textContent = `Listening @ ${engine.sampleRate} Hz. Detection is passive — it does not move the playhead.`;
  } catch (err) {
    els.status.textContent = `Could not start audio: ${
      err instanceof Error ? err.message : String(err)
    }`;
  } finally {
    els.mic.disabled = false;
  }
});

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
