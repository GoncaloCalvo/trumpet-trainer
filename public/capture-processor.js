// AudioWorklet capture processor.
//
// Why this is plain JS in `public/` rather than a bundled TS module:
// AudioWorklet processors run in a separate global scope (AudioWorkletGlobalScope)
// and must be loaded as a standalone module URL. Putting it here means Vite serves
// it untouched, which sidesteps the worklet-bundling friction flagged in the M1
// plan. It is intentionally self-contained (no imports).
//
// Responsibility is narrow: accumulate the 128-sample render quanta into
// fixed-size frames and post each full frame to the main thread. ALL pitch
// detection happens on the main thread for M1 (validate first, optimise later).
// To move detection off-thread later, run YIN here and post {frequency, clarity}
// instead of raw samples.

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.frameSize = opts.frameSize || 2048;
    this.buffer = new Float32Array(this.frameSize);
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    // No connected input this quantum (e.g. mic warming up) — keep alive.
    if (!input || input.length === 0 || !input[0]) return true;

    const channel = input[0]; // monophonic: first channel only
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.offset++] = channel[i];
      if (this.offset >= this.frameSize) {
        // Post a copy; the buffer is reused for the next frame.
        this.port.postMessage(this.buffer.slice(0));
        this.offset = 0;
      }
    }
    return true; // keep processor alive until the node is torn down
  }
}

registerProcessor("capture-processor", CaptureProcessor);
