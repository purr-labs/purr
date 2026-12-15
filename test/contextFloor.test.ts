// Reviewed diffs take a context of at least 1 (design 2026-12-09 §4.1): git's
// edit script is the same at every context of 1 or more, but at 0 it first
// trims the common tail, which can move a change. 512 lines of `x` against
// 513: `-U0` adds new line 2, every positive context adds new line 513.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type { DiffResponse, SearchResponse, WhitespaceMode } from "@purr/api-types";
import * as diffSearch from "../src/diffSearch.ts";
import { json } from "./helpers/mergeRouteFixture.ts";
import { scenario, type Scenario } from "./helpers/reviewScenario.ts";

const X512 = "x\n".repeat(512);
const X513 = "x\n".repeat(513);

const added = (diff: DiffResponse): number[] =>
  diff.files.flatMap((f) =>
    f.hunks.flatMap((h) => h.lines.filter((l) => l.type === "add").map((l) => l.newNumber!)),
  );

const addedHits = (response: SearchResponse): number[] =>
  response.results.filter((r) => r.kind === "add").map((r) => r.line);

const setUp = (t: TestContext): Promise<Scenario> =>
  scenario(t, [{ "a.txt": X512 }, { "a.txt": X513 }]);

void test("the diff endpoint places the change on line 513 and refuses context 0", async (t) => {
  const s = await setUp(t);
  for (const context of [1, 3]) {
    const res = await fetch(`${s.pr}/diff?path=a.txt&context=${context}`);
    assert.equal(res.status, 200);
    assert.deepEqual(added(await json<DiffResponse>(res)), [513]);
  }
  const zero = await fetch(`${s.pr}/diff?path=a.txt&context=0`);
  assert.equal(zero.status, 400);
});

void test("a tick on line 513 is accepted and finishes the file in either mode", async (t) => {
  for (const mode of ["shown", "hidden"] as const satisfies readonly WhitespaceMode[]) {
    const s = await setUp(t);
    await s.setMode(mode);
    const res = await s.lines("head", "a.txt", "RIGHT", 513, 513, true, mode);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual((await s.coverage("head", "a.txt", mode)).newLines, [513]);
    const file = (await s.session()).headFiles.find((f) => f.path === "a.txt");
    assert.equal(file?.reviewed, true, mode);
  }
});

void test("a zero-radius PR search finds the change on line 513 in either mode", async (t) => {
  const s = await setUp(t);
  for (const ws of ["show", "hide"]) {
    const res = await fetch(`${s.pr}/search?q=x&mode=context&ctx=0&ws=${ws}`);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(addedHits(await json<SearchResponse>(res)), [513], ws);
  }
});

void test("a zero-radius commit search finds the change on line 513 in either mode", async (t) => {
  const s = await setUp(t);
  for (const ws of [false, true]) {
    const response = await diffSearch.runSearch(
      await diffSearch.commitSearchSourcesFor(s.root, s.oids[1]!, { ws }),
      { q: "x", mode: "context", ctx: "0", path: null },
    );
    assert.deepEqual(addedHits(response), [513], String(ws));
  }
});
