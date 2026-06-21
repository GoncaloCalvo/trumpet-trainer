// audioEngine — mic capture, AudioContext lifecycle, worklet wiring, teardown.
//
// Hard rules honoured here:
//  - AudioContext is created/resumed only from a user gesture (start() is called
//    from the Start button click). iOS Safari starts suspended; we resume.
//  - The mic stream is fully torn down on stop() to release the device.
//  - Raw audio never leaves the device — only derived {frequency, clarity}
//    results cross from the worklet to a main-thread callback.
//
// M8a: pitch detection runs IN the worklet (off the main thread, NFR-1), so the
// worklet now posts pitch RESULTS rather than raw frames. Also hardened for
// mobile: iOS suspends the context on interruptions (calls, backgrounding, route
// changes) and does not always auto-resume, leaving an armed-but-dead mic. We
// resume on return-to-foreground and report state changes so the UI can prompt.

const WORKLET_URL = "/capture-processor.js"; // served verbatim from public/

/** Derived pitch estimate posted per frame by the worklet. */
export interface PitchFrame {
  /** Estimated fundamental in Hz, or 0 if no confident pitch was found. */
  frequency: number;
  /** 0..1 confidence. 0 when nothing was found. */
  clarity: number;
}

export interface AudioEngineOptions {
  /** Samples per analysis frame. ~2048 ≈ 43 ms @ 48 kHz. */
  frameSize?: number;
  /** Called per frame with the worklet's pitch estimate. */
  onPitch: (frame: PitchFrame) => void;
  /**
   * Called when the context's running state flips (mobile interruptions).
   * `suspended` is true when audio has paused, false once it resumes.
   */
  onInterruption?: (suspended: boolean) => void;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private opts: AudioEngineOptions | null = null;

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 0;
  }

  get running(): boolean {
    return this.ctx !== null;
  }

  /** True when armed but the context is currently suspended (interruption). */
  get suspended(): boolean {
    return this.ctx?.state === "suspended";
  }

  async start(options: AudioEngineOptions): Promise<void> {
    if (this.ctx) return; // already running

    this.opts = options;
    const frameSize = options.frameSize ?? 2048;

    const ctx = new AudioContext();
    this.ctx = ctx;
    if (ctx.state === "suspended") await ctx.resume();

    // Disable browser DSP — AGC/noise-suppression/echo-cancel distort the
    // fundamental and hurt pitch detection.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    // The permission flow can re-suspend the context on iOS — resume again.
    if (ctx.state === "suspended") await ctx.resume();

    await ctx.audioWorklet.addModule(WORKLET_URL);

    this.source = ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(ctx, "capture-processor", {
      processorOptions: { frameSize },
    });
    this.node.port.onmessage = (e: MessageEvent<PitchFrame>) => {
      options.onPitch(e.data);
    };

    // A worklet node only runs while it reaches the destination. Route through a
    // muted gain so it processes without feeding the mic back to the speakers.
    this.sink = ctx.createGain();
    this.sink.gain.value = 0;

    this.source.connect(this.node);
    this.node.connect(this.sink);
    this.sink.connect(ctx.destination);

    // Mobile interruption handling: re-resume on return to foreground and report
    // running-state changes so the UI can surface a paused mic.
    ctx.addEventListener("statechange", this.handleStateChange);
    document.addEventListener("visibilitychange", this.handleVisibility);
  }

  /** Try to resume a context suspended by a mobile interruption. iOS may reject
   *  a resume that isn't from a user gesture — swallow it (statechange reports
   *  the real state, and the UI offers a manual Resume). */
  async resume(): Promise<void> {
    if (this.ctx && this.ctx.state === "suspended") {
      try {
        await this.ctx.resume();
      } catch {
        /* still suspended — UI prompts for a tap */
      }
    }
  }

  private handleStateChange = (): void => {
    if (!this.ctx) return;
    this.opts?.onInterruption?.(this.ctx.state !== "running");
  };

  private handleVisibility = (): void => {
    if (document.visibilityState === "visible") {
      // Best-effort: iOS may still require a tap if fully backgrounded — the
      // statechange handler reports the real state either way.
      void this.resume();
    }
  };

  async stop(): Promise<void> {
    document.removeEventListener("visibilitychange", this.handleVisibility);
    if (this.ctx) this.ctx.removeEventListener("statechange", this.handleStateChange);

    if (this.node) {
      this.node.port.onmessage = null;
      this.node.disconnect();
      this.node = null;
    }
    this.source?.disconnect();
    this.source = null;
    this.sink?.disconnect();
    this.sink = null;

    // Release the microphone device.
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;

    if (this.ctx) {
      await this.ctx.close();
      this.ctx = null;
    }
    this.opts = null;
  }
}
