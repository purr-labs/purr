import { test } from "node:test";
import assert from "node:assert/strict";
import { createLedger, createReadOnlyLedger, NotOwnerError, ReadOnlyError } from "../src/ledger.ts";
import type { ReviewState } from "../src/state.ts";

const empty = (): ReviewState => ({ collapsed: [], notes: [], marks: [], acks: [], names: [] });

void test("persist saves the canonical state and stamps an interaction unless told not to", () => {
  const saved: ReviewState[] = [];
  const ledger = createLedger({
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
  assert.equal(ledger.key, "octo/smoke#1");
  assert.equal(ledger.epoch, 4);
});

void test("once closing, no request is admitted and no save is made", async () => {
  let saves = 0;
  const ledger = createLedger({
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
  const ledger = createLedger({ repo: "o/r", number: 1, epoch: 1, state: empty(), save: () => {} });
  const end = ledger.admit();
  ledger.admit();
  end();
  end();
  assert.equal(ledger.admitted, 1);
});

void test("a read-only ledger never saves", () => {
  const ledger = createReadOnlyLedger("octo/smoke", 1, empty());
  assert.equal(ledger.readOnly, true);
  assert.throws(() => ledger.persist(), ReadOnlyError);
});
