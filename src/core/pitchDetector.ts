// pitchDetector — monophonic fundamental-frequency estimation via the YIN
// algorithm (de Cheveigné & Kawahara, 2002).
//
// Written by hand rather than pulled from a library: M1 exists to prove the
// riskiest piece, the detector is small, and we don't want a black box in the
// audio hot path. If this underperforms on real trumpet tone, `pitchy` (McLeod)
// is a drop-in replacement behind the same `detectPitch` signature.
//
// ⚠ CANONICAL REFERENCE — as of M8a, detection runs OFF the main thread, inside
//   the AudioWorklet. The actual runtime copy is a hand-port in
//   `public/capture-processor.js` (worklets can't import bundled modules and must
//   load identically in dev/prod across browsers, so it's self-contained). This
//   typed version is the documented source of truth: if you change the algorithm
//   here, mirror it there (and vice-versa). Kept as a core module per the
//   architecture; safe to unit-test against.

export interface PitchResult {
  /** Estimated fundamental in Hz, or 0 if no confident pitch was found. */
  frequency: number;
  /** 0..1 confidence (1 - YIN dip value). 0 when nothing was found. */
  clarity: number;
}

export interface PitchOptions {
  /** YIN absolute threshold; lower = stricter. 0.10–0.20 is typical. */
  threshold?: number;
  /** Reject fundamentals below this (Hz). */
  minFrequency?: number;
  /** Reject fundamentals above this (Hz). */
  maxFrequency?: number;
}

const DEFAULTS: Required<PitchOptions> = {
  threshold: 0.15,
  minFrequency: 70, // below trumpet sounding range, with headroom
  maxFrequency: 1600,
};

export function detectPitch(
  buffer: Float32Array,
  sampleRate: number,
  options: PitchOptions = {},
): PitchResult {
  const { threshold, minFrequency, maxFrequency } = { ...DEFAULTS, ...options };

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

  // Step 3: absolute threshold — first dip below `threshold`, descending to its
  // local minimum. Constrain the search to the allowed frequency range.
  const tauMin = Math.max(1, Math.floor(sampleRate / maxFrequency));
  const tauMax = Math.min(W - 1, Math.floor(sampleRate / minFrequency));

  let tauEstimate = -1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (yin[tau] < threshold) {
      while (tau + 1 <= tauMax && yin[tau + 1] < yin[tau]) tau++;
      tauEstimate = tau;
      break;
    }
  }
  if (tauEstimate === -1) return { frequency: 0, clarity: 0 };

  // Step 4: parabolic interpolation around the dip for sub-sample precision.
  const betterTau = parabolicInterpolation(yin, tauEstimate);
  const frequency = sampleRate / betterTau;
  if (frequency < minFrequency || frequency > maxFrequency) {
    return { frequency: 0, clarity: 0 };
  }

  const clarity = Math.max(0, Math.min(1, 1 - yin[tauEstimate]));
  return { frequency, clarity };
}

function parabolicInterpolation(arr: Float32Array, tau: number): number {
  if (tau <= 0 || tau >= arr.length - 1) return tau;
  const s0 = arr[tau - 1];
  const s1 = arr[tau];
  const s2 = arr[tau + 1];
  const denom = 2 * (2 * s1 - s2 - s0);
  if (denom === 0) return tau;
  const adjustment = (s2 - s0) / denom;
  return Number.isFinite(adjustment) ? tau + adjustment : tau;
}
