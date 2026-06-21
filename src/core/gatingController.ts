// gatingController — the M3 link between matching and the playhead. It consumes
// one MatchResult per mic frame and, depending on the selected mode, drives the
// scheduler so the player cannot advance past a note they have not played.
//
// Model = "gate the clock" (see SESSION_STATE): the playhead parks on each
// pitched note; advancement is hit-driven, not time-driven.
//   - hold:   a miss does nothing — keep waiting on the current note.
//   - rewind: a sustained wrong note jumps back to the start of the current bar.
//   - off:    no gating (the scheduler free-runs at tempo; M2 play-along).
//
// Robustness: matcher reports "miss" the instant a single frame reads a confident
// wrong pitch, but YIN briefly flickers to a neighbour during note attacks. So a
// miss must PERSIST for `minMissMs` before it counts — otherwise rewind would
// fire on transients. Silence ("idle") never penalises; only a real wrong note.

import { ScoreNote } from "./noteModel";
import { MatchResult } from "./matcher";

export type GatingMode = "off" | "hold" | "rewind";

/** Per-note feedback for the renderer/UI (drives green/red colouring). */
export type NoteState = "current" | "hit" | "miss";

export interface GatingConfig {
  mode: GatingMode;
  /** A wrong pitch must persist this long before it counts as a miss. */
  minMissMs: number;
}

export interface GatingCallbacks {
  /** Hit: advance the playhead one note. */
  advance: () => void;
  /** Rewind: jump the playhead back to `index` (start of the current bar). */
  rewindTo: (index: number) => void;
  /** Report a feedback state for `index` (only fires on change). */
  onState: (index: number, state: NoteState) => void;
  /**
   * Fires once per debounced wrong-note episode on `index`. Unlike `onState`
   * (which dedups, so it shows at most one "miss" per note), this counts each
   * distinct attempt — the signal `statsRecorder` needs for per-note accuracy.
   */
  onMiss?: (index: number) => void;
}

export class GatingController {
  private lastIndex = -1;
  private lastState: NoteState | null = null;
  /** Already handled (hit/rewound) this note; wait for the index to change. */
  private settled = false;
  /** Timestamp the current wrong-pitch episode began (0 = none in progress). */
  private missSinceMs = 0;
  /** Whether the current wrong-pitch episode has already been counted (onMiss). */
  private missReported = false;

  constructor(
    private getNote: () => ScoreNote | null,
    private measureStartIndex: (index: number) => number,
    private cb: GatingCallbacks,
    public config: GatingConfig,
  ) {}

  /** Feed one matcher result + monotonic timestamp. No-op when mode is "off". */
  feed(result: MatchResult, nowMs: number): void {
    if (this.config.mode === "off") return;

    const note = this.getNote();
    if (!note || note.isRest) return; // rests aren't matchable; scheduler passes them

    if (note.index !== this.lastIndex) {
      this.lastIndex = note.index;
      this.lastState = null;
      this.settled = false;
      this.missSinceMs = 0;
      this.missReported = false;
      this.emit(note.index, "current");
    }

    if (this.settled) return; // hit/rewind already issued; awaiting the index change

    switch (result.status) {
      case "hit":
        this.settled = true;
        this.missSinceMs = 0;
        this.emit(note.index, "hit");
        this.cb.advance();
        break;

      case "miss": {
        if (this.missSinceMs === 0) this.missSinceMs = nowMs;
        if (nowMs - this.missSinceMs < this.config.minMissMs) break; // debounce transients
        if (!this.missReported) {
          this.missReported = true; // count this episode once, not every frame
          this.cb.onMiss?.(note.index);
        }
        this.emit(note.index, "miss");
        if (this.config.mode === "rewind") {
          const target = this.measureStartIndex(note.index);
          if (target < note.index) {
            this.settled = true; // guard against re-firing before the index moves
            this.cb.rewindTo(target);
          }
          // Already at the bar start → nowhere to rewind; behaves like hold.
        }
        break;
      }

      case "holding": // right pitch, not yet sustained
      case "idle": // silence / no confident pitch
        // Not a wrong note — end any miss episode so the next one counts afresh.
        this.missSinceMs = 0;
        this.missReported = false;
        break;
    }
  }

  setMode(mode: GatingMode): void {
    this.config.mode = mode;
    this.reset();
  }

  /** Forget per-note state — call when the playhead is moved externally. */
  reset(): void {
    this.lastIndex = -1;
    this.lastState = null;
    this.settled = false;
    this.missSinceMs = 0;
    this.missReported = false;
  }

  private emit(index: number, state: NoteState): void {
    if (state === this.lastState) return;
    this.lastState = state;
    this.cb.onState(index, state);
  }
}
