// Vite build + dev-server + Vitest config for the web UI.
//
// `root` is pinned to this directory so the config works when invoked from
// the repo root (`vite build --config web/vite.config.ts`). The dev server
// proxies /api to a locally running purr server: start one on a fixed port
// (`purr <pr> --port 7777 --no-open`) or point PURR_API at its printed URL.

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // dockview and highlight.js are the two largest deps and change far
        // less often than app code; splitting them into their own chunks
        // keeps the main bundle under the 500kB warning and lets browsers
        // cache them across app deploys.
        manualChunks: (id: string) => {
          if (id.includes("node_modules/dockview")) return "dockview";
          if (id.includes("node_modules/highlight.js")) return "highlight";
          return undefined;
        },
      },
    },
  },
  server: {
    proxy: { "/api": process.env.PURR_API ?? "http://127.0.0.1:7777" },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["src/test/setup.ts"],
  },
});
