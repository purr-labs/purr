// The files that keep conversations: whose they are, what survives a purr that dies, and when they go.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { tryLock } from "../src/prLock.ts";
import {
  createSavedConversations,
  type SavedConversation,
  type SavedLimits,
  type SavedOwner,
  type SavedTurn,
} from "../src/ai/saved.ts";
import { tmpDir } from "./helpers/tmp.ts";

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;

const PR: SavedOwner = { change: "github.com/octo/smoke#1", account: "U_octocat" };
const OTHER_PR: SavedOwner = { change: "github.com/octo/smoke#2", account: "U_octocat" };

/** A distinct id for each number. */
const idOf = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const turnOf = (changes: Partial<SavedTurn> = {}): SavedTurn => ({
  id: "turn-1",
  starts: ["start-1"],
  asked: "digest",
  question: "Why?",
  subject: null,
  prompt: "The change is titled: SECRET-TITLE\n\nWhy?",
  answeredBy: {
    provider: "claude",
    name: "Claude Code",
    model: "opus",
    modelName: "Opus",
    effort: null,
    effortName: null,
  },
  outcome: "done",
  records: [
    { seq: 1, kind: "activity", id: "call-1", tool: "read_file", label: "a.ts", state: "done" },
    { seq: 2, kind: "text", text: "Because SECRET-ANSWER." },
    { seq: 3, kind: "result", id: "step-1", type: "step", version: 1, data: { at: [1, null] } },
    { seq: 4, kind: "usage", inputTokens: 1, cachedTokens: 0, outputTokens: 2 },
    { seq: 5, kind: "end", outcome: "done" },
  ],
  ...changes,
});

const conversationOf = (
  index: number,
  changes: Partial<SavedConversation> = {},
): SavedConversation => ({
  version: 1,
  id: idOf(index),
  feature: "ask",
  subject: { places: [{ path: "a.ts", right: { from: 1, to: 2 } }] },
  view: { snapshotId: "snapshot", resolution: "resolution", scope: null },
  sides: { before: "a".repeat(40), after: "b".repeat(40) },
  instructions: "SECRET-INSTRUCTIONS",
  answerer: { provider: "claude", model: "opus", effort: null },
  over: null,
  seen: null,
  usedAt: index,
  turns: [turnOf()],
  ...changes,
});

/** What the disk has under `dir`, by path from there; the lock files aside. */
const filesIn = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.name.includes(".lock"))
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .toSorted();

const world = (
  t: TestContext,
  {
    limits = {},
    dir = join(tmpDir(t, "purr-ai-saved-"), "conversations"),
  }: { limits?: Partial<SavedLimits>; dir?: string } = {},
) => {
  const clock = { now: 1000 * DAY };
  /** The changes another purr has. */
  const elsewhere = new Set<string>();
  /** The changes that were asked for, and what happens before one is had. */
  const asked: string[] = [];
  const before = { had: (): void => {} };
  const store = createSavedConversations({
    dir,
    now: () => clock.now,
    exclusively: async (change, use) => {
      asked.push(change);
      if (elsewhere.has(change)) return false;
      before.had();
      await use();
      return true;
    },
    limits: { perChange: 100, bytes: 100_000_000, keepMs: 7 * DAY, ...limits },
  });
  const ids = (owner = PR): string[] => store.list(owner).map(({ id }) => id);
  /** The path of conversation `index`'s file that ends in `suffix`. */
  const pathOf = (index: number, suffix = ".json"): string => {
    const found = filesIn(dir).find((path) => path.endsWith(`${idOf(index)}${suffix}`));
    assert.ok(found, `no ${suffix} of ${String(index)}`);
    return join(dir, found);
  };
  const closedAt = (change = PR.change): number | null => {
    for (const path of filesIn(dir).filter((one) => one.endsWith("change.json"))) {
      const mark = JSON.parse(readFileSync(join(dir, path), "utf8"));
      if (mark.change === change) return mark.closedAt;
    }
    return assert.fail(`no file of ${change}`);
  };
  return { dir, clock, elsewhere, asked, before, store, ids, pathOf, closedAt };
};

const open =
  (...changes: string[]) =>
  () =>
    new Set(changes);

/** What is logged while the test runs. */
const logged = (t: TestContext): (() => string) => {
  const errors = t.mock.method(console, "error", () => {});
  return () => errors.mock.calls.map(({ arguments: said }) => said.join(" ")).join("\n");
};

void test("what is written is read back, by its change and account alone", (t) => {
  const { store, ids } = world(t);
  const saved = conversationOf(1, { over: "No more.", seen: "turn-1" });
  store.write(PR, saved);
  store.write(PR, conversationOf(3));
  store.write(PR, conversationOf(2));
  assert.deepEqual(store.read(PR, saved.id), saved);
  assert.deepEqual(ids(), [idOf(1), idOf(2), idOf(3)], "the least recently used first");
  const [head] = store.list(PR);
  const { turns: _turns, instructions: _instructions, ...rest } = saved;
  assert.partialDeepStrictEqual(head, {
    ...rest,
    question: "Why?",
    answeredBy: saved.turns[0]!.answeredBy,
    last: { turn: "turn-1", outcome: "done" },
    starts: ["start-1"],
  });
  for (const other of [OTHER_PR, { ...PR, account: "U_hubot" }, { ...PR, account: null }]) {
    assert.equal(store.read(other, saved.id), null);
    assert.deepEqual(ids(other), []);
  }
});

void test("a row has the first question, and who answered last and how that ended", (t) => {
  const { store } = world(t);
  const answeredBy = { ...turnOf().answeredBy, modelName: "Haiku" };
  const more = turnOf({
    id: "turn-2",
    question: "And?",
    starts: ["b", "c"],
    answeredBy,
    outcome: "limit",
    records: [{ seq: 1, kind: "end", outcome: "limit" }],
  });
  store.write(PR, conversationOf(1, { turns: [turnOf(), more] }));
  const [head] = store.list(PR);
  assert.partialDeepStrictEqual(head, {
    question: "Why?",
    answeredBy,
    last: { turn: "turn-2", outcome: "limit" },
    starts: ["start-1", "b", "c"],
  });
});

void test("the longest conversation there can be is read back", (t) => {
  const { store, ids } = world(t);
  const text = "水".repeat(300_000);
  const turns = Array.from({ length: 30 }, (_, index) =>
    turnOf({
      id: `turn-${String(index)}`,
      records: [
        { seq: 1, kind: "text", text },
        { seq: 2, kind: "end", outcome: "done" },
      ],
    }),
  );
  store.write(PR, conversationOf(1, { turns }));
  assert.deepEqual(ids(), [idOf(1)]);
  assert.deepEqual(store.read(PR, idOf(1))?.turns, turns);
});

void test("files are only the user's, and no name of a repository is in a path", (t) => {
  const { dir, store } = world(t);
  const umask = process.umask(0o022);
  try {
    store.write(PR, conversationOf(1));
    store.write({ change: "local/../../etc", account: null }, conversationOf(2));
  } finally {
    process.umask(umask);
  }
  const paths = filesIn(dir);
  assert.equal(paths.filter((path) => path.endsWith(".head.json")).length, 2);
  for (const path of ["", ...paths]) {
    const stat = statSync(join(dir, path));
    if (process.platform !== "win32") {
      assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600, path);
    }
    assert.doesNotMatch(path, /octo|smoke|local|etc|\.\./);
  }
});

void test("a file cut short hides only itself", (t) => {
  const { store, ids, pathOf } = world(t);
  const errors = logged(t);
  for (const index of [1, 2, 3, 4]) store.write(PR, conversationOf(index));
  truncateSync(pathOf(1), 200);
  truncateSync(pathOf(2, ".head.json"), 20);
  const folder = pathOf(3);
  rmSync(folder);
  mkdirSync(folder);
  assert.deepEqual(ids(), [idOf(2), idOf(4)]);
  assert.deepEqual(ids(), [idOf(2), idOf(4)], "its head is there again");
  JSON.parse(readFileSync(pathOf(2, ".head.json"), "utf8"));
  assert.equal(store.read(PR, idOf(1)), null);
  assert.equal(store.read(PR, idOf(3)), null);
  // One that has another's content is not that other one.
  writeFileSync(pathOf(4), JSON.stringify(conversationOf(2)));
  assert.equal(store.read(PR, idOf(4)), null);
  assert.deepEqual(ids(), [idOf(2)]);
  assert.match(errors(), new RegExp(idOf(1)));
  assert.doesNotMatch(errors(), /SECRET/);
});

void test("a purr that died between two files", (t) => {
  const { dir, store, ids, pathOf } = world(t);
  const first = conversationOf(1);
  store.write(PR, first);
  const head = readFileSync(pathOf(1, ".head.json"), "utf8");
  store.write(PR, { ...first, seen: "turn-1", usedAt: 9 });
  // After it wrote the conversation, before its head.
  writeFileSync(pathOf(1, ".head.json"), head);
  assert.partialDeepStrictEqual(store.list(PR)[0], { seen: "turn-1", usedAt: 9 });
  // In the middle of a write.
  writeFileSync(`${pathOf(1)}.half.tmp`, "SECRET");
  assert.deepEqual(ids(), [idOf(1)]);
  assert.ok(!filesIn(dir).some((path) => path.endsWith(".tmp")));
  // One whose head cannot go is deleted all the same.
  store.write(PR, conversationOf(2));
  const stuck = pathOf(2, ".head.json");
  rmSync(stuck);
  mkdirSync(stuck);
  assert.throws(() => store.remove(PR, idOf(2)));
  assert.equal(store.read(PR, idOf(2)), null);
  rmSync(stuck, { recursive: true });
  // After it removed the conversation, before its head.
  rmSync(pathOf(1));
  assert.deepEqual(ids(), []);
  assert.ok(!filesIn(dir).some((path) => path.includes(idOf(1))));
});

void test("an answer that was being written when purr died is cut off", (t) => {
  const { store } = world(t);
  const running = turnOf({ outcome: null, records: turnOf().records.slice(0, 2) });
  store.write(PR, conversationOf(1, { turns: [turnOf(), running] }));
  const { turns } = store.read(PR, idOf(1))!;
  assert.deepEqual(turns[0], turnOf());
  assert.deepEqual(turns[1], {
    ...running,
    outcome: "cut",
    records: [...running.records, { seq: 3, kind: "end", outcome: "cut" }],
  });
  assert.equal(store.list(PR)[0]?.last.outcome, "cut");
  // Before it said anything.
  store.write(PR, conversationOf(2, { turns: [{ ...running, records: [] }] }));
  assert.deepEqual(store.read(PR, idOf(2))?.turns[0]?.records, [
    { seq: 1, kind: "end", outcome: "cut" },
  ]);
  // It had ended, which only the turn did not say yet.
  store.write(PR, conversationOf(3, { turns: [turnOf({ outcome: null })] }));
  assert.deepEqual(store.read(PR, idOf(3))?.turns[0], turnOf());
});

void test("a file of a later purr is left alone", async (t) => {
  const { clock, dir, store, ids, pathOf } = world(t, { limits: { perChange: 1, bytes: 10 } });
  store.write(PR, conversationOf(1));
  const later = JSON.stringify({ ...conversationOf(1), version: 2, turns: "elsewhere" });
  writeFileSync(pathOf(1), later);
  writeFileSync(pathOf(1, ".head.json"), later);
  const isThere = (): boolean => readFileSync(pathOf(1), "utf8") === later;
  assert.deepEqual(ids(), []);
  assert.equal(store.read(PR, idOf(1)), null);
  store.write(PR, conversationOf(2));
  store.removeAll(PR);
  await store.tidy(open(PR.change));
  assert.ok(isThere());
  assert.equal(readFileSync(pathOf(1, ".head.json"), "utf8"), later);
  await store.tidy(open());
  clock.now += 7 * DAY;
  await store.tidy(open());
  assert.deepEqual(filesIn(dir), []);
});

void test("an unknown provider still reads", (t) => {
  const { store, ids } = world(t);
  const answerer = { provider: "custom-2", model: null, effort: "extreme" };
  store.write(PR, conversationOf(1, { answerer }));
  assert.deepEqual(ids(), [idOf(1)]);
  assert.deepEqual(store.read(PR, idOf(1))?.answerer, answerer);
});

void test("an id that is a path is refused", (t) => {
  const { dir, store } = world(t);
  store.write(PR, conversationOf(1));
  const outside = join(dir, "outside.json");
  writeFileSync(outside, JSON.stringify({ ...conversationOf(1), id: "../../outside" }));
  for (const id of ["../../outside", "../change", "", ".", `${idOf(1)}/../${idOf(1)}`]) {
    assert.equal(store.read(PR, id), null);
    store.remove(PR, id);
    assert.throws(() => store.write(PR, { ...conversationOf(1), id }), /not a conversation's id/);
  }
  assert.ok(statSync(outside).isFile());
  assert.ok(store.read(PR, idOf(1)));
});

void test("one that is deleted is gone, others are not", (t) => {
  const { dir, store, ids } = world(t);
  const elsewhere = { ...PR, account: "U_hubot" };
  for (const owner of [PR, elsewhere, OTHER_PR]) {
    for (const index of [1, 2]) store.write(owner, conversationOf(index));
  }
  store.remove(PR, idOf(1));
  store.remove(PR, idOf(1));
  assert.deepEqual([ids(), ids(elsewhere)], [[idOf(2)], [idOf(1), idOf(2)]]);
  store.removeAll(PR);
  assert.deepEqual([ids(), ids(elsewhere).length, ids(OTHER_PR).length], [[], 2, 2]);
  store.removeChange(PR.change);
  store.removeChange("never/seen#1");
  assert.deepEqual([ids(elsewhere), ids(OTHER_PR).length], [[], 2]);
  assert.equal(filesIn(dir).filter((path) => path.endsWith("change.json")).length, 1);
});

void test("what cannot be deleted is said to be", (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const { store, pathOf } = world(t);
  store.write(PR, conversationOf(1));
  const folder = join(pathOf(1), "..");
  chmodSync(folder, 0o500);
  try {
    assert.throws(() => store.remove(PR, idOf(1)), /EACCES|EPERM/);
    assert.throws(() => store.removeAll(PR), /EACCES|EPERM/);
    assert.ok(store.read(PR, idOf(1)));
  } finally {
    chmodSync(folder, 0o700);
  }
});

void test("a damaged file goes with all the others", (t) => {
  const { dir, store, pathOf } = world(t);
  logged(t);
  store.write(PR, conversationOf(1));
  truncateSync(pathOf(1), 200);
  store.removeAll(PR);
  assert.ok(!filesIn(dir).some((path) => path.includes(idOf(1))));
});

void test("the 101st conversation takes the place of the one used longest ago", (t) => {
  const { store, ids } = world(t);
  const hubot = { ...PR, account: "U_hubot" };
  store.write(hubot, conversationOf(1000, { usedAt: 5 }));
  for (let index = 1; index <= 99; index += 1) {
    store.write(PR, conversationOf(index, { usedAt: index === 50 ? 0 : 10 + index }));
  }
  assert.equal(ids().length, 99);
  // Written again it is no more than before.
  store.write(PR, conversationOf(99, { usedAt: 500 }));
  assert.equal(ids().length, 99);
  store.write(PR, conversationOf(100, { usedAt: 100 }));
  assert.ok(!ids().includes(idOf(50)));
  store.write(PR, conversationOf(101, { usedAt: 1 }));
  assert.ok(ids().includes(idOf(101)), "never the one that is written");
  assert.deepEqual(ids(hubot), [], "all of the change count, whoever asked");
});

void test("past the size of them all, the one used longest ago goes, but none another purr has", async (t) => {
  const size = JSON.stringify(conversationOf(1)).length;
  const { elsewhere, store, ids, asked } = world(t, { limits: { bytes: size * 6 } });
  const third = { change: "github.com/octo/smoke#3", account: null };
  store.write(third, conversationOf(1));
  store.write(third, conversationOf(0, { usedAt: 1 }));
  store.write(PR, conversationOf(2));
  store.write(OTHER_PR, conversationOf(3));
  store.write(PR, conversationOf(4));
  store.write(OTHER_PR, conversationOf(5));
  elsewhere.add(third.change);
  await store.tidy(open(PR.change, OTHER_PR.change, third.change));
  // Each takes its own size and its head's, so three or so may stay.
  assert.equal(ids(third).length, 2);
  assert.equal(asked.filter((change) => change === third.change).length, 1);
  const kept = [...ids(), ...ids(OTHER_PR)].toSorted();
  assert.ok(kept.length > 0 && kept.length < 4, String(kept.length));
  assert.deepEqual(kept, [2, 3, 4, 5].slice(-kept.length).map(idOf));
});

void test("one used while it waits to be deleted for its size stays", async (t) => {
  const { before, store, ids } = world(t, { limits: { bytes: 1 } });
  store.write(PR, conversationOf(1));
  before.had = () => store.write(PR, conversationOf(1, { usedAt: 9 }));
  await store.tidy(open(PR.change));
  assert.deepEqual(ids(), [idOf(1)]);
});

void test("a week after its change was closed a conversation goes", async (t) => {
  const { clock, dir, store, ids, closedAt } = world(t);
  store.write(PR, conversationOf(1));
  store.write(OTHER_PR, conversationOf(2));
  await store.tidy(open(PR.change, OTHER_PR.change));
  assert.equal(closedAt(), null);
  // Closed without a time it gets one now, however long ago that was.
  clock.now += 100 * DAY;
  await store.tidy(open(OTHER_PR.change));
  assert.equal(closedAt(), clock.now);
  clock.now += 7 * DAY - HOUR;
  await store.tidy(open(OTHER_PR.change));
  assert.deepEqual(ids(), [idOf(1)]);
  clock.now += HOUR;
  await store.tidy(open(OTHER_PR.change));
  assert.deepEqual([ids(), ids(OTHER_PR)], [[], [idOf(2)]]);
  assert.equal(filesIn(dir).filter((path) => path.endsWith("change.json")).length, 1);
});

void test("opening a change again starts its week anew", async (t) => {
  const { clock, store, ids, closedAt } = world(t);
  store.write(PR, conversationOf(1));
  await store.tidy(open());
  clock.now += 6 * DAY;
  await store.opened(PR.change);
  assert.equal(closedAt(), null);
  clock.now += 6 * DAY;
  await store.tidy(open());
  clock.now += 6 * DAY;
  // Also when only the list says so.
  await store.tidy(open(PR.change));
  assert.equal(closedAt(), null);
  await store.opened("never/seen#1");
  assert.deepEqual(ids(), [idOf(1)]);
});

void test("a clock that was set back does not keep a conversation for ever", async (t) => {
  const { clock, store, ids } = world(t);
  store.write(PR, conversationOf(1));
  clock.now += 1000 * DAY;
  await store.tidy(open());
  clock.now -= 1000 * DAY;
  await store.tidy(open());
  clock.now += 7 * DAY;
  await store.tidy(open());
  assert.deepEqual(ids(), []);
});

void test("a list of open changes that cannot be read deletes nothing", async (t) => {
  const { clock, store, ids } = world(t, { limits: { bytes: 1 } });
  store.write(PR, conversationOf(1));
  await store.tidy(() => null);
  assert.deepEqual(ids(), [idOf(1)]);
  const kept = world(t);
  kept.store.write(PR, conversationOf(1));
  await kept.store.tidy(open());
  kept.clock.now = clock.now + 30 * DAY;
  let looks = 0;
  await kept.store.tidy(() => (++looks === 1 ? new Set() : null));
  assert.ok(looks > 1);
  assert.deepEqual(kept.ids(), [idOf(1)]);
});

void test("a change that opens between the two looks stays", async (t) => {
  const { clock, store, ids, elsewhere } = world(t);
  store.write(PR, conversationOf(1));
  await store.tidy(open());
  clock.now += 8 * DAY;
  // Once its lock is had, the list has it.
  let looks = 0;
  await store.tidy(() => (++looks < 3 ? new Set() : new Set([PR.change])));
  assert.equal(looks, 3);
  assert.deepEqual(ids(), [idOf(1)]);
  elsewhere.add(PR.change);
  await store.tidy(open());
  assert.deepEqual(ids(), [idOf(1)], "another purr has it");
});

void test("a change that opens while it is deleted waits, and leaves no half of it", async (t) => {
  const { clock, dir, store, ids } = world(t);
  store.write(PR, conversationOf(1));
  await store.tidy(open());
  clock.now += 8 * DAY;
  let looks = 0;
  const opening = Promise.withResolvers<void>();
  await store.tidy(() => {
    // Too late: this is the last look.
    if (++looks === 3) opening.resolve(store.opened(PR.change));
    return new Set();
  });
  await opening.promise;
  assert.deepEqual(filesIn(dir), []);
  store.write(PR, conversationOf(2));
  assert.deepEqual(ids(), [idOf(2)]);
});

void test("marking a change as open waits for whoever has the marks", async (t) => {
  const { dir, store, closedAt } = world(t);
  store.write(PR, conversationOf(1));
  await store.tidy(open());
  const lock = await tryLock(join(dir, "marks.lock"));
  assert.ok(lock);
  let isMarked = false;
  const marking = store.opened(PR.change).then(() => {
    isMarked = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(isMarked, false);
  assert.notEqual(closedAt(), null);
  lock.close();
  await marking;
  assert.equal(closedAt(), null);
});

void test("a purr that does not get to tidy still marks its own changes as open", async (t) => {
  const { dir, clock, store, closedAt, ids } = world(t);
  store.write(PR, conversationOf(1));
  store.write(OTHER_PR, conversationOf(2));
  await store.tidy(open());
  clock.now += 8 * DAY;
  const lock = await tryLock(join(dir, "tidy.lock"));
  assert.ok(lock);
  await store.tidy(open(PR.change));
  lock.close();
  assert.equal(closedAt(), null);
  assert.deepEqual(ids(OTHER_PR), [idOf(2)]);
});

void test("two purrs that tidy at once delete only what is due", async (t) => {
  const first = world(t);
  const second = world(t, { dir: first.dir });
  first.store.write(PR, conversationOf(1));
  first.store.write(OTHER_PR, conversationOf(2));
  await first.store.tidy(open(OTHER_PR.change));
  for (const { clock } of [first, second]) clock.now += 7 * DAY;
  await Promise.all([first, second].map(({ store }) => store.tidy(open(OTHER_PR.change))));
  assert.deepEqual([second.ids(), second.ids(OTHER_PR)], [[], [idOf(2)]]);
});

void test("everything goes, but what another purr has open, which is counted", async (t) => {
  const { dir, elsewhere, store, ids, pathOf } = world(t);
  logged(t);
  store.write(PR, conversationOf(1));
  store.write(OTHER_PR, conversationOf(2));
  // Of one whose file does not say what change it is of, nobody can have it.
  const unknown = { change: "github.com/octo/smoke#3", account: null };
  store.write(unknown, conversationOf(3));
  truncateSync(join(pathOf(3), "../../change.json"), 3);
  elsewhere.add(PR.change);
  assert.deepEqual(await store.removeEverything(), { left: 1 });
  assert.deepEqual([ids(), ids(OTHER_PR), ids(unknown)], [[idOf(1)], [], []]);
  elsewhere.clear();
  assert.deepEqual(await store.removeEverything(), { left: 0 });
  assert.deepEqual(filesIn(dir), []);
  assert.deepEqual(await world(t).store.removeEverything(), { left: 0 }, "nothing was ever saved");
});

void test("what a purr left half deleted is deleted by the next", async (t) => {
  const { dir, store } = world(t);
  store.write(PR, conversationOf(1));
  const gone = join(dir, `gone-${idOf(1)}`);
  mkdirSync(gone);
  writeFileSync(join(gone, "rest.json"), "SECRET");
  await store.tidy(open(PR.change));
  assert.ok(!filesIn(dir).some((path) => path.startsWith("gone-")));
});

void test("a change whose own file is damaged gets it again when it is written", async (t) => {
  const { dir, store, closedAt, pathOf } = world(t);
  const errors = logged(t);
  store.write(PR, conversationOf(1));
  truncateSync(join(pathOf(1), "../../change.json"), 3);
  await store.tidy(open());
  assert.equal(filesIn(dir).filter((path) => path.includes(idOf(1))).length, 2, "left alone");
  assert.notEqual(errors(), "");
  store.write(PR, conversationOf(1));
  assert.equal(closedAt(), null);
});
