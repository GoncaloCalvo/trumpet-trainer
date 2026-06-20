// noteModel — the single source of truth for "what should sound when".
//
// For M1 there is no MusicXML yet: the "score" is a hardcoded sequence of written
// notes. Per the hard rules, the model stores WRITTEN pitch only; any Bb transpose
// is applied later, at match time, in the matcher.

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
// M1 hardcoded "score": a C-major scale written C4 → C5, then back down.
// With Bb transpose ON (default), the matcher expects these to SOUND a major
// second lower, so to pass you sing/play the sounding pitches (Bb3, C4, D4 ...).
// Toggle Bb OFF to match the written pitches directly.
// ---------------------------------------------------------------------------
const C_MAJOR_UP = [60, 62, 64, 65, 67, 69, 71, 72]; // C4 D4 E4 F4 G4 A4 B4 C5
export const EXPECTED_SEQUENCE: WrittenNote[] = [
  ...C_MAJOR_UP,
  ...C_MAJOR_UP.slice(0, -1).reverse(), // back down, no repeated top note
].map(note);
