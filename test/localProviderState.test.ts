// A local provider's durable change state: one metadata file is the authority, an operation
// records its intent before it moves refs, and recovery finishes what a stopped operation left.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { localChangeFiles, localOriginDir } from "../src/providers/local/namespace.ts";
import {
  committedInLocalState,
  localStateReceipt,
  LocalStateCommittedError,
  LocalStateUnresolvedError,
  openLocalChangeState,
  unresolvedInLocalState,
} from "../src/providers/local/state.ts";
import { runAsOperation } from "../src/operations.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { recordGitLaunches } from "./helpers/gitSpawnLog.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

const PROVIDER = "testlocal";
const HEAD = "refs/purr/changes/1/head";
/** Change #2's head, in the same origin. */
const OTHER = "refs/purr/changes/2/head";

/** A provider origin with `feature` at a second commit: its two commits. */
const origin = (t: TestContext): { first: string; second: string } => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-local-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-local-cache-"),
    PURR_GC: "0",
  });
  const dir = localOriginDir(PROVIDER, "sandbox");
  builderGit("init", "-q", "-b", "main", dir);
  writeFileSync(join(dir, "a.ts"), "1\n");
  builderGit("-C", dir, "add", "a.ts");
  builderGit("-C", dir, "commit", "-q", "-m", "one");
  const first = builderGit("-C", dir, "rev-parse", "HEAD");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "a.ts"), "2\n");
  builderGit("-C", dir, "commit", "-q", "-am", "two");
  const second = builderGit("-C", dir, "rev-parse", "HEAD");
  // Change #1's head starts at the second commit.
  builderGit("-C", dir, "update-ref", HEAD, second);
  return { first, second };
};

const tip = (ref = HEAD): string =>
  builderGit("-C", localOriginDir(PROVIDER, "sandbox"), "rev-parse", ref);

const metaFile = (): string => localChangeFiles(PROVIDER, "sandbox", 1).provider;

void test("an operation moves its refs and data together, through the local git policy", async (t) => {
  const { first, second } = origin(t);
  const launches = recordGitLaunches(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: { notes: [] as string[] },
    refs: { [HEAD]: second },
  }));
  const done = await state.transact(({ data }) => ({
    data: { notes: [...data.notes, "reset"] },
    refs: { [HEAD]: first },
  }));
  assert.deepEqual(done, { data: { notes: ["reset"] }, refs: { [HEAD]: first } });
  assert.deepEqual(state.read(), done);
  assert.equal(tip(), first);
  assert.ok(launches.length > 0);
  for (const launch of launches) {
    assert.ok(launch.args.includes("protocol.allow=never"), launch.args.join(" "));
  }
});

void test("an operation stopped after its refs moved is finished by recovery", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  // The process stops once the refs moved: the operation never answers.
  let stopped!: () => void;
  const reached = new Promise<void>((done) => {
    stopped = done;
  });
  const stopping = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterRefs: () => {
      stopped();
      return new Promise<void>(() => {});
    },
  });
  void stopping.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } }));
  await reached;
  // The metadata still says the old state, with the intent recorded beside it.
  assert.deepEqual(stopping.read(), { data: { n: 0 }, refs: { [HEAD]: second } });
  assert.ok("intent" in JSON.parse(readFileSync(metaFile(), "utf8")));

  const next = openLocalChangeState(PROVIDER, "sandbox", 1, initial);
  await next.recover();
  assert.deepEqual(next.read(), { data: { n: 1 }, refs: { [HEAD]: first } });
  assert.equal("intent" in JSON.parse(readFileSync(metaFile(), "utf8")), false);
  assert.equal(tip(), first);
});

void test("an operation stopped before its refs moved is finished by recovery too", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  // The process stops once the intent is recorded: the operation never answers.
  let stopped!: () => void;
  const reached = new Promise<void>((done) => {
    stopped = done;
  });
  const stopping = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterIntent: () => {
      stopped();
      return new Promise<void>(() => {});
    },
  });
  void stopping.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } }));
  await reached;
  assert.equal(tip(), second);
  await openLocalChangeState(PROVIDER, "sandbox", 1, initial).recover();
  assert.equal(tip(), first);
});

void test("an operation failing before its refs moved is rolled back, intent and all", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  const failing = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterIntent: () => Promise.reject(new Error("refused")),
  });
  await assert.rejects(
    failing.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } })),
    /refused/,
  );
  assert.equal("intent" in JSON.parse(readFileSync(metaFile(), "utf8")), false);
  const next = openLocalChangeState(PROVIDER, "sandbox", 1, initial);
  await next.recover();
  assert.deepEqual(next.read(), { data: { n: 0 }, refs: { [HEAD]: second } });
  assert.equal(tip(), second);
});

void test("an operation's receipt is written with its effect: committed, refused, or finished by recovery", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  const receipt = (op: string) => localStateReceipt(PROVIDER, "sandbox", 1, op)?.outcome;
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, initial);

  await runAsOperation("op-done", () =>
    state.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } })),
  );
  assert.equal(receipt("op-done"), "committed");

  const refusing = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterIntent: () => Promise.reject(new Error("refused")),
  });
  await assert.rejects(
    runAsOperation("op-refused", () =>
      refusing.transact(() => ({ data: { n: 2 }, refs: { [HEAD]: second } })),
    ),
    /refused/,
  );
  assert.equal(receipt("op-refused"), "refused");
  assert.equal(receipt("op-done"), "committed", "an earlier receipt is kept");

  // The process stops once the intent is recorded: recovery finishes it, and its receipt says so.
  let stopped!: () => void;
  const reached = new Promise<void>((done) => {
    stopped = done;
  });
  const stopping = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterIntent: () => {
      stopped();
      return new Promise<void>(() => {});
    },
  });
  void runAsOperation("op-stopped", () =>
    stopping.transact(() => ({ data: { n: 3 }, refs: { [HEAD]: second } })),
  );
  await reached;
  assert.equal(receipt("op-stopped"), undefined, "not settled while its intent stands");
  await openLocalChangeState(PROVIDER, "sandbox", 1, initial).recover();
  assert.equal(receipt("op-stopped"), "committed");
  // An operation the state store never saw has no receipt: unknown, never refused.
  assert.equal(receipt("op-never"), undefined);
});

void test("a metadata file written before receipts were kept is read, and keeps its next receipt", async (t) => {
  const { first, second } = origin(t);
  mkdirSync(dirname(metaFile()), { recursive: true });
  // As an earlier purr wrote it: a state, no receipts.
  writeFileSync(metaFile(), JSON.stringify({ data: { n: 0 }, refs: { [HEAD]: second } }));
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: { n: 0 },
    refs: { [HEAD]: second },
  }));
  assert.deepEqual(state.read(), { data: { n: 0 }, refs: { [HEAD]: second } });
  await runAsOperation("op-after", () =>
    state.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } })),
  );
  assert.equal(localStateReceipt(PROVIDER, "sandbox", 1, "op-after")?.outcome, "committed");
});

void test("recovery puts a ref moved behind the metadata's back where the metadata says", async (t) => {
  const { first, second } = origin(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: {},
    refs: { [HEAD]: second },
  }));
  await state.transact((current) => current);
  builderGit("-C", localOriginDir(PROVIDER, "sandbox"), "update-ref", HEAD, first);
  await state.recover();
  assert.equal(tip(), second);
});

void test("nothing stored, recovery writes nothing", async (t) => {
  origin(t);
  await openLocalChangeState(PROVIDER, "sandbox", 1, () => ({ data: {}, refs: {} })).recover();
  assert.equal(existsSync(metaFile()), false);
});

void test("a change number moves only refs under its own prefix", async (t) => {
  const { first, second } = origin(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({ data: {}, refs: {} }));
  for (const ref of [
    OTHER,
    "refs/heads/feature",
    "refs/purr/changes/1",
    "refs/purr/changes/10/x",
  ]) {
    await assert.rejects(
      state.transact(() => ({ data: {}, refs: { [ref]: first } })),
      /not change 1's ref/,
    );
  }
  assert.equal(tip("feature"), second);
  assert.equal(existsSync(metaFile()), false);
});

void test("recovering one change number never moves another's refs in the shared origin", async (t) => {
  const { first, second } = origin(t);
  builderGit("-C", localOriginDir(PROVIDER, "sandbox"), "update-ref", OTHER, second);
  const one = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: {},
    refs: { [HEAD]: second },
  }));
  const two = openLocalChangeState(PROVIDER, "sandbox", 2, () => ({
    data: {},
    refs: { [OTHER]: second },
  }));
  await one.transact(() => ({ data: {}, refs: { [HEAD]: first } }));
  await two.transact((current) => current);
  // Change #2's head moved by its own provider after its last store: none of #1's business.
  builderGit("-C", localOriginDir(PROVIDER, "sandbox"), "update-ref", OTHER, first);
  await one.recover();
  assert.equal(tip(OTHER), first);
  assert.equal(tip(), first);
});

void test("a ref something else moved fails the operation instead of being overwritten", async (t) => {
  const { first, second } = origin(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: { n: 0 },
    refs: { [HEAD]: second },
  }));
  await state.transact((current) => current);
  // Moved behind the metadata's back, after the change was stored.
  const dir = localOriginDir(PROVIDER, "sandbox");
  writeFileSync(join(dir, "a.ts"), "3\n");
  builderGit("-C", dir, "commit", "-q", "-am", "three");
  const third = builderGit("-C", dir, "rev-parse", "HEAD");
  builderGit("-C", dir, "update-ref", HEAD, third);
  await assert.rejects(state.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } })));
  assert.equal(tip(), third);
  // Rolled back: the state as it was, and no intent left for recovery to finish.
  assert.deepEqual(state.read(), { data: { n: 0 }, refs: { [HEAD]: second } });
  assert.equal("intent" in JSON.parse(readFileSync(metaFile(), "utf8")), false);
});

void test("a ref something else moved, and a rollback that cannot be written, leave the operation unresolved", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  await openLocalChangeState(PROVIDER, "sandbox", 1, initial).transact((current) => current);
  const dir = localOriginDir(PROVIDER, "sandbox");
  writeFileSync(join(dir, "a.ts"), "3\n");
  builderGit("-C", dir, "commit", "-q", "-am", "three");
  const third = builderGit("-C", dir, "rev-parse", "HEAD");
  builderGit("-C", dir, "update-ref", HEAD, third);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    beforeRollback: () => Promise.reject(new Error("the rollback write failed")),
  });
  const failure = await state
    .transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } }))
    .then(
      () => null,
      (error: unknown) => error,
    );
  // Neither rolled back nor finished: never reported committed, nor refused.
  assert.ok(failure instanceof LocalStateUnresolvedError, String(failure));
  assert.equal(committedInLocalState(failure), false);
  assert.equal(unresolvedInLocalState(new Error("wrapped", { cause: failure })), true);
  assert.equal(tip(), third);
  assert.deepEqual(JSON.parse(readFileSync(metaFile(), "utf8")).intent, {
    data: { n: 1 },
    refs: { [HEAD]: first },
  });
});

/** Makes the change's state directory inaccessible: answers what makes it accessible again. */
const lockStateDir = (): (() => void) => {
  const dir = dirname(metaFile());
  chmodSync(dir, 0o000);
  return () => chmodSync(dir, 0o700);
};

void test("a metadata file that cannot be read leaves a failed operation unresolved, never refused", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs permissions");
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  let unlock = (): void => {};
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    // The state directory turns inaccessible once the intent is recorded.
    afterIntent: () => {
      unlock = lockStateDir();
      return Promise.resolve();
    },
  });
  const failure = await state
    .transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } }))
    .then(
      () => null,
      (error: unknown) => error,
    )
    .finally(() => unlock());
  assert.ok(failure instanceof LocalStateUnresolvedError, String(failure));
  // Its refs moved: readable again, recovery finishes it.
  const next = openLocalChangeState(PROVIDER, "sandbox", 1, initial);
  await next.recover();
  assert.deepEqual(next.read(), { data: { n: 1 }, refs: { [HEAD]: first } });
});

void test("recovery refuses a metadata file it cannot read, instead of taking it for none", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs permissions");
  const { second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  await openLocalChangeState(PROVIDER, "sandbox", 1, initial).transact((current) => current);
  const unlock = lockStateDir();
  try {
    await assert.rejects(openLocalChangeState(PROVIDER, "sandbox", 1, initial).recover());
  } finally {
    unlock();
  }
});

/** Makes the origin's directory of change #1's refs inaccessible: answers what undoes it. */
const lockRefDir = (): (() => void) => {
  const dir = localOriginDir(PROVIDER, "sandbox");
  const refs = join(dir, builderGit("-C", dir, "rev-parse", "--git-dir"), "refs/purr/changes/1");
  chmodSync(refs, 0o000);
  return () => chmodSync(refs, 0o700);
};

void test("recovery refuses a ref it cannot read, instead of taking it for deleted", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs permissions");
  const { second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  // A process stopped with an intent that deletes the head ref, before its refs moved.
  mkdirSync(dirname(metaFile()), { recursive: true });
  writeFileSync(
    metaFile(),
    JSON.stringify({
      data: { n: 0 },
      refs: { [HEAD]: second },
      intent: { data: { n: 1 }, refs: {} },
    }),
  );
  const unlock = lockRefDir();
  try {
    await assert.rejects(openLocalChangeState(PROVIDER, "sandbox", 1, initial).recover());
  } finally {
    unlock();
  }
  assert.ok("intent" in JSON.parse(readFileSync(metaFile(), "utf8")));
  assert.equal(tip(), second);
});

void test("a deletion whose ref cannot be read, and whose rollback cannot be written, is unresolved", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs permissions");
  const { second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  await openLocalChangeState(PROVIDER, "sandbox", 1, initial).transact((current) => current);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    beforeRollback: () => Promise.reject(new Error("the rollback write failed")),
  });
  const unlock = lockRefDir();
  const failure = await state
    .transact(() => ({ data: { n: 1 }, refs: {} }))
    .then(
      () => null,
      (error: unknown) => error,
    )
    .finally(unlock);
  assert.ok(failure instanceof LocalStateUnresolvedError, String(failure));
  assert.equal(committedInLocalState(failure), false);
  assert.equal(tip(), second);
});

void test("an intent whose ref something else moved is not recovered over it", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  // A process stopped with its intent recorded, before its refs moved.
  mkdirSync(dirname(metaFile()), { recursive: true });
  writeFileSync(
    metaFile(),
    JSON.stringify({
      data: { n: 0 },
      refs: { [HEAD]: second },
      intent: { data: { n: 1 }, refs: { [HEAD]: first } },
    }),
  );
  const dir = localOriginDir(PROVIDER, "sandbox");
  writeFileSync(join(dir, "a.ts"), "3\n");
  builderGit("-C", dir, "commit", "-q", "-am", "three");
  const third = builderGit("-C", dir, "rev-parse", "HEAD");
  builderGit("-C", dir, "update-ref", HEAD, third);
  await assert.rejects(
    openLocalChangeState(PROVIDER, "sandbox", 1, initial).recover(),
    /moved outside/,
  );
  assert.equal(tip(), third);
});

void test("a provider state file planted as a link is refused before it is read", async (t) => {
  origin(t);
  const elsewhere = join(tmpDir(t, "purr-local-state-elsewhere-"), "provider.json");
  writeFileSync(elsewhere, JSON.stringify({ data: { planted: true }, refs: {} }));
  mkdirSync(dirname(metaFile()), { recursive: true });
  symlinkSync(elsewhere, metaFile());
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({ data: {}, refs: {} }));
  assert.throws(() => state.read(), /does not lead where expected/);
  await assert.rejects(state.recover(), /does not lead where expected/);
});

void test("an origin planted as a link is refused before git runs in it", async (t) => {
  const { first, second } = origin(t);
  const real = localOriginDir(PROVIDER, "sandbox");
  const moved = join(tmpDir(t, "purr-local-origin-elsewhere-"), "origin");
  renameSync(real, moved);
  symlinkSync(moved, real);
  const launches = recordGitLaunches(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: {},
    refs: { [HEAD]: second },
  }));
  await assert.rejects(
    state.transact(() => ({ data: {}, refs: { [HEAD]: first } })),
    /does not lead where expected/,
  );
  // Nothing was recorded; a state stored before the link was planted is refused the same way.
  assert.equal(existsSync(metaFile()), false);
  mkdirSync(dirname(metaFile()), { recursive: true });
  writeFileSync(metaFile(), JSON.stringify({ data: {}, refs: { [HEAD]: second } }));
  await assert.rejects(state.recover(), /does not lead where expected/);
  assert.deepEqual(launches, []);
});

/** A value that would add its own `update-ref` line, were it written into one. */
const injected = (oid: string, into: string): string => `${oid}\nupdate ${into} ${oid}`;

void test("a ref value that is no complete object id is refused before any intent is recorded", async (t) => {
  const { first, second } = origin(t);
  let intents = 0;
  const state = openLocalChangeState(
    PROVIDER,
    "sandbox",
    1,
    () => ({ data: {}, refs: { [HEAD]: second } }),
    {
      afterIntent: async () => {
        intents += 1;
      },
    },
  );
  for (const value of [
    first.slice(0, 39),
    first.toUpperCase(),
    `${first}0`,
    injected(first, "refs/heads/feature"),
  ]) {
    await assert.rejects(
      state.transact(() => ({ data: {}, refs: { [HEAD]: value } })),
      /names no complete object id/,
      JSON.stringify(value),
    );
  }
  assert.equal(intents, 0);
  assert.equal(existsSync(metaFile()), false);
  assert.equal(tip(), second);
  assert.equal(tip("refs/heads/feature"), second);
});

void test("an intent naming no complete object id is not recovered", async (t) => {
  const { first, second } = origin(t);
  mkdirSync(dirname(metaFile()), { recursive: true });
  writeFileSync(
    metaFile(),
    JSON.stringify({
      data: {},
      refs: { [HEAD]: second },
      intent: { data: {}, refs: { [HEAD]: injected(first, "refs/heads/feature") } },
    }),
  );
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({ data: {}, refs: {} }));
  await assert.rejects(state.recover(), /names no complete object id/);
  assert.equal(tip(), second);
  assert.equal(tip("refs/heads/feature"), second);
});

void test("a symbolic ref at the change's own name is refused, and what it leads to is untouched", async (t) => {
  const { first, second } = origin(t);
  const dir = localOriginDir(PROVIDER, "sandbox");
  builderGit("-C", dir, "update-ref", "-d", HEAD);
  builderGit("-C", dir, "symbolic-ref", HEAD, "refs/heads/feature");
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: {},
    refs: { [HEAD]: second },
  }));
  await assert.rejects(
    state.transact(() => ({ data: {}, refs: { [HEAD]: first } })),
    /symbolic ref/,
  );
  await assert.rejects(state.recover(), /symbolic ref/);
  assert.equal(tip("refs/heads/feature"), second);
});

void test("the all-zero object id is refused as a ref's target before any intent is recorded", async (t) => {
  const { second } = origin(t);
  let intents = 0;
  const state = openLocalChangeState(
    PROVIDER,
    "sandbox",
    1,
    () => ({ data: {}, refs: { [HEAD]: second } }),
    {
      afterIntent: async () => {
        intents += 1;
      },
    },
  );
  for (const zero of ["0".repeat(40), "0".repeat(64)]) {
    await assert.rejects(
      state.transact(() => ({ data: {}, refs: { [HEAD]: zero } })),
      /names no complete object id/,
    );
  }
  assert.equal(intents, 0);
  assert.equal(existsSync(metaFile()), false);
  assert.equal(tip(), second);
});

void test("a ref left out of an operation's state is deleted", async (t) => {
  const { second } = origin(t);
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: {},
    refs: { [HEAD]: second },
  }));
  await state.transact(() => ({ data: {}, refs: {} }));
  assert.throws(() => tip());
  assert.deepEqual(state.read().refs, {});
});

void test("a failure after an operation's refs moved reports it committed, and recovery finishes it", async (t) => {
  const { first, second } = origin(t);
  const initial = () => ({ data: { n: 0 }, refs: { [HEAD]: second } });
  const stopped = openLocalChangeState(PROVIDER, "sandbox", 1, initial, {
    afterRefs: () => Promise.reject(new Error("the metadata write failed")),
  });
  const failure = await stopped
    .transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } }))
    .then(
      () => null,
      (error: unknown) => error,
    );
  assert.ok(failure instanceof LocalStateCommittedError, String(failure));
  assert.equal(committedInLocalState(new Error("wrapped", { cause: failure })), true);
  assert.equal(tip(), first);
  const next = openLocalChangeState(PROVIDER, "sandbox", 1, initial);
  await next.recover();
  assert.deepEqual(next.read(), { data: { n: 1 }, refs: { [HEAD]: first } });
});

void test("the metadata keeps its last 256 receipts", async (t) => {
  const { first, second } = origin(t);
  mkdirSync(dirname(metaFile()), { recursive: true });
  const full = Array.from({ length: 256 }, (_, i) => ({
    op: `op-${String(i)}`,
    outcome: "committed",
  }));
  writeFileSync(
    metaFile(),
    JSON.stringify({ data: { n: 0 }, refs: { [HEAD]: second }, receipts: full }),
  );
  const state = openLocalChangeState(PROVIDER, "sandbox", 1, () => ({
    data: { n: 0 },
    refs: { [HEAD]: second },
  }));
  await runAsOperation("op-new", () =>
    state.transact(() => ({ data: { n: 1 }, refs: { [HEAD]: first } })),
  );
  const receipt = (op: string) => localStateReceipt(PROVIDER, "sandbox", 1, op)?.outcome;
  assert.equal(receipt("op-new"), "committed");
  assert.equal(receipt("op-1"), "committed");
  assert.equal(receipt("op-0"), undefined, "the oldest is evicted: unknown, never refused");
});
