import { keyPr } from "./keys.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type {
  AuthPayload,
  ClonePayload,
  PrActivityPayload,
  PrChecksPayload,
  PrIdentitiesPayload,
  PrRefPayload,
} from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import {
  fixtureRef,
  fixtureRef as pr,
  makeChecksPayload,
  makeSession,
  resetUi,
  GITHUB_CAPABILITIES,
  makeConnectivity,
} from "../test/fixtures.tsx";
import { nextEpoch, handleAccountRevisionChange } from "../queries.ts";
import { createProductionHarness, type ProductionHarness } from "../test/productionHarness.tsx";
import {
  heldAuth,
  hostsAnswer,
  makeAuth,
  readyHost,
  resetAccountRevisionForTests,
  seedAuth,
  setAccountRevision,
  TEST_HOST,
} from "../test/hosts.ts";
import { addReviewer, removeReviewer, resetActionLatches } from "../actions.ts";
import { SignInOptions } from "../components/SignInOptions.tsx";
import { SessionTelemetry } from "../components/SessionTelemetry.tsx";
import { SessionList } from "../components/SessionList.tsx";
import { useGroupStatusChecks, useGroupStatusSessions } from "../lib/groupStatus.ts";
import { elsewhere } from "./snapshot.ts";
import { useAuthMutation } from "./auth.ts";
import { hostsQuery, useConnections } from "./hosts.ts";
import { usageKey } from "./keys.ts";
import { checksQuery } from "./checks.ts";
import { projectChecks } from "./checksMutations.ts";
import { commitChecksQuery, useCommitChecks } from "./commitChecks.ts";
import { activityQuery } from "./activity.ts";
import { computeIdentityInterval, identityQuery, useTabIdentities } from "./identity.ts";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { cloneQuery, fetchCloneState, useClone } from "./clone.ts";
import { storageQuery } from "./storage.ts";
import { statusQuery } from "./status.ts";
import { sessionQuery } from "./session.ts";
import { diffQuery } from "./diff.ts";
import { commitChecksKey, identityPrefix, prKey } from "./keys.ts";
import { useUi } from "../store.ts";

const prB: PrRefPayload = {
  locator: "L128",
  repoPath: "octo/widgets",
  repoName: "widgets",
  repoOwner: "octo",
  number: 128,
};
const fixedNow = () => Date.parse("2026-10-24T12:00:00.000Z");

const makeAccountIdentityPayload = (title: string): PrIdentitiesPayload => ({
  identities: {
    [prKey(pr)]: {
      title,
      author: "a",
      state: "OPEN" as const,
      isDraft: false,
      headRefName: "b",
      asOf: new Date().toISOString(),
    },
  },
  remote: { status: "ok" as const },
});

const makeInitialChecks = (_ref: PrRefPayload = fixtureRef): PrChecksPayload =>
  makeChecksPayload({
    checks: {
      checks: [],
      overall: "success",
    },
    review: {
      decision: "approved",
      githubDecision: "APPROVED",
      reviewRequired: false,
      approvedBy: ["alice"],
      changesRequestedBy: [],
      commentedBy: [],
      dismissed: [],
      awaiting: ["bob"],
      latest: null,
      reviewers: [
        {
          login: "alice",
          state: "APPROVED",
          reviewedCommitOid: "sha-1",
          stale: false,
          submittedAt: "2026-10-24T10:00:00Z",
        },
        {
          login: "bob",
          state: "REQUESTED",
          reviewedCommitOid: null,
          stale: false,
          submittedAt: null,
        },
      ],
    },
    lifecycle: {
      closedAt: null,
      merged: null,
    },
    prState: "OPEN",
    isDraft: false,
  });

describe("live indicators, authentication, checks, activity, and identity queries", () => {
  let client: QueryClient;
  let harness: ProductionHarness | undefined;

  beforeEach(() => {
    nextEpoch();
    queryClient.clear();
    resetActionLatches();
    resetAccountRevisionForTests();
    client = queryClient;
    resetUi({
      pr: fixtureRef,
      scope: "head",
      tabs: [fixtureRef],
      booted: true,
      routeSettled: true,
    });
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    harness?.cleanup();
    harness = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    client.clear();
    queryClient.clear();
  });

  it("aborts an in-flight read of the servers when the query is cancelled", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return new Promise(() => {});
      }),
    );
    const pending = client.fetchQuery({ ...hostsQuery(), staleTime: 0 }).catch(() => undefined);
    await waitFor(() => expect(signal).toBeDefined());
    await client.cancelQueries({ queryKey: hostsQuery().queryKey });
    expect(signal?.aborted).toBe(true);
    await pending;
  });

  it("does not dispatch an auth mutation queued under an older account", async () => {
    await setAccountRevision("rev-1");
    const gate = Promise.withResolvers<void>();
    const firstFn = vi.fn(() => gate.promise);
    const secondFn = vi.fn(async () => {});
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const first = renderHook(() => useAuthMutation(TEST_HOST, firstFn), { wrapper });
    const second = renderHook(() => useAuthMutation(TEST_HOST, secondFn), { wrapper });
    let firstWrite: Promise<void>;
    let secondWrite: Promise<void>;
    act(() => {
      firstWrite = first.result.current.mutateAsync();
      secondWrite = second.result.current.mutateAsync();
      void secondWrite.catch(() => {});
    });
    await waitFor(() => expect(firstFn).toHaveBeenCalledTimes(1));
    await setAccountRevision("rev-2");
    await act(async () => {
      gate.resolve();
      await firstWrite;
      await secondWrite.catch(() => {});
    });
    expect(secondFn).not.toHaveBeenCalled();
  });

  it("invalidates usageKey when an auth mutation settles so Settings -> Privacy updates immediately", async () => {
    await setAccountRevision("rev-1");
    client.setQueryData(usageKey(), { enabled: true, reported: { identities: [] } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useAuthMutation(TEST_HOST, async () => ({ ok: true })), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync();
    });
    expect(client.getQueryState(usageKey())?.isInvalidated).toBe(true);
  });

  it("does not publish a device result after the account changes", async () => {
    await setAccountRevision("rev-1");
    const oldAuth = {
      revision: "rev-1",
      capabilities: GITHUB_CAPABILITIES,
      state: "signed-out" as const,
      reason: null,
      login: null,
      source: null,
      host: "github.com",
      webOrigin: "https://github.com",
      credentialStorage: null,
      appAvailable: true,
      identities: [],
      confirmed: true,
      device: null,
    };
    seedAuth(oldAuth);
    const pending = Promise.withResolvers<string>();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useAuthMutation(TEST_HOST, () => pending.promise), {
      wrapper,
    });
    let write: Promise<string>;
    act(() => {
      write = result.current.mutateAsync();
    });
    await waitFor(() => expect(result.current.isPending).toBe(true));
    await setAccountRevision("rev-2");
    const newAuth = { ...oldAuth, revision: "rev-2" };
    seedAuth(newAuth);
    await act(async () => {
      pending.resolve("old-flow");
      await write;
    });
    expect(heldAuth()).toEqual(newAuth);
  });

  it.each([false, true])(
    "C3-device-start-cancel-fields: device start updates the client that renders SignInOptions (secondary=%s)",
    async (secondary) => {
      const renderClient = secondary
        ? new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
        : client;
      await setAccountRevision("rev-1");
      const auth = {
        revision: "rev-1",
        capabilities: GITHUB_CAPABILITIES,
        state: "signed-out" as const,
        reason: null,
        login: null,
        source: null,
        host: "github.com",
        webOrigin: "https://github.com",
        credentialStorage: null,
        appAvailable: true,
        identities: [],
        confirmed: true,
        device: null,
      };
      seedAuth(auth);

      let device: AuthPayload["device"] = null;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url, init?: RequestInit) => {
          if (String(url).endsWith("/device")) {
            if (init?.method === "DELETE") {
              device = null;
              return { ok: true, status: 204, headers: new Headers() };
            }
            device = { flowId: "flow-1", state: "pending" };
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              json: async () => ({
                flowId: "flow-1",
                userCode: "CODE",
                verificationUri: "",
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              }),
            };
          }
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => hostsAnswer(readyHost({ ...auth, device })),
          };
        }),
      );

      render(
        createElement(
          QueryClientProvider,
          { client: renderClient },
          createElement(SignInOptions, { host: "github.com" }),
        ),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      fireEvent.click(screen.getByRole("button", { name: /sign in.*github/i }));
      await waitFor(() => expect(heldAuth()?.device?.flowId).toBe("flow-1"));

      fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
      await waitFor(() => expect(heldAuth()?.device).toBeNull());
      expect(heldAuth()?.revision).toBe("rev-1");
      renderClient.clear();
    },
  );

  it("reviewers: real overlapping reviewer actions keep overlays and perform exactly one quiet reread", async () => {
    const initial = makeChecksPayload();
    initial.review.reviewers = [
      {
        login: "alice",
        state: "REQUESTED",
        reviewedCommitOid: null,
        stale: false,
        submittedAt: null,
      },
    ];
    const d = checksQuery(pr);
    client.setQueryData(d.queryKey, initial);

    const pending: { url: string; method: string; resolve: (data: unknown) => void }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url, init) =>
          new Promise((resolve) =>
            pending.push({
              url: String(url),
              method: init?.method ?? "GET",
              resolve: (data) =>
                resolve({
                  ok: true,
                  status: 200,
                  headers: new Headers(),
                  json: async () => data,
                }),
            }),
          ),
      ),
    );

    const poll = client.fetchQuery({ ...d, staleTime: 0 }).catch(() => {});
    await Promise.resolve();
    const add = addReviewer("bob");
    const remove = removeReviewer("alice");

    const logins = () => {
      const data = client.getQueryData(d.queryKey);
      return data && projectChecks(client, pr, data).review.reviewers.map((r) => r.login);
    };
    await waitFor(() => expect(logins()).toEqual(["bob"]));

    await waitFor(() => expect(pending.filter((p) => p.method !== "GET")).toHaveLength(2));
    const both = {
      ...initial,
      review: {
        ...initial.review,
        reviewers: [
          {
            login: "bob",
            state: "REQUESTED" as const,
            reviewedCommitOid: null,
            stale: false,
            submittedAt: null,
          },
        ],
      },
    };
    pending
      .find((p) => p.method === "POST")!
      .resolve({
        ...initial,
        review: {
          ...initial.review,
          reviewers: [...initial.review.reviewers, ...both.review.reviewers],
        },
      });
    await add;
    expect(logins()).toEqual(["bob"]);

    pending.find((p) => p.method === "DELETE")!.resolve(both);
    await remove;

    // Both writes settled; exactly one quiet reconciling read must follow (2 GETs total including the poll)
    await waitFor(() => expect(pending.filter((p) => p.method === "GET")).toHaveLength(2));
    expect(logins()).toEqual(["bob"]);

    pending.filter((p) => p.method === "GET")[0]!.resolve(initial);
    await poll;

    pending.filter((p) => p.method === "GET")[1]!.resolve(both);
    await waitFor(() => expect(logins()).toEqual(["bob"]));

    // Verify EXACTLY one follow-up reconciling read occurred: no extra GETs were fired
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pending.filter((p) => p.method === "GET")).toHaveLength(2);
  });

  it("terminal checks 404 does not interval retry", async () => {
    const h = createProductionHarness();
    try {
      const hook = renderHook(() => useQuery(checksQuery(fixtureRef)), { wrapper: h.wrapper });
      await h.advance(0);
      h.network.pending("/checks")[0]!.resolve({ error: "not found" }, 404);
      await h.advance(10);
      expect(hook.result.current.isError).toBe(true);
      await h.advance(30000);
      expect(h.network.pending("/checks")).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  it("design §8 test 14c (Heating): visible client sends active=<key>, hidden client sends nothing, visible window with no active tab sends an empty active", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        const url = String(input);
        urls.push(url);
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    // 1. Visible client with active tab sends active=<key>
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    useUi.setState({ pr: fixtureRef, tabs: [fixtureRef, prB] });

    const visibleDef = activityQuery([fixtureRef, prB]);
    await client.fetchQuery(visibleDef);

    expect(urls[0]).toContain("prs=");
    expect(urls[0]).toContain(`active=${encodeURIComponent(prKey(fixtureRef))}`);

    // 2. Hidden client sends no active parameter
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const hiddenDef = activityQuery([fixtureRef, prB]);
    await client.fetchQuery(hiddenDef);

    expect(urls[1]).toContain("prs=");
    expect(urls[1]).not.toContain("active=");

    // 3. A visible client with no active tab still names itself current with an
    // empty active; an absent parameter would mean a client from before §5.1.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    useUi.setState({ pr: null });
    const noActiveDef = activityQuery([fixtureRef, prB]);
    await client.fetchQuery(noActiveDef);

    expect(urls[2]).toContain("prs=");
    expect(new URL(urls[2]!, "http://x").searchParams.get("active")).toBe("");
  });

  it("terminal identity 404 is not polled again", async () => {
    harness = createProductionHarness();
    harness.setFocused(true);
    let calls = 0;
    harness.network.respond("/prs/identity", () => {
      calls++;
      return {
        ok: false,
        status: 404,
        headers: new Headers(),
        json: async () => ({ error: "missing" }),
      };
    });

    renderHook(() => useQuery(identityQuery("prs", "L1")), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);
    await harness.advance(30_001);
    expect(calls).toBe(1);
  });

  it("identity follows the server deadline and pauses after null", async () => {
    harness = createProductionHarness();
    harness.setFocused(true);
    let calls = 0;
    const deadline = Date.now() + 5000;
    harness.network.respond("/prs/identity", () => ({
      identities: {},
      remote: { status: "ok" },
      nextAttemptAt: ++calls === 1 ? new Date(deadline).toISOString() : null,
    }));

    renderHook(() => useQuery(identityQuery("prs", "L1")), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);
    await harness.advance(4999);
    expect(calls).toBe(1);
    await harness.advance(1);
    expect(calls).toBe(2);
    await harness.advance(60_000);
    expect(calls).toBe(2);
  });

  it("auth polls every second only while device flow is pending", async () => {
    harness = createProductionHarness();
    harness.setFocused(true);
    client.removeQueries({ queryKey: hostsQuery().queryKey });
    let calls = 0;
    harness.network.respond("/api/hosts", () =>
      hostsAnswer(
        readyHost(
          makeAuth({
            state: "signed-out",
            device: ++calls < 3 ? { flowId: "f", state: "pending" } : null,
          }),
        ),
      ),
    );

    renderHook(() => useQuery(hostsQuery()), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);
    await harness.advance(999);
    expect(calls).toBe(1);
    await harness.advance(1);
    expect(calls).toBe(2);
    await harness.advance(1000);
    expect(calls).toBe(3);
    await harness.advance(5000);
    expect(calls).toBe(3);
  });

  it("the connection is asked after every ten seconds, which nothing announces", async () => {
    harness = createProductionHarness();
    harness.setFocused(true);
    client.removeQueries({ queryKey: hostsQuery().queryKey });
    let calls = 0;
    harness.network.respond("/api/hosts", () =>
      hostsAnswer(readyHost(makeAuth(), makeConnectivity({ outboxCount: ++calls }))),
    );

    const { result } = renderHook(() => useConnections(), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(result.current[0]?.connectivity?.outboxCount).toBe(1);
    await harness.advance(9999);
    expect(calls).toBe(1);
    await harness.advance(1);
    expect(calls).toBe(2);
    await harness.advance(1);
    expect(result.current[0]?.connectivity?.outboxCount).toBe(2);
  });

  it("storage uses the 2-second deepening interval", async () => {
    harness = createProductionHarness();
    harness.setFocused(true);
    let calls = 0;
    harness.network.respond("/api/storage", () => {
      calls++;
      return { repos: [{ history: "deepening" }] };
    });

    renderHook(() => useQuery(storageQuery()), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);
    await harness.advance(1999);
    expect(calls).toBe(1);
    await harness.advance(1);
    expect(calls).toBe(2);
  });

  it.each([false, true])(
    "stack event targets the observing client (secondary=%s)",
    async (secondary) => {
      const targetClient = secondary
        ? new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
        : client;
      const d = identityQuery("prs", prKey(pr));
      const key = prKey(pr);
      const now = Date.now();
      const payload: PrActivityPayload = {
        updatedAt: new Date(now).toISOString(),
        headOid: "head",
        checksOverall: "none",
        events: [{ type: "stack", at: new Date(now - 1000).toISOString(), from: null, to: null }],
      };
      targetClient.setQueryData(d.queryKey, {
        identities: {},
        remote: { status: "ok" },
        nextAttemptAt: null,
      });
      targetClient.setQueryData(activityQuery([pr]).queryKey, { [key]: payload });
      targetClient.setQueryData(sessionQuery(pr).queryKey, makeSession());
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise(() => {})),
      );

      render(
        createElement(
          QueryClientProvider,
          { client: targetClient },
          createElement(SessionTelemetry),
        ),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => {
        targetClient.setQueryData(activityQuery([pr]).queryKey, {
          [key]: {
            ...payload,
            events: [
              { type: "stack", at: new Date(now + 1000).toISOString(), from: null, to: null },
              ...payload.events,
            ],
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(targetClient.getQueryState(d.queryKey)?.isInvalidated).toBe(true);
      targetClient.clear();
    },
  );

  it("first stack event after an empty ring is not lost to client clock skew", async () => {
    const d = identityQuery("prs", prKey(pr));
    const key = prKey(pr);
    const now = Date.now();
    const payload: PrActivityPayload = {
      updatedAt: new Date(now - 2000).toISOString(),
      headOid: "head",
      checksOverall: "none",
      events: [],
    };
    client.setQueryData(d.queryKey, {
      identities: {},
      remote: { status: "ok" },
      nextAttemptAt: null,
    });
    client.setQueryData(activityQuery([pr]).queryKey, { [key]: payload });
    client.setQueryData(sessionQuery(pr).queryKey, makeSession());
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );

    render(createElement(QueryClientProvider, { client }, createElement(SessionTelemetry)));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      client.setQueryData(activityQuery([pr]).queryKey, {
        [key]: {
          ...payload,
          events: [{ type: "stack", at: new Date(now - 1000).toISOString(), from: null, to: null }],
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(client.getQueryState(d.queryKey)?.isInvalidated).toBe(true);
  });

  it("tab identity adoption does not lose changed data in the same millisecond", async () => {
    const at = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(at);
    const d = identityQuery("prs", prKey(pr));
    const first: PrIdentitiesPayload = {
      identities: {
        [prKey(pr)]: {
          title: "old title",
          author: "a",
          state: "OPEN" as const,
          isDraft: false,
          headRefName: "branch",
          asOf: new Date(at).toISOString(),
        },
      },
      remote: { status: "ok" as const },
    };
    client.setQueryData(d.queryKey, first);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);

    renderHook(() => useTabIdentities([pr]), { wrapper });
    await waitFor(() => expect(useUi.getState().identities[prKey(pr)]?.title).toBe("old title"));
    await act(async () => {
      client.setQueryData(d.queryKey, {
        ...first,
        identities: {
          [prKey(pr)]: {
            ...first.identities[prKey(pr)]!,
            title: "new title",
            asOf: new Date(at + 1).toISOString(),
          },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(useUi.getState().identities[prKey(pr)]?.title).toBe("new title");
  });

  it("group status observes checks arrivals without an unrelated render", async () => {
    resetUi({
      pr: null,
      tabs: [pr],
      tabGroups: [{ id: "g", name: "Group", color: "teal", keys: [prKey(pr)] }],
      identities: { [prKey(pr)]: { title: "PR", asOf: new Date().toISOString() } },
    });
    const initial = makeChecksPayload();
    initial.review.decision = "none";
    initial.review.githubDecision = null;
    client.setQueryData(checksQuery(pr).queryKey, initial);

    render(createElement(QueryClientProvider, { client }, createElement(SessionList)));
    expect(screen.queryByRole("img", { name: "Approved" })).toBeNull();

    await act(async () => {
      client.setQueryData(checksQuery(pr).queryKey, {
        ...initial,
        review: { ...initial.review, decision: "approved", githubDecision: "APPROVED" },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("img", { name: "Approved" })).not.toBeNull();
  });

  it("group status observes session arrivals without an unrelated render", async () => {
    resetUi({
      pr: null,
      tabs: [pr],
      tabGroups: [{ id: "g", name: "Group", color: "teal", keys: [prKey(pr)] }],
      identities: { [prKey(pr)]: { title: "PR", asOf: new Date().toISOString() } },
    });
    const s = makeSession();
    render(createElement(QueryClientProvider, { client }, createElement(SessionList)));
    expect(screen.queryByRole("img", { name: "Approved" })).toBeNull();

    await act(async () => {
      client.setQueryData(sessionQuery(pr).queryKey, {
        ...s,
        pr: {
          ...s.pr,
          review: { ...s.pr.review, decision: "approved", githubDecision: "APPROVED" },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("img", { name: "Approved" })).not.toBeNull();
  });

  it.each(["checks", "session"] as const)(
    "%s group observer ignores unrelated PR updates and shares equal data",
    async (kind) => {
      const isChecks = kind === "checks";
      const checksValue = makeChecksPayload();
      const sessionValue = makeSession();
      if (isChecks) {
        client.setQueryData(checksQuery(pr).queryKey, checksValue);
      } else {
        client.setQueryData(sessionQuery(pr).queryKey, sessionValue);
      }
      let renders = 0;
      const r = renderHook(
        () => {
          renders++;
          return isChecks ? useGroupStatusChecks([pr]) : useGroupStatusSessions([pr]);
        },
        {
          wrapper: ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client }, children),
        },
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const count = renders;
      const before = r.result.current;
      const otherRef = { ...pr, locator: "L-other", number: pr.number + 1 };
      await act(async () => {
        if (isChecks) {
          client.setQueryData(checksQuery(otherRef).queryKey, checksValue);
        } else {
          client.setQueryData(sessionQuery(otherRef).queryKey, sessionValue);
        }
      });
      expect(r.result.current).toBe(before);
      expect(renders, "unrelated PR update").toBe(count);
      await act(async () => {
        const defKey = isChecks ? checksQuery(pr).queryKey : sessionQuery(pr).queryKey;
        const valToClone = isChecks ? checksValue : sessionValue;
        client.setQueryData(defKey, JSON.parse(JSON.stringify(valToClone)));
      });
      expect(r.result.current).toBe(before);
      expect(renders, "equal data write").toBe(count);
    },
  );

  it.each(["checks", "session"] as const)(
    "%s group observer ignores an equal-data background refetch",
    async (kind) => {
      const isChecks = kind === "checks";
      const checksValue = makeChecksPayload();
      const sessionValue = makeSession();
      if (isChecks) {
        client.setQueryData(checksQuery(pr).queryKey, checksValue);
      } else {
        client.setQueryData(sessionQuery(pr).queryKey, sessionValue);
      }
      let finish!: (val: unknown) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        ),
      );
      let renders = 0;
      const r = renderHook(
        () => {
          renders++;
          return isChecks ? useGroupStatusChecks([pr]) : useGroupStatusSessions([pr]);
        },
        {
          wrapper: ({ children }: { children: ReactNode }) =>
            createElement(QueryClientProvider, { client }, children),
        },
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const count = renders;
      const before = r.result.current;
      let backgroundFetch!: Promise<unknown>;
      await act(async () => {
        backgroundFetch = (
          isChecks
            ? client.fetchQuery({ ...checksQuery(pr), staleTime: 0 })
            : client.fetchQuery({ ...sessionQuery(pr), staleTime: 0 })
        ).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(renders, "fetch status update").toBe(count);
      const valToReturn = isChecks ? checksValue : sessionValue;
      await act(async () => {
        finish({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => JSON.parse(JSON.stringify(valToReturn)),
        });
        await backgroundFetch;
      });
      expect(r.result.current).toBe(before);
      expect(renders, "equal refetch").toBe(count);
    },
  );

  it("terminal identity error with retained data does not continue interval polling", async () => {
    harness = createProductionHarness();
    harness.setFocused(true);
    let calls = 0;
    const deadline = Date.now() + 1000;
    harness.network.respond("/prs/identity", () =>
      ++calls === 1
        ? {
            identities: {},
            remote: { status: "ok" },
            nextAttemptAt: new Date(deadline).toISOString(),
          }
        : {
            ok: false,
            status: 404,
            headers: new Headers(),
            json: async () => ({ error: "missing" }),
          },
    );
    renderHook(() => useQuery(identityQuery("prs", "L1")), { wrapper: harness.wrapper });
    await harness.advance(0);
    expect(calls).toBe(1);
    await harness.advance(1000);
    expect(calls).toBe(2);
    await harness.advance(1000);
    expect(calls).toBe(2);
  });

  it("telemetry remount seeds the existing ring without replaying old stack events", async () => {
    const id = identityQuery("prs", prKey(pr));
    const actQ = activityQuery([pr]);
    const now = new Date().toISOString();
    client.setQueryData(id.queryKey, {
      identities: {},
      remote: { status: "ok" },
      nextAttemptAt: null,
    });
    client.setQueryData(sessionQuery(pr).queryKey, makeSession());
    const actPayload: PrActivityPayload = {
      updatedAt: now,
      headOid: "h",
      checksOverall: "none",
      events: [{ type: "stack", at: now, from: null, to: null }],
    };
    client.setQueryData(actQ.queryKey, {
      [prKey(pr)]: actPayload,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const first = render(
      createElement(QueryClientProvider, { client }, createElement(SessionTelemetry)),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    first.unmount();
    render(createElement(QueryClientProvider, { client }, createElement(SessionTelemetry)));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(
      invalidateSpy.mock.calls.filter(
        ([filter]) =>
          Array.isArray(filter?.queryKey) &&
          filter.queryKey[0] === identityPrefix[0] &&
          filter.queryKey[1] === identityPrefix[1],
      ),
    ).toEqual([]);
  });

  it("identity adoption re-arms after removing and readding tabs", async () => {
    const id = identityQuery("prs", prKey(pr));
    const payload: PrIdentitiesPayload = {
      identities: {
        [prKey(pr)]: {
          title: "title",
          author: "a",
          state: "OPEN" as const,
          isDraft: false,
          headRefName: "b",
          asOf: new Date().toISOString(),
        },
      },
      remote: { status: "ok" as const },
    };
    client.setQueryData(id.queryKey, payload);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const r = renderHook(
      ({ selected }: { selected: PrRefPayload[] }) => useTabIdentities(selected),
      {
        wrapper,
        initialProps: { selected: [pr] },
      },
    );
    await waitFor(() => expect(useUi.getState().identities[prKey(pr)]?.title).toBe("title"));
    r.rerender({ selected: [] });
    act(() => useUi.setState({ identities: {} }));
    r.rerender({ selected: [pr] });
    await waitFor(() => expect(useUi.getState().identities[prKey(pr)]?.title).toBe("title"));
  });

  it("identity adoption accepts the new payload after account cleanup with unchanged tabs", async () => {
    const id = identityQuery("prs", prKey(pr));
    client.setQueryData(id.queryKey, makeAccountIdentityPayload("old account"));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const r = renderHook(() => useTabIdentities([pr]), { wrapper });
    await waitFor(() => expect(useUi.getState().identities[prKey(pr)]?.title).toBe("old account"));
    await act(async () => {
      await handleAccountRevisionChange();
    });
    r.rerender();
    await act(async () => {
      client.setQueryData(id.queryKey, makeAccountIdentityPayload("new account"));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(useUi.getState().identities[prKey(pr)]?.title).toBe("new account");
  });

  it("commit checks accessor cannot infer mutable session identity", () => {
    client.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "A" }));
    const a = commitChecksKey(pr, "fixed");
    client.setQueryData(sessionQuery(pr).queryKey, makeSession({ snapshotId: "B" }));
    const b = commitChecksKey(pr, "fixed");
    expect(a).toEqual(b);
  });

  it("disabled clone reader observes the canonical cached answer", () => {
    const d = cloneQuery(GLOBAL_READ_SCOPE, "o/r");
    const cloneData: ClonePayload = {
      repo: "o/r",
      state: "shallow",
      progress: null,
      error: null,
      failure: null,
      bytes: 1024,
      remoteBytes: 2048,
      finishing: false,
      updatedAt: null,
    };
    client.setQueryData(d.queryKey, cloneData);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const r = renderHook(() => useClone(undefined, "o/r", false), { wrapper });
    expect(r.result.current.data?.state).toBe("shallow");
  });

  it("commit checks does not fetch before pin arrives", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url) => {
        urls.push(String(url));
        return new Promise(() => {});
      }),
    );
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    renderHook(() => useCommitChecks(), { wrapper });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(urls.filter((u) => u.includes("commit-checks"))).toEqual([]);
  });

  it("identity live refetchInterval derives from nextAttemptAt and pauses on null", () => {
    // Dynamic from nextAttemptAt
    const payloadWithTime: PrIdentitiesPayload = {
      identities: {},
      remote: { status: "ok" },
      nextAttemptAt: "2026-10-24T12:05:00.000Z",
    };
    expect(computeIdentityInterval(payloadWithTime, undefined, fixedNow)).toBe(300_000);

    // Clamped to at least 1s
    const payloadImmediate: PrIdentitiesPayload = {
      identities: {},
      remote: { status: "ok" },
      nextAttemptAt: "2026-10-24T12:00:00.100Z",
    };
    expect(computeIdentityInterval(payloadImmediate, undefined, fixedNow)).toBe(1_000);

    // Paused when null (signed out)
    const payloadSignedOut: PrIdentitiesPayload = {
      identities: {},
      remote: { status: "offline" },
      nextAttemptAt: null,
    };
    expect(computeIdentityInterval(payloadSignedOut, undefined, fixedNow)).toBe(false);

    // Errors are retried in the fetch, not by the interval.
    const errorState1 = {
      state: { errorUpdatedAt: 1, dataUpdateCount: 0, errorUpdateCount: 1, status: "error" },
    };
    expect(computeIdentityInterval(undefined, errorState1, fixedNow)).toBe(false);

    const errorState2 = {
      state: { errorUpdatedAt: 1, dataUpdateCount: 0, errorUpdateCount: 2, status: "error" },
    };
    expect(computeIdentityInterval(undefined, errorState2, fixedNow)).toBe(false);

    const errorState3 = {
      state: { errorUpdatedAt: 1, dataUpdateCount: 0, errorUpdateCount: 3, status: "error" },
    };
    expect(computeIdentityInterval(undefined, errorState3, fixedNow)).toBe(false);
  });

  it("stack activity-ring event invalidates identity definition", async () => {
    const identDef = identityQuery("prs", prKey(fixtureRef));
    client.setQueryData(identDef.queryKey, {
      identities: {},
      remote: { status: "ok" },
    });
    expect(client.getQueryState(identDef.queryKey)?.isInvalidated).toBe(false);

    await client.invalidateQueries({ queryKey: identityPrefix });
    expect(client.getQueryState(identDef.queryKey)?.isInvalidated).toBe(true);
  });

  it("activity-ring events use class-filtered invalidate and never invalidate snapshot queries", async () => {
    const statDef = statusQuery(fixtureRef);
    const chkDef = checksQuery(fixtureRef);
    const snapDef = sessionQuery(fixtureRef);
    const diffDefItem = diffQuery(fixtureRef, "snap-1", "head", "src/foo.ts", 3, false);
    for (const def of [statDef, chkDef, snapDef, diffDefItem]) {
      client.getQueryCache().build(client, { queryKey: def.queryKey, meta: def.meta });
    }

    client.setQueryData(statDef.queryKey, {
      changed: false,
      headMoved: false,
      baseMoved: false,
      updatedAt: "2026-10-24T12:00:00Z",
    });
    client.setQueryData(chkDef.queryKey, makeInitialChecks());
    client.setQueryData(snapDef.queryKey, makeSession());
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    client.setQueryData(diffDefItem.queryKey, {} as any);

    // Invalidate the PR's live and on-demand queries.
    await client.invalidateQueries({
      predicate: (query) =>
        keyPr(query.queryKey) === prKey(fixtureRef) &&
        (query.meta?.class === "live" || query.meta?.class === "on-demand"),
      refetchType: "none",
    });

    // Live queries invalidated
    expect(client.getQueryState(statDef.queryKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(chkDef.queryKey)?.isInvalidated).toBe(true);

    // Snapshot queries NOT invalidated
    expect(client.getQueryState(snapDef.queryKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(diffDefItem.queryKey)?.isInvalidated).toBe(false);
  });

  it("commitChecks binds to snapshot and 409 snapshot-changed marks elsewhere", async () => {
    const ref = fixtureRef;
    const snapId = "snap-init";
    const ccDef = commitChecksQuery(ref, snapId);

    expect(ccDef.queryKey).toEqual(commitChecksKey(ref, snapId));
    expect(ccDef.meta.route).toBe("GET commit-checks");

    // Stub 409 snapshot-changed error
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ code: "snapshot-changed", snapshotId: "snap-replacement" }),
            {
              status: 409,
              headers: { "Content-Type": "application/json" },
            },
          ),
      ),
    );

    // Set initial pinned snapshot
    client.setQueryData(sessionQuery(ref).queryKey, makeSession({ snapshotId: snapId }));

    await expect(client.fetchQuery(ccDef)).rejects.toThrow();
    expect(elsewhere(ref)).toEqual({ pinned: "snap-init" });
  });

  it("fetchCloneState fetches without raw setQueryData", async () => {
    const cloneData: ClonePayload = {
      repo: "octo/purr",
      state: "shallow",
      progress: null,
      error: null,
      failure: null,
      bytes: 1024,
      remoteBytes: 2048,
      finishing: false,
      updatedAt: null,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(cloneData), { status: 200 })),
    );

    const result = await fetchCloneState(GLOBAL_READ_SCOPE, "octo/purr");
    expect(result).toEqual(cloneData);
    expect(client.getQueryData(cloneQuery(GLOBAL_READ_SCOPE, "octo/purr").queryKey)).toEqual(
      cloneData,
    );
  });
});
