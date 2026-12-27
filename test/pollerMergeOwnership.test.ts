import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPoller } from "../src/poller.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { signedInAccount } from "./helpers/signedInAccount.ts";

const ref = { owner: "o", repo: "r", number: 1 };
const base = { headOid: "A", updatedAt: "t0", prState: "OPEN" as const };
const merged = (oid: string) => ({
  ...base,
  prState: "MERGED" as const,
  lifecycle: {
    merged: { commitOid: oid, at: "2026-01-01T00:00:00Z", by: null, into: "main" },
    closedAt: null,
  },
});

function setup(t: any) {
  let time = 1000;
  const p = createPoller({
    account: signedInAccount,
    now: () => time,
    fetchStatus: async () => merged("THEIRS"),
    ownMergeState: async () => ({ opId: "op", settled: true, mergeCommitOid: "OURS" }),
    fetchIdentitiesDetailed: async () => ({
      byKey: {
        "o/r#1": {
          kind: "ok",
          identity: {
            title: "PR",
            headRefOid: "A",
            state: "MERGED",
            asOf: "t1",
            updatedAt: "t0",
          },
        },
      },
    }),
  });
  t.after(() => p.stop());
  p.track(ref, base);
  return { p, setTime: (n: number) => (time = n) };
}

void describe("poller merge ownership classification and lifecycle resolution", () => {
  void it("identity observation must retain operation-aware own merge suppression", async (t) => {
    const mergedStatus = {
      ...base,
      prState: "MERGED" as const,
      updatedAt: "t1",
      lifecycle: {
        merged: { at: "2026-01-01T00:00:00Z", by: null, commitOid: "M", into: "main" },
        closedAt: null,
      },
    };
    const p = createPoller({
      account: signedInAccount,
      fetchStatus: async () => mergedStatus,
      ownMergeState: async () => ({ opId: "op", settled: true, mergeCommitOid: "M" }),
      fetchIdentitiesDetailed: async () => ({
        byKey: {
          "o/r#1": {
            kind: "ok",
            identity: {
              title: "PR",
              headRefOid: "A",
              state: "MERGED",
              updatedAt: "t1",
              asOf: "2026-01-01T00:00:00Z",
            },
          },
        },
      }),
    });
    t.after(() => p.stop());
    p.track(ref, base);
    p.beginOwnMutation(ref);
    await p.identityTier.ensure([ref], "route");
    await p.acknowledgeOwnUpdate(p.beginObservation(ref), mergedStatus);
    p.endOwnMutation(ref);
    assert.deepEqual(p.activity(ref).events, []);
  });

  void it("pending queue-target answer cannot repopulate after account reset", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const gh = fakeGitHub(t);
    await gh.account.lease();
    const gate = Promise.withResolvers<boolean>();
    let calls = 0;
    const p = createPoller({
      account: gh.account,
      intervalMs: 1000,
      fetchStatus: async () => base,
      fetchQueueStatus: async () =>
        new Map([
          ["o/r#1", { baseRefName: "main", stackBaseRefName: null, autoMerge: null, queue: null }],
        ]),
      queueExists: async () => {
        calls++;
        return gate.promise;
      },
    });
    t.after(() => p.stop());
    p.track(ref, base);
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(calls, 1);
    await gh.account.switchUser("token_B", { id: "U_B", login: "userB" });
    gh.account.advance(60000);
    await gh.account.lease();
    assert.equal(p.queueTarget(ref), null);
    gate.resolve(true);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(p.queueTarget(ref), null);
  });

  for (const ownCommit of [null, "OUR_DIFFERENT_COMMIT"]) {
    void it(`another actor merge survives settled own operation ${ownCommit}`, async (t) => {
      const otherMerged = {
        ...base,
        prState: "MERGED" as const,
        updatedAt: "t1",
        lifecycle: {
          merged: { at: "2026-01-01T00:00:00Z", by: null, commitOid: "THEIR_COMMIT", into: "main" },
          closedAt: null,
        },
      };
      const p = createPoller({
        account: signedInAccount,
        fetchStatus: async () => otherMerged,
        ownMergeState: async () => ({
          opId: "failed-or-different",
          settled: true,
          mergeCommitOid: ownCommit,
        }),
        fetchIdentitiesDetailed: async () => ({
          byKey: {
            "o/r#1": {
              kind: "ok",
              identity: {
                title: "PR",
                headRefOid: "A",
                state: "MERGED",
                updatedAt: "t1",
                asOf: "2026-01-01T00:00:00Z",
              },
            },
          },
        }),
      });
      t.after(() => p.stop());
      p.track(ref, base);
      await p.identityTier.ensure([ref], "route");
      assert.deepEqual(p.activity(ref).events, [], "identity without lifecycle should hold");
      await p.pollNow(ref);
      p.releaseMerged(ref, "failed-or-different", ownCommit);
      const events = p.activity(ref).events;
      assert.equal(
        events.filter((e) => e.type === "state" && e.to === "MERGED").length,
        1,
        "status resolves incomparable identity to an external merge; must not lose it",
      );
    });
  }

  void it("production failed-operation representation does not suppress external merge", async (t) => {
    const p = createPoller({
      account: signedInAccount,
      fetchStatus: async () => base,
      ownMergeState: async () => null,
      fetchIdentitiesDetailed: async () => ({
        byKey: {
          "o/r#1": {
            kind: "ok",
            identity: {
              title: "PR",
              headRefOid: "A",
              state: "MERGED",
              updatedAt: "t1",
              asOf: "2026-01-01T00:00:00Z",
            },
          },
        },
      }),
    });
    t.after(() => p.stop());
    p.track(ref, base);
    await p.identityTier.ensure([ref], "route");
    assert.equal(
      p.activity(ref).events.filter((e) => e.type === "state" && e.to === "MERGED").length,
      1,
    );
  });

  void it("resolved held merge is dated at publication and remains newest-first", async (t) => {
    const { p, setTime } = setup(t);
    await p.identityTier.ensure([ref], "route");
    setTime(2000);
    p.observe(p.beginObservation(ref), "status", {
      kind: "ok",
      value: { ...base, prState: "MERGED", checks: { overall: "failure", checks: [] } },
    });
    const seenAt = new Date(2000).toISOString();
    setTime(3000);
    await p.pollNow(ref);
    const events = p.activity(ref).events;
    const event = events.find((e) => e.type === "state" && e.to === "MERGED")!;
    assert.ok(event.at > seenAt, "newly published merge must survive the client seen watermark");
    assert.equal(event.at, new Date(3000).toISOString());
    assert.ok("observedAt" in event && event.observedAt === new Date(1000).toISOString());
    assert.deepEqual(
      events.map((e) => e.at),
      events
        .map((e) => e.at)
        .toSorted()
        .toReversed(),
    );
  });

  void it("rejected status cannot resolve an awaiting-lifecycle hold", async (t) => {
    const { p, setTime } = setup(t);
    await p.identityTier.ensure([ref], "route");
    const stale = p.beginObservation(ref);
    const newer = p.beginObservation(ref);
    p.observe(newer, "status", { kind: "ok", value: { ...base, prState: "MERGED" } });
    p.observe(stale, "status", { kind: "ok", value: merged("OURS") });
    assert.deepEqual(p.activity(ref).events, []);
    setTime(3000);
    await p.pollNow(ref);
    assert.equal(
      p.activity(ref).events.filter((e) => e.type === "state" && e.to === "MERGED").length,
      1,
    );
  });

  void it("identity hold plus an undecidable acknowledgement does not publish twice", async (t) => {
    const { p, setTime } = setup(t);
    await p.identityTier.ensure([ref], "route");
    setTime(2000);
    await p.acknowledgeOwnUpdate(p.beginObservation(ref), {
      ...base,
      prState: "MERGED",
      lifecycle: { merged: null, closedAt: null },
    });
    setTime(3000);
    await p.pollNow(ref);
    assert.equal(
      p.activity(ref).events.filter((e) => e.type === "state" && e.to === "MERGED").length,
      1,
    );
  });

  void it("null status merge commit is not evidence of a mismatched own merge", async (t) => {
    const { p, setTime } = setup(t);
    await p.identityTier.ensure([ref], "route");
    setTime(2000);
    const unknown = merged("OURS");
    (unknown.lifecycle.merged as { commitOid: string | null }).commitOid = null;
    p.observe(p.beginObservation(ref), "status", { kind: "ok", value: unknown });
    assert.deepEqual(p.activity(ref).events, [], "null commit is still undecidable");
    setTime(3000);
    p.observe(p.beginObservation(ref), "status", { kind: "ok", value: merged("OURS") });
    assert.deepEqual(p.activity(ref).events, []);
  });

  void it("pending own identity merge waits for lifecycle after operation settles", async (t) => {
    const p = createPoller({
      account: signedInAccount,
      fetchStatus: async () => merged("OURS"),
      ownMergeState: async () => ({ opId: "op", settled: false }),
      fetchIdentitiesDetailed: async () => ({
        byKey: {
          "o/r#1": {
            kind: "ok",
            identity: {
              title: "PR",
              headRefOid: "A",
              state: "MERGED",
              updatedAt: "t0",
              asOf: "t0",
            },
          },
        },
      }),
    });
    t.after(() => p.stop());
    p.track(ref, base);
    await p.identityTier.ensure([ref], "route");
    assert.deepEqual(p.activity(ref).events, []);
    p.releaseMerged(ref, "op", "OURS");
    const beforeStatus = p.activity(ref).events;
    assert.deepEqual(beforeStatus, [], "no comparable status yet: keep holding");
    await p.pollNow(ref);
    assert.deepEqual(
      p.activity(ref).events,
      [],
      "own lifecycle must not leave a false published merge",
    );
  });

  for (const matching of [true, false]) {
    void it(`pending poll with concrete lifecycle release matching=${matching}`, async (t) => {
      const p = createPoller({
        account: signedInAccount,
        fetchStatus: async () => merged(matching ? "OURS" : "THEIRS"),
        ownMergeState: async () => ({ opId: "op", settled: false }),
      });
      t.after(() => p.stop());
      p.track(ref, base);
      await p.pollNow(ref);
      assert.deepEqual(p.activity(ref).events, []);
      p.releaseMerged(ref, "op", "OURS");
      assert.equal(
        p.activity(ref).events.filter((e) => e.type === "state").length,
        matching ? 0 : 1,
      );
    });
  }

  for (const matching of [true, false]) {
    void it(`settled poll with concrete lifecycle matching=${matching}`, async (t) => {
      const p = createPoller({
        account: signedInAccount,
        fetchStatus: async () => merged(matching ? "OURS" : "THEIRS"),
        ownMergeState: async () => ({ opId: "op", settled: true, mergeCommitOid: "OURS" }),
      });
      t.after(() => p.stop());
      p.track(ref, base);
      await p.pollNow(ref);
      assert.equal(
        p.activity(ref).events.filter((e) => e.type === "state").length,
        matching ? 0 : 1,
      );
    });
  }

  for (const lifecycle of [false, true]) {
    void it(`failed own operation releases external merge; lifecycle=${lifecycle}`, async (t) => {
      const p = createPoller({
        account: signedInAccount,
        fetchStatus: async () => merged("THEIRS"),
        ownMergeState: async () => ({ opId: "failed", settled: false }),
        fetchIdentitiesDetailed: async () => ({
          byKey: {
            "o/r#1": {
              kind: "ok",
              identity: {
                title: "PR",
                headRefOid: "A",
                state: "MERGED",
                updatedAt: "t0",
                asOf: "t0",
              },
            },
          },
        }),
      });
      t.after(() => p.stop());
      p.track(ref, base);
      await p.identityTier.ensure([ref], "route");
      if (lifecycle) await p.pollNow(ref);
      p.releaseMerged(ref, "failed", null);
      assert.equal(
        p.activity(ref).events.filter((e) => e.type === "state" && e.to === "MERGED").length,
        1,
      );
      await p.pollNow(ref);
      p.releaseMerged(ref, "failed", null);
      assert.equal(
        p.activity(ref).events.filter((e) => e.type === "state" && e.to === "MERGED").length,
        1,
      );
    });
  }

  void it("refresh seed with matching lifecycle must not later publish own merge on timeout", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const p = createPoller({
      account: signedInAccount,
      fetchStatus: async () => {
        throw new Error("offline after refresh");
      },
      ownMergeState: async () => ({ opId: "op", settled: false }),
      fetchIdentitiesDetailed: async () => ({
        byKey: {
          "o/r#1": {
            kind: "ok",
            identity: {
              title: "PR",
              headRefOid: "A",
              state: "MERGED",
              updatedAt: "t0",
              asOf: "t0",
            },
          },
        },
      }),
    });
    t.after(() => p.stop());
    p.track(ref, base);
    await p.identityTier.ensure([ref], "route");
    p.releaseMerged(ref, "op", "OURS");
    assert.deepEqual(p.activity(ref).events, []);
    p.track(ref, { ...merged("OURS"), updatedAt: "t1" });
    assert.equal(p.statusRecord(ref)?.value.lifecycle?.merged?.commitOid, "OURS");
    assert.deepEqual(p.activity(ref).events, []);
    t.mock.timers.tick(120_001);
    assert.deepEqual(
      p.activity(ref).events,
      [],
      "accepted refresh evidence confirms ownership before timeout",
    );
  });
});
