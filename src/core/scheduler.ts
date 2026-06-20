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
// M4 section/loop (F-20): the playhead is bounded to [startIdx, endIdx] instead
// of the whole score. setRange picks the active stretch (mapped from measures in
// main.ts); setLoop makes reaching the end jump back to startIdx instead of
// stopping. Loop-back is centralised in advanceOrEnd, so it applies to BOTH the
// tempo timer (off mode) and gateAdvance (a gated hit on the last note).
//
// Timing: bpm counts quarter-note beats per minute, so a note dwells for
// durationBeats * (60000 / bpm) ms. Under gating this clock only paces rests
// (and reference audio); pitched advancement is self-paced by the player.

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
  private looping = false;
  private startIdx = 0;
  private endIdx: number;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private notes: ScoreNote[],
    private bpm: number,
    private cb: SchedulerCallbacks,
  ) {
    this.endIdx = Math.max(0, notes.length - 1);
  }

  get index(): number {
    return this.idx;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  private get atRangeEnd(): boolean {
    return this.idx >= this.endIdx;
  }

  get isGated(): boolean {
    return this.gated;
  }

  /** Tempo change applies from the next note (no mid-note restart). */
  setBpm(bpm: number): void {
    this.bpm = bpm;
  }

  /**
   * Bound the playhead to [start, end] (inclusive indices). Used by section
   * select (F-20). Clamps to the score, keeps start <= end, and pulls the
   * playhead inside the new range if it fell outside. Re-arms timing if playing.
   */
  setRange(start: number, end: number): void {
    const last = Math.max(0, this.notes.length - 1);
    this.startIdx = Math.min(Math.max(0, start), last);
    this.endIdx = Math.min(Math.max(this.startIdx, end), last);
    if (this.idx < this.startIdx || this.idx > this.endIdx) {
      this.clearTimer();
      this.seek(this.startIdx);
      if (this.playing) this.scheduleAdvance();
    }
  }

  get rangeStart(): number {
    return this.startIdx;
  }

  /** When on, reaching the range end loops back to the start instead of ending. */
  setLoop(on: boolean): void {
    this.looping = on;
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
    if (this.atRangeEnd) this.seek(this.startIdx); // replay the section if parked at its end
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
    this.seek(this.startIdx);
  }

  /** Manual non-tempo advance for M2 validation; pauses auto-play. */
  step(): void {
    this.pause();
    if (this.idx < this.endIdx) this.seek(this.idx + 1);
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
    if (this.atRangeEnd) {
      if (this.looping) {
        this.seek(this.startIdx); // loop the section instead of stopping (F-20)
        this.scheduleAdvance();
        return;
      }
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
