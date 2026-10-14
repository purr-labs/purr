import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MergeOperationView } from "@purr/api-types";
import { mergeBoxKey, mergeOperationsKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { makeMergeBox, mergeRead } from "../test/fixtures.tsx";
import {
  rememberSubmitted,
  resetMergeOperationsForTests,
  settleMergeOperation,
} from "./mergeOperations.ts";

const op = (over: Partial<MergeOperationView> = {}): MergeOperationView => ({
  opId: "op1",
  prKey: "o/r#1",
  revision: "r1",
  clientToken: "tok",
  state: "pending",
  origin: "ours",
  startedAt: "2026-10-05T12:00:00Z",
  requested: { action: "merge", method: "SQUASH", bypass: false },
  target: "main",
  layers: null,
  acked: false,
  ...over,
});
const deps = () => ({
  invalidate: vi.fn(),
  invalidateBox: vi.fn(),
  toast: vi.fn(),
  ack: vi.fn().mockResolvedValue(undefined),
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(resetMergeOperationsForTests);

describe("settleMergeOperation", () => {
  it("pending touches only the box and sets no latch", () => {
    const d = deps();
    rememberSubmitted("tok");
    settleMergeOperation(op(), d);
    expect([
      d.invalidateBox.mock.calls.length,
      d.invalidate.mock.calls.length,
      d.toast.mock.calls.length,
    ]).toEqual([1, 0, 0]);
  });
  it("duplicate delivery of one terminal revision: one reconcile, one toast, one ack", () => {
    const d = deps();
    rememberSubmitted("tok");
    settleMergeOperation(op({ state: "merged", revision: "r2" }), d);
    settleMergeOperation(op({ state: "merged", revision: "r2" }), d);
    expect([
      d.invalidate.mock.calls.length,
      d.toast.mock.calls.length,
      d.ack.mock.calls.length,
    ]).toEqual([1, 1, 1]);
  });
  it("a failed ack is retried on the next delivery", async () => {
    const d = deps();
    rememberSubmitted("tok");
    d.ack.mockRejectedValueOnce(new Error("x"));
    settleMergeOperation(op({ state: "merged", revision: "r2" }), d);
    await flush();
    settleMergeOperation(op({ state: "merged", revision: "r2" }), d);
    expect(d.ack).toHaveBeenCalledTimes(2);
  });
  it("SSE before the HTTP response toasts via the remembered token", () => {
    const d = deps();
    rememberSubmitted("tok");
    settleMergeOperation(op({ state: "merged", revision: "r2" }), d);
    expect(d.toast).toHaveBeenCalledTimes(1);
  });
  it("another window reconciles silently", () => {
    const d = deps();
    settleMergeOperation(op({ state: "merged", revision: "r2" }), d);
    expect([d.invalidate.mock.calls.length, d.toast.mock.calls.length]).toEqual([1, 0]);
  });
  it("observed and adopted never toast", () => {
    const d = deps();
    rememberSubmitted("tok");
    settleMergeOperation(op({ opId: "a", state: "merged", origin: "observed", revision: "x" }), d);
    settleMergeOperation(op({ opId: "b", state: "merged", origin: "adopted", revision: "y" }), d);
    expect(d.toast).not.toHaveBeenCalled();
  });
  it("terminal with layers:null then enriched reconciles twice, toasts once", () => {
    const d = deps();
    rememberSubmitted("tok");
    settleMergeOperation(op({ state: "merged", revision: "r2", layersUnavailable: true }), d);
    settleMergeOperation(
      op({ state: "merged", revision: "r3", layers: [{ number: 1, outcome: "merged" }] }),
      d,
    );
    expect([d.invalidate.mock.calls.length, d.toast.mock.calls.length]).toEqual([2, 1]);
  });
  it("outcome_unknown then merged: two reconciles, one toast, acked", () => {
    const d = deps();
    rememberSubmitted("tok");
    settleMergeOperation(op({ state: "outcome_unknown", revision: "r2" }), d);
    settleMergeOperation(op({ state: "merged", revision: "r3" }), d);
    expect([
      d.invalidate.mock.calls.length,
      d.toast.mock.calls.length,
      d.ack.mock.calls.length,
    ]).toEqual([2, 1, 1]);
  });
  it("enrichment overtaking an in-flight ack: the current revision is acknowledged afterwards", async () => {
    const d = deps();
    rememberSubmitted("tok");
    let finishFirst!: () => void;
    d.ack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    );
    settleMergeOperation(op({ state: "merged", revision: "r1" }), d);
    settleMergeOperation(
      op({ state: "merged", revision: "r2", layers: [{ number: 1, outcome: "merged" }] }),
      d,
    );
    expect(d.ack).toHaveBeenCalledTimes(1);
    finishFirst();
    await flush();
    expect(d.ack).toHaveBeenCalledTimes(2);
    expect(d.ack.mock.calls[1]![0].revision).toBe("r2");
    settleMergeOperation(op({ state: "merged", revision: "r3", acked: true }), d);
    expect(d.ack).toHaveBeenCalledTimes(2);
  });
  it("failed is not auto-acknowledged", () => {
    const d = deps();
    rememberSubmitted("tok");
    settleMergeOperation(op({ state: "failed", revision: "r2" }), d);
    expect(d.ack).not.toHaveBeenCalled();
  });
});

describe("the default toast names the op's own target (async-merge §3.1)", () => {
  it("an SSE-first stack merge toasts the trunk, not the layer's base", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const ref = { owner: "o", repo: "r", number: 1 };
    queryClient.setQueryData(
      mergeBoxKey(ref),
      mergeRead(makeMergeBox({ baseRefName: "feature-1" })),
    );
    rememberSubmitted("tok");
    settleMergeOperation(op({ state: "merged", result: { mergeCommitOid: "f".repeat(40) } }));
    expect(useUi.getState().toast?.message).toBe("Merged #1 into main (fffffff)");
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("settling an acked outcome_unknown op invalidates the operations key", () => {
    const ref = { owner: "o", repo: "r", number: 1 };
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    try {
      settleMergeOperation(op({ state: "outcome_unknown", acked: true, revision: "r-ack" }));
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mergeOperationsKey(ref) });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: mergeBoxKey(ref) });
    } finally {
      invalidateSpy.mockRestore();
    }
  });
});
