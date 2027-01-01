// The CPU cost of a file's blocks (src/blocks/extract.ts) as a request for them pays it: the parse,
// the query and the extraction, on the nested 10,000 lines that the diff-rendering scenarios for
// pinned lines and the scope line show. Timings are CPU time, not wall-clock, as in the other perf
// files.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

// @ts-expect-error — a plain .mjs module without types
import { NESTED_LINES, nestedText } from "../perf/fixture.mjs";
import { createEngine } from "../src/highlight/engine.ts";
import { cpuMs } from "./helpers/reviewWritePerfFixture.ts";

// Not from a run of this file. This repository's DiffPane.tsx, half as large again with half as
// many blocks, took 224 ms, parse included, on a loaded machine when the extraction was written
// (2026-12-29). That makes about 250 ms here, and the bound is four times that, as in
// hideWhitespace.perf.ts. It catches an extraction several times slower, not every step that
// grows with the square of the blocks: over some 3,000 of them a cheap one still fits.
const BOUND_MS = 1_000;
const RUNS = 5;

void test("the blocks of 10,000 nested lines are extracted within their bound", async (t) => {
  const text: string = nestedText(NESTED_LINES, 4);
  const engine = createEngine({ grammarsDir: join(import.meta.dirname, "..", "grammars", "dist") });
  // Loads the grammar, which a server does once.
  await engine.extractBlocks("const a = 1;", "typescript");
  const times: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    const start = cpuMs();
    const blocks = await engine.extractBlocks(text, "typescript");
    times.push(cpuMs() - start);
    assert.ok(blocks && blocks.length > 2_000, `${blocks?.length} blocks`);
  }
  const median = times.toSorted((a, b) => a - b)[Math.floor(RUNS / 2)]!;
  t.diagnostic(`median ${median.toFixed(0)} ms CPU over ${RUNS} runs`);
  assert.ok(median <= BOUND_MS, `median ${median.toFixed(0)} ms CPU exceeds ${BOUND_MS} ms`);
});
