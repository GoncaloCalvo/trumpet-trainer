// scheduler — advances the playhead over the score at a chosen tempo. Owns the
// authoritative playhead index and the per-note dwell timing; it is framework-
// and render-agnostic (it only emits index changes via callbacks). main.ts keeps
// the OSMD cursor in lockstep by calling renderer.goTo(index) from onStep.
//
// M2: tempo-driven auto-advance plus manual single-step. Mic/gating is NOT wired
// here — a miss does not hold or rewind yet (that is M3).
//
// Timing: bpm counts quarter-note beats per minute, so a note dwells for
// durationBeats * (60000 / bpm) ms. This is the "rough timing" clock; the actual
// match timing window will derive from it in M3.

import { ScoreNote } from "./noteModel";

export interface SchedulerCallbacks {
  /** Playhead moved to `index`. */
  onStep: (index: number) => void;
  /** Reached the final note and auto-play stopped. */
  onEnd: () => void;
}

export class Scheduler {
  private idx = 0;
  private playing = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private notes: ScoreNote[],
    private bpm: number,
    private cb: SchedulerCallbacks,
  ) {}

  get index(): number {
    return this.idx;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  private get atEnd(): boolean {
    return this.idx >= this.notes.length - 1;
  }

  /** Tempo change applies from the next note (no mid-note restart). */
  setBpm(bpm: number): void {
    this.bpm = bpm;
  }

  play(): void {
    if (this.playing || this.notes.length === 0) return;
    if (this.atEnd) this.seek(0); // replay from the top if parked at the end
    this.playing = true;
    this.scheduleAdvance();
  }

  pause(): void {
    this.playing = false;
    this.clearTimer();
  }

  stop(): void {
    this.playing = false;
    this.clearTimer();
    this.seek(0);
  }

  /** Manual non-tempo advance for M2 validation; pauses auto-play. */
  step(): void {
    this.pause();
    if (this.idx < this.notes.length - 1) this.seek(this.idx + 1);
  }

  private seek(i: number): void {
    this.idx = i;
    this.cb.onStep(i);
  }

  private scheduleAdvance(): void {
    const note = this.notes[this.idx];
    const ms = (note.durationBeats * 60000) / this.bpm;
    this.timer = setTimeout(() => {
      if (this.atEnd) {
        this.playing = false;
        this.cb.onEnd();
        return;
      }
      this.seek(this.idx + 1);
      this.scheduleAdvance();
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
