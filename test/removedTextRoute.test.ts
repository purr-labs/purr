// GET removed-text: what a removed item of the changed-since signal said, found by its id and version alone.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemovalItem, RemovedTextPayload } from "@purr/api-types";

import { blobAt } from "./helpers/prServer.ts";
import { scenario, type Scenario } from "./helpers/reviewScenario.ts";

const itemsOf = async (s: Scenario): Promise<{ fileId: string; items: RemovalItem[] }[]> =>
  (await s.session()).summary.changedSinceReview;

const read = (
  s: Scenario,
  { id, version }: Pick<RemovalItem, "id" | "version">,
): Promise<Response> =>
  fetch(
    `${s.pr}/removed-text?item=${encodeURIComponent(id)}&version=${encodeURIComponent(version)}`,
  );

/** One reviewed file, `reviewed`, that the next commit turns into `head`. */
const pushed = async (
  t: Parameters<typeof scenario>[0],
  path: string,
  base: string,
  reviewed: string,
  head: string,
): Promise<Scenario> => {
  const s = await scenario(t, [{ [path]: base }, { [path]: reviewed }, { [path]: head }]);
  assert.equal((await s.check(path, s.oids[1]!, true)).status, 200);
  return s;
};

void test("an item's id reads its lines, highlighted as the file was", async (t) => {
  const s = await pushed(
    t,
    "a.ts",
    "const a = 1;\n",
    "const a = 1;\nconst b = `\n${a}\n`;\nlast();\n",
    "const a = 1;\nlast();\n",
  );
  const [entry] = await itemsOf(s);
  const [item] = entry!.items;
  const res = await read(s, item!);
  assert.equal(res.status, 200);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await res.json()) as RemovedTextPayload;
  assert.equal(body.id, item!.id);
  assert.deepEqual(body.lines, ["const b = `", "${a}", "`;"]);
  assert.equal(body.html?.length, item!.count);
  // The last line only reads as the end of a template beside the lines above it.
  assert.match(body.html[2]!, /<span/);
});

void test("a removal read from a later reviewed version than its own is highlighted too", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "const a = 1;\n" },
    { "a.ts": "const a = 1;\nconst b = 2;\n" },
    { "a.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\n" },
    { "a.ts": "const a = 1;\n" },
  ]);
  for (const [i, line] of [
    [1, 2],
    [2, 3],
  ] as const) {
    const res = await s.lines(s.oids[i]!, "a.ts", "RIGHT", line, line, true);
    assert.equal(res.status, 200);
  }
  const [entry] = await itemsOf(s);
  assert.equal(entry!.items.length, 1);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await (await read(s, entry!.items[0]!)).json()) as RemovedTextPayload;
  assert.deepEqual(body.lines, ["const b = 2;", "const c = 3;"]);
  assert.equal(body.html?.length, 2);
});

void test("a file with no known language has its lines and no highlighting", async (t) => {
  const s = await pushed(t, "notes.zzz", "1\n", "1\n<b>X</b>\n", "1\n");
  const [entry] = await itemsOf(s);
  const res = await read(s, entry!.items[0]!);
  assert.deepEqual(await res.json(), {
    id: entry!.items[0]!.id,
    lines: ["<b>X</b>"],
    html: null,
  });
});

void test("another file with the same bytes does not decide how the lines are highlighted", async (t) => {
  const reviewed = "const a = 1;\nconst b = 2;\n";
  const s = await scenario(t, [
    { "o.ts": "o;\n" },
    { "copy.zzz": reviewed, "f.ts": reviewed },
    { "f.ts": "const a = 1;\n" },
  ]);
  for (const path of ["copy.zzz", "f.ts"]) {
    assert.equal((await s.check(path, s.oids[1]!, true)).status, 200);
  }
  const [entry] = await itemsOf(s);
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const body = (await (await read(s, entry!.items[0]!)).json()) as RemovedTextPayload;
  assert.match(body.html?.[0] ?? "", /<span/);
});

void test("lines that joined an item since it was shown are not read as its text", async (t) => {
  const s = await scenario(t, [
    { "a.ts": "1;\n2;\n" },
    { "a.ts": "1;\nX();\nY();\n2;\n" },
    { "a.ts": "1;\n2;\n" },
  ]);
  const mark = async (line: number): Promise<void> => {
    const res = await s.lines(s.oids[1]!, "a.ts", "RIGHT", line, line, true);
    assert.equal(res.status, 200);
  };
  await mark(2);
  const shown = (await itemsOf(s))[0]!.items[0]!;
  await mark(3);
  const now = (await itemsOf(s))[0]!.items[0]!;
  assert.deepEqual([now.id, now.count], [shown.id, 2]);
  assert.equal((await read(s, shown)).status, 404);
  assert.equal((await read(s, now)).status, 200);
});

void test("nothing but the id of a removal that stands is read", async (t) => {
  const s = await pushed(t, "a.ts", "1;\ndel();\n", "1;\nX();\n", "1;\ndel();\nnew();\n");
  const [entry] = await itemsOf(s);
  const removed = entry!.items.find((i) => i.kind === "removed")!;
  const back = entry!.items.find((i) => i.kind === "back")!;
  assert.equal((await read(s, removed)).status, 200);
  const blob = blobAt(s.root, s.oids[1]!, "a.ts");
  assert.equal((await read(s, back)).status, 404);
  for (const other of ["nothing", blob, "a.ts", entry!.fileId]) {
    assert.equal((await read(s, { ...removed, id: other })).status, 404, other);
  }
  assert.equal((await read(s, { ...removed, id: "" })).status, 400);
  assert.equal((await read(s, { ...removed, version: "" })).status, 400);
  assert.equal((await s.check("a.ts", "head", true)).status, 200);
  assert.equal((await read(s, removed)).status, 404);
});
