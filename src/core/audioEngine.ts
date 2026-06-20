// audioEngine — mic capture, AudioContext lifecycle, worklet wiring, teardown.
//
// Hard rules honoured here:
//  - AudioContext is created/resumed only from a user gesture (start() is called
//    from the Start button click). iOS Safari starts suspended; we resume.
//  - The mic stream is fully torn down on stop() to release the device.
//  - Raw audio never leaves the device — frames go to a main-thread callback only.

const WORKLET_URL = "/capture-processor.js"; // served verbatim from public/

export interface AudioEngineOptions {
  /** Samples per analysis frame. ~2048 ≈ 43 ms @ 48 kHz. */
  frameSize?: number;
  /** Called per captured frame with the samples and the actual sample rate. */
  onFrame: (frame: Float32Array, sampleRate: number) => void;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 0;
  }

  get running(): boolean {
    return this.ctx !== null;
  }

  async start(options: AudioEngineOptions): Promise<void> {
    if (this.ctx) return; // already running

    const frameSize = options.frameSize ?? 2048;

    const ctx = new AudioContext();
    this.ctx = ctx;
    if (ctx.state === "suspended") await ctx.resume();

    // Disable browser DSP — AGC/noise-suppression/echo-cancel distort the
    // fundamental and hurt pitch detection. No reference audio plays in M1, so
    // there is nothing to echo-cancel anyway.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });

    await ctx.audioWorklet.addModule(WORKLET_URL);

    this.source = ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(ctx, "capture-processor", {
      processorOptions: { frameSize },
    });
    this.node.port.onmessage = (e: MessageEvent<Float32Array>) => {
      options.onFrame(e.data, ctx.sampleRate);
    };

    // A worklet node only runs while it reaches the destination. Route through a
    // muted gain so it processes without feeding the mic back to the speakers.
    this.sink = ctx.createGain();
    this.sink.gain.value = 0;

    this.source.connect(this.node);
    this.node.connect(this.sink);
    this.sink.connect(ctx.destination);
  }

  async stop(): Promise<void> {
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
  }
}
