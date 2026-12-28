// What the changed-since-review signal says of a file All changes no longer lists.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import type { ItemWrite, ReviewedBulkResult, SessionPayload } from "@purr/api-types";

import { scenario } from "./helpers/reviewScenario.ts";
import { git, setup, signalOf } from "./helpers/sinceReview.ts";

void test("a reviewed file that is back to its base says where head has it", async (t) => {
  const pr = setup(t, "purr-gone-back-");
  const text = "1\n2\n3\n4\n5\n6\n7\n8\n";
  const base = pr.commit({ "old.ts": text }, "base");
  const a = pr.commit({ "old.ts": null, "new.ts": `${text}X\n` });
  await pr.check(pr.at([base, a]), "new.ts");
  const b = pr.commit({ "old.ts": text, "new.ts": null });
  const { entries } = await signalOf(pr.at([base, a, b]));
  assert.deepEqual(
    entries.map(({ path, headPath, status, atHead }) => ({ path, headPath, status, atHead })),
    [
      {
        path: "old.ts",
        headPath: null,
        status: "changed",
        atHead: { path: "old.ts", blob: git(pr.root, "rev-parse", `${b}:old.ts`) },
      },
    ],
  );
});

void test("a deleted file, and one All changes lists, are nowhere else at head", async (t) => {
  const pr = setup(t, "purr-gone-deleted-");
  const base = pr.commit({ "kept.ts": "1\n" }, "base");
  const a = pr.commit({ "kept.ts": "1\nX\nY\n", "gone.ts": "a\nb\n" });
  await pr.check(pr.at([base, a]), "kept.ts");
  await pr.check(pr.at([base, a]), "gone.ts");
  const b = pr.commit({ "kept.ts": "1\nX\n", "gone.ts": null });
  const { entries } = await signalOf(pr.at([base, a, b]));
  assert.deepEqual(
    entries.map(({ path, headPath, status, atHead }) => ({ path, headPath, status, atHead })),
    [
      { path: "gone.ts", headPath: null, status: "removed", atHead: undefined },
      { path: "kept.ts", headPath: "kept.ts", status: "changed", atHead: undefined },
    ],
  );
});

/** All that is left of what `path`, which All changes no longer lists, lost: as the page names it. */
const itemsOf = ({ summary }: SessionPayload, path: string): ItemWrite[] =>
  summary.changedSinceReview
    .filter((entry) => entry.headPath === null && entry.path === path)
    .flatMap(({ fileId, items }) =>
      items.map(({ id, version, done }) => ({ fileId, id, version, done })),
    );

void test("a folder's check takes files All changes lists and ones it no longer does, in one step", async (t) => {
  const s = await scenario(t, [
    { "src/kept.ts": "1\n" },
    { "src/kept.ts": "1\n2\n", "src/gone.ts": "a\nb\n" },
  ]);
  await s.check("src/gone.ts", "head", true);
  await s.push({ "src/gone.ts": null });
  const items = itemsOf(await s.session(), "src/gone.ts");
  assert.equal(items.length, 1);
  const check = async (body: object): Promise<Response> =>
    s.write("reviewed/bulk", { reviewed: true, expectedHead: s.oids.at(-1), ...body });

  const res = await check({ paths: ["src/kept.ts"], items });
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line no-unsafe-type-assertion -- test response
  const answer = (await res.json()) as ReviewedBulkResult;
  assert.equal(answer.removedLines, 2);
  assert.deepEqual(answer.blocked, []);
  const after = await s.session();
  assert.deepEqual(after.summary.changedSinceReview, []);
  assert.equal(after.headFiles[0]?.reviewed, true);

  // One write, so one Undo takes both back.
  await s.write("review/undo", { transactionId: answer.transactionId });
  const undone = await s.session();
  assert.deepEqual(itemsOf(undone, "src/gone.ts"), items);
  assert.equal(undone.headFiles[0]?.reviewed, false);

  // The gone one alone: no path is named.
  assert.equal((await check({ paths: [], items })).status, 200);
  assert.deepEqual(itemsOf(await s.session(), "src/gone.ts"), []);
});

void test("an uncheck names no items, and neither does a commit's check", async (t) => {
  const s = await scenario(t, [{ "a.ts": "1\n" }, { "a.ts": "1\n2\n", "gone.ts": "a\n" }]);
  await s.check("gone.ts", "head", true);
  await s.push({ "gone.ts": null });
  const items = itemsOf(await s.session(), "gone.ts");
  const expectedHead = s.oids.at(-1);
  const bodies = [
    { paths: ["a.ts"], items, reviewed: false, expectedHead },
    { paths: [], items, reviewed: true, expectedHead: s.oids[1], commit: s.oids[1] },
    { paths: [], items: [{ ...items[0], version: "" }], reviewed: true, expectedHead },
  ];
  const statuses = [];
  for (const body of bodies) statuses.push((await s.write("reviewed/bulk", body)).status);
  assert.deepEqual(statuses, [400, 400, 400]);
  assert.deepEqual(itemsOf(await s.session(), "gone.ts"), items);
});

void test("a renamed file that is gone keeps one name, whichever of its reviews still stands", async (t) => {
  const pr = setup(t, "purr-since-gone-renamed-");
  const b = pr.commit({ other: "o\n" }, "base");
  const c1 = pr.commit({ f: "one\n" });
  await pr.check(pr.at([b, c1]), "f");
  const c2 = pr.commit({ f: null, g: "one\ntwo\n" });
  await pr.check(pr.at([b, c1, c2]), "g");
  const c3 = pr.commit({ g: null });
  const s = pr.at([b, c1, c2, c3]);
  const names = async () =>
    (await signalOf(s)).entries.map(({ path, fileId }) => ({ path, fileId }));
  const both = await names();
  assert.deepEqual(
    both.map(({ path }) => path),
    ["g"],
  );
  // Only the review made under the old name is left.
  s.state.marks = s.state.marks.filter(({ path: of }) => of === "f");
  assert.deepEqual(await names(), both);
});
