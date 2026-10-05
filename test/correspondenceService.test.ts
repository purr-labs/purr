import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createCorrespondenceService } from "../src/correspondenceService.ts";
import { previousLine, type CorrespondenceInput } from "../src/lineCorrespondence.ts";
import { tmpDir } from "./helpers/tmp.ts";

const input = (oldLines: string[], newLines: string[]): CorrespondenceInput => ({
  oldLines,
  newLines,
  tracked: 0,
  before: { old: [], new: [] },
  after: { old: [], new: [] },
  whitespace: "all",
});

/** A hunk whose similarity scoring takes well over a few milliseconds. */
const heavy = (): CorrespondenceInput =>
  input(
    Array.from({ length: 1500 }, (_line, i) =>
      Array.from({ length: 64 }, (_token, k) => `identifierNumber${i}x${k}`).join(" "),
    ),
    [Array.from({ length: 64 }, (_token, k) => `identifierNumber7x${k}y`).join(" ")],
  );

void test("a call answers what the pure module answers", async (t) => {
  const service = createCorrespondenceService();
  t.after(() => service.terminate());
  const sample = input(["const total = price * qty;"], ["const total = price * quantity;"]);
  assert.deepEqual(await service.run(sample), previousLine(sample));
});

void test("a call past its budget answers timeout, and the next call still answers", async (t) => {
  const service = createCorrespondenceService({ budgetMs: 1 });
  t.after(() => service.terminate());
  assert.deepEqual(await service.run(heavy()), { kind: "timeout" });
  const roomy = createCorrespondenceService();
  t.after(() => roomy.terminate());
  const sample = input(["a();"], ["a();"]);
  assert.equal((await roomy.run(sample)).kind, "matched");
  // The timed-out service starts a fresh worker for its next call.
  const after = await service.run(input([], ["x();"]));
  assert.ok(after.kind === "insertion" || after.kind === "timeout", JSON.stringify(after));
});

void test("an aborted signal rejects with its reason", async (t) => {
  const service = createCorrespondenceService();
  t.after(() => service.terminate());
  const controller = new AbortController();
  const pending = service.run(heavy(), controller.signal);
  controller.abort(new Error("closed"));
  await assert.rejects(pending, /closed/);
  assert.equal((await service.run(input(["a();"], ["a();"]))).kind, "matched");
});

void test("the event loop keeps turning while a slow call runs", async (t) => {
  const service = createCorrespondenceService({ budgetMs: 10_000 });
  t.after(() => service.terminate());
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
  }, 5);
  try {
    await service.run(heavy());
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 3, `only ${ticks} ticks during the call`);
});

void test("by default a call gets 200 ms, then answers timeout", async (t) => {
  // A worker that never answers: only the budget ends the call.
  const dir = tmpDir(t, "purr-busy-worker-");
  const busy = join(dir, "busy.mjs");
  writeFileSync(
    busy,
    'import { parentPort } from "node:worker_threads";\nparentPort.on("message", () => {});\n',
  );
  const service = createCorrespondenceService({ workerUrl: pathToFileURL(busy) });
  t.after(() => service.terminate());
  const started = Date.now();
  assert.deepEqual(await service.run(input(["a"], ["b"])), { kind: "timeout" });
  const took = Date.now() - started;
  assert.ok(took >= 150 && took < 1000, `answered after ${took} ms`);
});
