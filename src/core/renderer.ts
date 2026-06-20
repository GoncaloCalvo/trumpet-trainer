// renderer — OSMD wrapper. Owns notation rendering and the visual playhead
// (the OSMD cursor). Parses the loaded MusicXML once into our framework-agnostic
// Score model (the single source of truth for matching), then exposes simple
// cursor controls so the scheduler can drive the playhead index-by-index.
//
// M2 scope: render + moving playhead + follow-scroll. Per-note green/red colour
// states are an M3 (gating) concern and are intentionally not wired here yet.

import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { hzToMidiCents, midiToName, Score, ScoreNote } from "./noteModel";

// OSMD NoteEnum encodes the fundamental as its semitone offset within the octave.
const FUND_TO_STEP: Record<number, string> = {
  0: "C", 2: "D", 4: "E", 5: "F", 7: "G", 9: "A", 11: "B",
};

export class Renderer {
  private osmd: OpenSheetMusicDisplay;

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
          notes.push({
            index, midi: NaN, step: "", alter: 0, octave: 0, name: "rest",
            startBeat, durationBeats, measure, isRest: true,
          });
        } else {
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

  showCursor(): void {
    this.osmd.cursor.show();
  }

  hideCursor(): void {
    this.osmd.cursor.hide();
  }
}
