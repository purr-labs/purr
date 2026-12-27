import test from "node:test";
import assert from "node:assert/strict";
import { newOperationId } from "@purr/api-types";
import { createOperationRegistry, createReleasedOperations } from "../src/operations.ts";
import { localKey } from "./helpers/changeKeys.ts";

void test("register marks new id pending; lookup answers pending", () => {
  const ops = createOperationRegistry();
  const registered = ops.register("op1");
  assert.equal(registered, null);
  assert.deepEqual(ops.lookup("op1"), { status: "pending" });
});

void test("commit records committed outcome with committed number", () => {
  const ops = createOperationRegistry();
  assert.equal(ops.register("op1"), null);
  ops.commit("op1", { committed: 42 });
  assert.deepEqual(ops.lookup("op1"), { status: "committed", receipt: { committed: 42 } });
});

void test("duplicate register answers recorded outcome for pending, committed, and refused", () => {
  const ops = createOperationRegistry();
  // pending
  assert.equal(ops.register("op1"), null);
  assert.deepEqual(ops.register("op1"), { status: "pending" });

  // committed
  ops.commit("op1", { committed: 10 });
  assert.deepEqual(ops.register("op1"), { status: "committed", receipt: { committed: 10 } });

  // refused
  assert.equal(ops.register("op2"), null);
  ops.refuse("op2");
  assert.deepEqual(ops.register("op2"), { status: "refused" });
});

void test("unseen lookup recorded refused and a later register answers refused", () => {
  const ops = createOperationRegistry();
  const outcome = ops.lookup("unseen");
  assert.deepEqual(outcome, { status: "refused" });
  assert.deepEqual(ops.register("unseen"), { status: "refused" });
  assert.deepEqual(ops.lookup("unseen"), { status: "refused" });
});

void test("eviction keeps pending and evicts only settled ids past 10 minutes, oldest first", () => {
  let currentTime = 1_000_000;
  const now = () => currentTime;
  const TEN_MINUTES_MS = 10 * 60 * 1000;
  const ops = createOperationRegistry({ limit: 3, maxAgeMs: TEN_MINUTES_MS, now });

  // op1: pending at t=1,000,000
  assert.equal(ops.register("op1"), null);

  // op2: committed at t=1,000,000
  assert.equal(ops.register("op2"), null);
  ops.commit("op2", { committed: 1 });

  // op3: refused at t=1,000,100
  currentTime += 100;
  assert.equal(ops.register("op3"), null);
  ops.refuse("op3");

  // Registry currently has 3 entries: op1 (pending), op2 (settled at 1,000,000), op3 (settled at 1,000,100).
  // Adding op4 when time has not advanced: nothing is older than 10 minutes, so nothing evicted.
  assert.equal(ops.register("op4"), null);
  assert.deepEqual(ops.lookup("op1"), { status: "pending" });
  assert.deepEqual(ops.lookup("op2"), { status: "committed", receipt: { committed: 1 } });
  assert.deepEqual(ops.lookup("op3"), { status: "refused" });
  assert.deepEqual(ops.lookup("op4"), { status: "pending" });

  // Now advance time by 10 minutes + 50ms from start: op2 is > 10m old, op3 is < 10m old
  currentTime = 1_000_000 + TEN_MINUTES_MS + 50;

  // Adding op5 triggers eviction: op2 should be evicted (settled and > 10m old).
  // op1 is pending so it MUST NOT be evicted.
  assert.equal(ops.register("op5"), null);
  // op2 was evicted: its outcome is lost, not "never registered", so it answers unknown and a
  // duplicate under it is answered unknown, never run as new.
  assert.deepEqual(ops.lookup("op2"), { status: "unknown" });
  assert.deepEqual(ops.register("op2"), { status: "unknown" });
  assert.deepEqual(ops.peek("op2"), { status: "unknown" });
  // op1 (pending) was NOT evicted
  assert.deepEqual(ops.lookup("op1"), { status: "pending" });
  // op3 (settled < 10m old) was NOT evicted
  assert.deepEqual(ops.lookup("op3"), { status: "refused" });
  // op5 is pending
  assert.deepEqual(ops.lookup("op5"), { status: "pending" });
});

void test("unknown settles terminally without being overwritten by refuse, and peek does not mutate", () => {
  const ops = createOperationRegistry();
  assert.equal(ops.peek("op-u"), undefined);
  assert.equal(ops.register("op-u"), null);
  assert.deepEqual(ops.peek("op-u"), { status: "pending" });
  ops.unknown("op-u");
  ops.refuse("op-u");
  assert.deepEqual(ops.lookup("op-u"), { status: "unknown" });
  assert.deepEqual(ops.register("op-u"), { status: "unknown" });
});

void test("an evicted id is fenced by when it was issued, however many ids pass through", () => {
  let currentTime = 0;
  const ops = createOperationRegistry({ limit: 2, maxAgeMs: 10, now: () => currentTime });
  const issued: string[] = [];
  // A lookup that finds nothing refuses the id; it must stay refused (or at least never run)
  // once its record is evicted.
  const lateId = newOperationId(1);
  assert.deepEqual(ops.lookup(lateId), { status: "refused" });
  for (let at = 2; at < 50; at++) {
    const id = newOperationId(at);
    issued.push(id);
    assert.equal(ops.register(id), null);
    ops.commit(id, { committed: 1 });
    currentTime += 20;
  }
  // Every evicted id, the first included, answers unknown and is never registered as new.
  for (const id of [lateId, ...issued.slice(0, -2)]) {
    assert.deepEqual(ops.register(id), { status: "unknown" }, id);
    assert.deepEqual(ops.lookup(id), { status: "unknown" }, id);
    assert.deepEqual(ops.peek(id), { status: "unknown" }, id);
  }
  // An id issued after the fence is a new one.
  assert.equal(ops.register(newOperationId(1000)), null);
});

void test("an id issued ahead of the clock never moves the fence past writers whose clock is right", () => {
  let currentTime = 1_000_000;
  const ops = createOperationRegistry({ limit: 2, maxAgeMs: 10, now: () => currentTime });
  const hourAhead = currentTime + 60 * 60 * 1000;
  // A write under an id dated an hour ahead is refused before anything is recorded…
  assert.deepEqual(ops.register(newOperationId(hourAhead)), { status: "ahead" });
  // …and a lookup's refusal of one is kept, not evicted while its issue time is still ahead.
  const aheadLookup = newOperationId(hourAhead);
  assert.deepEqual(ops.lookup(aheadLookup), { status: "refused" });
  for (let i = 0; i < 6; i++) {
    const id = newOperationId(currentTime);
    assert.equal(ops.register(id), null);
    ops.commit(id, { committed: 1 });
    currentTime += 20;
  }
  // A writer issuing ids by the right clock is admitted, never answered unknown.
  assert.equal(ops.register(newOperationId(currentTime - 5)), null);
  assert.deepEqual(ops.lookup(aheadLookup), { status: "refused" });
});

void test("released ownerships keep only their outcomes and receipts, bounded by count, size and age", () => {
  let currentTime = 0;
  const history = createReleasedOperations({
    limit: 2,
    maxAgeMs: 1000,
    outcomesLimit: 2,
    now: () => currentTime,
  });
  const ownership = (epoch: number) => {
    const ops = createOperationRegistry();
    for (const id of ["x", "y", "z"]) {
      ops.register(id);
      ops.commit(id, { committed: epoch });
    }
    return { epoch, ops, recentOps: [{ id: "m", committed: 7 }], unresolved: false };
  };

  history.keep(localKey("a"), ownership(1));
  const kept = history.get(localKey("a"));
  assert.equal(kept?.epoch, 1);
  // Only the latest outcomes, and the review state's receipts.
  assert.deepEqual([...(kept?.outcomes.keys() ?? [])], ["y", "z"]);
  assert.equal(kept?.receipts.get("m"), 7);

  // By count: a third change drops the oldest.
  history.keep(localKey("b"), ownership(2));
  history.keep(localKey("c"), ownership(3));
  assert.equal(history.get(localKey("a")), undefined);
  assert.equal(history.get(localKey("b"))?.epoch, 2);

  // A later release of the same change replaces it.
  history.keep(localKey("b"), ownership(4));
  assert.equal(history.get(localKey("b"))?.epoch, 4);
  assert.equal(history.get(localKey("c"))?.epoch, 3);

  // By age.
  currentTime = 1000;
  assert.equal(history.get(localKey("b")), undefined);
  assert.equal(history.get(localKey("c")), undefined);
});
