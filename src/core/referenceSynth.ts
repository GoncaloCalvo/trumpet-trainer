// referenceSynth — optional synthesized playback of the expected note (F-21), so
// the player can HEAR the target before/while playing it. Preview-on-arrival: the
// playhead lands on a pitched note → we sound that note once.
//
// Plays the SOUNDING pitch (what the mic would hear), so the tone the player
// hears is exactly the pitch they must produce. The caller passes the sounding
// MIDI (matcher.expectedSoundingMidi) so transposition stays in one place.
//
// HARD constraint (MDD §3.6 / §8): reference audio must NOT feed back into the
// matcher. We disabled getUserMedia echo cancellation for pitch accuracy, so we
// can't lean on it — instead the synth exposes `silentUntilMs`, a timestamp the
// mic loop honours by skipping matching while a tone (plus a short tail guard for
// speaker/room decay) is audible. Otherwise the reference tone for the next note
// would satisfy its own match and auto-advance, defeating gating.
//
// Own AudioContext, created lazily on first play (a user gesture — the toggle or
// Play). Kept separate from audioEngine so reference works with the mic off and
// never touches the capture graph.

import { midiToHz } from "./noteModel";

/** Tone shape — short, click-free, quiet enough to sit under live playing. */
const TONE_MS = 450; // sounded duration of a reference note
const TAIL_GUARD_MS = 90; // extra mute window after the tone for decay/reverb
const ATTACK_MS = 8; // quick fade-in to avoid a click
const RELEASE_MS = 60; // fade-out tail
const PEAK_GAIN = 0.18; // modest level

export class ReferenceSynth {
  private ctx: AudioContext | null = null;
  private osc: OscillatorNode | null = null;
  private gain: GainNode | null = null;
  /** performance.now() before which the mic loop should ignore frames. */
  private silentUntil = 0;

  /** True once enabled; gates whether arrivals actually sound. */
  enabled = false;

  /** Frames captured before this timestamp may contain our tone — skip matching. */
  get silentUntilMs(): number {
    return this.silentUntil;
  }

  /** Lazily create the context on a user gesture; resume if suspended (iOS). */
  private ensureContext(): AudioContext {
    if (!this.ctx) this.ctx = new AudioContext();
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  /**
   * Sound the given sounding-pitch note once. No-op when disabled. Marks the
   * matcher-mute window (tone + tail) from `nowMs` so the caller can suppress
   * matching for exactly as long as the tone is audible.
   */
  play(soundingMidi: number, nowMs: number): void {
    if (!this.enabled || Number.isNaN(soundingMidi)) return;
    const ctx = this.ensureContext();
    const t0 = ctx.currentTime;
    const toneSec = TONE_MS / 1000;

    this.stopNodes(); // cut any still-ringing previous tone

    const osc = ctx.createOscillator();
    osc.type = "triangle"; // softer than a pure sine, less harsh than a saw
    osc.frequency.value = midiToHz(soundingMidi);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(PEAK_GAIN, t0 + ATTACK_MS / 1000);
    gain.gain.setValueAtTime(PEAK_GAIN, t0 + toneSec - RELEASE_MS / 1000);
    gain.gain.linearRampToValueAtTime(0, t0 + toneSec);

    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + toneSec);
    osc.onended = () => {
      osc.disconnect();
      gain.disconnect();
      if (this.osc === osc) {
        this.osc = null;
        this.gain = null;
      }
    };

    this.osc = osc;
    this.gain = gain;
    this.silentUntil = nowMs + TONE_MS + TAIL_GUARD_MS;
  }

  /** Stop any sounding tone immediately and clear the mute window. */
  cancel(): void {
    this.stopNodes();
    this.silentUntil = 0;
  }

  private stopNodes(): void {
    if (this.osc) {
      this.osc.onended = null;
      try {
        this.osc.stop();
      } catch {
        /* already stopped */
      }
      this.osc.disconnect();
      this.osc = null;
    }
    this.gain?.disconnect();
    this.gain = null;
  }

  /** Release the AudioContext (e.g. on teardown). */
  async dispose(): Promise<void> {
    this.cancel();
    if (this.ctx) {
      await this.ctx.close();
      this.ctx = null;
    }
  }
}
