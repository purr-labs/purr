// What the page knows of each server's accounts: which answer about them is taken, what a change of
// one account drops, and what it leaves alone.

import { QueryObserver } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AnswerStamp,
  AuthPayload,
  ConnectivityPayload,
  HostEntry,
  HostsPayload,
  PrRefPayload,
} from "@purr/api-types";

import { api, ApiError, DiscardedResponseError, post, send } from "../api.ts";
import { getClientEpoch, getHostEpoch } from "../queries/clientEpoch.ts";
import { actingOf } from "../queries/acting.ts";
import { defineQuery } from "../queries/define.ts";
import {
  hostsQuery,
  keptParts,
  previousParts,
  readParts,
  refetchReconnected,
  type StampedPage,
  useHost,
  useHosts,
  useHostsFingerprint,
} from "../queries/hosts.ts";
import {
  browsePrefix,
  heldHostsKey,
  hostKey,
  hostsKey,
  launchKey,
  reviewKey,
  sessionKey,
  usageKey,
} from "../queries/keys.ts";
import { useLaunch } from "../queries/launch.ts";
import { useStorage } from "../queries/storage.ts";
import { useUsage } from "../queries/usage.ts";
import { handleAccountRevisionChange } from "../queries.ts";
import {
  authPath,
  useAuthMutation,
  useKeychainRetry,
  useRefreshIdentityReach,
} from "../queries/auth.ts";
import { makeAuth, makeReview, makeSession, resetUi } from "../test/fixtures.tsx";
import {
  hostsAnswer,
  launchAnswer,
  loadingHost,
  readyHost,
  resetAccountRevisionForTests,
  withRevision,
} from "../test/hosts.ts";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import { accountsOf, accountsOn, originOn } from "./accounts.ts";
import {
  adoptHosts,
  askedNow,
  currentParts,
  defaultRevisionOf,
  heldHosts,
  hostNamed,
  onAccountRevisionChange,
  resetProcessesForTests,
  revisionOf,
  shareHosts,
} from "./hostRevisions.ts";
import {
  handleAuthChanged,
  handleEventsHello,
  handleEventsOpen,
  handleHostsChanged,
  resetBootIdForTests,
} from "./events.ts";

const A = "github.com";
const B = "ghe.example";
const ALICE = "u-alice";
const WORK = "u-work";
const BOB = "u-bob";

const online: ConnectivityPayload = {
  online: true,
  since: "2026-01-01T00:00:00Z",
  outboxCount: 0,
  lastSync: null,
};
const offline: ConnectivityPayload = { ...online, online: false };

/** A, with two accounts of which `active` is the default; a null revision is an account not loaded. */
const hostA = ({
  alice = "alice.1",
  work = "work.1",
  active = ALICE,
  revision = active === ALICE ? alice : work,
  connectivity = online,
}: {
  alice?: string;
  work?: string | null;
  active?: string;
  revision?: string | null;
  connectivity?: ConnectivityPayload;
} = {}): HostEntry => {
  const auth: AuthPayload = makeAuth({
    host: A,
    revision: revision ?? "none",
    login: active === ALICE ? "alice" : "work",
    identities: [
      {
        identityKey: ALICE,
        login: "alice",
        source: "gh",
        status: active === ALICE ? "active" : "available",
        confirmed: true,
      },
      ...(work === null
        ? []
        : [
            {
              identityKey: WORK,
              login: "work",
              source: "gh" as const,
              status: active === WORK ? ("active" as const) : ("available" as const),
              confirmed: true,
            },
          ]),
    ],
  });
  return readyHost(auth, connectivity, {
    [ALICE]: alice,
    ...(work === null ? {} : { [WORK]: work }),
  });
};

const hostB = (bob = "bob.1", connectivity = online): HostEntry =>
  readyHost(
    makeAuth({
      host: B,
      webOrigin: `https://${B}`,
      revision: bob,
      login: "bob",
      identities: [
        { identityKey: BOB, login: "bob", source: "gh", status: "active", confirmed: true },
      ],
    }),
    connectivity,
    { [BOB]: bob },
  );

const pr = (locator: string, host: string): PrRefPayload => ({
  host,
  locator,
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
  needsAccount: true,
  subjectsKey: "github",
  webLinks: true,
});
const onA = pr("LA", A);
const onAWork = pr("LAW", A);
const onB = pr("LB", B);

const stamp = (host: string, identityKey: string | null, revision: string): AnswerStamp => ({
  host,
  identityKey,
  revision,
});

interface Row {
  id: string;
  host?: string;
  as?: string[];
}

const ROWS: Row[] = [
  { id: "alice's", host: A, as: [ALICE] },
  { id: "work's", host: A, as: [WORK] },
  { id: "both's", host: A, as: [ALICE, WORK] },
  { id: "bob's", host: B, as: [BOB] },
  { id: "local" },
];
const STAMPS = [stamp(A, ALICE, "alice.1"), stamp(A, WORK, "work.1"), stamp(B, BOB, "bob.1")];

let harness: ProductionHarness;
beforeEach(() => {
  resetUi();
  resetBootIdForTests();
  harness = createProductionHarness();
});
afterEach(() => {
  harness.cleanup();
  resetUi();
});

/** A PR's acting answer, served as `identityKey` at `revision`. */
const actsAs = async (ref: PrRefPayload, identityKey: string, revision: string): Promise<void> => {
  harness.network.respond(`/api/pr/${ref.locator}/acting`, () => ({
    identityKey,
    login: identityKey,
    revision,
    notice: null,
    choices: [],
    scopes: { repo: { key: "r", label: "r" }, owner: { key: "o", label: "o" } },
  }));
  await harness.readActing(ref);
};

const seed = (key: readonly unknown[], data: unknown, meta: Record<string, unknown> = {}): void => {
  const { client } = harness;
  client.getQueryCache().build(client, { queryKey: key, meta: { account: "viewer", ...meta } });
  client.setQueryData(key, data);
};
const held = (key: readonly unknown[]): unknown => harness.client.getQueryData(key);

/** The list a test holds over every server, answered by `read`. */
const listQuery = (read: () => Promise<StampedPage<Row>>) => {
  const key = hostsKey("list");
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- `read` is the test's own server
  return defineQuery({
    class: "live",
    account: "viewer",
    queryKey: key,
    retry: false,
    queryFn: () => readParts(key, read),
  });
};
const page = (rows: Row[] = ROWS, stamps = STAMPS): StampedPage<Row> => ({ rows, stamps });
const ids = (rows: readonly Row[]): string[] => rows.map((row) => row.id);

const reset = (): (() => void) =>
  onAccountRevisionChange((host) => handleAccountRevisionChange(host));

describe("the server of something", () => {
  /** What is held of the server of something that names `host`, however it is asked for. */
  const servers = (host: string | undefined): (string | undefined)[] => {
    const accounts = accountsOf(heldHosts()!);
    return [
      hostNamed(host)?.entry.host,
      accountsOn(accounts, host)?.host,
      originOn(accounts, host)?.replace("https://", ""),
    ];
  };

  it("is the only one when it names none, and never the only one when it names another", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    expect(servers(undefined)).toEqual([A, A, A]);
    expect(servers(A)).toEqual([A, A, A]);
    expect(servers(B)).toEqual([undefined, undefined, undefined]);
  });

  it("is the one it names of several, and none when it names none", async () => {
    await adoptHosts(hostsAnswer(hostA(), loadingHost(B)));
    expect(servers(A)).toEqual([A, A, A]);
    expect(servers(B)).toEqual([B, undefined, B]);
    expect(servers(undefined)).toEqual([undefined, undefined, undefined]);
  });

  it("has its origin before any of several has said its accounts, and the only one doesn't", async () => {
    await adoptHosts(hostsAnswer(loadingHost(A), loadingHost(B)));
    expect(servers(B)).toEqual([B, undefined, B]);
    await adoptHosts(hostsAnswer(loadingHost(A)));
    expect(servers(A)).toEqual([A, undefined, undefined]);
  });
});

describe("a change of one server's default account", () => {
  it("an account change on one server resets that server's queries and nothing of the other", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    await actsAs(onA, ALICE, "alice.1");
    await actsAs(onB, BOB, "bob.1");
    resetUi({ tabs: [onA, onB], pr: onA });
    seed(hostKey(A, "gh-accounts"), "A's");
    seed(hostKey(B, "gh-accounts"), "B's");
    const [aKey, bKey] = [hostKey(A, "gh-accounts"), hostKey(B, "gh-accounts")];
    seed(reviewKey(onA), makeReview());
    seed(reviewKey(onB), makeReview());
    const [aReview, bReview] = [reviewKey(onA), reviewKey(onB)];
    const epochs = () => [
      getHostEpoch(A),
      getClientEpoch(onA.locator),
      getHostEpoch(B),
      getClientEpoch(onB.locator),
    ];
    const before = epochs();
    const off = reset();

    await adoptHosts(hostsAnswer(hostA({ alice: "alice.2" }), hostB()));

    expect(held(aKey)).toBeUndefined();
    expect(held(aReview)).toBeUndefined();
    expect(held(bKey)).toBe("B's");
    expect(held(bReview)).toBeDefined();
    const after = epochs();
    expect(after[0]).toBe(before[0]! + 1);
    expect(after[1]).toBeGreaterThan(before[1]!);
    expect(after.slice(2)).toEqual(before.slice(2));
    off();
  });

  it("switching A's default account keeps a current tab that acts as A's other account", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    await actsAs(onA, ALICE, "alice.1");
    await actsAs(onAWork, WORK, "work.1");
    resetUi({ tabs: [onA, onAWork], pr: onAWork });
    seed(reviewKey(onAWork), makeReview());
    seed(sessionKey(onAWork), makeSession(), { account: "github" });
    seed(reviewKey(onA), makeReview());
    const [kept, session, gone] = [reviewKey(onAWork), sessionKey(onAWork), reviewKey(onA)];
    const epoch = getClientEpoch(onAWork.locator);
    const off = reset();

    await adoptHosts(hostsAnswer(hostA({ active: WORK }), hostB()));

    expect(defaultRevisionOf(A)).toBe("work.1");
    expect(held(kept)).toBeDefined();
    expect(held(session)).toBeDefined();
    expect(harness.client.getQueryState(session)?.isInvalidated).toBe(false);
    expect(actingOf(onAWork)?.revision).toBe("work.1");
    expect(getClientEpoch(onAWork.locator)).toBe(epoch);
    expect(held(gone)).toBeUndefined();
    off();
  });

  it("a revision learnt for the first time resets nothing", async () => {
    await adoptHosts(hostsAnswer(loadingHost(A), hostB()));
    seed(hostKey(A, "gh-accounts"), "read while it loaded");
    const early = hostKey(A, "gh-accounts");
    const told = vi.fn();
    const off = onAccountRevisionChange(told);
    const epoch = getHostEpoch(A);

    await adoptHosts(hostsAnswer(hostA(), hostB()));

    expect(defaultRevisionOf(A)).toBe("alice.1");
    expect(told).not.toHaveBeenCalled();
    expect(held(early)).toBe("read while it loaded");
    expect(getHostEpoch(A)).toBe(epoch);
    off();
  });

  it("the failed server that comes up resets nothing, and the one that starts again keeps its accounts", async () => {
    const failed: HostEntry = {
      ...loadingHost(A),
      state: { phase: "failed", error: "unreadable" },
    };
    const told = vi.fn();
    const off = onAccountRevisionChange(told);
    await adoptHosts(hostsAnswer(failed, hostB()));
    expect(defaultRevisionOf(A)).toBeNull();
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    expect(told).not.toHaveBeenCalled();
    // Loading again says nothing of its accounts: what was known of them stands meanwhile.
    await adoptHosts(hostsAnswer(loadingHost(A), hostB()));
    expect(revisionOf(A, ALICE)).toBe("alice.1");
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    expect(told).not.toHaveBeenCalled();
    off();
  });

  it("an account taken away in another window is known no more", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    await adoptHosts(hostsAnswer(hostA({ work: null }), hostB()));
    expect(revisionOf(A, WORK)).toBeNull();
    expect(revisionOf(A, ALICE)).toBe("alice.1");
  });
});

describe("which answer about the servers is taken", () => {
  it("a hosts answer from before a sign-out doesn't undo it", async () => {
    const before = hostsAnswer(hostA(), hostB());
    await adoptHosts(before);
    const slow = hostsAnswer(hostA(), hostB());
    const signedOut = hostsAnswer(hostA({ alice: "alice.2" }));
    await adoptHosts(signedOut, { only: A });
    expect(defaultRevisionOf(A)).toBe("alice.2");
    await adoptHosts(slow);
    expect(defaultRevisionOf(A)).toBe("alice.2");
    expect(defaultRevisionOf(B)).toBe("bob.1");
  });

  it("an answer about one server before any list says nothing of which servers there are", async () => {
    harness.client.removeQueries({ queryKey: heldHostsKey });
    await adoptHosts(hostsAnswer(hostA()), { only: A });
    expect(heldHosts()).toBeUndefined();
  });

  it("an answer about one server says nothing of the others, nor that they are gone", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    await adoptHosts(hostsAnswer(hostA({ alice: "alice.2" })), { only: A });
    expect(heldHosts()?.hosts.map((host) => host.entry.host)).toEqual([A, B]);
  });

  it("an earlier list neither brings back a server that is gone nor drops one that was added", async () => {
    const [onlyA, both] = [hostsAnswer(hostA()), hostsAnswer(hostA(), hostB())];
    await adoptHosts(both);
    await adoptHosts(onlyA);
    expect(heldHosts()?.hosts.map((host) => host.entry.host)).toEqual([A, B]);
    const [bothEarlier, onlyB] = [hostsAnswer(hostA(), hostB()), hostsAnswer(hostB())];
    await adoptHosts(onlyB);
    await adoptHosts(bothEarlier);
    expect(heldHosts()?.hosts.map((host) => host.entry.host)).toEqual([B]);
  });

  /** The answer numbered `seq` of the server process `bootId`, whose accounts are `accounts`. */
  const answerOf = (
    bootId: string,
    seq: number,
    { alice = "alice.1", bob = "bob.1" }: { alice?: string; bob?: string } = {},
  ): HostsPayload => ({ bootId, seq, hosts: [hostA({ alice }), hostB(bob)] });
  /** What `answer` says of A alone, as `GET /api/hosts/<A>` answers it. */
  const ofA = ({ hosts, ...said }: HostsPayload): HostsPayload => ({
    ...said,
    hosts: hosts.filter(({ host }) => host === A),
  });
  const hello = (bootId: string): void => handleEventsHello(JSON.stringify({ bootId }));

  it("a restarted server's lower numbers are taken, and the old order holds among them", async () => {
    await adoptHosts(answerOf("old", 90));
    // Two reads go out to the restarted server, and the earlier answer arrives last.
    const [first, second] = [askedNow(), askedNow()];
    await adoptHosts(answerOf("new", 4, { alice: "alice.9" }), { asked: second });
    expect(defaultRevisionOf(A)).toBe("alice.9");
    await adoptHosts(answerOf("new", 3, { alice: "alice.8" }), { asked: first });
    expect(defaultRevisionOf(A)).toBe("alice.9");
    await adoptHosts(answerOf("new", 5, { alice: "alice.10" }), { asked: askedNow() });
    expect(defaultRevisionOf(A)).toBe("alice.10");
  });

  it.each([
    ["the list, then the list", false, false],
    ["the list, then one server", false, true],
    ["one server, then the list", true, false],
    ["one server, then one server", true, true],
  ])(
    "an answer of a process that is gone changes nothing, whatever its number: %s",
    async (_reads, newIsOne, oldIsOne) => {
      const before = { alice: "alice.1", bob: "bob.1" };
      const now = { alice: "alice.9", bob: "bob.9" };
      const adopt = async (
        answer: HostsPayload,
        one: boolean,
        asked: ReturnType<typeof askedNow>,
      ): Promise<boolean> =>
        await adoptHosts(one ? ofA(answer) : answer, one ? { only: A, asked } : { asked });

      await adoptHosts(answerOf("old", 90, before));
      const [first, second] = [askedNow(), askedNow()];
      await adopt(answerOf("new", 4, now), newIsOne, second);
      const taken = heldHosts();
      expect(defaultRevisionOf(A)).toBe("alice.9");
      await adopt(answerOf("old", 91, before), oldIsOne, first);
      expect(heldHosts()).toBe(taken);
      // Nor one that was asked for once the restart was known, over a connection left open.
      await adopt(answerOf("old", 92, before), oldIsOne, askedNow());
      expect(heldHosts()).toBe(taken);
      await adopt(answerOf("new", 5, { ...now, alice: "alice.10" }), oldIsOne, askedNow());
      expect(defaultRevisionOf(A)).toBe("alice.10");
      await adoptHosts(answerOf("new", 6, { ...now, alice: "alice.10" }), { asked: askedNow() });
      expect(defaultRevisionOf(B)).toBe("bob.9");
    },
  );

  it("the event stream's word of a restart is enough: the last answer of the one before is late", async () => {
    await adoptHosts(answerOf("old", 90));
    hello("old");
    const asked = askedNow();
    hello("new");
    await adoptHosts(answerOf("old", 91, { alice: "alice.2" }), { asked });
    await adoptHosts(ofA(answerOf("old", 92, { alice: "alice.2" })), { only: A, asked });
    expect(defaultRevisionOf(A)).toBe("alice.1");
    // The read that was under way as the server restarted may be the new one's to answer.
    await adoptHosts(answerOf("new", 1, { alice: "alice.9" }), { asked });
    expect(defaultRevisionOf(A)).toBe("alice.9");
  });

  it("says whether the answer is of the running one, also when that is told as it is taken", async () => {
    expect(await adoptHosts(answerOf("old", 90))).toBe(true);
    // An earlier one of the same process is its own still.
    expect(await adoptHosts(answerOf("old", 89), { asked: askedNow() })).toBe(true);
    const off = onAccountRevisionChange(() => hello("new"));
    const taken = adoptHosts(answerOf("old", 91, { alice: "alice.2" }), { asked: askedNow() });
    expect(await taken).toBe(false);
    off();
    expect(await adoptHosts(answerOf("old", 92), { asked: askedNow() })).toBe(false);
    expect(await adoptHosts(answerOf("new", 1), { asked: askedNow() })).toBe(true);
  });

  it("the process before may answer first: the restart is told by the next answer", async () => {
    await adoptHosts(answerOf("old", 90));
    const [first, second] = [askedNow(), askedNow()];
    await adoptHosts(answerOf("old", 91, { alice: "alice.2" }), { asked: first });
    expect(defaultRevisionOf(A)).toBe("alice.2");
    await adoptHosts(answerOf("new", 4, { alice: "alice.9" }), { asked: second });
    expect(defaultRevisionOf(A)).toBe("alice.9");
  });

  it("a new process with the higher number is another one too", async () => {
    await adoptHosts(answerOf("old", 2));
    const asked = askedNow();
    await adoptHosts(answerOf("new", 5, { alice: "alice.9" }), { asked });
    await adoptHosts(answerOf("old", 6), { asked });
    expect(defaultRevisionOf(A)).toBe("alice.9");
    // Its own lower number is no restart.
    await adoptHosts(answerOf("new", 4, { alice: "alice.8" }), { asked });
    expect(defaultRevisionOf(A)).toBe("alice.9");
  });

  it("a page whose first answers are of two processes rests on the one its event stream is on", async () => {
    for (const [first, second] of [
      ["old", "new"],
      ["new", "old"],
    ] as const) {
      resetAccountRevisionForTests();
      harness.client.removeQueries({ queryKey: heldHostsKey });
      resetProcessesForTests();
      const asked = askedNow();
      const said = { old: "alice.1", new: "alice.9" };
      await adoptHosts(answerOf(first, 7, { alice: said[first] }), { asked });
      await adoptHosts(answerOf(second, 7, { alice: said[second] }), { asked });
      expect(defaultRevisionOf(A)).toBe(said[first]);
      hello("new");
      await adoptHosts(answerOf("new", 8, { alice: "alice.9" }), { asked: askedNow() });
      expect(defaultRevisionOf(A)).toBe("alice.9");
      await adoptHosts(answerOf("old", 99), { asked });
      expect(defaultRevisionOf(A)).toBe("alice.9");
    }
  });

  it("the event stream has the last word, also on a process taken for gone", async () => {
    await adoptHosts(answerOf("new", 4, { alice: "alice.9" }));
    // One closing, never met before, answers over a connection left open: nothing tells it apart.
    await adoptHosts(answerOf("old", 91), { asked: askedNow() });
    expect(defaultRevisionOf(A)).toBe("alice.1");
    hello("new");
    await adoptHosts(answerOf("new", 4, { alice: "alice.9" }), { asked: askedNow() });
    expect(defaultRevisionOf(A)).toBe("alice.9");
    await adoptHosts(answerOf("old", 92), { asked: askedNow() });
    expect(defaultRevisionOf(A)).toBe("alice.9");
  });

  it("each restart is known: the ones before it are all gone", async () => {
    await adoptHosts(answerOf("one", 90));
    const old = askedNow();
    await adoptHosts(answerOf("two", 50, { alice: "alice.2" }), { asked: askedNow() });
    await adoptHosts(answerOf("three", 1, { alice: "alice.3" }), { asked: askedNow() });
    for (const gone of ["one", "two"]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other
      await adoptHosts(answerOf(gone, 99), { asked: old });
      expect(defaultRevisionOf(A)).toBe("alice.3");
    }
  });

  it("a later answer stored while a read lands is not put back by it", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    const read = harness.client.fetchQuery({ ...hostsQuery(), staleTime: 0 });
    await harness.advance(0);
    const slow = hostsAnswer(hostA());
    await adoptHosts(hostsAnswer(hostA({ alice: "alice.2" })), { only: A });
    harness.network.pending("/api/hosts")[0]!.resolve(slow);
    await harness.advance(0);
    await read;
    expect(defaultRevisionOf(A)).toBe("alice.2");
    const now = heldHosts()!;
    expect(shareHosts(now, { ...now, version: now.version - 1 })).toBe(now);
  });

  it("the same content changes no reference and renders nothing again", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const entry = heldHosts()?.hosts[0]?.entry;
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return { hosts: useHosts(), a: useHost(A), print: useHostsFingerprint() };
    });
    await harness.advance(0);
    const [first, rendered] = [result.current, renders];
    // Numbered anew because something beside the servers changed.
    await act(async () => {
      await adoptHosts(hostsAnswer(hostA(), hostB()));
    });
    await harness.advance(0);
    expect(heldHosts()?.hosts[0]?.entry).toBe(entry);
    expect(renders).toBe(rendered);
    expect(result.current).toBe(first);
  });

  it("the events that name a change read it again: one server's, or all of them", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    harness.client.setQueryData(launchKey, launchAnswer());
    const off = renderHook(() => useLaunch((answer) => answer.launch), {
      wrapper: harness.wrapper,
    });
    await harness.advance(0);
    const asked = (): string[] =>
      harness.network.pending(/^\/api\/(?:hosts|launch)/).map((entry) => entry.url);
    handleAuthChanged(JSON.stringify({ host: B }));
    await harness.advance(0);
    expect(asked()).toEqual([`/api/hosts/${B}`]);
    harness.network.pending(`/api/hosts/${B}`)[0]!.resolve(hostsAnswer(hostB("bob.2")));
    await harness.advance(0);
    expect(defaultRevisionOf(B)).toBe("bob.2");
    expect(defaultRevisionOf(A)).toBe("alice.1");
    handleHostsChanged();
    await harness.advance(0);
    expect(asked()).toEqual(["/api/launch"]);
    harness.network
      .pending("/api/launch")[0]!
      .resolve(launchAnswer(hostsAnswer(hostA(), hostB("bob.3"))));
    await harness.advance(0);
    expect(defaultRevisionOf(B)).toBe("bob.3");
    handleEventsHello(JSON.stringify({ bootId: "boot" }));
    await harness.advance(0);
    expect(asked()).toEqual([]);
    handleEventsHello(JSON.stringify({ bootId: "two" }));
    await harness.advance(0);
    expect(asked()).toEqual(["/api/launch"]);
    off.unmount();
  });

  it("what was announced while no event stream was open is read as one opens, the first one too", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    harness.client.setQueryData(launchKey, launchAnswer());
    const off = renderHook(() => useLaunch((answer) => answer.launch), {
      wrapper: harness.wrapper,
    });
    await harness.advance(0);
    for (const [reconnect, bob] of [
      [false, "bob.2"],
      [true, "bob.3"],
    ] as const) {
      handleEventsOpen(reconnect);
      await harness.advance(0);
      const [read, other] = harness.network.pending(/^\/api\/(?:hosts|launch)/);
      expect([read?.url, other]).toEqual(["/api/launch", undefined]);
      read!.resolve(launchAnswer(hostsAnswer(hostA(), hostB(bob))));
      await harness.advance(0);
      expect(defaultRevisionOf(B)).toBe(bob);
    }
    off.unmount();
  });
});

describe("rows read as several accounts", () => {
  it("drops a row when any account it was read as has moved, is gone or has no stamp", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    expect(currentParts(ROWS, STAMPS)).toEqual({ rows: ROWS, stale: [] });
    // No stamp: nothing says who the row was read as.
    expect(ids(currentParts(ROWS, [STAMPS[0]!, STAMPS[2]!]).rows)).toEqual([
      "alice's",
      "bob's",
      "local",
    ]);
    // Rows that name no account go by their server's stamp.
    const plain: Row[] = [{ id: "a", host: A }, { id: "b", host: B }, { id: "local" }];
    const [a, b] = [stamp(A, ALICE, "alice.0"), stamp(B, BOB, "bob.1")];
    expect(currentParts(plain, [a, b])).toEqual({ rows: [plain[1], plain[2]], stale: [A] });
    expect(currentParts(plain, [b]).stale).toEqual([A]);
    await adoptHosts(hostsAnswer(hostA({ work: null }), hostB()));
    expect(ids(currentParts(ROWS, STAMPS).rows)).toEqual(["alice's", "bob's", "local"]);
    expect(currentParts(ROWS, STAMPS).stale).toEqual([A]);
  });

  it("a default account that isn't listed yet goes by its server's own revision", async () => {
    await adoptHosts(hostsAnswer(hostA({ revision: "carol.1" }), hostB()));
    const carols = { id: "carol's", host: A, as: ["u-carol"] };
    const stamps = [stamp(A, "u-carol", "carol.1")];
    expect(currentParts([carols], stamps)).toEqual({ rows: [carols], stale: [] });
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    expect(currentParts([carols], stamps)).toEqual({ rows: [], stale: [A] });
  });

  it("a row read as an account without a key goes by its server's own revision", async () => {
    await adoptHosts(hostsAnswer(hostA({ revision: "someone.1" }), hostB()));
    const unnamed = { id: "someone's", host: A };
    const stamps = [stamp(A, null, "someone.1")];
    expect(currentParts([unnamed], stamps)).toEqual({ rows: [unnamed], stale: [] });
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    expect(currentParts([unnamed], stamps)).toEqual({ rows: [], stale: [A] });
    expect(currentParts([unnamed], [])).toEqual({ rows: [], stale: [A] });
  });

  it("a list held back while a second account of a server signs out drops the rows it had a part in", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const first = Promise.withResolvers<StampedPage<Row>>();
    const again = page(
      [{ id: "both's, as alice's", host: A, as: [ALICE] }, ROWS[3]!],
      [stamp(A, ALICE, "alice.1"), stamp(A, WORK, "work.2"), STAMPS[2]!],
    );
    const read = vi.fn(() =>
      read.mock.calls.length === 1 ? first.promise : Promise.resolve(again),
    );
    const told = vi.fn();
    const off = onAccountRevisionChange(told);
    const asked = harness.client.fetchQuery(listQuery(read));
    await harness.advance(0);

    // Work signs out while the list is on its way: A's default account is the one it was.
    await adoptHosts(hostsAnswer(hostA({ work: "work.2" }), hostB()));
    expect(defaultRevisionOf(A)).toBe("alice.1");
    first.resolve(page());
    await harness.advance(0);
    const [reread] = harness.network.pending(`/api/hosts/${A}`);
    expect(reread?.url).toBe(`/api/hosts/${A}`);
    expect(harness.network.pending(`/api/hosts/${B}`)).toHaveLength(0);
    reread!.resolve(hostsAnswer(hostA({ work: "work.2" })));
    await harness.advance(0);

    expect(ids((await asked).rows)).toEqual(["both's, as alice's", "bob's"]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(told).not.toHaveBeenCalled();
    off();
  });

  it("a server that keeps answering as an account that moved is asked again once, then left to the poll", async () => {
    await adoptHosts(hostsAnswer(hostA({ work: "work.2" }), hostB()));
    harness.network.respond(`/api/hosts/${A}`, () => hostsAnswer(hostA({ work: "work.2" })));
    const read = vi.fn(() => Promise.resolve(page()));
    const ask = async (): Promise<string[]> => {
      const answer = harness.client.fetchQuery({ ...listQuery(read), staleTime: 0 });
      await harness.advance(0);
      return ids((await answer).rows);
    };
    expect(await ask()).toEqual(["alice's", "bob's", "local"]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await ask()).toEqual(["alice's", "bob's", "local"]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("every held list loses the rows of an account the moment it moves", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const shown = hostsKey("list", "shown");
    const kept = hostsKey("list", "of bob's");
    const bobs = page([ROWS[3]!], [STAMPS[2]!]);
    seed(shown, page());
    seed(kept, bobs);
    await adoptHosts(hostsAnswer(hostA({ work: "work.2" }), hostB()));
    expect(ids(harness.client.getQueryData<StampedPage<Row>>(shown)!.rows)).toEqual([
      "alice's",
      "bob's",
      "local",
    ]);
    expect(held(kept)).toBe(bobs);
  });

  it("last-good and previous rows go through the same check", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const lastGood = page();
    seed(hostsKey("list", "q"), lastGood);
    // What a component holds itself is reached by no sweep of the cache.
    await adoptHosts(hostsAnswer(hostA({ alice: "alice.2" }), hostB()));
    expect(ids(keptParts(lastGood).rows)).toEqual(["work's", "bob's", "local"]);
    const key = hostsKey("list", "q");
    expect(held(key)).toBeUndefined();
    const previous = previousParts<StampedPage<Row>>(key);
    expect(ids(previous!.rows)).toEqual(["work's", "bob's", "local"]);
    // Put back whole, as a copy kept elsewhere would be: shown only as far as it still holds.
    const old = harness.client.getQueryCache().findAll({ queryKey: ["hosts"] })[0]!;
    old.setData(lastGood);
    expect(ids(previousParts<StampedPage<Row>>(key)!.rows)).toEqual(["work's", "bob's", "local"]);
    const unchanged = page([ROWS[3]!], [STAMPS[2]!]);
    expect(keptParts(unchanged)).toBe(unchanged);
    // What the view showed until now stands before what was last read.
    expect(previousParts(key, unchanged)).toBe(unchanged);
    // Nothing left of it is nothing to show, and not a list with nothing in it.
    expect(previousParts(key, page([ROWS[0]!], [STAMPS[0]!]))).toBeUndefined();
    const empty = page([], [STAMPS[2]!]);
    expect(previousParts(key, empty)).toBe(empty);
  });

  it("a list's key follows every server's phase and default account, the dashboard's every account", async () => {
    const lists = new Set<string>();
    const dashboards = new Set<string>();
    const add = async (...hosts: HostEntry[]): Promise<number[]> => {
      await adoptHosts(hostsAnswer(...hosts));
      lists.add(JSON.stringify(hostsKey("list")));
      dashboards.add(JSON.stringify(browsePrefix()));
      return [lists.size, dashboards.size];
    };
    expect(await add(loadingHost(A), hostB())).toEqual([1, 1]);
    expect(await add(hostA(), hostB())).toEqual([2, 2]);
    expect(await add(hostA({ alice: "alice.2" }), hostB())).toEqual([3, 3]);
    expect(await add(hostA({ alice: "alice.2", work: "work.2" }), hostB())).toEqual([3, 4]);
    expect(await add(hostA({ alice: "alice.2", work: null }), hostB())).toEqual([3, 5]);
    expect(await add(hostA({ alice: "alice.2", work: null }))).toEqual([4, 6]);
    const unreached = hostA({ alice: "alice.2", work: null, connectivity: offline });
    expect(await add(unreached)).toEqual([4, 6]);
  });

  it("the dashboard goes by an account once that has loaded, not as its revision is learned", async () => {
    const say = (revision: string | null, loading?: true): Promise<boolean> =>
      adoptHosts(hostsAnswer(withRevision(hostA(), WORK, { revision, loading })));
    await say(null);
    const unknown = browsePrefix();
    await say("work.1", true);
    expect(revisionOf(A, WORK)).toBe("work.1");
    expect(browsePrefix()).toEqual(unknown);
    await say("work.1");
    expect(browsePrefix()).not.toEqual(unknown);
  });
});

describe("requests while an account moves", () => {
  it("open, resolve, ui-state and list answers are taken while another server's account switches", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const paths = [
      "/api/pr/open",
      "/api/prs/resolve",
      "/api/ui-state/global",
      "/api/lists/open-ended",
    ];
    const asked = paths.map((path) => post(path, {}));
    await harness.advance(0);
    // B is being read again, and stays so: nothing of the install waits for it.
    handleAuthChanged(JSON.stringify({ host: B }));
    await harness.advance(0);
    const late = post("/api/prs/resolve", {});
    await harness.advance(0);
    const requests = harness.network.pending(/pr\/open|prs\/resolve|ui-state|lists/);
    expect(requests).toHaveLength(5);
    await adoptHosts(hostsAnswer(hostA(), hostB("bob.2")));
    for (const request of requests) {
      const names = Object.keys(request.init?.headers ?? {}).map((name) => name.toLowerCase());
      expect(names).not.toContain("x-purr-account");
      request.resolve({ ok: request.url });
    }
    expect(await Promise.all([...asked, late])).toEqual(
      [...paths, "/api/prs/resolve"].map((path) => ({ ok: path })),
    );
  });

  it("one server's request goes under the account it was made as, and waits for its own server's re-read only", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    handleAuthChanged(JSON.stringify({ host: B }));
    await harness.advance(0);
    const [a, b] = [
      post(`/api/hosts/${A}/repos/octo/purr/x`, {}),
      post(`/api/hosts/${B}/repos/octo/purr/x`, {}),
    ];
    await harness.advance(0);
    const sent = harness.network.pending("/repos/");
    expect(sent.map((request) => request.url)).toEqual([`/api/hosts/${A}/repos/octo/purr/x`]);
    expect(sent[0]!.init?.headers).toMatchObject({ "X-Purr-Account": "alice.1" });
    sent[0]!.resolve({ from: "A" }, 200, { "x-purr-account": "alice.1" });
    harness.network.pending(`/api/hosts/${B}`)[0]!.resolve(hostsAnswer(hostB("bob.2")));
    await harness.advance(0);
    const [late] = harness.network.pending("/repos/");
    // Bob's account moved while it waited: the server is told which one it was made as.
    expect(late!.init?.headers).toMatchObject({ "X-Purr-Account": "bob.1" });
    late!.resolve({ code: "account-changed" }, 409, { "x-purr-account": "bob.2" });
    expect(await a).toEqual({ from: "A" });
    await expect(b).rejects.toBeInstanceOf(DiscardedResponseError);
  });

  /** Another window switched A's account, which is being read as `issue` runs, and is then known. */
  const issuedAsAccountMoves = async (issue: () => unknown): Promise<void> => {
    await adoptHosts(hostsAnswer(hostA()));
    handleAuthChanged(JSON.stringify({ host: A }));
    await harness.advance(0);
    act(() => void issue());
    await harness.advance(0);
    expect(harness.network.pending("/auth/")).toEqual([]);
    harness.network
      .pending(/\/api\/hosts\/[^/]+$/)[0]!
      .resolve(hostsAnswer(hostA({ active: WORK })));
    await harness.advance(0);
    expect(defaultRevisionOf(A)).toBe("work.1");
  };

  const AUTH = `/api/hosts/${A}/auth`;
  it.each([
    ["POST", "device"],
    ["DELETE", "device"],
    ["POST", "gh"],
    ["POST", "token"],
    ["POST", "sign-out"],
    ["POST", "confirm"],
    ["POST", "keychain-retry"],
    ["POST", "identities/activate"],
    ["POST", "identities/remove"],
    ["POST", "identities/profile"],
    ["POST", "identities/load"],
    ["POST", "identities/reach-refresh"],
  ])(
    "%s auth/%s made while the account moves is sent as the account it was made as, and refused",
    async (method, tail) => {
      let failure: unknown;
      await issuedAsAccountMoves(() =>
        send(method, `${AUTH}/${tail}`).catch((error: unknown) => (failure = error)),
      );
      const requests = harness.network.pending("/auth/");
      expect(requests.map(({ url }) => url)).toEqual([`${AUTH}/${tail}`]);
      expect(requests[0]!.init?.headers).toMatchObject({ "X-Purr-Account": "alice.1" });
      requests[0]!.resolve({ error: "account changed", code: "account-changed" }, 409, {
        "x-purr-account": "work.1",
      });
      await harness.advance(0);
      harness.network
        .pending(/\/api\/hosts\/[^/]+$/)[0]!
        .resolve(hostsAnswer(hostA({ active: WORK })));
      await harness.advance(0);
      expect(failure).toBeInstanceOf(ApiError);
      expect(failure).toMatchObject({ status: 409, code: "account-changed" });
      expect(harness.network.pending("/auth/")).toEqual([]);
      expect(defaultRevisionOf(A)).toBe("work.1");
    },
  );

  it.each([
    {
      hook: "useAuthMutation",
      use: () => {
        const write = useAuthMutation(A, () => post<AuthPayload>(`${AUTH}/identities/activate`));
        return (): Promise<unknown> => write.mutateAsync();
      },
    },
    { hook: "useKeychainRetry", use: (): (() => Promise<unknown>) => useKeychainRetry(A).retry },
    {
      hook: "useRefreshIdentityReach",
      use: () => {
        const { refresh } = useRefreshIdentityReach(A);
        return (): Promise<unknown> => refresh(ALICE);
      },
    },
  ])(
    "a click on a write of $hook goes as the account that was shown when it was made",
    async ({ use }) => {
      const { result } = renderHook<() => Promise<unknown>, unknown>(use, {
        wrapper: harness.wrapper,
      });
      await issuedAsAccountMoves(() => void Promise.resolve(result.current()).catch(() => {}));
      const requests = harness.network.pending("/auth/");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.init?.headers).toMatchObject({ "X-Purr-Account": "alice.1" });
    },
  );

  it("a write to one of two servers goes to it, whatever the other's account does meanwhile", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const { result } = renderHook(
      () => ({
        keychain: useKeychainRetry(B),
        reach: useRefreshIdentityReach(B),
      }),
      { wrapper: harness.wrapper },
    );
    act(() => {
      void result.current.keychain.retry();
      void result.current.reach.refresh(BOB);
    });
    await adoptHosts(hostsAnswer(hostA({ alice: "alice.2" }), hostB()));
    await harness.advance(0);
    const requests = harness.network.pending("/auth/");
    expect(requests.map(({ url }) => url).toSorted()).toEqual([
      `/api/hosts/${B}/auth/identities/reach-refresh`,
      `/api/hosts/${B}/auth/keychain-retry`,
    ]);
    for (const { init } of requests) {
      expect(init?.headers).toMatchObject({ "X-Purr-Account": "bob.1" });
    }
  });

  it("a write waiting behind another isn't sent once its own server's account has moved", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const { result } = renderHook(
      () => useAuthMutation(B, () => post<AuthPayload>(authPath(B, "confirm"))),
      { wrapper: harness.wrapper },
    );
    let refused: unknown;
    act(() => {
      void result.current.mutateAsync().catch(() => {});
      void result.current.mutateAsync().catch((error: unknown) => (refused = error));
    });
    await harness.advance(0);
    const [first, second] = harness.network.pending("/auth/confirm");
    expect(second).toBeUndefined();
    await adoptHosts(hostsAnswer(hostA(), hostB("bob.2")));
    first!.resolve({ error: "account changed", code: "account-changed" }, 409, {
      "x-purr-account": "bob.2",
    });
    await harness.advance(0);
    for (const read of harness.network.pending(`/api/hosts/${B}`)) {
      read.resolve(hostsAnswer(hostB("bob.2")));
    }
    await harness.advance(0);
    expect(refused).toBeInstanceOf(DiscardedResponseError);
    expect(harness.network.pending("/auth/confirm")).toEqual([]);
  });

  it("a read whose account moves while it waits is not sent, nor kept as the account before", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    const key = hostKey(A, "user", "octo");
    handleAuthChanged(JSON.stringify({ host: A }));
    await harness.advance(0);
    const read = harness.client
      .fetchQuery(
        defineQuery({
          class: "resolution",
          account: "viewer",
          queryKey: key,
          retry: false,
          queryFn: () => api(`/api/hosts/${A}/user/octo`),
        }),
      )
      .catch((error: unknown) => error);
    await harness.advance(0);
    harness.network
      .pending(/\/api\/hosts\/[^/]+$/)[0]!
      .resolve(hostsAnswer(hostA({ alice: "alice.2" })));
    await harness.advance(0);
    expect(harness.network.pending("/user/")).toEqual([]);
    expect(await read).toBeInstanceOf(DiscardedResponseError);
    expect(held(key)).toBeUndefined();
  });

  it("a read whose account stays while it waits is sent and answered", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    handleAuthChanged(JSON.stringify({ host: A }));
    await harness.advance(0);
    const read = api(`/api/hosts/${A}/user/octo`);
    await harness.advance(0);
    harness.network.pending(/\/api\/hosts\/[^/]+$/)[0]!.resolve(hostsAnswer(hostA()));
    await harness.advance(0);
    harness.network.pending("/user/")[0]!.resolve({ ok: 1 }, 200, { "x-purr-account": "alice.1" });
    expect(await read).toEqual({ ok: 1 });
  });

  it("a read sent before any server was known is checked by the account known as it is answered", async () => {
    harness.client.removeQueries({ queryKey: heldHostsKey });
    const read = api(`/api/hosts/${A}/user/octo`).catch((error: unknown) => error);
    await harness.advance(0);
    await adoptHosts(hostsAnswer(hostA({ alice: "alice.2" })));
    harness.network.pending("/user/")[0]!.resolve({}, 200, { "x-purr-account": "alice.1" });
    await harness.advance(0);
    expect(await read).toBeInstanceOf(DiscardedResponseError);
    expect(defaultRevisionOf(A)).toBe("alice.2");
  });

  it("a request that waited for a re-read that failed is sent as the account it was made as", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    handleAuthChanged(JSON.stringify({ host: A }));
    await harness.advance(0);
    const write = post(`/api/hosts/${A}/repos/octo/purr/x`, {});
    write.catch(() => {});
    await harness.advance(0);
    harness.network.pending(/\/api\/hosts\/[^/]+$/)[0]!.resolve({ error: "something broke" }, 500);
    await harness.advance(0);
    const [sent] = harness.network.pending("/repos/");
    expect(sent?.init?.headers).toMatchObject({ "X-Purr-Account": "alice.1" });
    sent!.resolve({ freed: 1 }, 200, { "x-purr-account": "alice.1" });
    expect(await write).toEqual({ freed: 1 });
  });

  it.each([
    ["GET", "/api/storage"],
    ["PUT", "/api/storage/policy"],
    ["POST", "/api/storage/cleanup"],
    ["PUT", "/api/usage"],
    ["POST", "/api/usage/notice"],
  ])(
    "%s %s is the whole install's: it waits for no account, names none and outlives a change",
    async (method, path) => {
      await adoptHosts(hostsAnswer(hostA()));
      handleAuthChanged(JSON.stringify({ host: A }));
      await harness.advance(0);
      const asked = method === "GET" ? api(path) : send(method, path);
      asked.catch(() => {});
      await harness.advance(0);
      const [sent] = harness.network.pending(path);
      expect(new Headers(sent?.init?.headers).has("x-purr-account")).toBe(false);
      await adoptHosts(hostsAnswer(hostA({ alice: "alice.2" })));
      // Stamped, as every answer of a purr with one server is.
      sent!.resolve({ done: path }, 200, { "x-purr-account": "alice.1" });
      expect(await asked).toEqual({ done: path });
    },
  );

  it("Settings keeps showing the storage it read while the account changed", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    handleAuthChanged(JSON.stringify({ host: A }));
    await harness.advance(0);
    const { result } = renderHook(useStorage, { wrapper: harness.wrapper });
    await harness.advance(0);
    await act(() => adoptHosts(hostsAnswer(hostA({ alice: "alice.2" }))));
    harness.network.pending("/api/storage")[0]?.resolve({ repos: [] }, 200);
    await harness.advance(0);
    expect(result.current).toMatchObject({ isError: false, data: { repos: [] } });
  });

  it("what usage would report of an account is kept under that account alone", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    const { result } = renderHook(useUsage, { wrapper: harness.wrapper });
    await harness.advance(0);
    const aliceKey = usageKey();
    harness.network.pending("/api/usage")[0]!.resolve({ payload: "alice" });
    await harness.advance(0);
    expect(result.current.data).toEqual({ payload: "alice" });
    await act(() => adoptHosts(hostsAnswer(hostA({ active: WORK }))));
    expect(usageKey()).not.toEqual(aliceKey);
    await harness.advance(0);
    expect(result.current.data).toBeUndefined();
    harness.network.pending("/api/usage")[0]!.resolve({ payload: "work" });
    await harness.advance(0);
    expect(result.current.data).toEqual({ payload: "work" });
  });

  it("a dropped answer is told as dropped, though its server can't be read again", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    resetUi({ tabs: [onA] });
    await actsAs(onA, ALICE, "alice.1");
    const asked = [api(`/api/hosts/${A}/user/alice`), api(`/api/pr/${onA.locator}/review`)].map(
      (read) => read.catch((error: unknown) => error),
    );
    await harness.advance(0);
    const [user] = harness.network.pending("/user/");
    const [review] = harness.network.pending("/review");
    user!.resolve({}, 200, { "x-purr-account": "alice.2" });
    review!.resolve({}, 200, { "x-purr-account": "alice.2" });
    await harness.advance(0);
    harness.network.pending(`/api/hosts/${A}`)[0]!.resolve({ error: "something broke" }, 500);
    await harness.advance(0);
    for (const error of await Promise.all(asked)) {
      expect(error).toBeInstanceOf(DiscardedResponseError);
    }
  });

  it("a refused PR write says why, though its server can't be read again", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    resetUi({ tabs: [onA] });
    await actsAs(onA, ALICE, "alice.1");
    const write = post(`/api/pr/${onA.locator}/comment`, {}).catch((error: unknown) => error);
    await harness.advance(0);
    harness.network
      .pending("/comment")[0]!
      .resolve({ error: "account changed", code: "account-changed" }, 409, {
        "x-purr-account": "alice.2",
      });
    await harness.advance(0);
    harness.network.pending(`/api/hosts/${A}`)[0]!.resolve({ error: "something broke" }, 500);
    await harness.advance(0);
    expect(await write).toMatchObject({ status: 409, code: "account-changed" });
  });

  it("an answer as an account that has moved is dropped, and only its server is read again", async () => {
    await adoptHosts(hostsAnswer(hostA(), hostB()));
    const read = api(`/api/hosts/${A}/user/alice`).catch((error: unknown) => error);
    await harness.advance(0);
    harness.network.pending("/user/")[0]!.resolve({}, 200, { "x-purr-account": "alice.2" });
    await harness.advance(0);
    expect(harness.network.pending("/api/hosts").map((request) => request.url)).toEqual([
      `/api/hosts/${A}`,
    ]);
    harness.network.pending("/api/hosts")[0]!.resolve(hostsAnswer(hostA({ alice: "alice.2" })));
    expect(await read).toBeInstanceOf(DiscardedResponseError);
    expect(defaultRevisionOf(A)).toBe("alice.2");
    expect(defaultRevisionOf(B)).toBe("bob.1");
  });

  it.each([
    ["sign-in", "none.1", "alice.2"],
    ["sign-out", "alice.1", "none.2"],
  ])(
    "a %s is taken though the servers' answer with it was adopted first",
    async (_name, from, to) => {
      await adoptHosts(hostsAnswer(hostA({ alice: from })));
      const { result } = renderHook(
        () => useAuthMutation(A, () => post<AuthPayload>(authPath(A, "gh"))),
        { wrapper: harness.wrapper },
      );
      const settled = vi.fn();
      const write = result.current.mutateAsync();
      void write.then(settled, settled);
      await harness.advance(0);
      const [request] = harness.network.pending("/auth/gh");
      expect(request!.init?.headers).toMatchObject({ "X-Purr-Account": from });
      // The page hears of it before the write's own answer arrives.
      await act(() => adoptHosts(hostsAnswer(hostA({ alice: to }))));
      const answer = makeAuth({ revision: to });
      request!.resolve(answer, 200, { "x-purr-account": to });
      await harness.advance(0);
      // What is held is read after the write, and the write is done once it says so too.
      expect(settled).not.toHaveBeenCalled();
      harness.network.pending(`/api/hosts/${A}`)[0]!.resolve(hostsAnswer(hostA({ alice: to })));
      await harness.advance(0);
      expect(await write).toEqual(answer);
      expect(defaultRevisionOf(A)).toBe(to);
    },
  );

  it("an auth answer is dropped when the account moved to something else than it says", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    const write = post(`/api/hosts/${A}/auth/gh`).catch((error: unknown) => error);
    await harness.advance(0);
    await adoptHosts(hostsAnswer(hostA({ alice: "alice.3" })));
    harness.network
      .pending("/auth/gh")[0]!
      .resolve(makeAuth({ revision: "alice.2" }), 200, { "x-purr-account": "alice.2" });
    await harness.advance(0);
    expect(await write).toBeInstanceOf(DiscardedResponseError);
    expect(defaultRevisionOf(A)).toBe("alice.3");
  });

  it("a write's account is read after its answer, never by a read already on its way", async () => {
    await adoptHosts(hostsAnswer(hostA()));
    handleAuthChanged(JSON.stringify({ host: A }));
    await harness.advance(0);
    const earlier = hostsAnswer(hostA());
    // The write is sent once the read under way has said which account it goes as.
    const [before] = harness.network.pending(`/api/hosts/${A}`);
    const write = post(`/api/hosts/${A}/auth/sign-out`);
    before!.resolve(earlier);
    await harness.advance(0);
    handleAuthChanged(JSON.stringify({ host: A }));
    await harness.advance(0);
    const [during] = harness.network.pending(/\/api\/hosts\/[^/]+$/);
    harness.network
      .pending("/auth/sign-out")[0]!
      .resolve(makeAuth({ revision: "alice.2" }), 200, { "x-purr-account": "alice.2" });
    await harness.advance(0);
    during!.resolve(hostsAnswer(hostA()));
    await harness.advance(0);
    const [after] = harness.network.pending(/\/api\/hosts\/[^/]+$/);
    after!.resolve(hostsAnswer(hostA({ alice: "alice.2" })));
    await write;
    expect(defaultRevisionOf(A)).toBe("alice.2");
  });
});

describe("a server that is reached again", () => {
  it("reconnecting to one server refetches that server's queries only", async () => {
    await adoptHosts(hostsAnswer(hostA({ connectivity: offline }), hostB("bob.1", offline)));
    await actsAs(onA, ALICE, "alice.1");
    await actsAs(onB, BOB, "bob.1");
    resetUi({ tabs: [onA, onB], pr: onA });
    const keys = {
      a: hostKey(A, "recent-prs"),
      b: hostKey(B, "recent-prs"),
      prA: reviewKey(onA),
      prB: reviewKey(onB),
      deaf: hostKey(A, "gh-accounts"),
    };
    const reads: string[] = [];
    const observers = Object.entries(keys).map(([name, queryKey]) =>
      new QueryObserver(
        harness.client,
        defineQuery({
          class: "resolution",
          account: "viewer",
          queryKey,
          ...(name === "deaf" ? {} : { recoverOnReconnect: true as const }),
          queryFn: () => {
            reads.push(name);
            return name;
          },
        }),
      ).subscribe(() => {}),
    );
    await harness.advance(0);
    reads.length = 0;

    refetchReconnected([A]);
    await harness.advance(0);

    expect(reads.toSorted()).toEqual(["a", "prA"]);
    for (const stop of observers) stop();
  });
});
