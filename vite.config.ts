import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

// Minimal config. The pitch-capture AudioWorklet lives in `public/` so it is
// served verbatim (no bundling) and loaded by URL — see audioEngine.ts.
//
// `/api` is proxied to the Python backend (M5) so the browser sees a single
// origin in dev — frontend fetches stay origin-relative, no CORS in code.
// Start the backend separately: `uvicorn app.main:app --port 8000` in backend/.
//
// M8a phone testing: `host: true` binds to the LAN so a phone on the same WiFi
// can reach the dev server, and basic-ssl serves HTTPS — the mic (getUserMedia)
// needs a secure context, which a bare http://192.168.x.x origin is NOT. The
// cert is self-signed, so the phone shows a one-time "not private" warning to
// accept. The backend stays local: Vite proxies /api to it, the phone never
// talks to :8000 directly. On the PC, localhost still works (now over https).
export default defineConfig({
  plugins: [basicSsl()],
  server: {
    open: true,
    host: true,
    proxy: {
      "/api": "http://127.0.0.1:8000",
    },
  },
});
