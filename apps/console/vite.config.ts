import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run console` serves dist/ from the Hono server. For UI hacking, `vite` proxies /api to a running console;
// the token is only injected by the Hono server, so use the server's URL when you need to mutate.
export default defineConfig({
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, target: "es2022" },
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:4317" } },
});
