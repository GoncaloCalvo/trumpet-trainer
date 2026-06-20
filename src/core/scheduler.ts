// scheduler — advances the playhead over the score at a chosen tempo. Owns the
// authoritative playhead index and the per-note dwell timing; it is framework-
// and render-agnostic (it only emits index changes via callbacks). main.ts keeps
// the OSMD cursor in lockstep by calling renderer.goTo(index) from onStep.
//
// M3 gating ("gate the clock" model): when `gated` is on, the tempo timer no
// longer auto-advances PITCHED notes — the playhead parks on each note until the
// gatingController calls gateAdvance() (a hit) or gateRewindTo() (a miss in
// rewind mode). Rests have no pitch to match, so the timer still passes them at
// tempo. Ungated (mode "off") = the original M2 free-running play-along.
//
// Timing: bpm counts quarter-note beats per minute, so a note dwells for
// durationBeats * (60000 / bpm) ms. Under gating this clock only paces rests
// (and, later, reference audio); pitched advancement is self-paced by the player.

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
  private gated = false;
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

  get isGated(): boolean {
    return this.gated;
  }

  /** Tempo change applies from the next note (no mid-note restart). */
  setBpm(bpm: number): void {
    this.bpm = bpm;
  }

  /**
   * Enable/disable gating. When on, pitched notes wait for gateAdvance() instead
   * of auto-advancing; rests still pass on the tempo timer. Re-arms the current
   * note's timing immediately so a mid-play mode switch takes effect now.
   */
  setGated(on: boolean): void {
    if (this.gated === on) return;
    this.gated = on;
    if (this.playing) {
      this.clearTimer();
      this.scheduleAdvance();
    }
  }

  /** Gating hit: advance one note now (no-op unless gated + playing). */
  gateAdvance(): void {
    if (!this.playing || !this.gated) return;
    this.clearTimer();
    this.advanceOrEnd();
  }

  /** Gating miss (rewind mode): jump the playhead back to `index` and re-park. */
  gateRewindTo(index: number): void {
    if (!this.gated) return;
    this.clearTimer();
    this.seek(index);
    if (this.playing) this.scheduleAdvance();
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
    // Gated: a pitched note parks here until the gate advances it. Rests have no
    // pitch to play, so they keep flowing on the tempo timer.
    if (this.gated && !note.isRest) return;
    const ms = (note.durationBeats * 60000) / this.bpm;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.advanceOrEnd();
    }, ms);
  }

  private advanceOrEnd(): void {
    if (this.atEnd) {
      this.playing = false;
      this.cb.onEnd();
      return;
    }
    this.seek(this.idx + 1);
    this.scheduleAdvance();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
