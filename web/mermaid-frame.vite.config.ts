// The Mermaid render frame's bundle (external images spec §6, rev 6): `src/mermaidFrame/boot.ts`
// and Mermaid as one self-contained IIFE, with every dynamic import inlined, since the frame may
// load nothing. The server serves it inline in the frame document (`@purr/mermaid-frame`). It runs
// after the main build (`build:web`), into the same `dist`, so it never empties it.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const rootDir = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: rootDir,
  logLevel: "warn",
  // The app's icons and manifest are the main build's.
  publicDir: false,
  build: {
    outDir: "dist",
    emptyOutDir: false,
    minify: true,
    // The third-party notices' second web section (`scripts/build-desktop-sidecar.ts`).
    license: { fileName: ".vite/license-mermaid-frame.json" },
    lib: {
      entry: resolve(rootDir, "src/mermaidFrame/boot.ts"),
      formats: ["iife"],
      name: "purrMermaidFrame",
      fileName: () => "mermaid-frame/runtime.js",
    },
    rollupOptions: { output: { codeSplitting: false } },
  },
});
