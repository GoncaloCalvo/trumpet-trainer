import { defineConfig } from "vite";

// Minimal config. The pitch-capture AudioWorklet lives in `public/` so it is
// served verbatim (no bundling) and loaded by URL — see audioEngine.ts.
//
// `/api` is proxied to the Python backend (M5) so the browser sees a single
// origin in dev — frontend fetches stay origin-relative, no CORS in code.
// Start the backend separately: `uvicorn app.main:app --port 8000` in backend/.
export default defineConfig({
  server: {
    open: true,
    proxy: {
      "/api": "http://127.0.0.1:8000",
    },
  },
});
