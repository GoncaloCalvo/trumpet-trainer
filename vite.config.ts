import { defineConfig } from "vite";

// Minimal config. The pitch-capture AudioWorklet lives in `public/` so it is
// served verbatim (no bundling) and loaded by URL — see audioEngine.ts.
export default defineConfig({
  server: { open: true },
});
