// noteModel — the single source of truth for "what should sound when".
//
// Per the hard rules, the model stores WRITTEN pitch only; any Bb transpose is
// applied later, at match time, in the matcher. M2 populates the model from a
// parsed MusicXML score (see renderer.extractScore), one ScoreNote per cursor
// step so the note list and the OSMD playhead stay index-aligned.

export const NOTE_NAMES = [
  "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
] as const;

/** A note as written on the page (concert/transpose decisions live in matcher). */
export interface WrittenNote {
  /** MIDI number of the written pitch (e.g. C4 = 60). */
  midi: number;
  /** Display label, e.g. "C4". */
  name: string;
}

/** MIDI number → name with octave, e.g. 60 → "C4". */
export function midiToName(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[pc]}${octave}`;
}

/** Build a WrittenNote from a MIDI number. */
export function note(midi: number): WrittenNote {
  return { midi, name: midiToName(midi) };
}

/** Convert a frequency (Hz) to the nearest MIDI note and cents deviation. */
export function hzToMidiCents(hz: number): { midi: number; cents: number } {
  const midiFloat = 69 + 12 * Math.log2(hz / 440);
  const midi = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midi) * 100);
  return { midi, cents };
}

/** MIDI number → frequency (Hz). Handy for reference tones / debugging. */
export function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// ---------------------------------------------------------------------------
// Score model (MDD §6.1): the flattened, ordered melody parsed from MusicXML.
// One ScoreNote per playhead step. `midi` is the WRITTEN pitch — the matcher
// applies any transposition at compare time. Rests are kept (isRest) so the
// playhead can dwell on them; they are never matchable.
// ---------------------------------------------------------------------------

export interface ScoreNote {
  /** Position in the flattened melody; matches the OSMD cursor step. */
  index: number;
  /** MIDI of the WRITTEN pitch (NaN for rests). */
  midi: number;
  /** Letter name C..B (empty for rests). */
  step: string;
  /** Chromatic alteration in semitones: -1 flat, +1 sharp, 0 natural. */
  alter: number;
  /** Octave of the written pitch (0 for rests). */
  octave: number;
  /** Display label, e.g. "C4" or "rest". */
  name: string;
  /** Cumulative quarter-note beats from the start of the score. */
  startBeat: number;
  /** Duration in quarter-note beats. */
  durationBeats: number;
  /** 0-based measure index. */
  measure: number;
  /** True for rests (no pitch to match). */
  isRest: boolean;
}

export interface Score {
  title: string;
  notes: ScoreNote[];
}

/**
 * Index of the first note in the same measure as `index` — the rewind target for
 * measure-granularity gating (MDD §6.6). Returns `index` itself if it already
 * starts the bar (or is out of range).
 */
export function measureStartIndex(notes: ScoreNote[], index: number): number {
  const measure = notes[index]?.measure;
  if (measure === undefined) return index;
  let i = index;
  while (i > 0 && notes[i - 1].measure === measure) i -= 1;
  return i;
}

/**
 * Number of measures in the score (highest 0-based measure index + 1). Used to
 * populate the section-select dropdowns (F-20).
 */
export function measureCount(notes: ScoreNote[]): number {
  if (notes.length === 0) return 0;
  return notes[notes.length - 1].measure + 1;
}

/** First note index in measure `m` (the section-start target). -1 if none. */
export function measureFirstIndex(notes: ScoreNote[], m: number): number {
  return notes.findIndex((n) => n.measure === m);
}

/** Last note index in measure `m` (the section-end target). -1 if none. */
export function measureLastIndex(notes: ScoreNote[], m: number): number {
  for (let i = notes.length - 1; i >= 0; i -= 1) {
    if (notes[i].measure === m) return i;
  }
  return -1;
}
