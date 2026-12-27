// Fixtures for the merge-operation store and reconciler tests.

import { createMergeOpStore, type MergeOpStoreOptions } from "../../src/mergeOps.ts";

/** github.com's store in the state directory `stateDir`. */
export const storeIn = (stateDir: string, options?: MergeOpStoreOptions) =>
  createMergeOpStore({ stateDir, host: "github.com" }, options);

export const T0 = Date.parse("2026-10-05T12:00:00Z");
export const iso = (ms: number): string => new Date(ms).toISOString();
export const SHA = "a".repeat(40);
/** A claim as purr writes it on github.com. */
export const claim = (over: Record<string, unknown> = {}) => ({
  host: "github.com",
  pid: process.pid,
  startedAt: iso(T0),
  submitDeadline: iso(T0 + 150_000),
  clientToken: "tok",
  pin: "p",
  target: "main",
  stacked: false,
  mergeSet: [{ number: 1, nodeId: "PR_1", headOid: SHA }],
  requested: {
    action: "merge" as const,
    method: "SQUASH" as const,
    sha: SHA,
    bypass: false,
    deleteBranch: false,
  },
  ...over,
});
export const accepted = {
  outcome: "accepted",
  httpStatus: 202,
  uuid: "u",
  origin: "ours",
  detectedAt: iso(T0),
} as const;
