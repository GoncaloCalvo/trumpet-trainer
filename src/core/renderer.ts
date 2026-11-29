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

/** Spell the WRITTEN note letter from step + alter (so B♭ reads "B♭", not the
 *  enharmonic "A♯"). Null for an empty step (rests). */
function spellNoteName(step: string, alter: number): string | null {
  if (!step) return null;
  const acc = alter > 0 ? "♯".repeat(alter) : alter < 0 ? "♭".repeat(-alter) : "";
  return step + acc;
}

const SVG_NS = "http://www.w3.org/2000/svg";
/** Note-letter overlay tuning (in SVG user units; scaled per-note off the
 *  notehead box, so these are multipliers / fallbacks). */
const LABEL_COLOR = "#52525b"; // neutral slate — secondary to the black engraving
const LABEL_SIZE_FACTOR = 1.15; // font size relative to notehead height
const LABEL_GAP_FACTOR = 0.9; // gap below the note column, relative to font size

export class Renderer {
  private osmd: OpenSheetMusicDisplay;
  private container: HTMLElement;
  /** Source Note per playhead index (null for rests); used for colouring. */
  private sourceNotes: (Note | null)[] = [];
  /** Written note-letter per index (null for rests); for the name overlay. */
  private noteLabels: (string | null)[] = [];
  /** Whether the note-letter overlay is on (F-readability aid). */
  private noteNamesEnabled = false;
  /** Appended <text> label nodes, tracked so we can clear them. */
  private labelNodes: SVGTextElement[] = [];
  private resizeTimer = 0;

  constructor(container: HTMLElement) {
    this.container = container;
    // OSMD re-renders (and wipes our overlay) on resize/rotate — redraw the
    // labels after it settles.
    window.addEventListener("resize", () => {
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = window.setTimeout(() => this.drawNoteNames(), 250);
    });
    this.osmd = new OpenSheetMusicDisplay(container, {
      autoResize: true,
      backend: "svg",
      drawTitle: true,
      drawSubtitle: false,
      drawComposer: false,
      drawLyricist: false,
      drawCredits: false,
      // The MusicXML part name (e.g. "Melody") is drawn to the left of the first
      // system and cramps the first line on narrow/phone widths — and it's
      // redundant with the piece title shown in the UI. Drop it (and the
      // abbreviated name on later systems).
      drawPartNames: false,
      drawPartAbbreviations: false,
      followCursor: true, // auto-scroll/page-turn to keep the playhead in view (F-8)
    });
  }

  /** Load + render a MusicXML string, then return the parsed Score model. */
  async load(xml: string): Promise<Score> {
    await this.osmd.load(xml);
    this.osmd.render();
    // OSMD renders its sheet as element children; a placeholder/error string set
    // via textContent lingers as a stray text node above it. Drop those so only
    // the rendered score shows.
    for (const node of Array.from(this.container.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) node.remove();
    }
    const score = this.extractScore();
    this.osmd.cursor.reset();
    this.osmd.cursor.show();
    this.drawNoteNames(); // (re)apply the letter overlay if it's enabled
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
    this.noteLabels = [];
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
          this.noteLabels.push(null);
          notes.push({
            index, midi: NaN, step: "", alter: 0, octave: 0, name: "rest",
            startBeat, durationBeats, measure, isRest: true,
          });
        } else {
          this.sourceNotes.push(chosen);
          const { midi } = hzToMidiCents(chosen.Pitch.Frequency);
          const step = FUND_TO_STEP[chosen.Pitch.FundamentalNote] ?? "";
          const alter = Math.round(chosen.Pitch.AccidentalHalfTones);
          this.noteLabels.push(spellNoteName(step, alter));
          notes.push({
            index,
            midi,
            step,
            alter,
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
   * Toggle a written-letter overlay under each note (a reading aid). OSMD 2.0
   * has no native note-name feature, so we draw <text> into the rendered SVG,
   * positioned from each note's bounding box (scales with zoom). Best-effort —
   * a note that isn't laid out yet is skipped, never crashes the render (NFR-4).
   */
  setNoteNames(enabled: boolean): void {
    this.noteNamesEnabled = enabled;
    this.drawNoteNames();
  }

  private clearNoteNames(): void {
    for (const node of this.labelNodes) node.remove();
    this.labelNodes = [];
  }

  private drawNoteNames(): void {
    this.clearNoteNames();
    if (!this.noteNamesEnabled) return;

    // Pass 1: collect each labelled note's geometry (in SVG user units).
    interface LabelItem {
      label: string;
      svg: SVGSVGElement;
      cx: number; // notehead centre x
      bottom: number; // bottom of the whole note column (incl. stem)
      headH: number; // notehead height — sets a consistent font size
    }
    const items: LabelItem[] = [];

    for (let i = 0; i < this.sourceNotes.length; i += 1) {
      const note = this.sourceNotes[i];
      const label = this.noteLabels[i];
      if (!note || !label) continue;

      let g: SVGGElement | undefined;
      try {
        g = (
          this.osmd.EngravingRules.GNote(note) as unknown as {
            getSVGGElement?: () => SVGGElement | undefined;
          }
        )?.getSVGGElement?.();
      } catch {
        continue; // graphical note not available — skip silently
      }
      const svg = g?.ownerSVGElement;
      if (!g || !svg) continue;

      try {
        const gBox = g.getBBox();
        const head = g.querySelector<SVGGraphicsElement>(".vf-notehead");
        const headBox = head ? head.getBBox() : gBox;
        items.push({
          label,
          svg,
          cx: headBox.x + headBox.width / 2,
          bottom: gBox.y + gBox.height,
          headH: headBox.height,
        });
      } catch {
        continue; // not laid out (e.g. display:none) — skip
      }
    }
    if (items.length === 0) return;

    // One consistent size for the whole sheet (staff size doesn't vary).
    const fs = Math.max(8, items[0].headH * LABEL_SIZE_FACTOR);
    const gap = fs * LABEL_GAP_FACTOR;

    // Pass 2: split into systems (lines) and give each line a single baseline,
    // so labels sit at a uniform height under the staff rather than tracking each
    // note. A new line starts when the page SVG changes or x resets leftward.
    const flushLine = (start: number, end: number): void => {
      let baseline = -Infinity;
      for (let k = start; k < end; k += 1) baseline = Math.max(baseline, items[k].bottom);
      const y = baseline + gap;
      for (let k = start; k < end; k += 1) {
        const it = items[k];
        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("x", String(it.cx));
        text.setAttribute("y", String(y));
        text.setAttribute("text-anchor", "middle");
        text.setAttribute("fill", LABEL_COLOR);
        text.setAttribute("font-size", String(fs));
        text.setAttribute("font-family", "JetBrains Mono, ui-monospace, monospace");
        text.textContent = it.label;
        it.svg.appendChild(text);
        this.labelNodes.push(text);
      }
    };

    let lineStart = 0;
    for (let i = 1; i < items.length; i += 1) {
      const wrapped = items[i].svg !== items[i - 1].svg || items[i].cx < items[i - 1].cx - 1;
      if (wrapped) {
        flushLine(lineStart, i);
        lineStart = i;
      }
    }
    flushLine(lineStart, items.length);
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
