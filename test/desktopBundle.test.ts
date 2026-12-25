// The packaged server loads its workers by URL, which only works when the
// bundle step (`scripts/build-desktop-sidecar.ts`) rewrote those URLs to the
// bundled `.mjs` workers. That fails only in the packaged app, never under
// `bun test` on the sources, so this bundles the move service and its worker
// with the same plugin into a scratch directory, imports the bundled service
// from there (no sources, no network) and has the worker find a move.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, parse } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { plainQuery } from "@purr/search-query";
import { bundle, copyDemoScenarios, SERVER_ENTRYPOINTS } from "../scripts/build-desktop-sidecar.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { createDisposerScope } from "../src/cache.ts";
import { GRAMMAR_IDS, LANGUAGE_GRAMMARS } from "../src/highlight/policy.ts";
import { resolveGrammarsDir, type HighlightResult } from "../src/highlightWorker.ts";

const execFileAsync = promisify(execFile);

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

void test("the bundled move service runs its bundled worker and detects a move", async (t) => {
  const out = tmpDir(t, "purr-desktop-bundle-");
  const previous = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = tmpDir(t, "purr-desktop-bundle-cache-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previous;
  });

  await bundle(["src/moveService.ts", "src/moveWorker.ts"], out);
  assert.ok(existsSync(join(out, "moveWorker.mjs")));

  const repo = tmpDir(t, "purr-desktop-bundle-repo-");
  git(repo, "init", "-q", "-b", "main");
  const fn = "export function calculateStuff(n: number): number {\n  return n * 42;\n}\n";
  writeFileSync(join(repo, "fileA.ts"), fn);
  writeFileSync(join(repo, "fileB.ts"), "export const empty = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const baseRev = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "fileA.ts"), "");
  writeFileSync(join(repo, "fileB.ts"), `export const empty = true;\n\n${fn}`);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "head");
  const headRev = git(repo, "rev-parse", "HEAD");

  const bundled: typeof import("../src/moveService.ts") = await import(
    pathToFileURL(join(out, "moveService.mjs")).href
  );
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const service = new bundled.MoveService({ scope });
  t.after(() => service.terminate());
  const result = await service.getMoves({ repoDir: repo, baseRev, headRev });

  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]?.source.path, "fileA.ts");
  assert.equal(result.moves[0]?.target.path, "fileB.ts");
});

void test("every worker a service loads by URL is a server entrypoint of the packaged app", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const loaded = readdirSync(src)
    .filter((name) => name.endsWith("Service.ts"))
    .flatMap((name) =>
      [...readFileSync(join(src, name), "utf8").matchAll(/new URL\("\.\/(\w+Worker)\.ts"/g)].map(
        (match) => `src/${match[1]}.ts`,
      ),
    );
  assert.ok(loaded.includes("src/regexSearchWorker.ts"));
  for (const worker of loaded) assert.ok(SERVER_ENTRYPOINTS.includes(worker), worker);
});

void test("the bundled regex search service matches in its bundled worker", async (t) => {
  const out = tmpDir(t, "purr-desktop-bundle-");
  await bundle(["src/regexSearchService.ts", "src/regexSearchWorker.ts"], out);
  assert.ok(existsSync(join(out, "regexSearchWorker.mjs")));
  const bundled: typeof import("../src/regexSearchService.ts") = await import(
    pathToFileURL(join(out, "regexSearchService.mjs")).href
  );
  const service = bundled.createRegexSearchService();
  t.after(() => service.terminate());
  const matcher = service.open(plainQuery("/c[a-z]t/i"));
  assert.deepEqual(await matcher.match(["a Cat", "dog"]), [{ start: 2, end: 5 }, null]);
  matcher.close();
});

void test("the bundle step fails when a worker URL is not rewritten", async (t) => {
  // The service's worker URL is rewritten, but its worker is not an entrypoint,
  // so the rewrite points at a file that is never built.
  await assert.rejects(
    bundle(["src/moveService.ts"], tmpDir(t, "purr-desktop-bundle-")),
    /exactly one rewrite per worker/,
  );
});

const assertNoNodeModulesInReach = (startDir: string): void => {
  let cur = startDir;
  const { root } = parse(cur);
  while (true) {
    assert.equal(
      existsSync(join(cur, "node_modules")),
      false,
      `unexpected node_modules in reach at ${cur}`,
    );
    if (cur === root) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
};

const runWorkerSmoke = async (
  workerPath: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ ts: HighlightResult; md: HighlightResult }> => {
  const script = `
    import { Worker } from "node:worker_threads";
    import { pathToFileURL } from "node:url";

    const worker = new Worker(pathToFileURL(process.argv[1]));
    const results = new Map();
    await new Promise((resolve, reject) => {
      worker.on("error", reject);
      worker.on("exit", (code) => {
        if (results.size < 2) reject(new Error("worker exited early: " + code));
      });
      worker.on("message", (msg) => {
        results.set(msg.id, msg);
        if (results.size === 2) resolve(undefined);
      });
      worker.postMessage({
        id: 1,
        language: "typescript",
        text: "export const answer: number = 42;\\n",
      });
      worker.postMessage({
        id: 2,
        language: "markdown",
        text: "# Heading\\n\\nParagraph with **bold**.\\n\\n\`\`\`ts\\nconst inside: string = \\"ok\\";\\n\`\`\`\\n",
      });
    });
    await worker.terminate();
    process.stdout.write(JSON.stringify({ ts: results.get(1), md: results.get(2) }));
  `;
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", script, workerPath],
    { cwd, env },
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsing JSON output of child smoke script
  return JSON.parse(stdout) as { ts: HighlightResult; md: HighlightResult };
};

const assertSmokeResults = (out: { ts: HighlightResult; md: HighlightResult }): void => {
  assert.equal(out.ts.error, undefined);
  assert.deepEqual(out.ts.lines, [
    '<span class="hl-keyword">export</span> <span class="hl-keyword">const</span> answer: <span class="hl-builtin">number</span> = <span class="hl-attr">42</span>;',
  ]);

  assert.equal(out.md.error, undefined);
  assert.ok(out.md.lines);
  assert.equal(
    out.md.lines[0],
    '<span class="hl-section">#</span> <span class="hl-section">Heading</span>',
  );
  assert.match(out.md.lines[2] ?? "", /\*\*<span class="hl-strong">bold<\/span>\*\*/);
  assert.equal(
    out.md.lines[5],
    '<span class="hl-keyword">const</span> inside: <span class="hl-builtin">string</span> = <span class="hl-string">&quot;ok&quot;</span>;',
  );
};

void test(
  "desktop highlight bundle contains web-tree-sitter.wasm and every grammar the language table names (§8a)",
  { timeout: 30_000 },
  async (t) => {
    const out = tmpDir(t, "purr-desktop-hl-bundle-");
    await bundle(["src/highlightService.ts", "src/highlightWorker.ts"], out);

    assert.ok(existsSync(join(out, "highlightWorker.mjs")));
    assert.ok(existsSync(join(out, "grammars", "web-tree-sitter.wasm")));

    const localsLicense = join(out, "grammars", "LICENSES", "locals-queries.LICENSE");
    assert.ok(existsSync(localsLicense), "missing bundled LICENSES/locals-queries.LICENSE");
    const licenseText = readFileSync(localsLicense, "utf8");
    assert.match(licenseText, /Apache License\s+Version 2\.0/);
    assert.match(licenseText, /Copyright \(c\) 2020-2026 nvim-treesitter contributors/);
    assert.match(licenseText, /Copyright \(c\) 2017 Max Brunsfeld/);

    const expectedGrammars = new Set<string>([...GRAMMAR_IDS, ...Object.values(LANGUAGE_GRAMMARS)]);
    for (const id of expectedGrammars) {
      const dir = join(out, "grammars", id);
      assert.ok(existsSync(dir), `missing bundled grammar directory ${id}`);
      assert.ok(existsSync(join(dir, `${id}.wasm`)), `missing bundled wasm for ${id}`);
      assert.ok(
        existsSync(join(dir, "highlights.scm")),
        `missing bundled highlights.scm for ${id}`,
      );
    }
  },
);

void test(
  "bundled highlight worker runs from an unrelated directory with no node_modules in reach and highlights TS and Markdown with fenced code (§8b)",
  { timeout: 30_000 },
  async (t) => {
    const builtDir = tmpDir(t, "purr-desktop-hl-built-");
    await bundle(["src/highlightService.ts", "src/highlightWorker.ts"], builtDir);

    const isolatedBundleDir = tmpDir(t, "purr-desktop-hl-copy-");
    cpSync(builtDir, isolatedBundleDir, { recursive: true });
    const unrelatedCwd = tmpDir(t, "purr-desktop-hl-cwd-");

    assertNoNodeModulesInReach(isolatedBundleDir);
    assertNoNodeModulesInReach(unrelatedCwd);

    // Strip PURR_GRAMMARS_DIR so the bundled worker must load ./grammars and
    // ./grammars/web-tree-sitter.wasm from its own bundle directory.
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PURR_GRAMMARS_DIR;

    const results = await runWorkerSmoke(
      join(isolatedBundleDir, "highlightWorker.mjs"),
      unrelatedCwd,
      env,
    );
    assertSmokeResults(results);
  },
);

const canResolveDefaultGrammarsDir = (): boolean => {
  const prev = process.env.PURR_GRAMMARS_DIR;
  delete process.env.PURR_GRAMMARS_DIR;
  try {
    resolveGrammarsDir();
    return true;
  } catch {
    return false;
  } finally {
    if (prev !== undefined) process.env.PURR_GRAMMARS_DIR = prev;
  }
};

void test(
  "source highlightWorker.ts runs under bun and highlights TS and Markdown with fenced code (§8c)",
  { timeout: 30_000 },
  async (t) => {
    const unrelatedCwd = tmpDir(t, "purr-source-hl-cwd-");
    const sourceWorkerPath = fileURLToPath(new URL("../src/highlightWorker.ts", import.meta.url));
    const hasDefaultGrammarsDir = canResolveDefaultGrammarsDir();

    if (!hasDefaultGrammarsDir && !process.env.PURR_GRAMMARS_DIR) {
      t.skip("neither default grammars directory nor PURR_GRAMMARS_DIR is available");
      return;
    }

    // 1. Verify PURR_GRAMMARS_DIR override end-to-end against sourceWorkerPath.
    const overrideEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PURR_GRAMMARS_DIR: testGrammarsDir(),
    };
    const overrideResults = await runWorkerSmoke(sourceWorkerPath, unrelatedCwd, overrideEnv);
    assertSmokeResults(overrideResults);

    // 2. Verify ../grammars/dist relative lookup with PURR_GRAMMARS_DIR unset
    // (using the real repo worker when grammars/dist exists, or a scratch
    // checkout with grammars/dist symlinked otherwise).
    const noOverrideEnv: NodeJS.ProcessEnv = { ...process.env };
    delete noOverrideEnv.PURR_GRAMMARS_DIR;
    if (hasDefaultGrammarsDir) {
      const defaultResults = await runWorkerSmoke(sourceWorkerPath, unrelatedCwd, noOverrideEnv);
      assertSmokeResults(defaultResults);
    } else {
      const checkout = tmpDir(t, "purr-source-hl-dist-checkout-");
      const srcCopy = join(checkout, "src");
      mkdirSync(srcCopy, { recursive: true });
      cpSync(
        fileURLToPath(new URL("../src/highlightWorker.ts", import.meta.url)),
        join(srcCopy, "highlightWorker.ts"),
      );
      cpSync(
        fileURLToPath(new URL("../src/highlight", import.meta.url)),
        join(srcCopy, "highlight"),
        {
          recursive: true,
        },
      );
      cpSync(fileURLToPath(new URL("../src/symbols", import.meta.url)), join(srcCopy, "symbols"), {
        recursive: true,
      });
      const grammarsSource = testGrammarsDir();
      const distGrammars = join(checkout, "grammars", "dist");
      mkdirSync(distGrammars, { recursive: true });
      for (const id of GRAMMAR_IDS) {
        symlinkSync(join(grammarsSource, id), join(distGrammars, id), "dir");
      }
      const nmPurr = join(checkout, "node_modules", "@purr");
      mkdirSync(nmPurr, { recursive: true });
      symlinkSync(
        fileURLToPath(new URL("../packages/highlight", import.meta.url)),
        join(nmPurr, "highlight"),
        "dir",
      );
      symlinkSync(
        dirname(fileURLToPath(import.meta.resolve("web-tree-sitter/package.json"))),
        join(checkout, "node_modules", "web-tree-sitter"),
        "dir",
      );

      const distResults = await runWorkerSmoke(
        join(srcCopy, "highlightWorker.ts"),
        unrelatedCwd,
        noOverrideEnv,
      );
      assertSmokeResults(distResults);
    }
  },
);

void test(
  "bundled highlight service extracts symbol outlines from inlined .scm queries with no source tree in reach (§1.1)",
  { timeout: 30_000 },
  async (t) => {
    const builtDir = tmpDir(t, "purr-desktop-outline-built-");
    await bundle(["src/highlightService.ts", "src/highlightWorker.ts"], builtDir);

    const isolatedBundleDir = tmpDir(t, "purr-desktop-outline-copy-");
    cpSync(builtDir, isolatedBundleDir, { recursive: true });
    assertNoNodeModulesInReach(isolatedBundleDir);

    const bundled: typeof import("../src/highlightService.ts") = await import(
      pathToFileURL(join(isolatedBundleDir, "highlightService.mjs")).href
    );
    const cacheDir = tmpDir(t, "purr-desktop-outline-cache-");
    const service = new bundled.HighlightService({ cacheDir, poolSize: 1 });
    t.after(() => service.stop());

    const outline = await service.outline(
      "blob-ts-1",
      "typescript",
      async () => "export class Widget {\n  render(): void {}\n}\n",
    );
    assert.ok(outline);
    assert.equal(outline.blob, "blob-ts-1");
    assert.equal(outline.language, "typescript");
    assert.equal(outline.symbols.length, 1);
    assert.equal(outline.symbols[0]?.kind, "class");
    assert.equal(outline.symbols[0]?.name, "Widget");
    assert.equal(outline.symbols[0]?.children.length, 1);
    assert.equal(outline.symbols[0]?.children[0]?.kind, "method");
    assert.equal(outline.symbols[0]?.children[0]?.name, "render");
  },
);

void test("the desktop bundle carries the demo's scenarios, and the bundled server finds them next to itself", async (t) => {
  const out = tmpDir(t, "purr-desktop-demo-bundle-");
  await bundle(["src/providers/demo/scenarios.ts"], out);
  await copyDemoScenarios(out);
  assert.ok(existsSync(join(out, "demo", "typescript", "metadata.json")));
  const previous = process.env.PURR_DEMO_DIR;
  delete process.env.PURR_DEMO_DIR;
  t.after(() => {
    if (previous !== undefined) process.env.PURR_DEMO_DIR = previous;
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the bundled loader's own module
  const bundled = (await import(pathToFileURL(join(out, "scenarios.mjs")).href)) as {
    demoScenariosDir: () => string;
    discoverDemoScenarios: () => Promise<{ scenarios: { id: string }[]; problems: string[] }>;
  };
  assert.equal(bundled.demoScenariosDir(), join(out, "demo"));
  const { scenarios, problems } = await bundled.discoverDemoScenarios();
  assert.deepEqual(problems, []);
  assert.equal(scenarios[0]?.id, "typescript");
});
