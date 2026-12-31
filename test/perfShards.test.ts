import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { ChromeClient, ChromeGoneError } from "../.smoke/cdp.mjs";
import {
  againIfChromeGoes,
  isRegression,
  isSettled,
  isTiming,
  median,
  tableRows,
  scenariosNamed,
  shareWorse,
  // @ts-expect-error — a plain .mjs module without types
} from "../perf/perf.mjs";
// @ts-expect-error — a plain .mjs module without types
import { SCENARIOS } from "../perf/scenarios.mjs";
// @ts-expect-error — a plain .mjs module without types
import { SHARDS } from "../perf/shards.mjs";
import { tmpDir } from "./helpers/tmp.ts";

const read = (path: string): string => readFileSync(join(import.meta.dirname, "..", path), "utf8");

void test("every scenario is in exactly one shard, and the workflow runs every shard", () => {
  assert.deepEqual(
    SHARDS.flat().toSorted(),
    SCENARIOS.map((scenario: { name: string }) => scenario.name).toSorted(),
  );
  const listed = /shard: \[([\d, ]+)\]/.exec(read(".github/workflows/perf.yml"))![1]!;
  assert.deepEqual(
    listed.split(", ").map(Number),
    SHARDS.map((_: unknown, i: number) => i + 1),
  );
});

void test("every budget is a scenario's, so none is left behind by a rename", () => {
  const names = SCENARIOS.map((scenario: { name: string }) => scenario.name);
  assert.deepEqual(
    Object.keys(JSON.parse(read("perf/budgets.json"))).filter((name) => !names.includes(name)),
    [],
  );
});

void test("only what a machine's speed moves counts as a timing", () => {
  const budgets: Record<string, Record<string, number>> = JSON.parse(read("perf/budgets.json"));
  const metrics = [...new Set(Object.values(budgets).flatMap((budget) => Object.keys(budget)))];
  assert.deepEqual(metrics.filter((metric) => !isTiming(metric)).toSorted(), [
    "allocMBPer1000px",
    "estimateErrorPct",
    "gateDriftPx",
    "heapAfterCloseMB",
    "inViewFetches",
    "maxDriftPx",
    "maxMountedRows",
    "maxScrollJumpPx",
    "unwantedRenders",
    "unwantedRequests",
  ]);
});

void test("--only takes a list, and refuses a name it does not know", () => {
  assert.deepEqual(
    scenariosNamed("hold-next,find-scroll").map((s: { name: string }) => s.name),
    ["find-scroll", "hold-next"],
  );
  assert.throws(() => scenariosNamed("hold-next,nope"), /unknown scenario: nope/);
});

const SLOW_MACHINE = [1600, 1622, 1650, 1590, 1702, 1611, 1640, 1605, 1630, 1618];
const times = (xs: readonly number[], by: number): number[] => xs.map((x) => x * by);

void test("over the budget on a slow machine is no regression; slower than the base is", () => {
  assert.equal(isRegression(SLOW_MACHINE.toReversed(), SLOW_MACHINE, 1500), false);
  assert.equal(isRegression(times(SLOW_MACHINE, 1.03), SLOW_MACHINE, 1500), false);
  assert.equal(isRegression(times(SLOW_MACHINE, 1.15), SLOW_MACHINE, 1500), true);
  assert.equal(isRegression(times(SLOW_MACHINE, 1.15), SLOW_MACHINE, 5000), false);
  // One long frame now and then on both sides is the machine; in every run it is the code.
  const now = [1, 0, 1, 0, 1, 1, 0, 1, 1, 0];
  assert.equal(isRegression(now, [0, 1, 0, 0, 1, 0, 0, 0, 1, 0], 0), false);
  assert.equal(isRegression(Array(10).fill(1), [0, 0, 1, 0, 0, 0, 0, 0, 0, 0], 0), true);
});

void test("the rule's edges: more than 5% slower, and worse in at least 85% of the pairs", () => {
  const base = Array(10).fill(100);
  assert.equal(isRegression(Array(10).fill(105), base, 50), false);
  assert.equal(isRegression(Array(10).fill(105.1), base, 50), true);
  // Ties count half: 7 worse and 3 equal make exactly 85%; 6 and 4 make 80%.
  const worse = (n: number) => [...Array(n).fill(200), ...Array(10 - n).fill(100)];
  assert.equal(shareWorse(worse(7), base), 0.85);
  assert.equal(isRegression(worse(7), base, 50), true);
  assert.equal(isRegression(worse(6), base, 50), false);
});

void test("a run without a number counts against the head, and never excuses it", () => {
  assert.equal(isRegression([], SLOW_MACHINE, 1500), true);
  assert.equal(isRegression([1, Number.NaN], [100, 100], 1500), true);
  // Nine base runs failed and one was slow: only the budget is left to judge by.
  const base = [9000, ...Array(9).fill(Number.NaN)];
  assert.equal(isRegression(SLOW_MACHINE, base, 1500), true);
  assert.equal(isRegression(SLOW_MACHINE, base, 5000), false);
  for (const runs of [
    [1, 2, Number.NaN],
    [Number.NaN, 1, 2],
  ])
    assert.ok(Number.isNaN(median(runs)));
});

void test("measuring stops early only when the runs left cannot change the outcome", () => {
  // 58% worse after six runs, and a regression after ten.
  const head = [115, 125, 135, 145, 155, 165, 180, 180, 180, 180];
  const base = [110, 120, 130, 140, 150, 160, 100, 100, 100, 100];
  assert.equal(isRegression(head, base, 150), true);
  assert.equal(isSettled(head.slice(0, 6), base.slice(0, 6), 150), false);

  // Every prefix it settles on agrees with all ten runs, whatever they are.
  let seed = 7;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
  let early = 0;
  for (let round = 0; round < 2000; round++) {
    const slower = 1 + next() * 0.4;
    const h = Array.from({ length: 10 }, () => 100 * slower * (1 + next() * 0.3));
    const b = Array.from({ length: 10 }, () => 100 * (1 + next() * 0.3));
    for (let n = 1; n <= 10; n++) {
      if (!isSettled(h.slice(0, n), b.slice(0, n), 120)) continue;
      if (n < 10) early++;
      // The verdict is on the runs measured, so it must match the one on all ten.
      assert.equal(isRegression(h.slice(0, n), b.slice(0, n), 120), isRegression(h, b, 120));
      break;
    }
    assert.ok(isSettled(h, b, 120));
  }
  assert.ok(early > 100, `stopped early ${early} times`);
});

void test("a crashed Chrome fails every waiting command, and is measured once more", async () => {
  const ws = Object.assign(new EventTarget(), { send: () => {}, close: () => {} });
  const chrome = new ChromeClient({ exitCode: 1, signalCode: null }, ws, 0, {}, "/nonexistent", []);
  const waiting = [chrome.send("Runtime.evaluate"), chrome.send("Page.navigate")];
  ws.dispatchEvent(new Event("close"));
  await Promise.all(waiting.map((command) => assert.rejects(command, ChromeGoneError)));
  await assert.rejects(chrome.send("Page.enable"), ChromeGoneError);
  await chrome.close();

  let tries = 0;
  const crash = async () => {
    if (++tries === 1) throw new ChromeGoneError();
    return "measured";
  };
  assert.equal(await againIfChromeGoes(crash), "measured");
  tries = 0;
  await assert.rejects(
    againIfChromeGoes(async () => {
      tries++;
      throw new ChromeGoneError();
    }),
    ChromeGoneError,
  );
  assert.equal(tries, 2);
  tries = 0;
  await assert.rejects(
    againIfChromeGoes(async () => {
      tries++;
      throw new Error("a scenario threw");
    }),
    /a scenario threw/,
  );
  assert.equal(tries, 1);
});

void test(
  "the verdict needs every shard's own word, not only a matrix that counts as passed",
  { skip: process.platform === "win32" },
  () => {
    const workflow = read(".github/workflows/perf.yml");
    const outputs = [
      ...workflow.matchAll(/^      (shard-\d+): \$\{\{ steps\.passed\.outputs\.(.+) \}\}$/gm),
    ];
    // The verdict's is the last script in the file.
    const script = workflow.slice(workflow.lastIndexOf("run: |") + "run: |".length);
    const names: string[] = SHARDS.map((_: unknown, i: number) => `shard-${i + 1}`);
    assert.deepEqual(
      outputs.map(([, name, from]) => [name, from]),
      names.map((name) => [name, name]),
    );
    const passes = (
      shards: string[],
      { results = "success success success", server = "passed" } = {},
    ) =>
      spawnSync("bash", ["-e", "-c", script], {
        env: {
          ...process.env,
          RESULTS: results,
          SERVER: server,
          SHARDS: JSON.stringify(Object.fromEntries(shards.map((name) => [name, "passed"]))),
        },
      }).status === 0;
    assert.ok(passes(names));
    for (const missing of names)
      assert.ok(!passes(names.filter((name) => name !== missing)), missing);
    assert.ok(!passes(names, { server: "" }));
    assert.ok(!passes(names, { results: "success failure success" }));
  },
);

void test(
  "the run's page has a table: failures first, then what was compared with main",
  { skip: process.platform === "win32" },
  (t) => {
    const workflow = read(".github/workflows/perf.yml");
    const rowsFrom = [
      ...workflow.matchAll(/^ {6}(rows-\d+): \$\{\{ steps\.rows\.outputs\.(.+) \}\}$/gm),
    ];
    const names: string[] = SHARDS.map((_: unknown, i: number) => `rows-${i + 1}`);
    assert.deepEqual(
      rowsFrom.map(([, name, from]) => [name, from]),
      names.map((name) => [name, name]),
    );
    const script = workflow
      .split("run: |")
      .at(-2)!
      .split(/\n {6}[#-]/)[0]!;
    const summary = (outputs: Record<string, string>, server: string): string => {
      const cwd = tmpDir(t, "purr-perf-summary-");
      const file = join(cwd, "summary.md");
      const { status, stderr } = spawnSync("bash", ["-e", "-c", script], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          ROWS: Object.values(outputs).join("~"),
          SHARDS: JSON.stringify(outputs, null, 2),
          SERVER: server,
          GITHUB_STEP_SUMMARY: file,
        },
      });
      assert.equal(status, 0, stderr);
      return readFileSync(file, "utf8");
    };
    const row = { scenario: "s", metric: "m", value: 12.34, budget: 10 };
    const failed = tableRows([{ ...row, result: "FAIL", base: 11, worse: 0.912 }]);
    const compared = tableRows([{ ...row, result: "ok beside main", base: 12, worse: 0.5 }]);
    const skipped = tableRows([{ ...row, result: "not compared" }]);
    const fine = tableRows([{ ...row, result: "ok", value: 9 }]);
    const missing = tableRows([{ ...row, result: "FAIL", value: Number.NaN }]);
    assert.equal(failed, "| ❌ FAIL | s | m | 12.3 | 10 | 11 | 91.2% |\n");
    assert.equal(fine, "| ✅ ok | s | m | 9 | 10 |  |  |\n");
    const noBase = tableRows([{ ...row, result: "FAIL", base: Number.NaN, worse: 0 }]);
    assert.equal(noBase, "| ❌ FAIL | s | m | 12.3 | 10 | no number |  |\n");
    assert.equal(missing, "| ❌ FAIL | s | m | no number | 10 |  |  |\n");

    const outputs: Record<string, string> = Object.fromEntries(
      names.flatMap((name, i) => [
        [name, fine],
        [`shard-${i + 1}`, "passed"],
      ]),
    );
    const text = summary(
      { ...outputs, "rows-9": fine + failed, "rows-10": compared + skipped },
      "passed",
    );
    const order = [failed, compared, skipped, "<details>", fine].map((part) => text.indexOf(part));
    assert.ok(!order.includes(-1), text);
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
    );
    assert.doesNotMatch(text, /stopped before|passed\n~|budgets` failed/);

    assert.doesNotMatch(summary(outputs, "passed"), /### Failed|not clearly slower/);

    const { "rows-4": _, ...withoutFour } = outputs;
    const broken = summary(withoutFour, "");
    assert.match(broken, /`scenarios \(4\)` stopped before it had results/);
    assert.equal(broken.match(/stopped before/g)!.length, 1);
    assert.match(broken, /server CPU budgets` failed/);

    // Crashed in the middle of a comparison: its rows are from before, and name no failure.
    const crashed: Record<string, string> = { ...outputs, "rows-7": skipped };
    delete crashed["shard-7"];
    assert.match(summary(crashed, "passed"), /❌ `scenarios \(7\)` failed/);
    assert.doesNotMatch(summary(outputs, "passed"), /❌/);
  },
);
