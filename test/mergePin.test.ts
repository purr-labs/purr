// The one confirmation-pin derivation (async-merge spec §3.3): stable for the
// same facts, different for any fact a user confirmed, the blocker included.

import { test } from "node:test";
import assert from "node:assert/strict";

import { mergeActionPin, type PinInput } from "../src/mergePin.ts";

const base: PinInput = {
  action: "bypass_merge",
  headOid: "a".repeat(40),
  effectiveTarget: "main",
  queuePresent: false,
  mergeSet: [[1, "a".repeat(40)]],
  gate: "blocked",
  blockedKind: "checks_pending",
};

void test("the pin is a stable sha256", () => {
  assert.equal(mergeActionPin({ ...base }), mergeActionPin({ ...base }));
  assert.match(mergeActionPin(base), /^[0-9a-f]{64}$/);
});

void test("a blocker-only change changes the pin", () => {
  assert.notEqual(
    mergeActionPin(base),
    mergeActionPin({ ...base, blockedKind: "changes_requested" }),
  );
});

void test("every confirmed fact is part of the pin", () => {
  const pin = mergeActionPin(base);
  for (const changed of [
    { action: "merge" as const },
    { headOid: "b".repeat(40) },
    { effectiveTarget: "trunk" },
    { queuePresent: true },
    { mergeSet: [[2, "a".repeat(40)]] as [number, string][] },
    { gate: "behind" as const },
  ]) {
    assert.notEqual(mergeActionPin({ ...base, ...changed }), pin, JSON.stringify(changed));
  }
});
