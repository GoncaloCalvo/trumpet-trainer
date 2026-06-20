// main.ts — M1 standalone validation page.
//
// Wires the framework-agnostic core (audioEngine → pitchDetector → matcher)
// to a tiny DOM UI: detected pitch vs. an auto-advancing expected-note sequence,
// with a live cents-tolerance slider and Bb-transpose toggle.
//
// Detection runs on the MAIN THREAD for M1 by design (validate first, optimise
// later). Each captured frame triggers one detectPitch() call here; that is the
// documented shortcut to revisit if main-thread cost becomes a problem.

import { AudioEngine } from "./core/audioEngine";
import { detectPitch } from "./core/pitchDetector";
import { Matcher } from "./core/matcher";
import { EXPECTED_SEQUENCE, hzToMidiCents, midiToName } from "./core/noteModel";

// --- Tunables --------------------------------------------------------------
const FRAME_SIZE = 2048; // ~43 ms @ 48 kHz
const MIN_HOLD_MS = 120; // sustain needed for a hit (debounce)
const CLARITY_GATE = 0.6; // reject low-confidence YIN estimates (noise/silence)
const SIGNAL_TIMEOUT_MS = 250; // clear "detected" display if frames go quiet

// --- DOM ------------------------------------------------------------------
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  toggle: $<HTMLButtonElement>("toggle"),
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
  hold: $<HTMLElement>("hold"),
  seq: $<HTMLElement>("seq"),
};

// --- State ----------------------------------------------------------------
const matcher = new Matcher({
  toleranceCents: Number(els.tol.value),
  bbTranspose: els.bb.checked,
  minHoldMs: MIN_HOLD_MS,
});
const engine = new AudioEngine();
let seqIndex = 0;
let lastFrameAt = 0;

// --- Sequence ribbon ------------------------------------------------------
function renderSeq(): void {
  els.seq.innerHTML = "";
  EXPECTED_SEQUENCE.forEach((n, i) => {
    const span = document.createElement("span");
    const sounding = matcher.expectedSoundingMidi(n);
    span.textContent = midiToName(sounding);
    if (i < seqIndex) span.className = "done";
    else if (i === seqIndex) span.className = "current";
    els.seq.appendChild(span);
  });
}

function updateExpected(): void {
  const n = EXPECTED_SEQUENCE[seqIndex];
  const sounding = matcher.expectedSoundingMidi(n);
  els.expNote.textContent = midiToName(sounding);
  els.expDetail.textContent = `written ${n.name}${
    matcher.config.bbTranspose ? " · Bb on" : " · Bb off"
  }`;
}

function advance(): void {
  seqIndex = (seqIndex + 1) % EXPECTED_SEQUENCE.length;
  matcher.reset();
  updateExpected();
  renderSeq();
}

// --- Detection per frame --------------------------------------------------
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

  const result = matcher.update(
    detectedMidi,
    detectedCents,
    EXPECTED_SEQUENCE[seqIndex],
    lastFrameAt,
  );

  els.verdict.className = `verdict ${result.status}`;
  els.verdict.textContent = {
    idle: "—",
    miss: "✗ wrong note",
    holding: "… hold it",
    hit: "✓ hit!",
  }[result.status];

  const holdPct = Math.min(1, result.heldMs / MIN_HOLD_MS);
  els.hold.style.width = `${Math.round(holdPct * 100)}%`;

  if (result.status === "hit") advance();
}

// Clear the detected readout when the mic goes quiet between frames.
function idleSweep(): void {
  if (engine.running && performance.now() - lastFrameAt > SIGNAL_TIMEOUT_MS) {
    els.detNote.textContent = "—";
    els.detDetail.textContent = "no signal";
    els.clarity.style.width = "0";
    els.verdict.className = "verdict idle";
    els.verdict.textContent = "—";
    els.hold.style.width = "0";
  }
  requestAnimationFrame(idleSweep);
}

// --- Controls -------------------------------------------------------------
els.tol.addEventListener("input", () => {
  matcher.config.toleranceCents = Number(els.tol.value);
  els.tolVal.textContent = els.tol.value;
});

els.bb.addEventListener("change", () => {
  matcher.config.bbTranspose = els.bb.checked;
  matcher.reset();
  updateExpected();
  renderSeq();
});

els.toggle.addEventListener("click", async () => {
  if (engine.running) {
    await engine.stop();
    els.toggle.textContent = "Start";
    els.toggle.classList.remove("stop");
    els.status.textContent = "Stopped. Mic released.";
    return;
  }

  els.toggle.disabled = true;
  els.status.textContent = "Requesting microphone…";
  try {
    await engine.start({ frameSize: FRAME_SIZE, onFrame });
    els.toggle.textContent = "Stop";
    els.toggle.classList.add("stop");
    els.status.textContent = `Listening @ ${engine.sampleRate} Hz. Play the sounding pitch shown as “Expected”.`;
  } catch (err) {
    els.status.textContent = `Could not start audio: ${
      err instanceof Error ? err.message : String(err)
    }`;
  } finally {
    els.toggle.disabled = false;
  }
});

// --- Boot -----------------------------------------------------------------
updateExpected();
renderSeq();
requestAnimationFrame(idleSweep);
