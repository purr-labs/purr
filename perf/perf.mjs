#!/usr/bin/env node
// perf/perf.mjs — purr's performance gate. Boots the fixture (perf/fixture.mjs),
// drives headless Chrome over CDP, runs each scenario N times, and compares
// the medians to perf/budgets.json (`check`) or to another ref (`--base`).
//   node perf/perf.mjs run   [--runs 5] [--only <scenario>] [--json out.json]
//   node perf/perf.mjs check [--runs 5] [--base <ref>]
//   node perf/perf.mjs run --heap <scenario>   (allocation profile, top frames)
import cp from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ChromeClient, getFreePort } from "../.smoke/cdp.mjs";
import { bootFixture } from "./fixture.mjs";
import { HELPERS, POINTER_OVER_GUTTER, SCENARIOS } from "./scenarios.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

export const median = (xs) => {
  const s = xs.toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

export const compareToBudgets = (results, budgets) =>
  Object.entries(budgets).flatMap(([scenario, metrics]) =>
    Object.entries(metrics).map(([metric, budget]) => {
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
const runScenario = async (chrome, url, scenario, { heap }) => {
  const { targetId, sessionId } = await chrome.createTarget();
  const send = (method, params) => chrome.send(method, params, sessionId);
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send("Page.navigate", { url: url + scenario.hash });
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
  const metrics = { ...(await evaluate(`(async () => { ${HELPERS}\n${scenario.body}\n})()`)) };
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

/** Runs every scenario `runs` times against the purr at `root`; per-metric samples. */
export const measure = async ({ root, runs, only }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-perf-"));
  const port = await getFreePort();
  const server = await bootFixture({ root, port, dir: path.join(dir, "fixture") });
  const chrome = await ChromeClient.launch(path.join(dir, "chrome"), {
    extraArgs: ["--enable-precise-memory-info"],
  });
  const samples = {};
  try {
    for (const scenario of SCENARIOS.filter((s) => !only || s.name === only)) {
      samples[scenario.name] = {};
      for (let run = 0; run < runs; run++) {
        const metrics = await runScenario(chrome, server.url, scenario, { heap: true });
        delete metrics.heapProfile;
        for (const [metric, value] of Object.entries(metrics)) {
          (samples[scenario.name][metric] ??= []).push(value);
        }
      }
    }
  } finally {
    await chrome.close();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return samples;
};

const medians = (samples) =>
  Object.fromEntries(
    Object.entries(samples).map(([scenario, metrics]) => [
      scenario,
      Object.fromEntries(Object.entries(metrics).map(([metric, xs]) => [metric, median(xs)])),
    ]),
  );

/** A temporary worktree of `ref`, installed and built, removed afterwards. */
const withBaseCheckout = async (ref, fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-perf-base-"));
  cp.execFileSync("git", ["-C", ROOT, "worktree", "add", "--detach", dir, ref], {
    stdio: "ignore",
  });
  try {
    cp.execFileSync("pnpm", ["install", "--offline", "--frozen-lockfile"], {
      cwd: dir,
      stdio: "ignore",
    });
    cp.execFileSync("pnpm", ["run", "build:web"], { cwd: dir, stdio: "ignore" });
    return await fn(dir);
  } finally {
    cp.execFileSync("git", ["-C", ROOT, "worktree", "remove", "--force", dir], { stdio: "ignore" });
  }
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
  for (const name of [only, heapScenario]) {
    if (name !== undefined && !SCENARIOS.some((scenario) => scenario.name === name)) {
      throw new Error(
        `unknown scenario: ${name} (scenarios: ${SCENARIOS.map((scenario) => scenario.name).join(", ")})`,
      );
    }
  }
  if (heapScenario) {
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
      const metrics = await runScenario(chrome, server.url, scenario, { heap: true });
      console.log(`allocMBPer1000px ${metrics.allocMBPer1000px.toFixed(2)}`);
      for (const [frame, bytes] of topAllocators(metrics.heapProfile))
        console.log(`${(bytes / 1e6).toFixed(1).padStart(8)} MB  ${frame}`);
    } finally {
      await chrome.close();
      await server.stop();
    }
    return;
  }
  const head = await measure({ root: ROOT, runs, only });
  const result = medians(head);
  const jsonOut = arg("--json", undefined);
  if (jsonOut)
    fs.writeFileSync(jsonOut, JSON.stringify({ medians: result, samples: head }, null, 2));
  if (command === "run") {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command !== "check")
    throw new Error("usage: perf.mjs run|check [--runs N (5)] [--only s] [--base ref] [--heap s]");
  const budgets = JSON.parse(fs.readFileSync(path.join(HERE, "budgets.json"), "utf8"));
  const rows = compareToBudgets(result, only ? { [only]: budgets[only] } : budgets);
  printRows(rows, (row) => `${Number(row.value).toFixed(1)} (budget ${row.budget})`);
  let ok = rows.every((row) => row.ok);
  const baseRef = arg("--base", undefined);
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
