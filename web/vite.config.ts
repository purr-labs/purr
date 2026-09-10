// Vite build + dev-server + Vitest config for the web UI.
//
// `root` is pinned to this directory so the config works when invoked from
// the repo root (`vite build --config web/vite.config.ts`). The dev server
// proxies /api to a locally running purr server: start one on a fixed port
// (`purr <pr> --port 7777 --no-open`) or point PURR_API at its printed URL.

import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export function generateScopedName(name: string, filename: string): string {
  return `${basename(filename.split("?")[0] ?? filename).replace(/\.module\.css$/, "")}__${name}`;
}

export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  plugins: [react()],
  css: {
    modules: {
      // Readable + greppable in DevTools: `Sheet__sheet-head`. No hash: basenames
      // of *.module.css are unique (enforced by test, §7.3). A function rather
      // than "[name]__[local]": `[name]` for Sheet.module.css yields "Sheet.module".
      generateScopedName,
      // localsConvention deliberately unset: keys are the kebab-case class names
      // exactly as written in the CSS, accessed as styles["sheet-head"]. See below.
    },
  },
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
    // css.include stays at its default ([]): module files hit Vitest's Proxy,
    // which returns the accessed key as the class name, unhashed.
    css: { modules: { classNameStrategy: "non-scoped" } },
  },
});
