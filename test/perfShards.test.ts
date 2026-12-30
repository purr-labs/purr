import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ChromeClient, ChromeGoneError } from "../.smoke/cdp.mjs";
import {
  againIfChromeGoes,
  isSettled,
  isSlower,
  isTiming,
  scenariosNamed,
  shareWorse,
  // @ts-expect-error — a plain .mjs module without types
} from "../perf/perf.mjs";
// @ts-expect-error — a plain .mjs module without types
import { SCENARIOS } from "../perf/scenarios.mjs";
// @ts-expect-error — a plain .mjs module without types
import { SHARDS } from "../perf/shards.mjs";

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

void test("the same code on a slow machine is not slower; a real slowdown is", () => {
  const base = [1600, 1622, 1650, 1590, 1702, 1611, 1640, 1605, 1630, 1618];
  assert.equal(isSlower(base.toReversed(), base), false);
  assert.equal(
    isSlower(
      base.map((ms) => ms * 1.03),
      base,
    ),
    false,
  );
  assert.equal(
    isSlower(
      base.map((ms) => ms * 1.15),
      base,
    ),
    true,
  );
  // One long frame now and then on both sides is the machine; in every run it is the code.
  assert.equal(isSlower([1, 0, 1, 0, 1, 1, 0, 1, 1, 0], [0, 1, 0, 0, 1, 0, 0, 0, 1, 0]), false);
  assert.equal(isSlower(Array(10).fill(1), [0, 0, 1, 0, 0, 0, 0, 0, 0, 0]), true);
});

void test("without base runs a timing over its budget has no excuse", () => {
  assert.equal(isSlower([1], []), true);
  assert.equal(shareWorse([1, 2], [1, 2]), 0.5);
});

void test("the second look stops early only when the outcome is clear", () => {
  const base = [100, 102, 98, 101, 99, 100];
  assert.equal(isSettled([101, 99, 100, 98, 102, 100], base), true);
  assert.equal(isSettled([101, 99, 100, 98, 102], base), false);
  assert.equal(isSettled([103, 104, 99, 105, 101, 106], base), false);
  assert.equal(isSettled([201, 220, 190, 240, 199, 230], base), true);
  // Worse in every pair, but by less than counts as slower: not settled.
  assert.equal(isSettled([103, 104, 103, 104, 103, 104], base), false);
});

void test("a crashed Chrome fails every waiting command, and is measured once more", async () => {
  const ws = Object.assign(new EventTarget(), { send: () => {}, close: () => {} });
  const chrome = new ChromeClient({ exitCode: 1, signalCode: null }, ws, 0, {}, "/nonexistent", []);
  const waiting = chrome.send("Runtime.evaluate");
  ws.dispatchEvent(new Event("close"));
  await assert.rejects(waiting, ChromeGoneError);
  await assert.rejects(chrome.send("Page.enable"), ChromeGoneError);
  await chrome.close();

  let tries = 0;
  const crash = async () => {
    if (++tries === 1) throw new ChromeGoneError();
    return "measured";
  };
  assert.equal(await againIfChromeGoes(crash), "measured");
  await assert.rejects(
    againIfChromeGoes(async () => {
      throw new ChromeGoneError();
    }),
    ChromeGoneError,
  );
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
