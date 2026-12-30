#!/usr/bin/env bun
// perf/perf.mjs — purr's performance gate. Boots the fixture (perf/fixture.mjs via
// perf/serve.ts), drives headless Chrome over CDP, runs each scenario N times, and
// compares the medians to perf/budgets.json (`check`) or to another ref (`--base`).
//   bun perf/perf.mjs run   [--runs 5] [--only <scenario>] [--json out.json]
//   bun perf/perf.mjs check [--runs 5] [--base <ref>]
//   bun perf/perf.mjs gate --base <ref> [--shard <n>] [--report <file>]   (the Perf workflow's check)
//   bun perf/perf.mjs run --heap <scenario>   (allocation profile, top frames)
import cp from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PAGE_SECRET_PARAM } from "@purr/api-types";

import { ChromeClient, ChromeGoneError, getFreePort } from "../.smoke/cdp.mjs";
import { distMatchesSources } from "../grammars/inputs.ts";
import { verifyGrammars } from "../grammars/verify.ts";
import { bootFixture } from "./fixture.mjs";
import { HELPERS, POINTER_OVER_GUTTER, SCENARIOS } from "./scenarios.mjs";
import { SHARDS } from "./shards.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

export const median = (xs) => {
  const s = xs.toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  if (xs.some(Number.isNaN)) return Number.NaN;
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
export const runScenario = async (chrome, url, scenario, options) => {
  const target = await chrome.createTarget();
  try {
    return await runInTab(chrome, target, url, scenario, options);
  } finally {
    // A tab left open by a scenario that threw would run beside the next one.
    await chrome.send("Target.closeTarget", { targetId: target.targetId }).catch(() => {});
  }
};

const runInTab = async (
  chrome,
  { targetId, sessionId },
  url,
  scenario,
  { heap, root, pageSecret },
) => {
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
  // Every tab of this Chrome is one that purr opened from then on, as each is for a reader; the
  // other scenarios come before.
  const own = scenario.opensAsOwn ? `&${PAGE_SECRET_PARAM}=${pageSecret}` : "";
  await send("Page.navigate", { url: `${url}${query}${scenario.hash ?? ""}${own}` });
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
      if (!hasWhatItNeeds(scenario, root)) continue;
      samples[scenario.name] = {};
      const started = Date.now();
      let run = 0;
      while (run < runs) {
        const metrics = await runScenario(chrome, server.url, scenario, {
          heap: true,
          root,
          pageSecret: server.pageSecret,
        });
        delete metrics.heapProfile;
        for (const metric of Object.keys(budgets?.[scenario.name] ?? {})) {
          metrics[metric] = numberOrNaN(metrics[metric]);
        }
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

/** A budgeted value, or NaN, which is over any budget, when a run did not report a number. */
const numberOrNaN = (value) => (Number.isFinite(value) ? value : Number.NaN);

/** Whether the purr at `root` has what a scenario measures: a base may be from before it. */
const hasWhatItNeeds = ({ needs }, root) => !needs || fs.existsSync(path.join(root, needs));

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

const budgetsOf = (only, budgets) =>
  Object.fromEntries(
    scenariosNamed(only)
      .filter(({ name }) => budgets[name])
      .map(({ name }) => [name, budgets[name]]),
  );

/**
 * Measures two built checkouts side by side on one machine: each has a server
 * of its own, and their runs alternate (base first, then head first), so what
 * the machine does meanwhile falls on both. Every run is kept, in order. A run
 * that throws is kept as `{ error }` and does not stop the others. `enough`,
 * when given, is asked after every pair whether to stop.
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
            if (!hasWhatItNeeds(scenario, root)) throw new Error("not in this purr yet");
            const metrics = await runScenario(chrome, server.url, scenario, {
              heap: true,
              root,
              pageSecret: server.pageSecret,
            });
            delete metrics.heapProfile;
            kept[side].push(metrics);
          } catch (error) {
            if (error instanceof ChromeGoneError) throw error;
            console.error(`perf: ${scenario.name} (${side}) threw: ${error.message}`);
            kept[side].push({ error: error.message });
          }
        }
        if (enough?.(kept)) break;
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

/** Whether `head` is over `budget`, and slower than `base` by enough and often enough. */
const isOverAndSlower = (head, base, budget) =>
  median(head) > budget && median(head) > 1.05 * median(base) && shareWorse(head, base) >= 0.85;

/**
 * Whether the code is what puts a timing over its budget, from runs measured
 * side by side with the base, and not a slow or busy machine: the head's median
 * is over the budget, more than 5% above the base's, and the head is worse in
 * at least 85% of all pairs of one run from each. For ten runs a side of the
 * same code, chance reaches that share about once in 290, if the runs are
 * independent and without ties. A head run without a number is a regression. A
 * base run without one excuses nothing: the budget alone decides.
 */
export const isRegression = (head, base, budget) => {
  if (head.length === 0 || !head.every(Number.isFinite)) return true;
  if (base.length === 0 || !base.every(Number.isFinite)) return median(head) > budget;
  return isOverAndSlower(head, base, budget);
};

/** Runs a side in a comparison with the base. */
export const PAIRED_RUNS = 10;

/**
 * Whether no outcome of the runs still to come could change `isRegression`:
 * not a regression with them all as bad for the head as can be, or one with
 * them all as good.
 */
export const isSettled = (head, base, budget, runs = PAIRED_RUNS) => {
  if (!head.every(Number.isFinite)) return true;
  if (!base.every(Number.isFinite)) return false;
  const left = Array(Math.max(0, runs - head.length));
  const low = [...left].fill(Number.NEGATIVE_INFINITY);
  const high = [...left].fill(Number.POSITIVE_INFINITY);
  return (
    !isOverAndSlower([...head, ...high], [...base, ...low], budget) ||
    isOverAndSlower([...head, ...low], [...base, ...high], budget)
  );
};

/** The outcome in words, for a log. */
export const besideBase = (head, base, budget) =>
  `${median(head).toFixed(1)} beside ${median(base).toFixed(1)} for the base (budget ${budget}), worse in ${(100 * shareWorse(head, base)).toFixed(0)}%`;

/** `measuring`, once more if the browser went away in it, as it seems to in one job of 400 on CI. */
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
 * if it is over the budget again and slower than the base. `report` is called
 * with every metric's outcome, again when a comparison has changed some.
 */
const gate = async ({ baseRef, only, budgets, report }) => {
  const head = await againIfChromeGoes(() => measure({ root: ROOT, runs: 5, only, budgets }));
  const rows = compareToBudgets(medians(head), budgetsOf(only, budgets));
  printRows(rows, (row) => `${Number(row.value).toFixed(1)} (budget ${row.budget})`);
  const over = rows.filter((row) => !row.ok);
  const retried = over.filter((row) => isTiming(row.metric) && !Number.isNaN(row.value));
  let ok = retried.length === over.length;
  const outcomes = rows.map((row) => ({
    ...row,
    result: row.ok ? "ok" : retried.includes(row) ? "not compared" : "FAIL",
  }));
  report(outcomes);
  if (!ok || retried.length === 0) return ok;

  console.log(`\nOver budget, maybe for a slow runner: measuring again beside ${baseRef}`);
  await withMergeBaseCheckout(baseRef, async (dir) => {
    for (const name of new Set(retried.map((row) => row.scenario))) {
      const metrics = retried.filter((row) => row.scenario === name);
      const valuesOf = (runs, metric) => runs.map((run) => numberOrNaN(run[metric]));
      const { head: headRuns, base: baseRuns } = (
        await againIfChromeGoes(() =>
          samplePair({
            head: ROOT,
            base: dir,
            runs: PAIRED_RUNS,
            only: name,
            enough: (kept) =>
              metrics.every(({ metric, budget }) =>
                isSettled(valuesOf(kept.head, metric), valuesOf(kept.base, metric), budget),
              ),
          }),
        )
      )[name];
      for (const { scenario, metric, budget } of metrics) {
        const [own, other] = [valuesOf(headRuns, metric), valuesOf(baseRuns, metric)];
        const regressed = isRegression(own, other, budget);
        printRows([{ ok: !regressed, scenario, metric }], () => besideBase(own, other, budget));
        ok &&= !regressed;
        Object.assign(
          outcomes.find((row) => row.scenario === scenario && row.metric === metric),
          {
            result: regressed ? "FAIL" : "ok beside main",
            value: median(own),
            base: median(other),
            worse: shareWorse(own, other),
          },
        );
      }
      report(outcomes);
      // The outcome is known; on a much slower head the rest could take many minutes.
      if (!ok) break;
    }
  });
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

/** `fn` with a checkout of the commit this one left `ref` at (see `withBaseCheckout`). */
export const withMergeBaseCheckout = (ref, fn) =>
  withBaseCheckout(
    cp.execFileSync("git", ["-C", ROOT, "merge-base", "HEAD", ref], { encoding: "utf8" }).trim(),
    fn,
  );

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

const RESULT_MARKS = { ok: "✅", "ok beside main": "✅", "not compared": "⚪", FAIL: "❌" };

/** The gate's outcomes as rows of the table that the Perf workflow's `verdict` job puts together. */
export const tableRows = (outcomes) =>
  outcomes
    .map(({ result, scenario, metric, value, budget, base, worse }) => {
      const number = (x) => (Number.isFinite(x) ? String(Number(x.toFixed(1))) : "no number");
      // One decimal, or 84.5% would read as the 85% that fails.
      const share =
        Number.isFinite(value) && Number.isFinite(base) ? `${(100 * worse).toFixed(1)}%` : "";
      const beside = base === undefined ? ["", ""] : [number(base), share];
      const cells = [
        `${RESULT_MARKS[result]} ${result}`,
        scenario,
        metric,
        number(value),
        budget,
        ...beside,
      ];
      return `| ${cells.join(" | ")} |\n`;
    })
    .join("");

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
  scenariosNamed(only);
  if (heapScenario?.includes(",")) throw new Error("--heap takes one scenario");
  scenariosNamed(heapScenario);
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
      const metrics = await runScenario(chrome, server.url, scenario, {
        heap: true,
        root: ROOT,
        pageSecret: server.pageSecret,
      });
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
      throw new Error(
        `usage: perf.mjs gate --base <ref> [--shard 1-${SHARDS.length}] [--report <file>]`,
      );
    }
    const reportFile = arg("--report", undefined);
    await takeMachineLock();
    const ok = await gate({
      baseRef,
      only: shard === undefined ? only : SHARDS[shard - 1].join(","),
      budgets: JSON.parse(fs.readFileSync(path.join(HERE, "budgets.json"), "utf8")),
      report: (outcomes) => {
        if (reportFile === undefined) return;
        try {
          fs.writeFileSync(reportFile, tableRows(outcomes));
        } catch (error) {
          console.error(`perf: no report written: ${error.message}`);
        }
      },
    });
    process.exitCode = ok ? 0 : 1;
    return;
  }
  const jsonOut = arg("--json", undefined);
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
      "usage: perf.mjs run|check|gate [--runs N (5)] [--only s] [--base ref] [--heap s]",
    );
  const scenarioBudgets = budgetsOf(only, budgets);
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
  process.exitCode = ok ? 0 : 1;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
