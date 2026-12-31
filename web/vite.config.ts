// Vite build + dev-server + Vitest config for the web UI.
//
// `root` is pinned to this directory so the config works when invoked from
// the repo root (`vite build --config web/vite.config.ts`). The dev server
// proxies /api to a locally running purr server: start one on a fixed port
// (`purr <pr> --port 7777 --no-open`) or point PURR_API at its address.

import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pandacss from "@pandacss/vite";
import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

const rootDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(rootDir, "..");
const isVitest = Boolean(process.env.VITEST);
const pkgVersion: string = (() => {
  const raw: unknown = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
  return typeof raw === "object" &&
    raw !== null &&
    "version" in raw &&
    typeof raw.version === "string"
    ? raw.version
    : "0.0.0";
})();

/**
 * Test files that cannot run inside a VM context and keep the ordinary
 * per-file worker: a real Vite/Rolldown production build, or Panda's native
 * compiler (its config loader bundles with Rolldown too).
 */
const NEEDS_FULL_WORKER = [
  "src/components/PrBrowser.browser.test.tsx",
  "src/components/WalkStop.browser.test.tsx",
  "src/components/walk/StopPicture.browser.test.tsx",
  "src/components/walk/StopPicture.line.browser.test.tsx",
  "src/components/walk/StopPicture.marks.browser.test.tsx",
  "src/components/walk/pictures/Picture.browser.test.tsx",
  "src/test/Scratch.test.tsx",
  "src/ui/Button/buttonRecipeCss.test.ts",
  "src/multiIdentityChunk.test.ts",
  "src/mermaidFrame/runtime.real.test.ts",
  "src/mermaidFrame/build.test.ts",
  "src/lib/mermaidFrame.browser.test.ts",
  "src/lib/readerPlace.browser.test.ts",
];

/**
 * How many workers this run will use, as far as the command line and
 * environment say: VITEST_MAX_WORKERS (which wins over the flag, and which
 * Vitest reads with parseInt, so `50%` there means 50 workers),
 * `--maxWorkers`/`--max-workers` (a count or a percentage, rounded as Vitest
 * rounds it), `--no-file-parallelism`/`--fileParallelism false`, or
 * Vitest's default for `run` (cores - 1). src/test/setup.ts fails any file
 * that still ends up sharing a context, so a setting missed here is caught.
 */
const workersThisRun = (): number => {
  const args = process.argv;
  const flag = (names: string[]): string | undefined => {
    const at = args.findIndex((arg) => names.some((n) => arg === n || arg.startsWith(`${n}=`)));
    return at < 0 ? undefined : (args[at]!.split("=")[1] ?? args[at + 1]);
  };
  if (
    args.includes("--no-file-parallelism") ||
    flag(["--fileParallelism", "--file-parallelism"]) === "false"
  )
    return 1;
  const fromEnv = process.env.VITEST_MAX_WORKERS;
  if (fromEnv) return Number.parseInt(fromEnv, 10);
  const raw = flag(["--maxWorkers", "--max-workers"]);
  const cores = availableParallelism();
  if (raw === undefined) return Math.max(1, cores - 1);
  if (raw.endsWith("%")) return Math.max(1, Math.round((cores * Number(raw.slice(0, -1))) / 100));
  return Number(raw);
};

/**
 * VM pools give every file a fresh VM context only while there are several
 * workers: with ONE, Vitest runs all of a project's files in one context, so
 * state leaks between files. A one-worker run uses plain forks instead.
 */
const vmPool = workersThisRun() > 1;

/**
 * Server modules import tree-sitter queries as text
 * (`import q from "./x.scm" with { type: "text" }`, which Bun inlines). Web
 * tests that start the real server load those modules through Vite, which
 * would otherwise parse a `.scm` file as JavaScript; this serves it as a
 * string default export, the same value Bun gives.
 */
const scmAsText = {
  name: "purr-scm-as-text",
  enforce: "pre" as const,
  load(id: string): string | undefined {
    const path = id.split("?")[0] ?? id;
    if (!path.endsWith(".scm")) return undefined;
    return `export default ${JSON.stringify(readFileSync(path, "utf8"))};`;
  },
};

export default defineConfig({
  root: rootDir,
  resolve: {
    alias: {
      "styled-system": resolve(rootDir, "styled-system"),
      "@/ui": resolve(rootDir, "src/ui/index.ts"),
    },
  },
  plugins: [
    pandacss({
      cwd: repoRoot,
      outdir: "web/styled-system",
      transform: true,
      codegen: !isVitest,
    }),
    react(),
    scmAsText,
  ],
  define: {
    __PURR_PERF__: JSON.stringify(process.env.PURR_PERF === "1"),
    __PURR_VERSION__: JSON.stringify(pkgVersion),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // The third-party notices' web section (scripts/build-desktop-sidecar.ts). It
    // lists packages in the JS module graph only: import a package's CSS from a
    // .ts(x) file, never through a CSS @import or public/.
    license: { fileName: ".vite/license.json" },
    rollupOptions: {
      output: {
        // `multiIdentityUi.tsx` is a dynamic-only entry (`React.lazy` +
        // prefetch): an async chunk named via `chunkFileNames` keeps
        // `assets/multi-identity-[hash].js` isolated (~13 kB) with zero static
        // imports from `index-*.js` or `App-*.js` (Vite 8's Rolldown
        // `manualChunks` shim sets `includeDependenciesRecursively: true`,
        // which would capture shared deps and force static imports).
        chunkFileNames: (chunkInfo) =>
          chunkInfo.name === "multiIdentityUi"
            ? "assets/multi-identity-[hash].js"
            : "assets/[name]-[hash].js",
        // dockview is the largest dep and changes far less often than app code;
        // splitting it into its own chunk keeps the main bundle under the
        // 500kB warning and lets browsers cache it across app deploys.
        manualChunks: (id: string) => {
          if (id.includes("node_modules/dockview")) return "dockview";
          return undefined;
        },
      },
    },
  },
  server: {
    proxy: {
      "/api": process.env.PURR_API ?? "http://127.0.0.1:7777",
      "/legal": process.env.PURR_API ?? "http://127.0.0.1:7777",
    },
  },
  test: {
    // The stock jsdom environment minus the Proxy JavaScriptCore refuses in a
    // VM context's global prototype chain (see the file).
    environment: "./src/test/jsdomVmEnvironment.ts",
    setupFiles: ["src/test/setup.ts"],
    // Bun reports `"__esModule" in namespace` as true for every ES module
    // namespace, so Vitest's default-export interop for externals takes the
    // CommonJS branch and replaces e.g. zod's namespace with its `default`
    // (which has no `z`). Node-style ESM/CJS semantics are native in Bun
    // anyway, so the interop is switched off.
    deps: { interopDefault: false },
    // Read from the root only (a project's own value is ignored): a fork past
    // it is recycled, so a long run cannot grow without bound.
    vmMemoryLimit: "1024MB",
    // Each project names its own files: with `extends: true` an `include` is
    // merged with the root's, so the root has none.
    projects: [
      {
        extends: true,
        test: {
          // Every file still gets a fresh global world (its own VM context),
          // but inside a reused worker: no per-file worker start, which was
          // most of the suite's CPU.
          name: "vm",
          include: ["src/**/*.test.{ts,tsx}"],
          exclude: [...configDefaults.exclude, ...NEEDS_FULL_WORKER, "src/queries.account.test.ts"],
          pool: vmPool ? "vmForks" : "forks",
        },
      },
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["src/queries.account.test.ts"],
          pool: "forks",
        },
      },
      { extends: true, test: { name: "worker", include: NEEDS_FULL_WORKER } },
    ],
  },
});
