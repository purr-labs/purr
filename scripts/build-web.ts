// Builds web/app.ts into web/app.js with esbuild, and copies the
// highlight.js CSS themes it depends on into web/vendor/styles/.
//
// This replaces an inline `node -e ...` one-liner in package.json's
// build:web script: esbuild's JS API is used directly (instead of shelling
// out to its CLI) so we get real type checking here, and paths are resolved
// via createRequire/import.meta.url rather than the process cwd, so this
// works correctly whether it's invoked as `pnpm run build:web` from the repo
// root or `pnpm --dir <repo> run build:web` from anywhere else, and under
// pnpm's symlinked node_modules layout.

import { createRequire } from "node:module";
import { cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, "..");

async function buildApp(): Promise<void> {
  await build({
    entryPoints: [join(repoRoot, "web/app.ts")],
    outfile: join(repoRoot, "web/app.js"),
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    sourcemap: "linked",
  });
}

function copyHighlightStyles(): void {
  const hljsPackageJson = require.resolve("highlight.js/package.json");
  const hljsDir = dirname(hljsPackageJson);
  const stylesDir = join(hljsDir, "styles");
  const outDir = join(repoRoot, "web/vendor/styles");

  mkdirSync(outDir, { recursive: true });
  for (const name of ["github.min.css", "github-dark.min.css"]) {
    cpSync(join(stylesDir, name), join(outDir, name));
  }
}

await buildApp();
copyHighlightStyles();
