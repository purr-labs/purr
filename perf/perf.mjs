#!/usr/bin/env bun
// perf/perf.mjs — purr's performance gate. Boots the fixture (perf/fixture.mjs via
// perf/serve.ts), drives headless Chrome over CDP, runs each scenario N times, and
// compares the medians to perf/budgets.json (`check`) or to another ref (`--base`).
//   bun perf/perf.mjs run   [--runs 5] [--only <scenario>] [--json out.json]
//   bun perf/perf.mjs check [--runs 5] [--base <ref>] [--fresh]
//   bun perf/perf.mjs gate --base <ref> [--shard <n>]   (the Perf workflow's check)
//   bun perf/perf.mjs run --heap <scenario>   (allocation profile, top frames)
import cp from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ChromeClient, ChromeGoneError, getFreePort } from "../.smoke/cdp.mjs";
import { distMatchesSources } from "../grammars/inputs.ts";
import { verifyGrammars } from "../grammars/verify.ts";
import { bootFixture, isolatedEnv } from "./fixture.mjs";
import { HELPERS, POINTER_OVER_GUTTER, SCENARIOS } from "./scenarios.mjs";
import { SHARDS } from "./shards.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

export const median = (xs) => {
  const s = xs.toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export const compareToBudgets = (results, budgets) =>
  Object.entries(budgets).flatMap(([scenario, metrics]) =>
    Object.entries(metrics ?? {}).map(([metric, budget]) => {
      const value = results[scenario]?.[metric];
      return {
        scenario,
        metric,
        value: value ?? Number.NaN,
        budget,
        ok: value !== undefined && value <= budget,
      };
    }),
  );

export const compareToBase = (head, base) =>
  Object.entries(head).flatMap(([scenario, metrics]) =>
    Object.entries(metrics).map(([metric, samples]) => {
      const baseSamples = base[scenario]?.[metric] ?? [];
      if (baseSamples.length === 0) {
        return {
          scenario,
          metric,
          value: median(samples),
          base: Number.NaN,
          bound: 0,
          ok: true,
        };
      }
      const b = median(baseSamples);
      const spread = baseSamples.length ? Math.max(...baseSamples) - Math.min(...baseSamples) : 0;
      const bound = Math.max(0.05 * b, spread);
      const value = median(samples);
      return { scenario, metric, value, base: b, bound, ok: value <= b + bound };
    }),
  );

const arg = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : fallback;
};

/** One scenario run in a fresh tab; returns its metrics (and an allocation profile when asked). */
export const runScenario = async (chrome, url, scenario, { heap, root }) => {
  const { targetId, sessionId } = await chrome.createTarget();
  const send = (method, params) => chrome.send(method, params, sessionId);
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const query = scenario.query ? `?${scenario.query}` : "";
  await send("Page.navigate", { url: `${url}${query}${scenario.hash ?? ""}` });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: 180_000,
    });
    if (res.exceptionDetails)
      throw new Error(
        `${scenario.name}: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`,
      );
    return res.result.value;
  };
  if (scenario.setup) await evaluate(`(async () => { ${HELPERS}\n${scenario.setup}\n})()`);
  if (scenario.pointerOverGutter) {
    const { x, y } = await evaluate(POINTER_OVER_GUTTER);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }
  if (scenario.heap && heap) {
    await send("HeapProfiler.enable");
    await send("HeapProfiler.startSampling", {
      samplingInterval: 16384,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
  }
  let metrics;
  if (scenario.run) {
    metrics = { ...(await scenario.run({ chrome, send, evaluate, url, targetId, root })) };
  } else {
    metrics = { ...(await evaluate(`(async () => { ${HELPERS}\n${scenario.body}\n})()`)) };
  }
  if (scenario.heap && heap) {
    const { profile } = await send("HeapProfiler.stopSampling");
    const total = profile.samples.reduce((sum, sample) => sum + sample.size, 0);
    metrics.allocMBPer1000px = total / 1e6 / Math.max(1, metrics.scrolledPx / 1000);
    metrics.heapProfile = profile;
  }
  delete metrics.scrolledPx;
  await chrome.send("Target.closeTarget", { targetId });
  return metrics;
};

/**
 * Whether the median of `runs` samples is already on one side of `budget`,
 * whatever the runs still to come measure: the samples so far with every
 * remaining run at +∞ still pass, or with every remaining run at −∞ still
 * fail. (An even count whose middle pair would straddle the unknown is never
 * decided early.)
 */
export const budgetDecided = (samples, budget, runs) => {
  if (samples === undefined) return true;
  const left = Math.max(0, runs - samples.length);
  const worst = median([...samples, ...Array(left).fill(Number.POSITIVE_INFINITY)]);
  const best = median([...samples, ...Array(left).fill(Number.NEGATIVE_INFINITY)]);
  return worst <= budget || best > budget;
};

/**
 * Runs every scenario `runs` times against the purr at `root`; per-metric
 * samples. Given `budgets`, a scenario stops as soon as its budgets' outcome
 * (median against budget) is decided, so a check runs only as many times as
 * its verdict needs.
 */
export const measure = async ({ root, runs, only, budgets }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-perf-"));
  const port = await getFreePort();
  const server = await bootFixture({ root, port, dir: path.join(dir, "fixture") });
  const chrome = await ChromeClient.launch(path.join(dir, "chrome"), {
    extraArgs: ["--enable-precise-memory-info"],
  });
  const samples = {};
  try {
    for (const scenario of scenariosNamed(only)) {
      samples[scenario.name] = {};
      const started = Date.now();
      let run = 0;
      while (run < runs) {
        const metrics = await runScenario(chrome, server.url, scenario, { heap: true, root });
        delete metrics.heapProfile;
        for (const [metric, value] of Object.entries(metrics)) {
          (samples[scenario.name][metric] ??= []).push(value);
        }
        run++;
        const scenarioBudgets = budgets?.[scenario.name];
        if (
          scenarioBudgets &&
          Object.entries(scenarioBudgets).every(([metric, budget]) =>
            budgetDecided(samples[scenario.name][metric], budget, runs),
          )
        )
          break;
      }
      console.error(
        `perf: ${scenario.name} ${run}/${runs} runs, ${((Date.now() - started) / 1000).toFixed(1)}s`,
      );
    }
  } finally {
    await chrome.close();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return samples;
};

/** The scenarios `--only a,b` names, in the order they are listed; all of them without it. */
export const scenariosNamed = (only) => {
  if (only === undefined) return SCENARIOS;
  const names = only.split(",");
  for (const name of names) {
    if (!SCENARIOS.some((scenario) => scenario.name === name)) {
      throw new Error(
        `unknown scenario: ${name} (scenarios: ${SCENARIOS.map((scenario) => scenario.name).join(", ")})`,
      );
    }
  }
  return SCENARIOS.filter((scenario) => names.includes(scenario.name));
};

/**
 * Measures two built checkouts side by side on one machine: each has a server
 * of its own, and their runs alternate (base first, then head first), so what
 * the machine does meanwhile falls on both. Every run is kept, in order. A run
 * that throws is kept as `{ error }` and does not stop the others: whoever
 * judges the samples must count it as a failure. `enough`, when given, is asked
 * after every second pair (so each side went first as often) whether to stop.
 */
export const samplePair = async ({ head, base, runs, only, enough }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-perf-pair-"));
  const sides = [];
  let chrome;
  const samples = {};
  try {
    for (const [side, root] of [
      ["base", base],
      ["head", head],
    ]) {
      const port = await getFreePort();
      const server = await bootFixture({ root, port, dir: path.join(dir, side) });
      sides.push({ side, root, server });
    }
    chrome = await ChromeClient.launch(path.join(dir, "chrome"), {
      extraArgs: ["--enable-precise-memory-info"],
    });
    for (const scenario of scenariosNamed(only)) {
      const kept = { base: [], head: [] };
      const started = Date.now();
      for (let run = 0; run < runs; run++) {
        for (const { side, root, server } of run % 2 === 0 ? sides : sides.toReversed()) {
          try {
            const metrics = await runScenario(chrome, server.url, scenario, { heap: true, root });
            delete metrics.heapProfile;
            kept[side].push(metrics);
          } catch (error) {
            if (error instanceof ChromeGoneError) throw error;
            console.error(`perf: ${scenario.name} (${side}) threw: ${error.message}`);
            kept[side].push({ error: error.message });
          }
        }
        if (run % 2 === 1 && enough?.(scenario.name, kept)) break;
      }
      samples[scenario.name] = { ...kept, seconds: (Date.now() - started) / 1000 };
      console.error(
        `perf: ${scenario.name} ${kept.head.length} pairs, ${samples[scenario.name].seconds}s`,
      );
    }
  } finally {
    await chrome?.close();
    for (const { server } of sides) await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return samples;
};

/**
 * Metrics that depend on how fast the machine is. The rest (drift, counts of
 * rows and requests, memory, estimates) read the same on any.
 */
export const isTiming = (metric) =>
  metric.endsWith("Ms") ||
  ["taskMsPerPress", "longFrames", "droppedFrames", "maxGapFrames"].includes(metric);

/** How often a run of `head` is worse than a run of `base`, over every pair of them; a tie is half. */
export const shareWorse = (head, base) => {
  let worse = 0;
  for (const h of head) for (const b of base) worse += h > b ? 1 : h === b ? 0.5 : 0;
  return worse / (head.length * base.length);
};

/**
 * Whether `head` is slower than `base`, measured side by side, rather than on
 * a slow or busy machine: its median by more than 5%, and in at least 85% of
 * the pairs of runs. For ten runs a side of the same code, chance reaches
 * that share about once in 200. Without base runs nothing excuses the head.
 */
export const isSlower = (head, base) =>
  base.length === 0 || (median(head) > 1.05 * median(base) && shareWorse(head, base) >= 0.85);

const PAIRED_RUNS = 10;

/** One metric's values in runs that did not throw. */
const valuesOf = (runs, metric) =>
  runs.map((run) => run[metric]).filter((value) => value !== undefined);

/**
 * Whether six pairs already settle it: `head` is far from the share `isSlower`
 * needs, or slower in every one of them (about 1 in 900 by chance).
 */
export const isSettled = (head, base) => {
  if (head.length < 6 || base.length < 6) return false;
  const share = shareWorse(head, base);
  return share < 0.6 || (share === 1 && isSlower(head, base));
};

/** `measuring`, once more if Chrome crashed in it: about one job in 400 on CI's runners. */
export const againIfChromeGoes = async (measuring) => {
  try {
    return await measuring();
  } catch (error) {
    if (!(error instanceof ChromeGoneError)) throw error;
    console.error("perf: Chrome went away; measuring once more");
    return await measuring();
  }
};

/**
 * The gate for a machine whose speed is not known, as CI's runners. First the
 * plain check: every median against its budget. A metric that is not a timing
 * must hold there. A timing over its budget may only mean a slow runner, so
 * its scenario is measured again beside `baseRef` on this machine, and fails
 * if it is over the budget again and slower than the base.
 */
const gate = async ({ baseRef, only, budgets }) => {
  const names = scenariosNamed(only).map((scenario) => scenario.name);
  const own = Object.fromEntries(
    names.filter((name) => budgets[name]).map((name) => [name, budgets[name]]),
  );
  const head = await againIfChromeGoes(() => measure({ root: ROOT, runs: 5, only, budgets }));
  const rows = compareToBudgets(medians(head), own);
  printRows(rows, (row) => `${Number(row.value).toFixed(1)} (budget ${row.budget})`);
  const over = rows.filter((row) => !row.ok);
  const retried = over.filter((row) => isTiming(row.metric) && !Number.isNaN(row.value));
  let ok = retried.length === over.length;
  if (!ok || retried.length === 0) return ok;

  console.log(`\nOver budget, maybe for a slow runner: measuring again beside ${baseRef}`);
  const again = [...new Set(retried.map((row) => row.scenario))].join(",");
  const pairs = await withBaseCheckout(baseRef, (dir) =>
    againIfChromeGoes(() =>
      samplePair({
        head: ROOT,
        base: dir,
        runs: PAIRED_RUNS,
        only: again,
        enough: (scenario, kept) =>
          !kept.head.some((run) => run.error) &&
          retried
            .filter((row) => row.scenario === scenario)
            .every(({ metric }) =>
              isSettled(valuesOf(kept.head, metric), valuesOf(kept.base, metric)),
            ),
      }),
    ),
  );
  console.log(`PERF-SAMPLES ${JSON.stringify(pairs)}`);
  for (const { scenario, metric, budget } of retried) {
    const headRuns = valuesOf(pairs[scenario].head, metric);
    const baseRuns = valuesOf(pairs[scenario].base, metric);
    const threw = headRuns.length < pairs[scenario].head.length;
    const slower = threw || (median(headRuns) > budget && isSlower(headRuns, baseRuns));
    const baseText = baseRuns.length > 0 ? median(baseRuns).toFixed(1) : "nothing";
    printRows([{ ok: !slower, scenario, metric }], () =>
      threw
        ? "threw"
        : `${median(headRuns).toFixed(1)} beside ${baseText} for the base (budget ${budget}), worse in ${(100 * (baseRuns.length > 0 ? shareWorse(headRuns, baseRuns) : 1)).toFixed(0)}%`,
    );
    ok &&= !slower;
  }
  return ok;
};

const medians = (samples) =>
  Object.fromEntries(
    Object.entries(samples).map(([scenario, metrics]) => [
      scenario,
      Object.fromEntries(Object.entries(metrics).map(([metric, xs]) => [metric, median(xs)])),
    ]),
  );

/**
 * What a base checkout needs before it can be measured like this one. Install
 * runs with lifecycle scripts off, so the base's `prepare` neither rewrites
 * the repo config nor builds twice; but `prepare` is also where Panda's
 * `styled-system` is generated, which the web build imports, so `codegen` runs
 * first when the base has it. The web build is `build:web:perf`, as for this
 * checkout: only it installs the `__purrPerf` probe scenarios wait on, so a
 * base without it can't be measured alike. `grammars/dist` is gitignored and
 * built in Docker: when this checkout's dist was built from the base's grammar
 * sources (`distMatchesSources`), the base gets a copy (the build is
 * reproducible); otherwise it builds its own, and a base that can't is not
 * measured: one side would highlight and the other not. Without grammars
 * here, neither side has them.
 */
export const baseBuildSteps = ({ ref, scripts, headHasGrammars, headGrammarsFitBase }) => {
  if (!scripts["build:web:perf"]) {
    throw new Error(
      `perf: ${ref} has no build:web:perf, so it can't be measured like this checkout`,
    );
  }
  const grammars = !headHasGrammars
    ? []
    : headGrammarsFitBase
      ? ["copy-grammars"]
      : ["build:grammars"];
  if (grammars[0] === "build:grammars" && !scripts["build:grammars"]) {
    throw new Error(
      `perf: ${ref} has no build:grammars and this checkout's grammars weren't built from its sources, so both sides can't be given matching grammars`,
    );
  }
  return ["install", ...(scripts.codegen ? ["codegen"] : []), "build:web:perf", ...grammars];
};

/**
 * Why this checkout's grammars can't stand in a `--base` comparison, or null.
 * The base gets a copy of them when they were built from its sources, so a
 * dist left over from another ref (gitignored, so a branch switch keeps it)
 * would put the same old grammars on both sides and hide the branch's change.
 * A dist that fails verification is as bad. No dist at all is fine: then
 * neither side has one.
 */
export const headGrammarsProblem = ({ headHasGrammars, fitsHead, verified }) => {
  if (!headHasGrammars) return null;
  if (!fitsHead) {
    return "perf: grammars/dist wasn't built from this checkout's grammar sources; run `bun run build:grammars` (or remove it) before comparing with --base";
  }
  if (!verified) {
    return "perf: grammars/dist fails verification; run `bun run build:grammars` (or remove it) before comparing with --base";
  }
  return null;
};

/** A temporary worktree of `ref`, installed and built, removed afterwards. */
const withBaseCheckout = async (ref, fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-perf-base-"));
  cp.execFileSync("git", ["-C", ROOT, "worktree", "add", "--detach", dir, ref], {
    stdio: "ignore",
  });
  try {
    const headGrammars = path.join(ROOT, "grammars", "dist");
    const steps = baseBuildSteps({
      ref,
      scripts: JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).scripts ?? {},
      headHasGrammars: fs.existsSync(headGrammars),
      headGrammarsFitBase: distMatchesSources(dir, headGrammars),
    });
    for (const step of steps) {
      if (step === "install") {
        // Bun has no offline flag: a warm install cache serves every tarball,
        // and a base that predates bun.lock is migrated from its
        // pnpm-lock.yaml (the frozen check holds for it too).
        cp.execFileSync(process.execPath, ["install", "--frozen-lockfile", "--ignore-scripts"], {
          cwd: dir,
          stdio: "ignore",
        });
      } else if (step === "copy-grammars") {
        fs.cpSync(headGrammars, path.join(dir, "grammars", "dist"), { recursive: true });
      } else {
        // `--bun` runs the base's node-shebang tools (tsc, vite, panda) under
        // Bun even where the base has no bunfig.toml that says so.
        cp.execFileSync(process.execPath, ["--bun", "run", step], { cwd: dir, stdio: "ignore" });
      }
    }
    return await fn(dir);
  } finally {
    cp.execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", dir], { stdio: "ignore" });
  }
};

const LOCK = path.join(os.tmpdir(), "purr-perf.lock");

/**
 * One measurement on the machine at a time: two runs side by side load each
 * other's frames past the budgets. Waits while another live process holds the
 * lock; a lock whose holder is gone is taken over. Released on exit.
 */
export const takeMachineLock = async () => {
  let announced = false;
  for (;;) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: "wx" });
      process.once("exit", () => {
        if (fs.readFileSync(LOCK, "utf8") === String(process.pid)) fs.rmSync(LOCK, { force: true });
      });
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const holder = Number(fs.readFileSync(LOCK, "utf8"));
    let alive = false;
    try {
      process.kill(holder, 0);
      alive = true;
    } catch (error) {
      alive = error.code === "EPERM";
    }
    if (!alive) {
      fs.rmSync(LOCK, { force: true });
      continue;
    }
    if (!announced) console.error(`perf: waiting for another perf run (pid ${holder})`);
    announced = true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
};

/** Paths whose content cannot move a measurement; edits to them keep a recorded pass. */
const PASS_IGNORES = [
  "docs",
  "design",
  "desktop",
  "test",
  ".agents",
  ".claude",
  "**/*.md",
  "**/*.test.ts",
  "**/*.test.tsx",
];

/**
 * What a plain `check` measures, as one hash: the working tree's content
 * (untracked files included, ignored ones not, PASS_IGNORES aside), Node
 * and Chrome. Undefined when it cannot be told; the gate then just runs.
 */
const passKey = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-perf-key-"));
  try {
    const git = (args, extra) =>
      cp
        .execFileSync("git", ["-C", ROOT, ...args], {
          encoding: "utf8",
          // After isolatedEnv, which drops any GIT_INDEX_FILE, so the temporary index is the one used.
          env: { ...isolatedEnv(), ...extra },
          stdio: ["ignore", "pipe", "ignore"],
        })
        .trim();
    const index = path.join(dir, "index");
    // A copy of the real index keeps its stat cache, so `add` rehashes only what changed.
    fs.copyFileSync(path.resolve(ROOT, git(["rev-parse", "--git-path", "index"])), index);
    const env = { GIT_INDEX_FILE: index };
    git(["add", "-A", "--", ".", ...PASS_IGNORES.map((p) => `:(exclude,glob)${p}`)], env);
    const tree = git(["write-tree"], env);
    const chrome = cp.execFileSync("google-chrome", ["--version"], { encoding: "utf8" }).trim();
    return crypto
      .createHash("sha256")
      .update(`${tree}\nbun ${process.versions.bun}\n${chrome}`)
      .digest("hex")
      .slice(0, 16);
  } catch {
    return undefined;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** Where passes are recorded: one empty file per key, shared by every worktree of the clone. */
const passFile = (key) => {
  const common = cp
    .execFileSync("git", ["-C", ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      env: isolatedEnv(),
    })
    .trim();
  return path.join(common, "purr-perf", "passed", key);
};

const printRows = (rows, columns) => {
  for (const row of rows) {
    console.log(
      `${row.ok ? "ok  " : "FAIL"} ${row.scenario.padEnd(20)} ${row.metric.padEnd(18)} ${columns(row)}`,
    );
  }
};

const topAllocators = (profile, count = 25) => {
  const totals = new Map();
  const walk = (node) => {
    const frame = `${node.callFrame.functionName || "(anon)"} ${node.callFrame.url.split("/").pop()}:${node.callFrame.lineNumber + 1}`;
    totals.set(frame, (totals.get(frame) ?? 0) + node.selfSize);
    for (const child of node.children) walk(child);
  };
  walk(profile.head);
  return [...totals.entries()].toSorted((a, b) => b[1] - a[1]).slice(0, count);
};

const main = async () => {
  const command = process.argv[2];
  const runs = Number(arg("--runs", "5"));
  const only = arg("--only", undefined);
  const heapScenario = arg("--heap", undefined);
  if (command === "sample") {
    await takeMachineLock();
    const samples = await samplePair({ head: ROOT, base: arg("--against", ROOT), runs, only });
    console.log(`PERF-SAMPLES ${JSON.stringify(samples)}`);
    return;
  }
  for (const name of [only, heapScenario]) {
    if (name !== undefined && !SCENARIOS.some((scenario) => scenario.name === name)) {
      throw new Error(
        `unknown scenario: ${name} (scenarios: ${SCENARIOS.map((scenario) => scenario.name).join(", ")})`,
      );
    }
  }
  if (heapScenario) {
    await takeMachineLock();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-perf-heap-"));
    const server = await bootFixture({
      root: ROOT,
      port: await getFreePort(),
      dir: path.join(dir, "fixture"),
    });
    const chrome = await ChromeClient.launch(path.join(dir, "chrome"), {
      extraArgs: ["--enable-precise-memory-info"],
    });
    try {
      const scenario = SCENARIOS.find((s) => s.name === heapScenario);
      const metrics = await runScenario(chrome, server.url, scenario, { heap: true, root: ROOT });
      console.log(`allocMBPer1000px ${metrics.allocMBPer1000px.toFixed(2)}`);
      for (const [frame, bytes] of topAllocators(metrics.heapProfile))
        console.log(`${(bytes / 1e6).toFixed(1).padStart(8)} MB  ${frame}`);
    } finally {
      await chrome.close();
      await server.stop();
    }
    return;
  }
  const baseRef = arg("--base", undefined);
  if (command === "gate") {
    const shard = arg("--shard", undefined);
    if (!baseRef || (shard !== undefined && !SHARDS[shard - 1])) {
      throw new Error(`usage: perf.mjs gate --base <ref> [--shard 1-${SHARDS.length}]`);
    }
    await takeMachineLock();
    const ok = await gate({
      baseRef,
      only: shard === undefined ? only : SHARDS[shard - 1].join(","),
      budgets: JSON.parse(fs.readFileSync(path.join(HERE, "budgets.json"), "utf8")),
    });
    process.exitCode = ok ? 0 : 1;
    return;
  }
  const jsonOut = arg("--json", undefined);
  // A plain check of content that passed before is not run again (unless
  // --fresh); a plain check that passes is recorded either way.
  const key =
    command === "check" && !only && !baseRef && !jsonOut && runs === 5 ? passKey() : undefined;
  if (key && !process.argv.includes("--fresh") && fs.existsSync(passFile(key))) {
    console.log(
      `perf: this content passed the gate before (${key}); not run again (--fresh runs it)`,
    );
    return;
  }
  await takeMachineLock();
  if (baseRef) {
    // Under the lock: verification loads and parses with every grammar, which
    // would load another run's timed samples. It runs only when the source
    // hashes already say the dist is this checkout's.
    const headGrammars = path.join(ROOT, "grammars", "dist");
    const headHasGrammars = fs.existsSync(headGrammars);
    const fitsHead = headHasGrammars && distMatchesSources(ROOT, headGrammars);
    const problem = headGrammarsProblem({
      headHasGrammars,
      fitsHead,
      verified:
        fitsHead &&
        (await verifyGrammars(headGrammars, { quiet: true }).then(
          () => true,
          () => false,
        )),
    });
    if (problem) throw new Error(problem);
  }
  if (command === "check")
    cp.execFileSync(process.execPath, ["--bun", "run", "build:web:perf"], {
      cwd: ROOT,
      stdio: "inherit",
    });
  const budgets = JSON.parse(fs.readFileSync(path.join(HERE, "budgets.json"), "utf8"));
  // A comparison against a base or a JSON export wants every run's samples.
  const head = await measure({
    root: ROOT,
    runs,
    only,
    budgets: command === "check" && !baseRef && !jsonOut ? budgets : undefined,
  });
  const result = medians(head);
  if (jsonOut)
    fs.writeFileSync(jsonOut, JSON.stringify({ medians: result, samples: head }, null, 2));
  if (command === "run") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command !== "check")
    throw new Error(
      "usage: perf.mjs run|check|gate [--runs N (5)] [--only s] [--base ref] [--heap s] [--fresh]",
    );
  const scenarioBudgets = only ? (budgets[only] ? { [only]: budgets[only] } : {}) : budgets;
  const rows = compareToBudgets(result, scenarioBudgets);
  printRows(rows, (row) => `${Number(row.value).toFixed(1)} (budget ${row.budget})`);
  let ok = rows.every((row) => row.ok);
  if (baseRef) {
    const base = await withBaseCheckout(baseRef, (dir) => measure({ root: dir, runs, only }));
    const baseRows = compareToBase(head, base);
    printRows(
      baseRows,
      (row) => `${row.value.toFixed(1)} vs ${row.base.toFixed(1)} (±${row.bound.toFixed(1)})`,
    );
    ok &&= baseRows.every((row) => row.ok);
  }
  // Recorded only if the content did not change while it was measured.
  if (ok && key && passKey() === key) {
    fs.mkdirSync(path.dirname(passFile(key)), { recursive: true });
    fs.writeFileSync(passFile(key), "");
  }
  process.exitCode = ok ? 0 : 1;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
