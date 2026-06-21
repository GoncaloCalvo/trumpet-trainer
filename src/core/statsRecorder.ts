// statsRecorder — accumulates per-session practice metrics (MDD §5.3, F-23) and
// emits a payload to persist. Framework-agnostic: it consumes two discrete
// signals from the gatingController (a note cleared, a wrong-note episode) and
// knows nothing about the network — main.ts flushes the returned payload.
//
// Accuracy (locked with the user): per-note PARTIAL CREDIT. A note's score is
// 1/(1+misses) — clean first try = 1.0, one miss before nailing it = 0.5, two =
// 0.33 — averaged across notes. Rewards a clean run but still credits eventual
// success, and naturally penalises repeated misses. The raw counts are sent too
// so the figure can be recomputed/re-blended later.
//
// NFR-2: these derived numbers are the ONLY thing that leaves the device.

export interface SessionMeta {
  pieceId: number;
  tempoBpm: number;
  gatingMode: "hold" | "rewind"; // off-mode runs have no hit/miss, so aren't recorded
  toleranceCents: number;
  bbTranspose: boolean;
}

export interface MissEventPayload {
  noteIndex: number;
  count: number;
}

export interface SessionPayload extends SessionMeta {
  accuracyPct: number;
  longestStreak: number;
  durationSec: number;
  cleanNotes: number;
  totalNotes: number;
  totalMisses: number;
  missEvents: MissEventPayload[];
}

// Skip trivially short runs (a stray Play→Stop) so they don't clutter history.
const MIN_NOTES = 3;

export class StatsRecorder {
  private active = false;
  private meta: SessionMeta | null = null;
  private startMs = 0;
  // Misses since the current note was last cleared (drives its credit); reset
  // when it clears, so a looped/rewound revisit starts fresh.
  private pending = new Map<number, number>();
  // Cumulative misses per note across the whole session (for "most-missed").
  private missTally = new Map<number, number>();
  private creditSum = 0;
  private cleanNotes = 0;
  private totalNotes = 0;
  private totalMisses = 0;
  private streak = 0;
  private longestStreak = 0;

  get isActive(): boolean {
    return this.active;
  }

  /** Start a fresh session. Clears all accumulators. */
  begin(meta: SessionMeta, nowMs: number): void {
    this.meta = meta;
    this.startMs = nowMs;
    this.active = true;
    this.pending.clear();
    this.missTally.clear();
    this.creditSum = 0;
    this.cleanNotes = 0;
    this.totalNotes = 0;
    this.totalMisses = 0;
    this.streak = 0;
    this.longestStreak = 0;
  }

  /** One debounced wrong-note episode on `index` (gatingController.onMiss). */
  recordMiss(index: number): void {
    if (!this.active) return;
    this.totalMisses++;
    this.pending.set(index, (this.pending.get(index) ?? 0) + 1);
    this.missTally.set(index, (this.missTally.get(index) ?? 0) + 1);
  }

  /** `index` was cleared (a hit). Finalises its partial-credit contribution. */
  recordClear(index: number): void {
    if (!this.active) return;
    const misses = this.pending.get(index) ?? 0;
    this.creditSum += 1 / (1 + misses);
    this.totalNotes++;
    if (misses === 0) {
      this.cleanNotes++;
      this.streak++;
      if (this.streak > this.longestStreak) this.longestStreak = this.streak;
    } else {
      this.streak = 0; // streak = consecutive first-try-clean notes
    }
    this.pending.delete(index);
  }

  /**
   * Stop recording and return the payload to persist, or null if the run was
   * too short to be worth saving (below MIN_NOTES). Either way the recorder is
   * left inactive.
   */
  finish(nowMs: number): SessionPayload | null {
    const wasActive = this.active;
    this.active = false;
    if (!wasActive || !this.meta || this.totalNotes < MIN_NOTES) return null;
    return {
      ...this.meta,
      accuracyPct: (this.creditSum / this.totalNotes) * 100,
      longestStreak: this.longestStreak,
      durationSec: Math.max(0, Math.round((nowMs - this.startMs) / 1000)),
      cleanNotes: this.cleanNotes,
      totalNotes: this.totalNotes,
      totalMisses: this.totalMisses,
      missEvents: [...this.missTally.entries()]
        .map(([noteIndex, count]) => ({ noteIndex, count }))
        .sort((a, b) => b.count - a.count),
    };
  }

  /** Drop the current session without producing a payload. */
  cancel(): void {
    this.active = false;
  }
}
