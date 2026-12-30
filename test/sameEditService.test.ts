import { test } from "node:test";
import assert from "node:assert/strict";

import type { MarkChange, SameEditPlace, SameEditsPayload } from "@purr/api-types";
import { scenario, type Commit, type Scenario } from "./helpers/reviewScenario.ts";

const CALLS = ["a", "b", "c", "d", "e"].map((name) => `src/${name}.ts`);
const file = (call: string): string => `one\ntwo\n${call}\nfour\nfive\n`;

const BEFORE: Commit = {
  ...Object.fromEntries(CALLS.map((path) => [path, file("getUser(id);")])),
  "far.ts": `getUser(1);\n${"line\n".repeat(20)}wait(1);\n`,
  "indent.ts": file("getUser(id);"),
  "more.ts": file("getUser(id);"),
  "other.ts": file("getUsers(id);"),
};
const AFTER: Commit = {
  ...Object.fromEntries(CALLS.map((path) => [path, file("getAccount(id);")])),
  "far.ts": `getAccount(1);\n${"line\n".repeat(20)}wait(2);\n`,
  "indent.ts": file("  getAccount(id);"),
  "more.ts": file("getAccount(id, true);"),
  "other.ts": file("getAccounts(id);"),
};

const sameEdits = async (at: Scenario, query: string): Promise<SameEditsPayload> => {
  const response = await fetch(`${at.pr}/same-edits?${query}`);
  assert.equal(response.status, 200, await response.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- the route's own payload
  return (await response.json()) as SameEditsPayload;
};

const paths = (places: readonly SameEditPlace[]): string[] => places.map(({ path }) => path);

const marksOf = (places: readonly SameEditPlace[]): MarkChange[] =>
  places.flatMap(({ path, before, after }) => [
    ...(before ? [{ path, side: "LEFT" as const, ...before, on: true }] : []),
    ...(after ? [{ path, side: "RIGHT" as const, ...after, on: true }] : []),
  ]);

void test("the places with the marked edit are found, and those that do more kept apart", async (t) => {
  const at = await scenario(t, [BEFORE, AFTER]);
  const found = await sameEdits(at, "path=src/a.ts&lines=LEFT:3-3,RIGHT:3-3");
  assert.deepEqual(found.revs, { left: at.oids[0], right: at.oids[1] });
  assert.deepEqual(found.swaps, [{ from: "getUser", to: "getAccount" }]);
  assert.deepEqual(paths(found.same), ["far.ts", ...CALLS.slice(1)]);
  assert.deepEqual(paths(found.near), ["indent.ts", "more.ts"]);
  assert.deepEqual(found.same[0], {
    path: "far.ts",
    before: { start: 1, end: 1 },
    after: { start: 1, end: 1 },
    was: "getUser(1);",
    now: "getAccount(1);",
  });
  // With whitespace hidden a line that is indented too is still another edit.
  assert.deepEqual(await sameEdits(at, "path=src/a.ts&ws=hide"), found);
});

void test("an edit that is no swap of names is nowhere else", async (t) => {
  const at = await scenario(t, [BEFORE, AFTER]);
  for (const query of ["path=more.ts", "path=far.ts&lines=RIGHT:22-22", "path=gone.ts"]) {
    const { swaps, same, near } = await sameEdits(at, query);
    assert.deepEqual({ swaps, same, near }, { swaps: [], same: [], near: [] }, query);
  }
});

void test("what is reviewed is not offered, and one undo takes all of them back", async (t) => {
  const at = await scenario(t, [BEFORE, AFTER]);
  await at.check("src/b.ts", "head", true);
  const { revs, same } = await sameEdits(at, "path=src/a.ts");
  assert.deepEqual(paths(same), ["far.ts", ...CALLS.slice(2)]);

  const written = await at.write("marks/batch", {
    scope: "head",
    expectedBase: revs.left,
    expectedHead: revs.right,
    changes: marksOf(same),
  });
  assert.equal(written.status, 200);
  assert.deepEqual((await sameEdits(at, "path=src/a.ts")).same, []);
  // Only the place, not the rest of its file.
  assert.deepEqual(await at.coverage("head", "far.ts"), { newLines: [1], oldLines: [1] });

  await at.write("review/undo", {});
  assert.deepEqual((await sameEdits(at, "path=src/a.ts")).same, same);
});

void test("with whitespace hidden, a place the view leaves out is not offered", async (t) => {
  const at = await scenario(t, [
    {
      "a.ts": 'fields("AB", "CDX");\n',
      "b.ts": 'label("AB CDX");\n',
      "c.ts": 'label("AB", "CDX");\n',
      "d.ts": 'label("AB CDX");\nold(AB);\n',
    },
    {
      "a.ts": 'fields("ABC", "DX");\n',
      "b.ts": 'label("ABC DX");\n',
      "c.ts": 'label("ABC", "DX");\n',
      "d.ts": 'label("ABC DX");\nnew1(ABC);\n',
    },
  ]);
  const shown = await sameEdits(at, "path=a.ts");
  assert.deepEqual([paths(shown.same), paths(shown.near)], [["b.ts", "c.ts"], ["d.ts"]]);
  const hidden = await sameEdits(at, "path=a.ts&ws=hide");
  assert.deepEqual([paths(hidden.same), paths(hidden.near)], [["c.ts"], ["d.ts"]]);

  // What is offered is what a mark made in that view covers.
  const changes = marksOf(hidden.same);
  const body = { scope: "head", expectedBase: hidden.revs.left, expectedHead: hidden.revs.right };
  await at.setMode("hidden");
  assert.equal((await at.write("marks/batch", { ...body, changes }, "hidden")).status, 200);
  assert.deepEqual((await sameEdits(at, "path=a.ts&ws=hide")).same, []);
  await at.setMode("shown");
});

void test("the lines beside the marked ones do not say what the edit is", async (t) => {
  const at = await scenario(t, [
    {
      "a.ts": "getUser(1);\ngetUser(2);\ncheck(deny);\n",
      "b.ts": "check(deny);\n",
      "c.ts": "getUser(3);\n",
    },
    {
      "a.ts": "getAccount(1);\ngetAccount(2);\ncheck(allow);\n",
      "b.ts": "check(allow);\n",
      "c.ts": "getAccount(3);\n",
    },
  ]);
  const { swaps, same, near } = await sameEdits(at, "path=a.ts&lines=LEFT:1-2,RIGHT:1-2");
  assert.deepEqual(swaps, [{ from: "getUser", to: "getAccount" }]);
  assert.deepEqual([paths(same), paths(near)], [["c.ts"], ["a.ts"]]);
  const other = await sameEdits(at, "path=a.ts&lines=RIGHT:3-3");
  assert.deepEqual(other.swaps, [{ from: "deny", to: "allow" }]);
  assert.deepEqual(paths(other.same), ["b.ts"]);
});

void test("an edit marked in part is still listed", async (t) => {
  const at = await scenario(t, [
    { "a.ts": "getUser(1);\nsame\ngetUser(2);\nold();\n" },
    { "a.ts": "getAccount(1);\nsame\ngetAccount(2);\nnew1();\nmore();\n" },
  ]);
  const near = async (lines: string) =>
    paths((await sameEdits(at, `path=a.ts&lines=${lines}`)).near);
  assert.deepEqual(await near("RIGHT:1-1"), ["a.ts"]);
  assert.deepEqual(await near("RIGHT:1-3"), ["a.ts"]);
  assert.deepEqual(await near("LEFT:1-4,RIGHT:1-5"), []);
});

void test("a commit's own edits are looked for in that commit", async (t) => {
  const at = await scenario(t, [BEFORE, { "src/a.ts": AFTER["src/a.ts"]! }, AFTER]);
  const first = await sameEdits(at, `path=src/a.ts&scope=${at.oids[1]}`);
  assert.deepEqual(first.swaps, [{ from: "getUser", to: "getAccount" }]);
  assert.deepEqual([...first.same, ...first.near], []);
});

void test("lines that are no lines are refused", async (t) => {
  const at = await scenario(t, [BEFORE, AFTER]);
  for (const lines of ["", "3-3", "RIGHT:0-2", "RIGHT:5-3", "RIGHT:1-99999999999", "UP:1-2"]) {
    const response = await fetch(`${at.pr}/same-edits?path=src/a.ts&lines=${lines}`);
    assert.equal(response.status, 400, lines);
  }
});

void test("a thousand places are marked by one write, and one undo takes them back", async (t) => {
  const many = (call: string): string =>
    Array.from({ length: 1001 }, (_, index) => `${call}(${String(index)});\nsame\n`).join("");
  const at = await scenario(t, [{ "a.ts": many("old1") }, { "a.ts": many("new1") }]);
  const { revs, same } = await sameEdits(at, "path=a.ts&lines=RIGHT:1-1");
  assert.equal(same.length, 1000);
  const before = await at.coverage("head", "a.ts");
  const body = { scope: "head", expectedBase: revs.left, expectedHead: revs.right };
  const changes = marksOf(same);
  const both = [...changes, { ...changes[500]!, on: false }];
  assert.equal((await at.write("marks/batch", { ...body, changes: both })).status, 400);
  assert.deepEqual(await at.coverage("head", "a.ts"), before);

  assert.equal((await at.write("marks/batch", { ...body, changes })).status, 200);
  const lines = same.map(({ after }) => after!.start);
  assert.deepEqual(await at.coverage("head", "a.ts"), { newLines: lines, oldLines: lines });
  await at.write("review/undo", {});
  assert.deepEqual(await at.coverage("head", "a.ts"), before);
});
