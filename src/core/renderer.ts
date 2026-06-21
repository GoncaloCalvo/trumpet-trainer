// renderer — OSMD wrapper. Owns notation rendering and the visual playhead
// (the OSMD cursor). Parses the loaded MusicXML once into our framework-agnostic
// Score model (the single source of truth for matching), then exposes simple
// cursor controls so the scheduler can drive the playhead index-by-index.
//
// M3 adds per-note colour feedback (F-7): the extraction pass keeps each step's
// source Note so colorNote(index, hex) can recolour it in place via OSMD's
// GraphicalNote.setColor — no re-render (SVG backend only). Index-aligned with
// the Score model, so the gatingController colours notes by playhead index.

import { Note, OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { hzToMidiCents, midiToName, Score, ScoreNote } from "./noteModel";

/** Default engraving colour (black) — used to clear hit/miss colouring. */
export const NOTE_DEFAULT_COLOR = "#000000";

// OSMD NoteEnum encodes the fundamental as its semitone offset within the octave.
const FUND_TO_STEP: Record<number, string> = {
  0: "C", 2: "D", 4: "E", 5: "F", 7: "G", 9: "A", 11: "B",
};

export class Renderer {
  private osmd: OpenSheetMusicDisplay;
  /** Source Note per playhead index (null for rests); used for colouring. */
  private sourceNotes: (Note | null)[] = [];

  constructor(container: HTMLElement) {
    this.osmd = new OpenSheetMusicDisplay(container, {
      autoResize: true,
      backend: "svg",
      drawTitle: true,
      followCursor: true, // auto-scroll/page-turn to keep the playhead in view (F-8)
    });
  }

  /** Load + render a MusicXML string, then return the parsed Score model. */
  async load(xml: string): Promise<Score> {
    await this.osmd.load(xml);
    this.osmd.render();
    const score = this.extractScore();
    this.osmd.cursor.reset();
    this.osmd.cursor.show();
    return score;
  }

  /**
   * Walk the cursor once to flatten the melody into ScoreNotes. One entry per
   * cursor step keeps the model index-aligned with the visual playhead. Stores
   * WRITTEN pitch (derived from OSMD's note frequency); transposition is the
   * matcher's job.
   */
  private extractScore(): Score {
    const cursor = this.osmd.cursor;
    cursor.reset();
    const iter = cursor.iterator;
    const notes: ScoreNote[] = [];
    this.sourceNotes = [];
    let index = 0;
    let startBeat = 0;

    while (!iter.EndReached) {
      const here = cursor.NotesUnderCursor();
      const measure = iter.CurrentMeasureIndex;
      // Monophonic (hard rule): take the first sounding note, else the rest.
      const chosen = here.find((n) => !n.isRest()) ?? here[0];

      if (chosen) {
        const durationBeats = chosen.Length.RealValue * 4; // whole-note frac → quarters
        if (chosen.isRest() || !chosen.Pitch) {
          this.sourceNotes.push(null); // rests are never coloured
          notes.push({
            index, midi: NaN, step: "", alter: 0, octave: 0, name: "rest",
            startBeat, durationBeats, measure, isRest: true,
          });
        } else {
          this.sourceNotes.push(chosen);
          const { midi } = hzToMidiCents(chosen.Pitch.Frequency);
          notes.push({
            index,
            midi,
            step: FUND_TO_STEP[chosen.Pitch.FundamentalNote] ?? "",
            alter: Math.round(chosen.Pitch.AccidentalHalfTones),
            octave: Math.floor(midi / 12) - 1,
            name: midiToName(midi),
            startBeat,
            durationBeats,
            measure,
            isRest: false,
          });
        }
        startBeat += durationBeats;
        index += 1;
      }
      cursor.next();
    }

    const title = this.osmd.Sheet?.TitleString || "Untitled";
    return { title, notes };
  }

  /** Move the playhead to a given step (reset + step forward; n is small). */
  goTo(index: number): void {
    const cursor = this.osmd.cursor;
    cursor.reset();
    for (let i = 0; i < index; i += 1) cursor.next();
    cursor.show();
  }

  /**
   * Recolour the notehead/stem at a playhead index (in place, no re-render).
   * No-op for rests or out-of-range indices. Best-effort: colouring must never
   * crash the render (NFR-4), so a failed lookup is swallowed.
   */
  colorNote(index: number, hex: string): void {
    const note = this.sourceNotes[index];
    if (!note) return;
    try {
      this.osmd.EngravingRules.GNote(note).setColor(hex, {
        applyToNoteheads: true,
        applyToStem: true,
        applyToBeams: true,
      });
    } catch {
      /* graphical note not laid out yet / unsupported — skip silently */
    }
  }

  /** Reset every note to the default engraving colour (clears hit/miss state). */
  clearColors(): void {
    for (let i = 0; i < this.sourceNotes.length; i += 1) {
      this.colorNote(i, NOTE_DEFAULT_COLOR);
    }
  }

  /**
   * Toggle auto-scroll/page-turn that keeps the playhead in view (F-8). On a
   * tall score the constant re-centring makes the page hard to read or pause,
   * so this lets the UI turn it off without a re-render.
   */
  setFollowCursor(enabled: boolean): void {
    this.osmd.FollowCursor = enabled;
  }

  showCursor(): void {
    this.osmd.cursor.show();
  }

  hideCursor(): void {
    this.osmd.cursor.hide();
  }
}
