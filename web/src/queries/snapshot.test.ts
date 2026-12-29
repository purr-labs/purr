import { beforeEach, describe, expect, it } from "vitest";
import type { PrRefPayload, SessionPayload } from "@purr/api-types";
import { SnapshotChangedError } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { nextEpoch } from "../queries.ts";
import { runSessionRefresh } from "./sessionMutations.ts";
import { makeSession } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { prKey, sessionKey } from "./keys.ts";
import {
  clearElsewhere,
  closeTabSnapshot,
  elsewhere,
  markElsewhere,
  nextEpochSnapshot,
  onSnapshotChanged,
  onSnapshotConflict,
  pinned,
} from "./snapshot.ts";
import { TEST_HOST } from "../test/hosts.ts";

describe("snapshot store and C2 invariants", () => {
  const pr: PrRefPayload = {
    locator: "L42",
    repoPath: "owner/repo",
    repoName: "repo",
    repoOwner: "owner",
    number: 42,
  };
  const pKey = prKey(pr);

  beforeEach(() => {
    nextEpoch(TEST_HOST);
    queryClient.clear();
    nextEpochSnapshot();
  });

  describe("C2 pin authoritative store and conflict handling", () => {
    it("pin comes from the session cache", () => {
      expect(pinned(pr)).toBeUndefined();
      queryClient.setQueryData(sessionKey(pr), { snapshotId: "A" });
      expect(pinned(pr)).toBe("A");
    });

    it("a conflict against the cached session pin is recognized", () => {
      queryClient.setQueryData(sessionKey(pr), { snapshotId: "A" });
      expect(elsewhere(pr)).toBeNull();

      onSnapshotConflict(new SnapshotChangedError("A", "B"), pr);
      expect(elsewhere(pr)).toEqual({ pinned: "A" });
    });

    it("C2-409-old-pin-ignored: delayed 409 for a snapshot this window left is ignored", () => {
      queryClient.setQueryData(sessionKey(pr), { snapshotId: "B" });
      expect(pinned(pr)).toBe("B");

      // Delayed 409 from an earlier request that asked for snap-A
      const error = new SnapshotChangedError("A", "B");
      onSnapshotConflict(error, pr);

      expect(elsewhere(pr)).toBeNull();
    });
  });

  describe("C2-event-before-refresh-response and refresh lifecycle", () => {
    it("releases held events on successful refresh", async () => {
      queryClient.setQueryData(sessionKey(pr), makeSession({ snapshotId: "A" }));
      const answer = Promise.withResolvers<SessionPayload>();
      const refresh = runSessionRefresh(queryClient, pr, () => answer.promise);
      onSnapshotChanged({ ...pr, snapshotId: "B" });
      expect(elsewhere(pr)).toBeNull();
      answer.resolve(makeSession({ snapshotId: "B" }));
      await refresh;
      expect(useUi.getState().snapshotUi[pKey]?.refresh).toBeUndefined();
      expect(elsewhere(pr)).toBeNull();
      expect(pinned(pr)).toBe("B");
    });

    it("releases held events on failed refresh", async () => {
      queryClient.setQueryData(sessionKey(pr), makeSession({ snapshotId: "A" }));
      const answer = Promise.withResolvers<SessionPayload>();
      const refresh = runSessionRefresh(queryClient, pr, () => answer.promise);
      void refresh.catch(() => {});
      onSnapshotChanged({ ...pr, snapshotId: "B" });
      expect(elsewhere(pr)).toBeNull();
      answer.reject(new Error("failed"));
      await expect(refresh).rejects.toThrow("failed");
      expect(useUi.getState().snapshotUi[pKey]?.refresh).toBeUndefined();
      expect(elsewhere(pr)).toEqual({ pinned: "A" });
      expect(pinned(pr)).toBe("A");
    });

    it("evaluates held events against the adopted snapshot", async () => {
      queryClient.setQueryData(sessionKey(pr), makeSession({ snapshotId: "A" }));
      const answer = Promise.withResolvers<SessionPayload>();
      const refresh = runSessionRefresh(queryClient, pr, () => answer.promise);
      onSnapshotChanged({ ...pr, snapshotId: "C" });
      expect(elsewhere(pr)).toBeNull();
      answer.resolve(makeSession({ snapshotId: "B" }));
      await refresh;
      expect(useUi.getState().snapshotUi[pKey]?.refresh).toBeUndefined();
      expect(elsewhere(pr)).toEqual({ pinned: "B" });
    });
  });

  describe("store lifecycle", () => {
    it("markElsewhere and clearElsewhere update state", () => {
      markElsewhere(pr, "pin-1");
      expect(elsewhere(pr)).toEqual({ pinned: "pin-1" });

      clearElsewhere(pr);
      expect(elsewhere(pr)).toBeNull();
    });

    it("closeTabSnapshot clears state for that PR", () => {
      markElsewhere(pr, "snap-1");
      closeTabSnapshot(pr);
      expect(elsewhere(pr)).toBeNull();
    });

    it("nextEpochSnapshot clears all PRs", () => {
      markElsewhere(pr, "snap-1");
      nextEpochSnapshot();
      expect(elsewhere(pr)).toBeNull();
    });
  });
});
