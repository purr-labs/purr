// The tab's identity as a query (PR 4a): PR hooks wait for their PR's acting
// answer, key their queries by the PR's revision, and re-key when it moves.

import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { PrActingPayload } from "@purr/api-types";
import {
  api,
  onAccountRevisionChange,
  resetAccountRevisionForTests,
  setAccountRevision,
} from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { handleAccountRevisionChange } from "../queries.ts";
import { fixtureRef, makeReview, makeSession, makeStatus, resetUi } from "../test/fixtures.tsx";
import { discardOutbox } from "../actions.ts";
import { TabCard } from "../components/TabCard.tsx";
import {
  ACTING_RECOVERY_MS,
  actingKey,
  actingQuery,
  actingSwitchKey,
  ensureActing,
  installPrScope,
  prRevisionOf,
  usePrRevision,
  useKeepOpenTabsActing,
  useSwitchActing,
} from "./acting.ts";
import { getClientEpoch } from "./clientEpoch.ts";
import { highlightBulkQuery } from "./highlight.ts";
import { highlightKey } from "./keys.ts";
import { reviewKey, sessionKey, statusKey } from "./keys.ts";
import { enqueue, type WriteOutcome } from "../lib/reviewQueue.ts";
import { reviewQuery, useReview } from "./review.ts";
import { useConsumerSession, useSession, useSnapshotId } from "./session.ts";
import { useStatus } from "./status.ts";
import { useUi } from "../store.ts";
import { readSession } from "../lib/uiState.ts";
import { PrRevisionProvider } from "../components/PrRevisionProvider.tsx";

const PR = "/api/pr/octo/purr/7";

const acting = (over: Partial<PrActingPayload> = {}): PrActingPayload => ({
  userId: "u-work",
  login: "work",
  revision: "rev-work",
  notice: null,
  choices: [],
  ...over,
});

const json = (body: unknown, revision?: string): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(revision === undefined ? {} : { "x-purr-account": revision }),
    },
  });

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** Records every request path; `route` answers it. */
const server = (route: (path: string) => Response | Promise<Response>) => {
  const paths: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const path = urlOf(input);
      paths.push(path);
      return Promise.resolve(route(path));
    }),
  );
  return {
    count: (tail: string) => paths.filter((p) => p.split("?")[0] === `${PR}/${tail}`).length,
  };
};

/** No PR hooks below: nothing observes the active PR's acting answer. */
const clientWrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(PrRevisionProvider, null, children),
  );

let uninstall: () => void = () => {};
beforeEach(() => {
  uninstall = installPrScope();
  resetUi({ pr: fixtureRef, routeSettled: true });
});
afterEach(() => {
  uninstall();
  resetAccountRevisionForTests();
});

describe("the acting query", () => {
  it("a PR hook waits for the PR's acting answer and runs once", async () => {
    const answer = Promise.withResolvers<Response>();
    const net = server((path) =>
      path === `${PR}/acting` ? answer.promise : json(makeStatus(), "rev-work"),
    );
    const { result } = renderHook(() => useStatus(), { wrapper });
    await vi.waitFor(() => expect(net.count("acting")).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.count("status")).toBe(0);
    answer.resolve(json(acting(), "rev-work"));
    await vi.waitFor(() => expect(result.current.data).toBeDefined());
    expect(net.count("status")).toBe(1);
    expect(net.count("acting")).toBe(1);
    expect(queryClient.getQueryData(statusKey(fixtureRef))).toBeDefined();
    expect(statusKey(fixtureRef).at(-1)).toBe("account:rev-work");
  });

  it("with one identity a PR's session is fetched once", async () => {
    await setAccountRevision("rev-1");
    const todaysKey = ["pr", "octo/purr#7", "session", "account:rev-1"];
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(acting({ userId: "u-1", revision: "rev-1" }), "rev-1")
        : path.startsWith(`${PR}/session`)
          ? json(makeSession(), "rev-1")
          : json({}, "rev-1"),
    );
    const { result } = renderHook(() => [useSession(), useSession()] as const, { wrapper });
    await vi.waitFor(() => expect(result.current[0].data).toBeDefined());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.count("session")).toBe(1);
    expect(net.count("acting")).toBe(1);
    // The same key as before tabs had identities.
    expect(sessionKey(fixtureRef)).toEqual(todaysKey);
    expect(queryClient.getQueryData(todaysKey)).toBeDefined();
  });

  it("an imperative review fetch for a PR with no tab is fetched once under the PR's revision", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-global");
    const net = server((path) =>
      path === `${PR}/acting` ? json(acting(), "rev-work") : json(makeReview(), "rev-work"),
    );
    await ensureActing(fixtureRef);
    await queryClient.fetchQuery({ ...reviewQuery(fixtureRef), staleTime: 0 });
    expect(net.count("acting")).toBe(1);
    expect(net.count("review")).toBe(1);
    expect(reviewKey(fixtureRef).at(-1)).toBe("account:rev-work");
    expect(
      queryClient.getQueryData(["pr", "octo/purr#7", "review", "account:rev-work"]),
    ).toBeDefined();
  });

  it("a PR hook re-renders when its PR's revision changes", async () => {
    let answer = acting();
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(answer, answer.revision)
        : json(makeStatus({ updatedAt: answer.revision }), answer.revision),
    );
    const { result } = renderHook(() => useStatus(), { wrapper });
    await vi.waitFor(() => expect(result.current.data?.updatedAt).toBe("rev-work"));
    answer = acting({ userId: "u-home", login: "home", revision: "rev-home" });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(fixtureRef), refetchType: "all" }),
    );
    await vi.waitFor(() => expect(result.current.data?.updatedAt).toBe("rev-home"));
    expect(net.count("status")).toBe(2);
    expect(statusKey(fixtureRef).at(-1)).toBe("account:rev-home");
  });

  it("a global account change re-reads the acting answers of the PRs the default served", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    const other = { ...fixtureRef, number: 8 };
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = urlOf(input);
        reads.push(path);
        if (path === `${PR}/acting`) return Promise.resolve(json(acting({ revision: "rev-1" })));
        return Promise.resolve(json(acting({ userId: "u-home", revision: "rev-home" })));
      }),
    );
    await ensureActing(fixtureRef);
    await ensureActing(other);
    reads.length = 0;
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange();
    await vi.waitFor(() => expect(reads).toContain(`${PR}/acting`));
    expect(reads).not.toContain("/api/pr/octo/purr/8/acting");
  });

  it("a global account change re-reads a PR whose last re-read failed, even after a second change", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    let refuse = false;
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        reads.push(urlOf(input));
        return Promise.resolve(
          refuse
            ? new Response(JSON.stringify({ error: "no", code: "signed-out" }), {
                status: 401,
                headers: { "content-type": "application/json" },
              })
            : json(acting({ revision: "rev-other" })),
        );
      }),
    );
    await ensureActing(fixtureRef);
    refuse = true;
    await queryClient.refetchQueries({ queryKey: actingKey(fixtureRef) }).catch(() => {});
    expect(queryClient.getQueryState(actingKey(fixtureRef))?.status).toBe("error");
    refuse = false;
    reads.length = 0;
    // Two quick changes: the first handler is overtaken while it waits.
    await setAccountRevision("rev-2");
    const first = handleAccountRevisionChange();
    await setAccountRevision("rev-3");
    await first;
    await vi.waitFor(() => expect(reads).toContain(`${PR}/acting`));
  });

  it("an acting read lost to a transient failure is asked again until it lands", async () => {
    vi.useFakeTimers();
    try {
      let failures = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(() => {
          if (failures < 4) {
            failures++;
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          return Promise.resolve(json(acting(), "rev-work"));
        }),
      );
      const { result } = renderHook(() => usePrRevision(fixtureRef), { wrapper });
      // The quick retries give out: no answer, and no focus event to come.
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(result.current).toBeUndefined();
      expect(queryClient.getQueryState(actingKey(fixtureRef))?.status).toBe("error");
      await act(() => vi.advanceTimersByTimeAsync(ACTING_RECOVERY_MS + 100));
      expect(result.current).toBe("rev-work");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tab whose identity can't be read shows why, and clears once it lands", async () => {
    vi.useFakeTimers();
    try {
      let reachable = false;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          if (!reachable) return Promise.reject(new TypeError("Failed to fetch"));
          const path = urlOf(input);
          return Promise.resolve(
            path === `${PR}/acting`
              ? json(acting(), "rev-work")
              : path.startsWith(`${PR}/session`)
                ? json(makeSession(), "rev-work")
                : json({}, "rev-work"),
          );
        }),
      );
      const { result } = renderHook(() => useSession(), { wrapper });
      // The acting read's quick retries give out.
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(result.current.isError).toBe(true);
      expect(result.current.error?.message).toBe("purr is not responding");
      // Still unreachable: the recovery read and its quick retries come and
      // go, and the reason holds throughout.
      for (let elapsed = 0; elapsed < ACTING_RECOVERY_MS + 4_000; elapsed += 100) {
        await act(() => vi.advanceTimersByTimeAsync(100));
        expect(result.current.isError).toBe(true);
        expect(result.current.error?.message).toBe("purr is not responding");
      }
      reachable = true;
      await act(() => vi.advanceTimersByTimeAsync(ACTING_RECOVERY_MS + 100));
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect(result.current.isError).toBe(false);
      expect(result.current.error).toBeNull();
      expect(result.current.data).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tab card reads its tab's identity from the cache and never asks for it", async () => {
    const net = server(() => json({}));
    render(createElement(TabCard, { tab: fixtureRef, viewerLogin: null, active: false }), {
      wrapper: clientWrapper,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.count("acting")).toBe(0);
  });

  it("an outbox action on a PR with no tab waits for its acting answer and keeps the write", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-global");
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(acting(), "rev-work")
        : json(makeReview({ stamp: { epoch: 1, revision: 1 } }), "rev-work"),
    );
    await expect(discardOutbox(["entry-1"], fixtureRef)).resolves.not.toBeNull();
    expect(net.count("acting")).toBe(1);
    expect(net.count("outbox/discard")).toBe(1);
  });

  it("a default-served PR's mismatch re-reads its identity once, though the account handler follows", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    const off = onAccountRevisionChange(() => handleAccountRevisionChange());
    try {
      let reread: PromiseWithResolvers<Response> | null = null;
      const reads: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          const path = urlOf(input);
          reads.push(path);
          if (path === "/api/auth") return Promise.resolve(json({ revision: "rev-2" }, "rev-2"));
          if (path === `${PR}/acting`)
            return reread ? reread.promise : Promise.resolve(json(acting({ revision: "rev-1" })));
          return Promise.resolve(json({}, "rev-2"));
        }),
      );
      await ensureActing(fixtureRef);
      reread = Promise.withResolvers<Response>();
      await expect(api(`${PR}/session`)).rejects.toThrow();
      await vi.waitFor(() => expect(reads).toContain("/api/auth"));
      reread.resolve(json(acting({ revision: "rev-2" }), "rev-2"));
      await vi.waitFor(() =>
        expect(
          queryClient.getQueryData<{ revision: string }>(actingKey(fixtureRef))?.revision,
        ).toBe("rev-2"),
      );
      expect(reads.filter((path) => path === `${PR}/acting`)).toHaveLength(2);
    } finally {
      off();
    }
  });

  it("an unreadable acting answer stands until re-read: PR requests go without it", async () => {
    let actingStatus = 401;
    const net = server((path) =>
      path === `${PR}/acting`
        ? new Response(JSON.stringify({ error: "signed out", code: "signed-out" }), {
            status: actingStatus,
            headers: { "content-type": "application/json" },
          })
        : json({}),
    );
    await expect(ensureActing(fixtureRef)).resolves.toBeNull();
    await expect(ensureActing(fixtureRef)).resolves.toBeNull();
    expect(net.count("acting")).toBe(1);
    actingStatus = 200;
    void queryClient.invalidateQueries({ queryKey: actingKey(fixtureRef), refetchType: "all" });
    await vi.waitFor(() => expect(net.count("acting")).toBe(2));
  });
});

const OTHER = "/api/pr/octo/purr/8";
const otherRef = { ...fixtureRef, number: 8 };

const fakeIntent = {
  scope: "head",
  revs: { base: "base-sha", head: "head-sha" },
  headRevs: { base: "base-sha", head: "head-sha" },
  change: { kind: "check" as const, verdicts: new Map([["a.ts", true]]) },
  seq: 1,
};

/** A queued intent whose request never answers; reports whether it was settled (dropped). */
const queueIntent = (ref: typeof fixtureRef) => {
  let outcome: WriteOutcome<unknown> | null = null;
  void enqueue(ref, {
    intent: fakeIntent,
    send: () => new Promise<never>(() => {}),
    landed: () => {},
  }).then((settled) => {
    outcome = settled;
  });
  return { outcome: () => outcome };
};

/** A pending mutation of the PR, as a review write leaves it while it posts. */
const pendingMutation = (ref: typeof fixtureRef) => {
  const key = [...reviewKey(ref), "write"];
  const mutation = queryClient.getMutationCache().build(queryClient, {
    mutationKey: key,
    mutationFn: () => new Promise<never>(() => {}),
  });
  void mutation.execute(undefined).catch(() => {});
  return () =>
    queryClient
      .getMutationCache()
      .find({ predicate: (m) => m.mutationId === mutation.mutationId }) !== undefined;
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Records every request's path and `X-Purr-Identity`; `route` answers it. */
const identityServer = (route: (path: string) => Response) => {
  const sent: { path: string; identity: string | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = urlOf(input);
      sent.push({ path, identity: new Headers(init?.headers).get("x-purr-identity") });
      return Promise.resolve(route(path));
    }),
  );
  return sent;
};

/** The client's default gcTime: what an unobserved answer lives for. */
const gcTime = (): number => {
  const value = queryClient.getDefaultOptions().queries?.gcTime;
  if (typeof value !== "number") throw new Error("the client names no default gcTime");
  return value;
};

describe("the acting answer's lifetime", () => {
  it("follows the client's default gcTime, so the perf build's short one applies", () => {
    expect(actingQuery(fixtureRef).gcTime).toBeUndefined();
  });

  it("an answer read for a PR with no tab goes after gcTime", async () => {
    vi.useFakeTimers();
    try {
      server(() => json(acting(), "rev-work"));
      await act(async () => {
        await ensureActing(fixtureRef);
      });
      expect(queryClient.getQueryData(actingKey(fixtureRef))).toBeDefined();
      await act(() => vi.advanceTimersByTimeAsync(gcTime() + 1));
      expect(queryClient.getQueryData(actingKey(fixtureRef))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an open tab's answer outlives gcTime, and goes once its tab is no longer open", async () => {
    vi.useFakeTimers();
    try {
      const net = server(() => json(acting(), "rev-work"));
      const { rerender } = renderHook(
        ({ tabs }: { tabs: readonly (typeof fixtureRef)[] }) => useKeepOpenTabsActing(tabs),
        { wrapper: clientWrapper, initialProps: { tabs: [fixtureRef] } },
      );
      // The keeper itself asks for nothing.
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(net.count("acting")).toBe(0);
      await act(async () => {
        await ensureActing(fixtureRef);
      });
      // A background tab: nothing else observes its answer.
      await act(() => vi.advanceTimersByTimeAsync(gcTime() * 2));
      expect(prRevisionOf(fixtureRef)).toBe("rev-work");
      expect(net.count("acting")).toBe(1);
      rerender({ tabs: [] });
      await act(() => vi.advanceTimersByTimeAsync(gcTime() + 1));
      expect(queryClient.getQueryData(actingKey(fixtureRef))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the active PR's revision", () => {
  it("the active PR's hooks read their revision through one acting observer, the provider's", async () => {
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(acting(), "rev-work")
        : path.startsWith(`${PR}/session`)
          ? json(makeSession(), "rev-work")
          : path.startsWith(`${PR}/review`)
            ? json(makeReview(), "rev-work")
            : json(makeStatus(), "rev-work"),
    );
    const { result } = renderHook(
      () =>
        [
          useSession(),
          useSession(),
          useStatus(),
          useReview(),
          useSnapshotId(fixtureRef),
          useConsumerSession(),
        ] as const,
      { wrapper },
    );
    await vi.waitFor(() => expect(result.current[0].data).toBeDefined());
    await vi.waitFor(() => expect(result.current[2].data).toBeDefined());
    expect(net.count("acting")).toBe(1);
    expect(sessionKey(fixtureRef).at(-1)).toBe("account:rev-work");
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: actingKey(fixtureRef), exact: true })
        ?.getObserversCount(),
    ).toBe(1);
  });

  it("an active PR's hook outside its provider throws while PR scoping is installed", () => {
    server(() => json(acting(), "rev-work"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => renderHook(() => useStatus(), { wrapper: clientWrapper })).toThrow(
        /octo\/purr#7: a PR hook rendered outside a PrRevisionProvider/,
      );
    } finally {
      quiet.mockRestore();
    }
  });
});

describe("a tab's remembered identity", () => {
  it("adoptActing records the tab's identity", async () => {
    let answer = acting();
    server((path) => (path === `${PR}/acting` ? json(answer, answer.revision) : json({})));
    await ensureActing(fixtureRef);
    expect(useUi.getState().tabActing).toEqual({ "octo/purr#7": "u-work" });
    expect(readSession().tabActing).toEqual({ "octo/purr#7": "u-work" });

    // The same identity again changes nothing (no render, no write).
    const before = useUi.getState();
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(fixtureRef), refetchType: "all" }),
    );
    expect(useUi.getState()).toBe(before);

    // Re-routed to another identity: the tab remembers that one.
    answer = acting({ userId: "u-home", login: "home", revision: "rev-home" });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(fixtureRef), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({ "octo/purr#7": "u-home" });

    // An answer naming no identity (the default user not known yet) forgets it.
    answer = acting({ userId: null, login: null, revision: "rev-none" });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(fixtureRef), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({});
    expect(readSession().tabActing).toEqual({});
  });

  it("the switch's answer is recorded too", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(
          urlOf(input) === `${PR}/acting` && init?.method === "PUT"
            ? json(acting({ userId: "u-home", login: "home", revision: "rev-home" }), "rev-home")
            : json(acting(), "rev-work"),
        ),
      ),
    );
    await ensureActing(fixtureRef);
    const { result } = renderHook(() => useSwitchActing(fixtureRef), { wrapper });
    await act(() => result.current.mutateAsync("u-home"));
    expect(useUi.getState().tabActing).toEqual({ "octo/purr#7": "u-home" });
  });

  it("a restored tab names its remembered identity on its first acting request", async () => {
    resetUi({ pr: fixtureRef, routeSettled: true, tabActing: { "octo/purr#7": "u-home" } });
    const sent = identityServer((path) =>
      path === `${PR}/acting`
        ? json(acting({ userId: "u-home", login: "home", revision: "rev-home" }), "rev-home")
        : json(makeStatus(), "rev-home"),
    );
    await ensureActing(fixtureRef);
    await api(`${PR}/status`);
    expect(sent).toEqual([
      { path: `${PR}/acting`, identity: "u-home" },
      { path: `${PR}/status`, identity: "u-home" },
    ]);
  });

  it("once answered, the tab names the answer's identity, not the remembered one", async () => {
    resetUi({ pr: fixtureRef, routeSettled: true, tabActing: { "octo/purr#7": "u-gone" } });
    // The remembered identity was removed: the server re-routed the tab.
    const sent = identityServer((path) =>
      path === `${PR}/acting` ? json(acting(), "rev-work") : json(makeStatus(), "rev-work"),
    );
    await ensureActing(fixtureRef);
    await api(`${PR}/status`);
    expect(sent.map((s) => s.identity)).toEqual(["u-gone", "u-work"]);
    expect(useUi.getState().tabActing).toEqual({ "octo/purr#7": "u-work" });
  });

  it("an answer naming no identity outranks a remembered one on a re-read", async () => {
    resetUi({ pr: fixtureRef, routeSettled: true, tabActing: { "octo/purr#7": "u-home" } });
    queryClient.setQueryData(actingKey(fixtureRef), {
      ...acting({ userId: null, login: null }),
      previousRevision: null,
    });
    const sent = identityServer(() => json(acting({ userId: null, login: null }), "rev-work"));
    await queryClient.fetchQuery({ ...actingQuery(fixtureRef), staleTime: 0 });
    expect(sent).toEqual([{ path: `${PR}/acting`, identity: null }]);
  });

  it("a tab with no remembered identity names none on its first acting request", async () => {
    const sent = identityServer((path) =>
      path === `${PR}/acting` ? json(acting(), "rev-work") : json({}, "rev-work"),
    );
    await ensureActing(fixtureRef);
    expect(sent).toEqual([{ path: `${PR}/acting`, identity: null }]);
  });

  it("a PR request whose acting answer could not be read names no identity, remembered or not", async () => {
    resetUi({ pr: fixtureRef, routeSettled: true, tabActing: { "octo/purr#7": "u-home" } });
    const sent = identityServer((path) =>
      path === `${PR}/acting`
        ? new Response(JSON.stringify({ error: "signed out", code: "signed-out" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          })
        : json({}),
    );
    await expect(ensureActing(fixtureRef)).resolves.toBeNull();
    await api(`${PR}/status`).catch(() => {});
    expect(sent).toEqual([
      { path: `${PR}/acting`, identity: "u-home" },
      { path: `${PR}/status`, identity: null },
    ]);
  });
});

describe("a PR's own account reset", () => {
  it("switching sets the PR's new revision and identity", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = urlOf(input);
        if (path === `${PR}/acting` && init?.method === "PUT") {
          bodies.push(typeof init.body === "string" ? JSON.parse(init.body) : null);
          return Promise.resolve(
            json(acting({ userId: "u-home", login: "home", revision: "rev-home" }), "rev-home"),
          );
        }
        return Promise.resolve(json(acting(), "rev-work"));
      }),
    );
    await ensureActing(fixtureRef);
    const { result } = renderHook(() => useSwitchActing(fixtureRef), { wrapper });
    await act(() => result.current.mutateAsync("u-home"));
    expect(bodies).toEqual([{ userId: "u-home" }]);
    const answer = queryClient.getQueryData<PrActingPayload & { previousRevision: string | null }>(
      actingKey(fixtureRef),
    );
    expect(answer).toMatchObject({
      userId: "u-home",
      login: "home",
      revision: "rev-home",
      previousRevision: "rev-work",
    });
    expect(statusKey(fixtureRef).at(-1)).toBe("account:rev-home");
  });

  it("a revision change removes the PR's viewer queries of the old revision", async () => {
    let answer = acting();
    server((path) => (path === `${PR}/acting` ? json(answer, answer.revision) : json({})));
    await ensureActing(fixtureRef);
    const oldReview = reviewKey(fixtureRef);
    const oldStatus = statusKey(fixtureRef);
    queryClient.setQueryData(oldReview, makeReview());
    queryClient.setQueryData(oldStatus, makeStatus());
    answer = acting({ userId: "u-home", login: "home", revision: "rev-home" });
    await queryClient.refetchQueries({ queryKey: actingKey(fixtureRef) });
    await vi.waitFor(() => expect(queryClient.getQueryState(oldReview)).toBeUndefined());
    // Shared GitHub data stays: the switched tab shows it until its own answers land.
    expect(queryClient.getQueryData(oldStatus)).toBeDefined();
  });

  it("a revision change leaves other PRs' queries, mutations and intents alone", async () => {
    let answer = acting();
    server((path) =>
      path === `${PR}/acting`
        ? json(answer, answer.revision)
        : path === `${OTHER}/acting`
          ? json(acting({ userId: "u-x", revision: "rev-x" }), "rev-x")
          : json({}),
    );
    await ensureActing(fixtureRef);
    await ensureActing(otherRef);
    const otherReview = reviewKey(otherRef);
    queryClient.setQueryData(otherReview, makeReview());
    const otherMutation = pendingMutation(otherRef);
    const ownMutation = pendingMutation(fixtureRef);
    const otherIntent = queueIntent(otherRef);
    const ownIntent = queueIntent(fixtureRef);
    const otherEpoch = getClientEpoch("octo/purr#8");
    const ownEpoch = getClientEpoch("octo/purr#7");
    answer = acting({ userId: "u-home", login: "home", revision: "rev-home" });
    await queryClient.refetchQueries({ queryKey: actingKey(fixtureRef) });
    await flush();
    expect(ownMutation()).toBe(false);
    expect(ownIntent.outcome()).toMatchObject({ kind: "refused", code: "account-changed" });
    expect(getClientEpoch("octo/purr#7")).toBe(ownEpoch + 1);
    expect(otherMutation()).toBe(true);
    expect(otherIntent.outcome()).toBeNull();
    expect(queryClient.getQueryData(otherReview)).toBeDefined();
    expect(getClientEpoch("octo/purr#8")).toBe(otherEpoch);
  });

  it("a global reset moves the epoch of a default-served PR and not of a PR served by another identity", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    server((path) =>
      path === `${PR}/acting`
        ? json(acting({ revision: "rev-1" }), "rev-1")
        : path === `${OTHER}/acting`
          ? json(acting({ userId: "u-x", revision: "rev-x" }), "rev-x")
          : json({}),
    );
    await ensureActing(fixtureRef);
    await ensureActing(otherRef);
    const served = getClientEpoch("octo/purr#7");
    const elsewhere = getClientEpoch("octo/purr#8");
    const global = getClientEpoch();
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange();
    expect(getClientEpoch()).toBe(global + 1);
    expect(getClientEpoch("octo/purr#7")).toBeGreaterThan(served);
    expect(getClientEpoch("octo/purr#8")).toBe(elsewhere);
  });

  it("a revision change does not cancel the acting query or the switch that caused it", async () => {
    const put = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        urlOf(input) === `${PR}/acting` && init?.method === "PUT"
          ? put.promise
          : Promise.resolve(json(acting(), "rev-work")),
      ),
    );
    await ensureActing(fixtureRef);
    const { result } = renderHook(() => useSwitchActing(fixtureRef), { wrapper });
    let switched: PrActingPayload | undefined;
    const done = act(async () => {
      switched = await result.current.mutateAsync("u-home");
    });
    await vi.waitFor(() =>
      expect(
        queryClient.getMutationCache().find({ mutationKey: actingSwitchKey(fixtureRef) }),
      ).toBeDefined(),
    );
    put.resolve(
      json(acting({ userId: "u-home", login: "home", revision: "rev-home" }), "rev-home"),
    );
    await done;
    await flush();
    expect(switched?.revision).toBe("rev-home");
    const mutation = queryClient
      .getMutationCache()
      .find({ mutationKey: actingSwitchKey(fixtureRef) });
    expect(mutation?.state.status).toBe("success");
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(fixtureRef))?.revision).toBe(
      "rev-home",
    );
  });
});

describe("PR-scoped answers across a global change", () => {
  it("a highlight batch of a PR served by another identity lands across a global change", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    const batch = Promise.withResolvers<Response>();
    server((path) =>
      path === `${OTHER}/acting`
        ? json(acting({ userId: "u-x", revision: "rev-x" }), "rev-x")
        : path === `${OTHER}/highlight/bulk`
          ? batch.promise
          : json({}),
    );
    await ensureActing(otherRef);
    const side = { blob: "b1", rev: "head", path: "a.ts" };
    const read = queryClient.fetchQuery(highlightBulkQuery(otherRef, [side]));
    await flush();
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange();
    batch.resolve(json({ sides: [{ blob: "b1", language: "ts", lines: ["x"] }] }, "rev-x"));
    await expect(read).resolves.toEqual(["head:a.ts"]);
    expect(queryClient.getQueryData(highlightKey(otherRef, "b1", "head", "a.ts"))).toMatchObject({
      language: "ts",
    });
  });
});
