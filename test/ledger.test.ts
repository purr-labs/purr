import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLedger,
  createReadOnlyLedger,
  NotOwnerError,
  PublishInsideReadError,
  publishOn,
  ReadOnlyError,
  type LedgerInit,
  type Stamp,
} from "../src/ledger.ts";
import type { Session } from "../src/review.ts";
import {
  prepareTransaction,
  resetForTests as resetUndoForTests,
  undoTop,
} from "../src/reviewUndo.ts";
import type { Mark, ReviewState } from "../src/state.ts";
import { changeKey, githubChangeRef } from "../src/providers/dispatch.ts";

const SMOKE = githubChangeRef("github.com", { owner: "octo", repo: "smoke", number: 1 });
const empty = (): ReviewState => ({ collapsed: [], notes: [], marks: [], acks: [], names: [] });

void test("persist saves the canonical state and stamps an interaction unless told not to", () => {
  const saved: ReviewState[] = [];
  const ledger = createLedger({
    change: SMOKE,
    repo: "Octo/Smoke",
    number: 1,
    epoch: 4,
    state: empty(),
    save: (_repo, _pr, state) => saved.push(structuredClone(state)),
  });
  ledger.persist({ interaction: false });
  assert.equal(saved[0]?.lastInteractionAt, undefined);
  ledger.persist();
  assert.equal(typeof saved[1]?.lastInteractionAt, "string");
  assert.equal(ledger.key, changeKey(SMOKE));
  assert.equal(ledger.name, "octo/smoke#1", "messages name the PR without its host");
  assert.equal(ledger.epoch, 4);
});

void test("once closing, no request is admitted and no save is made", async () => {
  let saves = 0;
  const ledger = createLedger({
    change: SMOKE,
    repo: "octo/smoke",
    number: 1,
    epoch: 1,
    state: empty(),
    save: () => saves++,
  });
  const end = ledger.admit();
  const closed = ledger.close();
  assert.equal(ledger.closing, true);
  assert.throws(() => ledger.admit(), NotOwnerError);
  assert.throws(() => ledger.persist(), NotOwnerError);
  assert.equal(saves, 0);
  let done = false;
  void closed.then(() => (done = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false, "an admitted request is still running");
  end();
  await closed;
  assert.equal(ledger.admitted, 0);
});

void test("ending a request twice counts once", () => {
  const ledger = createLedger({
    change: githubChangeRef("github.com", { owner: "o", repo: "r", number: 1 }),
    repo: "o/r",
    number: 1,
    epoch: 1,
    state: empty(),
    save: () => {},
  });
  const end = ledger.admit();
  ledger.admit();
  end();
  end();
  assert.equal(ledger.admitted, 1);
});

void test("a read-only ledger never saves", () => {
  const ledger = createReadOnlyLedger(SMOKE, "octo/smoke", 1, empty());
  assert.equal(ledger.readOnly, true);
  assert.throws(() => ledger.persist(), ReadOnlyError);
});

// Part 2: publish and exact reads (review-revision spec §2.1–§2.3).

const sampleMark = (id = "m1"): Mark => ({
  id,
  path: "a.ts",
  oldBlob: "o",
  newBlob: "n",
  oldRange: null,
  newRange: [1, 2],
  markedAt: "head",
});

const attached = (init: Partial<LedgerInit> = {}) => {
  const state = empty();
  const ledger = createLedger({
    change: githubChangeRef("github.com", { owner: "o", repo: "r", number: 1 }),
    repo: "o/r",
    number: 1,
    epoch: 2,
    state,
    save: () => {},
    ...init,
  });
  // oxlint-disable-next-line no-unsafe-type-assertion -- the ledger only hands the session back
  ledger.attach({ state, ledger } as unknown as Session);
  return { ledger, state };
};

void test("publish persists first, then installs and raises the revision", async () => {
  const saves: ReviewState[] = [];
  const { ledger, state } = attached({ save: (_r, _n, s) => saves.push(structuredClone(s)) });
  const mark = sampleMark();
  const out = await ledger.publish({ fields: { marks: [mark] } });
  assert.deepEqual(out, { revision: 1, published: true, moved: false });
  assert.deepEqual(saves[0]?.marks, [mark], "the file had the change");
  assert.equal(state.marks[0], mark, "then memory did");
  assert.equal(typeof state.lastInteractionAt, "string");
});

void test("a publish whose persist throws changes nothing", async () => {
  const { ledger, state } = attached({
    save: () => {
      throw new Error("disk full");
    },
  });
  let installed = false;
  let heard = 0;
  ledger.onPublish(() => heard++);
  await assert.rejects(
    ledger.publish({ fields: { marks: [sampleMark()] }, install: () => (installed = true) }),
    /disk full/,
  );
  assert.equal(ledger.revision, 0);
  assert.deepEqual(state.marks, []);
  assert.equal(state.lastInteractionAt, undefined);
  assert.equal(installed, false);
  assert.equal(heard, 0);
});

void test("a change equal to the current state publishes nothing", async () => {
  const { ledger, state } = attached();
  await ledger.publish({ fields: { marks: [sampleMark()] } });
  const out = await ledger.publish({ fields: { marks: structuredClone(state.marks) } });
  assert.deepEqual(out, { revision: 1, published: false, moved: false });
});

void test("an install-only change publishes without saving", async () => {
  let saves = 0;
  const { ledger } = attached({ save: () => saves++ });
  const stamps: Stamp[] = [];
  ledger.onPublish((s) => stamps.push(s));
  assert.equal((await ledger.publish({ install: () => {} })).revision, 1);
  assert.equal(saves, 0);
  assert.deepEqual(stamps, [{ epoch: 2, revision: 1 }]);
});

void test("a publish expecting a revision that moved installs nothing", async () => {
  const { ledger } = attached();
  await ledger.publish({ install: () => {} });
  let installed = false;
  const out = await ledger.publish({ expectRevision: 0, install: () => (installed = true) });
  assert.deepEqual(out, { revision: 1, published: false, moved: true });
  assert.equal(installed, false);
});

void test("a read interleaved by a publish restarts and answers the later revision", async () => {
  const { ledger, state } = attached();
  let calls = 0;
  const { value, stamp } = await ledger.read(async () => {
    calls += 1;
    if (calls === 1) await ledger.publish({ fields: { marks: [sampleMark()] } });
    return state.marks.length;
  });
  assert.equal(calls, 2);
  assert.deepEqual(stamp, { epoch: 2, revision: 1 });
  assert.equal(value, 1);
});

void test("after three interleaved starts a read holds the gate; a publish waits for it", async () => {
  const { ledger } = attached();
  let calls = 0;
  // Another writer, outside the read's async context: it publishes whenever
  // the read signals that it has started computing, until told to stop.
  const signals: { started: PromiseWithResolvers<boolean> } = {
    started: Promise.withResolvers<boolean>(),
  };
  const writer = (async () => {
    while (await signals.started.promise) {
      signals.started = Promise.withResolvers<boolean>();
      await ledger.publish({ install: () => {} });
    }
  })();
  const { stamp } = await ledger.read(async () => {
    calls += 1;
    signals.started.resolve(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return null;
  });
  assert.equal(calls, 4);
  assert.deepEqual(stamp, { epoch: 2, revision: 3 }, "the gated start ran after the third publish");
  signals.started.resolve(false);
  await writer;
  assert.equal(ledger.revision, 4, "the publish requested during the gated start landed after it");
});

void test("a publish inside a gated read throws instead of deadlocking", async () => {
  const { ledger } = attached();
  const errors: unknown[] = [];
  await ledger.read(async () => {
    try {
      await ledger.publish({ install: () => {} });
    } catch (error) {
      errors.push(error);
    }
    return null;
  });
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof PublishInsideReadError);
});

void test("closing refuses publish and the revision stays", async () => {
  const { ledger } = attached();
  void ledger.close();
  await assert.rejects(ledger.publish({ install: () => {} }), NotOwnerError);
  assert.equal(ledger.revision, 0);
});

void test("an Undo change is applied in the same publish", async () => {
  resetUndoForTests();
  const { ledger } = attached();
  const entry = prepareTransaction(
    { marks: [], acks: [] },
    { marks: [sampleMark()], acks: [] },
    { label: "Marked a.ts reviewed", location: { scope: "head", path: "a.ts" } },
  );
  assert.ok(entry);
  await ledger.publish({ fields: { marks: [sampleMark()] }, undo: { kind: "push", entry } });
  assert.deepEqual(undoTop(ledger.key), { id: entry.id, label: "Marked a.ts reviewed" });
  await ledger.publish({ fields: { marks: [] }, undo: { kind: "pop", id: entry.id } });
  assert.equal(undoTop(ledger.key), null);
});

void test("an absent names list equals an empty one", async () => {
  const { ledger, state } = attached();
  delete state.names;
  const out = await ledger.publish({ fields: { names: [] } });
  assert.equal(out.published, false);
});

void test("an install that throws past the commit point still raises the revision", async () => {
  const { ledger, state } = attached();
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const out = await ledger.publish({
      fields: { marks: [sampleMark()] },
      install: () => {
        throw new Error("installer bug");
      },
    });
    assert.equal(out.revision, 1);
  } finally {
    console.error = original;
  }
  assert.equal(state.marks.length, 1);
  assert.equal(ledger.revision, 1);
  assert.equal(errors.length, 1);
});

void test("publishOn assigns directly while building, publishes when current, and drops when retired", async () => {
  const { ledger } = attached();
  const current = ledger.session;
  const building = { ledger };
  const log: string[] = [];
  await publishOn(building, () => log.push("building"));
  assert.equal(ledger.revision, 0, "private preparation raises nothing");
  await publishOn(current, () => log.push("current"));
  assert.equal(ledger.revision, 1);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the ledger only hands the session back
  const next = { state: current.state, ledger } as unknown as Session;
  await ledger.publish({ install: () => ledger.replace(next) });
  await publishOn(current, () => log.push("retired"));
  assert.deepEqual(log, ["building", "current"]);
  assert.equal(ledger.revision, 2);
  await publishOn({}, () => log.push("no ledger"));
  assert.deepEqual(log, ["building", "current", "no ledger"]);
});

void test("publishOn must recheck session retirement after waiting for read gate", async () => {
  const { ledger } = attached();
  const session = ledger.session;
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double
  const next = { state: session.state, ledger } as unknown as Session;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  const reader = ledger.read(async () => {
    if (++starts <= 3) await ledger.publish({ install: () => {} });
    else {
      entered.resolve();
      await release.promise;
    }
  });
  await entered.promise;
  const at = ledger.revision;
  const swap = ledger.publish({ install: () => ledger.replace(next) });
  let landed = false;
  const landing = publishOn(session, () => {
    landed = true;
  });
  release.resolve();
  await Promise.all([reader, swap, landing]);
  assert.equal(landed, false, "the retired session's pending landing must be dropped");
  assert.equal(ledger.revision - at, 1, "exactly one publish from swap");
});

void test("ledger: stillCurrent false after a gate wait saves nothing and runs no install", async () => {
  let saves = 0;
  const { ledger, state } = attached({ save: () => saves++ });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let starts = 0;
  const reader = ledger.read(async () => {
    if (++starts <= 3) await ledger.publish({ install: () => {} });
    else {
      entered.resolve();
      await release.promise;
    }
  });
  await entered.promise;
  const at = ledger.revision;
  let isCurrent = true;
  let installed = false;
  const publishing = ledger.publish({
    fields: { marks: [sampleMark()] },
    install: () => {
      installed = true;
    },
    stillCurrent: () => isCurrent,
  });
  isCurrent = false;
  release.resolve();
  await reader;
  const out = await publishing;
  assert.deepEqual(out, { revision: at, published: false, moved: true, abandoned: true });
  assert.equal(saves, 0, "nothing was saved to disk");
  assert.equal(installed, false, "install was not run");
  assert.equal(ledger.revision, at, "revision did not advance");
  assert.deepEqual(state.marks, [], "state was not modified");
});

void test("publishOn building session honors stillCurrent", async () => {
  const { ledger } = attached();
  const building = { ledger };
  let installed = false;
  await publishOn(
    building,
    () => {
      installed = true;
    },
    { stillCurrent: () => false },
  );
  assert.equal(installed, false);
});

void test("a publish for an operation saves its receipt with its change, or alone when nothing changes", async () => {
  const saved: ReviewState[] = [];
  const ledger = createLedger({
    change: SMOKE,
    repo: "octo/smoke",
    number: 1,
    epoch: 1,
    state: empty(),
    save: (_repo, _pr, state) => saved.push(structuredClone(state)),
  });
  const mark = sampleMark();
  await ledger.publish({ fields: { marks: [mark] }, op: "op-mark" });
  assert.equal(saved.length, 1, "one file write");
  assert.deepEqual(saved[0]?.marks, [mark]);
  assert.deepEqual(saved[0]?.recentOps, [{ id: "op-mark", committed: 1 }]);
  // Nothing to change: the receipt alone, at the revision it stands at.
  const outcome = await ledger.publish({ fields: { marks: [mark] }, op: "op-same" });
  assert.equal(outcome.published, false);
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[1]?.recentOps?.at(-1), { id: "op-same", committed: 1 });
  assert.deepEqual(
    ledger.state.recentOps?.map((op) => op.id),
    ["op-mark", "op-same"],
  );
  // A publish for no operation records none.
  await ledger.publish({ fields: { marks: [] } });
  assert.deepEqual(
    saved[2]?.recentOps?.map((op) => op.id),
    ["op-mark", "op-same"],
  );
});
