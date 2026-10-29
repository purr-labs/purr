// The line-history producer (design 2026-10-03 §2.7): shared steps, atomic
// publishing, stale history, per-subscriber cancellation, retryable outcomes.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { createCorrespondenceService } from "../src/correspondenceService.ts";
import type { StepContext, StepEntry, StepResult, WalkState } from "../src/lineHistory.ts";
import { producerFor, type ProducerDeps } from "../src/lineHistoryProducer.ts";
import { historyRepo } from "./helpers/historyFixtures.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";

const entry = (n: number): StepEntry => ({
  commit: {
    oid: `${n}`.padStart(40, "0"),
    short: "0000000",
    author: "a",
    authorTime: "2020-01-01T00:00:00Z",
    summary: `step ${n}`,
    inPr: false,
  },
  kind: "change",
  parent: null,
  before: null,
  after: { oid: "x", path: "f.ts", exists: true, focusLine: 1 },
  predecessor: null,
  whitespaceOnly: false,
  ignoredByBlame: false,
  rows: [],
  trackedRow: 0,
  truncated: false,
});

const start = { rev: "r", path: "f.ts", line: 1, side: "RIGHT" as const };

/** A session over a real (empty-history) repo: the producer reads its ignore list. */
const sessionOf = (root: string, scope = createDisposerScope()) => {
  const account = fakeAccount();
  return {
    dir: root,
    pr: { commits: [] },
    owner: { scope, account },
    scope,
  };
};

/** A scripted step: each call takes the next result, or waits on a gate. */
const scripted = (results: (StepResult | (() => Promise<StepResult>))[]) => {
  const calls: { state: WalkState; signal: AbortSignal }[] = [];
  const step = async (state: WalkState, ctx: StepContext): Promise<StepResult> => {
    calls.push({ state, signal: ctx.signal });
    const next = results.shift();
    if (!next) throw new Error("no more scripted steps");
    return typeof next === "function" ? next() : next;
  };
  return { step, calls };
};

const continuing = (n: number): StepResult => ({
  kind: "entry",
  entry: entry(n),
  next: { rev: `r${n}`, path: "f.ts", line: 1 },
  ending: null,
});
const ending = (n: number): StepResult => ({
  kind: "entry",
  entry: entry(n),
  next: null,
  ending: "first-seen",
});

const deps = (t: TestContext, extra: Partial<ProducerDeps>): ProducerDeps => {
  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());
  return { correspond, historyStateOf: () => Promise.resolve("full"), ...extra };
};

void test("two pages of one walk share its steps", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  const { step, calls } = scripted([continuing(0), continuing(1), ending(2)]);
  const session = sessionOf(repo.root);
  const a = (await producerFor(session, { start, deep: false }, deps(t, { step }))).subscribe();
  const b = (await producerFor(session, { start, deep: false }, deps(t, { step }))).subscribe();
  const [first, second] = await Promise.all([a.at(1), b.at(1)]);
  assert.equal(first.kind, "entry");
  assert.deepEqual(first, second);
  assert.equal(calls.length, 2, "each step ran once");
  assert.deepEqual(
    calls.map((c) => c.state.rev),
    ["r", "r0"],
  );
  assert.deepEqual(await a.at(5), { kind: "end", reason: "first-seen" });
  assert.equal((await a.at(2)).kind, "entry");
});

void test("closing one page keeps the step running; closing the last aborts it", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  const gate: { release: ((result: StepResult) => void) | null } = { release: null };
  const held = () =>
    new Promise<StepResult>((resolve) => {
      gate.release = resolve;
    });
  const { step, calls } = scripted([held, continuing(1)]);
  const producer = await producerFor(
    sessionOf(repo.root),
    { start, deep: false },
    deps(t, { step }),
  );
  const a = producer.subscribe();
  const b = producer.subscribe();
  const pending = b.at(0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  a.close();
  assert.equal(calls[0]!.signal.aborted, false, "another page still waits");
  b.close();
  assert.equal(calls[0]!.signal.aborted, true, "nobody waits any more");
  gate.release?.(continuing(0));
  const outcome = await pending;
  assert.notEqual(outcome.kind, "entry", "a cancelled step is never published");
  assert.equal(producer.entries.length, 0);
});

void test("a step that lands after the history changed is discarded and the walk is stale", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  let state = "shallow:a";
  const { step } = scripted([
    async () => {
      state = "full";
      return continuing(0);
    },
  ]);
  const producer = await producerFor(
    sessionOf(repo.root),
    { start, deep: false },
    deps(t, { step, historyStateOf: () => Promise.resolve(state) }),
  );
  assert.deepEqual(await producer.subscribe().at(0), { kind: "stale" });
  assert.equal(producer.entries.length, 0);
});

void test("a retryable outcome is handed to the page and the next request steps again", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  const { step, calls } = scripted([
    { kind: "retry", reason: "unavailable", message: "missing" },
    ending(0),
  ]);
  const producer = await producerFor(
    sessionOf(repo.root),
    { start, deep: false },
    deps(t, { step }),
  );
  const page = producer.subscribe();
  assert.deepEqual(await page.at(0), { kind: "retry", reason: "unavailable", message: "missing" });
  assert.equal((await page.at(0)).kind, "entry");
  assert.equal(calls.length, 2);
});

void test("idle walks are evicted past the byte cap, never one with a page waiting", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  const session = sessionOf(repo.root);
  const make = async (line: number, steps: StepResult[]) =>
    producerFor(
      session,
      { start: { ...start, line }, deep: false },
      deps(t, { step: scripted(steps).step, maxBytes: 1 }),
    );
  const first = await make(1, [ending(0)]);
  const page = first.subscribe();
  await page.at(0);
  page.close();
  const second = await make(2, [ending(1)]);
  const held = second.subscribe();
  await held.at(0);
  // The first walk was idle: evicted, so asking again makes a new producer.
  assert.notEqual(await make(1, [ending(0)]), first);
  // The second still has a page: kept.
  assert.equal(await make(2, []), second);
  held.close();
});

void test("entries carry stable raw indices", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  const { step } = scripted([continuing(0), ending(1)]);
  const producer = await producerFor(
    sessionOf(repo.root),
    { start, deep: false },
    deps(t, { step }),
  );
  const page = producer.subscribe();
  const second = await page.at(1);
  assert.ok(second.kind === "entry");
  assert.equal(second.entry.index, 1);
});

void test("a published entry asked for after the history changed is stale", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  let state = "shallow:a";
  const { step } = scripted([continuing(0), continuing(1)]);
  const producer = await producerFor(
    sessionOf(repo.root),
    { start, deep: false },
    deps(t, { step, historyStateOf: () => Promise.resolve(state) }),
  );
  const page = producer.subscribe();
  assert.equal((await page.at(0)).kind, "entry");
  page.close();
  state = "full";
  assert.deepEqual(await producer.subscribe().at(0), { kind: "stale" });
});

void test("walks left idle over the cap are evicted when their last page closes", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  const session = sessionOf(repo.root);
  const make = async (line: number, steps: StepResult[]) =>
    producerFor(
      session,
      { start: { ...start, line }, deep: false },
      deps(t, { step: scripted(steps).step, maxBytes: 1 }),
    );
  const first = await make(1, [ending(0)]);
  const second = await make(2, [ending(1)]);
  const a = first.subscribe();
  const b = second.subscribe();
  await a.at(0);
  await b.at(0);
  a.close();
  b.close();
  // Nothing more will publish: closing is the last chance to trim.
  assert.notEqual(await make(1, [ending(0)]), first);
  assert.notEqual(await make(2, [ending(1)]), second);
});

void test("a step error goes through responseErrorText and hides local paths", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "x\n" });
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });
  const systemError = Object.assign(
    new Error("ENOENT: no such file or directory, open '/tmp/x/secret.json'"),
    { code: "ENOENT", syscall: "open" },
  );
  const { step } = scripted([
    async () => {
      throw systemError;
    },
  ]);
  const producer = await producerFor(
    sessionOf(repo.root),
    { start, deep: false },
    deps(t, { step }),
  );
  const outcome = await producer.subscribe().at(0);
  assert.equal(outcome.kind, "error");
  assert.equal(outcome.message, "internal error");
  assert.ok(!outcome.message.includes("/"));
});

const turn = () => new Promise<void>((r) => setImmediate(r));

void test("line-history owner scope does not retain collected producer session", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const correspond = createCorrespondenceService();
  t.after(() => correspond.terminate());
  let ref!: WeakRef<object>;
  await (async () => {
    const session = {
      dir: "/unused",
      pr: { commits: [] },
      scope,
      owner: { scope, account: fakeAccount() },
    };
    await producerFor(
      session,
      { start: { rev: "HEAD", path: "f.ts", line: 1, side: "RIGHT" }, deep: false },
      { correspond, historyStateOf: async () => "full" },
    );
    ref = new WeakRef(session);
  })();
  await turn();
  // @ts-expect-error Bun test runner
  Bun.gc(true);
  await turn();
  // @ts-expect-error Bun test runner
  Bun.gc(true);
  assert.equal(ref.deref(), undefined, "scope disposer strongly retains producer session");
});
