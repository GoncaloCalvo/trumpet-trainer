// matcher — compares the expected (written) note against the detected pitch.
//
// This is the SINGLE point where transposition is applied (hard rule). The note
// model stores written pitch; we convert to sounding pitch here so the Bb toggle
// can flip without re-parsing anything.
//
// A note counts as a HIT when:
//   detectedMidi === expectedSoundingMidi   (exact octave — v1 rule)
//   AND |cents| <= toleranceCents            (slider value)
//   AND it has been sustained >= minHoldMs   (debounce, rejects transients)
// A confidence gate (in main.ts) rejects silence/noise before we ever get here.

import { WrittenNote } from "./noteModel";

/** Semitones a written trumpet pitch sounds below concert (major second). */
export const BB_TRANSPOSE_SEMITONES = 2;

export interface MatcherConfig {
  toleranceCents: number;
  /** Default ON for trumpet (hard rule). */
  bbTranspose: boolean;
  /** Sustain required before a hit registers. */
  minHoldMs: number;
}

export type MatchStatus =
  | "idle" // no confident pitch detected
  | "miss" // wrong note / out of tolerance
  | "holding" // right note, not yet sustained long enough
  | "hit"; // right note, sustained — advance

export interface MatchResult {
  status: MatchStatus;
  /** Sounding MIDI the player must produce for the current expected note. */
  expectedSoundingMidi: number;
  /** How long the correct pitch has been held (ms); 0 unless holding/hit. */
  heldMs: number;
}

export class Matcher {
  private heldMidi: number | null = null;
  private heldSinceMs = 0;

  constructor(public config: MatcherConfig) {}

  /** Convert a written note to the pitch the mic should hear. */
  expectedSoundingMidi(expected: WrittenNote): number {
    return this.config.bbTranspose
      ? expected.midi - BB_TRANSPOSE_SEMITONES
      : expected.midi;
  }

  /**
   * Feed one detection. `detectedMidi` is null when no confident pitch exists.
   * `nowMs` should be a monotonic timestamp (performance.now()).
   */
  update(
    detectedMidi: number | null,
    detectedCents: number,
    expected: WrittenNote,
    nowMs: number,
  ): MatchResult {
    const target = this.expectedSoundingMidi(expected);

    const inTune =
      detectedMidi !== null &&
      detectedMidi === target &&
      Math.abs(detectedCents) <= this.config.toleranceCents;

    if (!inTune) {
      this.heldMidi = null;
      return {
        status: detectedMidi === null ? "idle" : "miss",
        expectedSoundingMidi: target,
        heldMs: 0,
      };
    }

    // Correct pitch — track sustain.
    if (this.heldMidi !== target) {
      this.heldMidi = target;
      this.heldSinceMs = nowMs;
    }
    const heldMs = nowMs - this.heldSinceMs;

    return {
      status: heldMs >= this.config.minHoldMs ? "hit" : "holding",
      expectedSoundingMidi: target,
      heldMs,
    };
  }

  /** Clear sustain state — call when advancing to the next note. */
  reset(): void {
    this.heldMidi = null;
    this.heldSinceMs = 0;
  }
}
