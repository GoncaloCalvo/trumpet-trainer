// AudioWorklet capture + pitch processor.
//
// Why this is plain JS in `public/` rather than a bundled TS module:
// AudioWorklet processors run in a separate global scope (AudioWorkletGlobalScope)
// and must be loaded as a standalone module URL. Keeping it here means Vite serves
// it untouched, which loads identically in dev and prod across every browser —
// avoiding the worklet-bundling friction that differs between Vite serve/build.
// It is intentionally self-contained (no imports).
//
// M8a: pitch detection now runs HERE, off the main thread (NFR-1), so YIN no
// longer contends with OSMD layout on the main thread. Each full frame is run
// through YIN and only the tiny {frequency, clarity} result is posted to main.
//
// ⚠ The YIN code below is a hand-port of src/core/pitchDetector.ts and MUST be
//   kept in sync with it. That file is the canonical, typed, documented version
//   (rationale + interfaces live there); this is the runtime copy for the worklet
//   scope. If you change the algorithm, change both.

const YIN_THRESHOLD = 0.15; // absolute threshold; lower = stricter
const MIN_FREQUENCY = 70; // below trumpet sounding range, with headroom
const MAX_FREQUENCY = 1600;

function parabolicInterpolation(arr, tau) {
  if (tau <= 0 || tau >= arr.length - 1) return tau;
  const s0 = arr[tau - 1];
  const s1 = arr[tau];
  const s2 = arr[tau + 1];
  const denom = 2 * (2 * s1 - s2 - s0);
  if (denom === 0) return tau;
  const adjustment = (s2 - s0) / denom;
  return Number.isFinite(adjustment) ? tau + adjustment : tau;
}

// Returns { frequency, clarity }; frequency 0 / clarity 0 when no confident pitch.
function detectPitch(buffer, rate) {
  // Integration window: half the frame so x[i + tau] stays in bounds.
  const W = buffer.length >> 1;
  if (W < 2) return { frequency: 0, clarity: 0 };

  const yin = new Float32Array(W);

  // Step 1: difference function d(tau).
  for (let tau = 1; tau < W; tau++) {
    let sum = 0;
    for (let i = 0; i < W; i++) {
      const delta = buffer[i] - buffer[i + tau];
      sum += delta * delta;
    }
    yin[tau] = sum;
  }

  // Step 2: cumulative mean normalized difference d'(tau).
  yin[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau < W; tau++) {
    runningSum += yin[tau];
    yin[tau] = runningSum > 0 ? (yin[tau] * tau) / runningSum : 1;
  }

  // Step 3: absolute threshold — first dip below threshold, descending to its
  // local minimum, constrained to the allowed frequency range.
  const tauMin = Math.max(1, Math.floor(rate / MAX_FREQUENCY));
  const tauMax = Math.min(W - 1, Math.floor(rate / MIN_FREQUENCY));

  let tauEstimate = -1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (yin[tau] < YIN_THRESHOLD) {
      while (tau + 1 <= tauMax && yin[tau + 1] < yin[tau]) tau++;
      tauEstimate = tau;
      break;
    }
  }
  if (tauEstimate === -1) return { frequency: 0, clarity: 0 };

  // Step 4: parabolic interpolation around the dip for sub-sample precision.
  const betterTau = parabolicInterpolation(yin, tauEstimate);
  const frequency = rate / betterTau;
  if (frequency < MIN_FREQUENCY || frequency > MAX_FREQUENCY) {
    return { frequency: 0, clarity: 0 };
  }

  const clarity = Math.max(0, Math.min(1, 1 - yin[tauEstimate]));
  return { frequency, clarity };
}

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.frameSize = opts.frameSize || 2048;
    this.buffer = new Float32Array(this.frameSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    // No connected input this quantum (e.g. mic warming up) — keep alive.
    if (!input || input.length === 0 || !input[0]) return true;

    const channel = input[0]; // monophonic: first channel only
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.offset++] = channel[i];
      if (this.offset >= this.frameSize) {
        // `sampleRate` is a global in AudioWorkletGlobalScope.
        const result = detectPitch(this.buffer, sampleRate);
        this.port.postMessage(result);
        this.offset = 0;
      }
    }
    return true; // keep processor alive until the node is torn down
  }
}

registerProcessor("capture-processor", CaptureProcessor);
