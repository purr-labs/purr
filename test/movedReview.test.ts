// Code a push moved, asked for once: which removals a move explains, and what reviewing its new
// place clears.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import type {
  ItemWrite,
  MarkBatchResponse,
  MovedSinceReview,
  MovedSinceReviewPayload,
  MovedWrite,
} from "@purr/api-types";

import { createDisposerScope } from "../src/cache.ts";
import { movedSinceReview } from "../src/movedSinceReview.ts";
import { MoveService } from "../src/moveService.ts";
import type { Session } from "../src/review.ts";
import { undoReviewWrite, applyReviewWrite, type ReviewWrite } from "../src/reviewWrites.ts";
import { asMarkBatchBody } from "../src/writeBodies.ts";
import { setWhitespaceMode } from "../src/whitespaceMode.ts";
import { flakyBlobRead } from "./helpers/flakyGit.ts";
import { scenario } from "./helpers/reviewScenario.ts";
import { setup, signalOf, type Pr } from "./helpers/sinceReview.ts";
import { tmpDir } from "./helpers/tmp.ts";

const text = (...lines: string[]): string => `${lines.join("\n")}\n`;
const FILLER = Array.from({ length: 30 }, (_, i) => `export const val_${i} = ${i};`);
const FN = [
  "export function total(items: number[]): number {",
  "  const first = items[0] ?? 0;",
  "  const last = items.at(-1) ?? 0;",
  "  return first + last;",
  "}",
];

interface Moved {
  pr: Pr;
  s: Session;
  oids: string[];
  service: MoveService;
  moves: () => Promise<MovedSinceReview[]>;
}

const ownCache = (t: TestContext): void => {
  const previous = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = tmpDir(t, "purr-moved-review-cache-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previous;
  });
};

/** `reviewed` was checked file by file, then a push made it `head`. */
const pushed = async (
  t: TestContext,
  base: Record<string, string>,
  reviewed: Record<string, string>,
  head: Record<string, string | null>,
): Promise<Moved> => {
  const pr = setup(t, "purr-moved-review-");
  ownCache(t);
  const service = new MoveService({
    scope: createDisposerScope(),
    outlinesFor: async () => new Map(),
  });
  t.after(() => service.terminate());
  const b = pr.commit(base, "base");
  const r = pr.commit(reviewed);
  for (const path of Object.keys(reviewed)) await pr.check(pr.at([b, r]), path);
  const h = pr.commit(head);
  const s = pr.at([b, r, h]);
  return {
    pr,
    s,
    oids: [b, r, h],
    service,
    moves: async () => {
      await movedSinceReview(s, service);
      await service.historicalIdle();
      return (await movedSinceReview(s, service)).moves;
    },
  };
};

/** `FN` reviewed at the top of a.ts, then moved to b.ts. */
const toOtherFile = (t: TestContext, around: string[] = []): Promise<Moved> =>
  pushed(
    t,
    { "a.ts": text(...FILLER), "b.ts": text("export const b = 1;") },
    { "a.ts": text(...FN, ...around, ...FILLER) },
    { "a.ts": text(...FILLER), "b.ts": text("export const b = 1;", ...FN) },
  );

const removalsIn = async (s: Session, path: string) => {
  const entry = (await signalOf(s)).entries.find((e) => (e.headPath ?? e.path) === path);
  return { fileId: entry?.fileId ?? "", items: entry?.items ?? [] };
};

/** What the client sends for `move`: the items it left out, as they were. */
const witnessOf = async (s: Session, move: MovedSinceReview, path = "a.ts") => {
  const { items } = await removalsIn(s, path);
  return {
    id: move.id,
    items: move.items.map((named): ItemWrite => ({
      ...named,
      done: items.find(({ id }) => id === named.id)!.done,
    })),
  };
};

const write = (
  { s, moves }: Moved,
  { moved, ...rest }: Omit<Partial<ReviewWrite>, "moved"> & { moved?: MovedWrite[] },
) =>
  applyReviewWrite(s, {
    scope: "head",
    expectedBase: s.base,
    expectedHead: s.head,
    changes: [],
    mode: "shown",
    ...(moved ? { moved: { writes: moved, now: moves } } : {}),
    ...rest,
  });

const linesOf = (path: string, start: number, end: number) => [
  { path, side: "RIGHT" as const, start, end, on: true },
];

void test("a move names the removal it explains, with the blank line beside it", async (t) => {
  const at = await toOtherFile(t, [""]);
  const { fileId, items } = await removalsIn(at.s, "a.ts");
  const [move] = await at.moves();
  assert.equal(items.length, 1);
  assert.equal(items[0]!.count, 6);
  assert.deepEqual(move!.items, [
    { fileId, id: items[0]!.id, version: items[0]!.version, done: [] },
  ]);
  assert.deepEqual(move!.changed, [[2, 6]]);
  assert.deepEqual(move!.changedHidden, [[2, 6]]);
});

void test("a removal with a line the move did not take stays a removal", async (t) => {
  for (const beside of ["}", "// a note of its own"]) {
    const at = await toOtherFile(t, [beside]);
    const [move] = await at.moves();
    assert.equal(move!.target.path, "b.ts");
    assert.deepEqual(move!.items, [], beside);
  }
});

void test("a blank line further off than the move's edge keeps the removal", async (t) => {
  const at = await toOtherFile(t, ["const stray = 1;", ""]);
  assert.deepEqual((await at.moves())[0]!.items, []);
});

void test("what a view that hides whitespace does not ask for is told apart", async (t) => {
  // One line of the new place was there before, indented otherwise.
  const at = await pushed(
    t,
    { "a.ts": text(...FILLER), "b.ts": text("export const b = 1;", FN[3]!.trim()) },
    { "a.ts": text(...FN, ...FILLER) },
    { "a.ts": text(...FILLER), "b.ts": text("export const b = 1;", ...FN) },
  );
  const [move] = await at.moves();
  assert.deepEqual(move!.changed, [[2, 6]]);
  assert.deepEqual(move!.changedHidden, [
    [2, 4],
    [6, 6],
  ]);
});

void test("while git cannot say what was removed a move explains nothing, and is asked again", async (t) => {
  const at = await toOtherFile(t);
  await at.moves();
  // A session that has read nothing yet, as after a restart.
  const s = at.pr.at(at.oids);
  const blobs = flakyBlobRead(t);
  blobs.fail();
  const unread = await movedSinceReview(s, at.service);
  assert.equal(unread.incomplete, true);
  assert.deepEqual(
    unread.moves.map(({ items }) => items),
    [[]],
  );
  blobs.heal();
  const read = await movedSinceReview(s, at.service);
  assert.equal(read.incomplete, false);
  assert.equal(read.moves[0]!.items.length, 1);
});

void test("a move names a removal with a line it did not take only while that line is reviewed, and says so", async (t) => {
  const at = await toOtherFile(t, ["audit(user);"]);
  assert.deepEqual((await at.moves())[0]!.items, []);
  const { fileId, items } = await removalsIn(at.s, "a.ts");
  const [item] = items;
  assert.equal(item!.left, 6);
  const audit: [number, number][] = [[6, 6]];
  await write(at, {
    items: [{ fileId, id: item!.id, version: item!.version, done: [], lines: audit }],
  });
  assert.deepEqual((await at.moves())[0]!.items, [
    { fileId, id: item!.id, version: item!.version, done: audit },
  ]);
  await undoReviewWrite(at.s, undefined, "shown");
  assert.deepEqual((await at.moves())[0]!.items, []);
});

for (const [status, flag] of [
  ["queued", "pending"],
  ["failed", "incomplete"],
] as const) {
  void test(`a move explains nothing while another comparison is ${status}`, async (t) => {
    const at = await toOtherFile(t);
    const [found] = await at.moves();
    assert.equal(found!.items.length, 1);
    const [b, r, h] = at.oids;
    // Reviewed at the head before the last one, too, and lost since.
    const more = at.pr.commit({ "c.ts": text("export const c = 1;") });
    await at.pr.check(at.pr.at([b!, r!, h!, more]), "c.ts");
    const last = at.pr.commit({ "c.ts": null });
    const s = at.pr.at([b!, r!, h!, more, last]);
    await movedSinceReview(s, at.service);
    await at.service.historicalIdle();
    const whole = await movedSinceReview(s, at.service);
    assert.deepEqual([whole.pending, whole.incomplete], [false, false]);
    assert.equal(whole.moves[0]!.items.length, 1);

    const peek = at.service.peek.bind(at.service);
    t.mock.method(at.service, "peek", async (pair: Parameters<typeof peek>[0]) =>
      pair.baseRev === more ? null : peek(pair),
    );
    t.mock.method(at.service, "historicalStatus", async () => status);
    t.mock.method(at.service, "enqueueHistorical", async () => {});
    const part = await movedSinceReview(at.pr.at([b!, r!, h!, more, last]), at.service);
    assert.equal(part[flag], true);
    assert.deepEqual(
      part.moves.map(({ items }) => items),
      [[]],
    );
  });
}

void test("reviewing the last line of the new place clears the old one, and one Undo brings it back", async (t) => {
  const at = await toOtherFile(t);
  const [move] = await at.moves();
  const moved = [await witnessOf(at.s, move!)];
  const shown = await removalsIn(at.s, "a.ts");

  const part = await write(at, { changes: linesOf("b.ts", 2, 4), moved });
  assert.equal(part.response.movedLines, 0);
  assert.deepEqual(await removalsIn(at.s, "a.ts"), shown);

  const rest = await write(at, { changes: linesOf("b.ts", 5, 6), moved });
  assert.equal(rest.response.movedLines, 5);
  assert.equal(rest.response.removedLines, 0);
  assert.deepEqual((await removalsIn(at.s, "a.ts")).items, []);

  assert.equal((await undoReviewWrite(at.s, undefined, "shown")).undone, true);
  assert.deepEqual(await removalsIn(at.s, "a.ts"), shown);
});

void test("a file check of the new place clears the old one too", async (t) => {
  const at = await toOtherFile(t);
  const moved = [await witnessOf(at.s, (await at.moves())[0]!)];
  const { response } = await write(at, { files: [{ path: "b.ts", reviewed: true }], moved });
  assert.equal(response.movedLines, 5);
  assert.deepEqual((await removalsIn(at.s, "a.ts")).items, []);
  // The answer has the file whose removal went.
  assert.ok(response.views.some(({ scope, path }) => scope === "head" && path === "b.ts"));
});

void test("code that moved within its file is counted as moved, not as removed", async (t) => {
  const at = await pushed(
    t,
    { "a.ts": text(...FILLER) },
    { "a.ts": text(...FN, ...FILLER) },
    { "a.ts": text(...FILLER, ...FN) },
  );
  const moved = [await witnessOf(at.s, (await at.moves())[0]!)];
  const { response } = await write(at, { files: [{ path: "a.ts", reviewed: true }], moved });
  assert.equal(response.movedLines, 5);
  assert.equal(response.removedLines, 0);
  assert.deepEqual((await removalsIn(at.s, "a.ts")).items, []);
});

void test("nothing of the old place is cleared by a write that did not complete the new one", async (t) => {
  const at = await toOtherFile(t);
  const [move] = await at.moves();
  const witness = await witnessOf(at.s, move!);
  const shown = await removalsIn(at.s, "a.ts");
  const whole = linesOf("b.ts", 2, 6);
  const [item] = witness.items;
  for (const moved of [
    [{ ...witness, id: "another" }],
    [{ ...witness, items: [{ ...item!, version: "another" }] }],
    [{ ...witness, items: [{ ...item!, id: "another" }] }],
    [{ ...witness, items: [{ ...item!, done: [[90, 99]] as [number, number][] }] }],
  ]) {
    // The lines themselves are written: a move that is not as it was shown refuses nothing.
    const { response } = await write(at, { changes: whole, moved });
    assert.equal(response.movedLines, 0);
    assert.equal(response.files[0]!.reviewed, true);
    assert.deepEqual(await removalsIn(at.s, "a.ts"), shown);
    await undoReviewWrite(at.s, undefined, "shown");
  }
  // Reviewed before anyone was told where the code came from.
  await write(at, { changes: whole });
  const { response } = await write(at, { changes: whole, moved: [witness] });
  assert.equal(response.movedLines, 0);
  assert.deepEqual(await removalsIn(at.s, "a.ts"), shown);
});

void test("what of the old place was done when it was left out is left alone", async (t) => {
  const at = await toOtherFile(t);
  const { fileId, items } = await removalsIn(at.s, "a.ts");
  const [move] = await at.moves();
  const [named] = move!.items;
  const moved = [{ id: move!.id, items: [{ ...named!, done: [[1, 2]] as [number, number][] }] }];
  const { response } = await write(at, { changes: linesOf("b.ts", 2, 6), moved });
  assert.equal(response.movedLines, 3);
  const after = await removalsIn(at.s, "a.ts");
  assert.equal(after.fileId, fileId);
  assert.equal(after.items[0]!.id, items[0]!.id);
  assert.equal(after.items[0]!.left, 2);
});

void test("with whitespace hidden the lines it shows are all it takes", async (t) => {
  const at = await pushed(
    t,
    { "a.ts": text(...FILLER), "b.ts": text("export const b = 1;", FN[3]!.trim()) },
    { "a.ts": text(...FN, ...FILLER) },
    { "a.ts": text(...FILLER), "b.ts": text("export const b = 1;", ...FN) },
  );
  const moved = [await witnessOf(at.s, (await at.moves())[0]!)];
  await setWhitespaceMode("hidden");
  t.after(() => setWhitespaceMode("shown"));
  const { response } = await write(at, {
    changes: [...linesOf("b.ts", 2, 4), ...linesOf("b.ts", 6, 6)],
    moved,
    mode: "hidden",
  });
  assert.equal(response.movedLines, 5);
});

void test("moves are named by writes of All changes alone, that review something", () => {
  const body = {
    expectedBase: "b",
    expectedHead: "h",
    changes: linesOf("b.ts", 1, 1),
    mode: "shown",
  };
  const item = { fileId: "f", id: "i", version: "v", done: [] };
  const moved = [{ id: "m", items: [item] }];
  assert.deepEqual(asMarkBatchBody({ ...body, moved }).moved, moved);
  for (const bad of [
    "m",
    [{ id: "", items: [item] }],
    [{ id: "m", items: [] }],
    [{ id: "m" }],
    [{ id: "m", items: [{ ...item, at: "RIGHT:1" }] }],
    [{ id: "m", items: [{ ...item, lines: [[1, 1]] }] }],
  ]) {
    assert.throws(() => asMarkBatchBody({ ...body, moved: bad }), /moved/);
  }
});

void test("each route that reviews takes the old place with the new one", async (t) => {
  ownCache(t);
  const s = await scenario(t, [
    { "a.ts": text(...FILLER), "b.ts": text("export const b = 1;") },
    { "a.ts": text(...FN, ...FILLER) },
  ]);
  await s.check("a.ts", "head", true);
  await s.push({ "a.ts": text(...FILLER), "b.ts": text("export const b = 1;", ...FN) });
  const read = async (): Promise<MovedSinceReviewPayload> => {
    const res = await fetch(`${s.pr}/moves/since-review`);
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    return (await res.json()) as MovedSinceReviewPayload;
  };
  let answer = await read();
  for (let i = 0; i < 200 && answer.pending; i++) {
    await setTimeout(50);
    answer = await read();
  }
  const [move] = answer.moves;
  const entries = async () => (await s.session()).summary.changedSinceReview;
  const shown = await entries();
  const moved = [{ id: move!.id, items: move!.items.map((named) => ({ ...named, done: [] })) }];
  const expectedHead = s.oids.at(-1);
  const bodies = [
    ["reviewed", { path: "b.ts", reviewed: true, expectedHead, moved }],
    ["reviewed/bulk", { paths: ["b.ts"], reviewed: true, expectedHead, moved }],
    [
      "marks/batch",
      { expectedBase: s.oids[0], expectedHead, changes: linesOf("b.ts", 2, 6), moved },
    ],
  ] as const;
  for (const [route, body] of bodies) {
    const res = await s.write(route, body);
    assert.equal(res.status, 200, `${route}: ${await res.clone().text()}`);
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    const { movedLines, transactionId } = (await res.json()) as MarkBatchResponse;
    assert.equal(movedLines, 5, route);
    assert.deepEqual(await entries(), [], route);
    await s.write("review/undo", { transactionId });
    assert.deepEqual(await entries(), shown, route);
  }
});
