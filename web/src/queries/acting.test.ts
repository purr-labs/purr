// The tab's identity as a query (PR 4a): PR hooks wait for their PR's acting
// answer, key their queries by the PR's revision, and re-key when it moves.

import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { prApiPath, type PrActingPayload, type PrRefPayload } from "@purr/api-types";
import { api, apiBytes, post } from "../api.ts";
import { onAccountRevisionChange } from "../lib/hostRevisions.ts";
import {
  hostsAnswerAs,
  isHostsUrl,
  resetAccountRevisionForTests,
  setAccountRevision,
  TEST_HOST,
} from "../test/hosts.ts";
import { queryClient } from "../queryClient.ts";
import { handleAccountRevisionChange } from "../queries.ts";
import { makeReview, makeSession, makeStatus, resetUi } from "../test/fixtures.tsx";
import { discardOutbox, openPr, openPrBackground } from "../actions.ts";
import { TabCard } from "../components/TabCard.tsx";
import {
  ACTING_RECOVERY_MS,
  actingKey,
  actingQuery,
  actingSwitchKey,
  ensureActing,
  installPrScope,
  prRevisionOf,
  rereadActing,
  rereadUnansweredGuesses,
  staleActing,
  useActivePrRevision,
  usePrRevision,
  usePrRevisions,
  useForgetRemembered,
  useOpenTabRevisionsValue,
  useSwitchActing,
} from "./acting.ts";
import { handleEventsOpen } from "../lib/events.ts";
import { getClientEpoch, getHostEpoch } from "./clientEpoch.ts";
import { highlightBulkQuery } from "./highlight.ts";
import { highlightKey, prKey, resolvePrKey } from "./keys.ts";
import { reviewKey, sessionKey, statusKey } from "./keys.ts";
import { enqueue, type WriteOutcome } from "../lib/reviewQueue.ts";
import { reviewQuery, useReview } from "./review.ts";
import { useConsumerSession, useSession, useSnapshotId } from "./session.ts";
import { useStatus } from "./status.ts";
import { closeTab, useUi } from "../store.ts";
import { readSession } from "../lib/uiState.ts";
import { OpenTabRevisionsProvider, PrRevisionProvider } from "../components/PrRevisionProvider.tsx";

// A PR route is scoped only when its segment names a provider (holds a `:`), so these
// locators carry one; the client never reads what they name.
const testPr = {
  locator: "test:L7",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
  needsAccount: true,
};
const PR = prApiPath(testPr);

/** The server has read `ref`'s locator, as it does for a change no tab holds. */
const resolvedRef = (ref: PrRefPayload): void => {
  queryClient.setQueryData(resolvePrKey("locator", ref.locator), { ref });
};

const acting = (over: Partial<PrActingPayload> = {}): PrActingPayload => ({
  identityKey: "u-work",
  login: "work",
  revision: "rev-work",
  notice: null,
  choices: [],
  scopes: {
    repo: { key: "octo/purr", label: "octo/purr" },
    owner: { key: "octo", label: "octo" },
  },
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

/** The open tabs' revisions only: nothing observes the active PR's acting answer. */
const openTabsWrapper = ({ children }: { children: ReactNode }) =>
  createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(OpenTabRevisionsProvider, null, children),
  );

/** Both root providers, as the app mounts them: the active PR's observer and every tab's keep-alive. */
const appWrapper = ({ children }: { children: ReactNode }) =>
  createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(
      OpenTabRevisionsProvider,
      null,
      createElement(PrRevisionProvider, null, children),
    ),
  );

let uninstall: () => void = () => {};
beforeEach(() => {
  uninstall = installPrScope();
  resetUi({ pr: testPr, tabs: [testPr], routeSettled: true });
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
    // The session the status poll follows, as each answer's account reads it.
    queryClient.setQueryData(["pr", "test:L7", "session", "account:rev-work"], makeSession());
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
    expect(queryClient.getQueryData(statusKey(testPr))).toBeDefined();
    expect(statusKey(testPr).at(-1)).toBe("account:rev-work");
  });

  it("with one identity a PR's session is fetched once", async () => {
    await setAccountRevision("rev-1");
    const todaysKey = ["pr", "test:L7", "session", "account:rev-1"];
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(acting({ identityKey: "u-1", revision: "rev-1" }), "rev-1")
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
    expect(sessionKey(testPr)).toEqual(todaysKey);
    expect(queryClient.getQueryData(todaysKey)).toBeDefined();
  });

  it("an imperative review fetch for a PR with no tab is fetched once under the PR's revision", async () => {
    resetUi({ pr: null, tabs: [] });
    resolvedRef(testPr);
    await setAccountRevision("rev-global");
    const net = server((path) =>
      path === `${PR}/acting` ? json(acting(), "rev-work") : json(makeReview(), "rev-work"),
    );
    await ensureActing(testPr);
    await queryClient.fetchQuery({ ...reviewQuery(testPr), staleTime: 0 });
    expect(net.count("acting")).toBe(1);
    expect(net.count("review")).toBe(1);
    expect(reviewKey(testPr).at(-1)).toBe("account:rev-work");
    expect(queryClient.getQueryData(["pr", "test:L7", "review", "account:rev-work"])).toBeDefined();
  });

  it("a PR hook re-renders when its PR's revision changes", async () => {
    let answer = acting();
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(answer, answer.revision)
        : json(makeStatus({ updatedAt: answer.revision }), answer.revision),
    );
    for (const revision of ["rev-work", "rev-home"]) {
      queryClient.setQueryData(["pr", "test:L7", "session", `account:${revision}`], makeSession());
    }
    const { result } = renderHook(() => useStatus(), { wrapper });
    await vi.waitFor(() => expect(result.current.data?.updatedAt).toBe("rev-work"));
    answer = acting({ identityKey: "u-home", login: "home", revision: "rev-home" });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    await vi.waitFor(() => expect(result.current.data?.updatedAt).toBe("rev-home"));
    expect(net.count("status")).toBe(2);
    expect(statusKey(testPr).at(-1)).toBe("account:rev-home");
  });

  it("a global account change re-reads the acting answers of the PRs the default served", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    const other = { ...testPr, locator: "test:L8", number: 8 };
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = urlOf(input);
        reads.push(path);
        if (path === `${PR}/acting`) return Promise.resolve(json(acting({ revision: "rev-1" })));
        return Promise.resolve(json(acting({ identityKey: "u-home", revision: "rev-home" })));
      }),
    );
    await ensureActing(testPr);
    await ensureActing(other);
    reads.length = 0;
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange(TEST_HOST);
    await vi.waitFor(() => expect(reads).toContain(`${PR}/acting`));
    expect(reads).not.toContain(`${prApiPath(other)}/acting`);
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
    await ensureActing(testPr);
    refuse = true;
    await queryClient.refetchQueries({ queryKey: actingKey(testPr) }).catch(() => {});
    expect(queryClient.getQueryState(actingKey(testPr))?.status).toBe("error");
    refuse = false;
    reads.length = 0;
    // Two quick changes: the first handler is overtaken while it waits.
    await setAccountRevision("rev-2");
    const first = handleAccountRevisionChange(TEST_HOST);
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
      const { result } = renderHook(() => usePrRevision(testPr), { wrapper });
      // The quick retries give out: no answer, and no focus event to come.
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(result.current).toBeUndefined();
      expect(queryClient.getQueryState(actingKey(testPr))?.status).toBe("error");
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
    render(createElement(TabCard, { tab: testPr, viewerLogin: null, you: [], active: false }), {
      wrapper: openTabsWrapper,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.count("acting")).toBe(0);
  });

  it("an outbox action on a PR with no tab waits for its acting answer and keeps the write", async () => {
    resetUi({ pr: null, tabs: [] });
    resolvedRef(testPr);
    await setAccountRevision("rev-global");
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(acting(), "rev-work")
        : json(makeReview({ stamp: { epoch: 1, revision: 1 } }), "rev-work"),
    );
    await expect(discardOutbox(["entry-1"], testPr)).resolves.not.toBeNull();
    expect(net.count("acting")).toBe(1);
    expect(net.count("outbox/discard")).toBe(1);
  });

  it("a default-served PR's mismatch re-reads its identity once, though the account handler follows", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    const off = onAccountRevisionChange(() => handleAccountRevisionChange(TEST_HOST));
    try {
      let reread: PromiseWithResolvers<Response> | null = null;
      const reads: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          const path = urlOf(input);
          reads.push(path);
          if (isHostsUrl(path)) return Promise.resolve(json(hostsAnswerAs("rev-2")));
          if (path === "/api/prs/resolve")
            return Promise.resolve(json({ ref: { ...testPr, needsAccount: true } }));
          if (path === `${PR}/acting`)
            return reread ? reread.promise : Promise.resolve(json(acting({ revision: "rev-1" })));
          return Promise.resolve(json({}, "rev-2"));
        }),
      );
      await ensureActing(testPr);
      reread = Promise.withResolvers<Response>();
      await expect(api(`${PR}/session`)).rejects.toThrow();
      await vi.waitFor(() => expect(reads).toContain("/api/hosts/github.com"));
      reread.resolve(json(acting({ revision: "rev-2" }), "rev-2"));
      await vi.waitFor(() =>
        expect(queryClient.getQueryData<{ revision: string }>(actingKey(testPr))?.revision).toBe(
          "rev-2",
        ),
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
    await expect(ensureActing(testPr)).resolves.toBeNull();
    await expect(ensureActing(testPr)).resolves.toBeNull();
    expect(net.count("acting")).toBe(1);
    actingStatus = 200;
    void queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" });
    await vi.waitFor(() => expect(net.count("acting")).toBe(2));
  });
});

const otherRef = { ...testPr, locator: "test:L8", number: 8 };
const OTHER = prApiPath(otherRef);

const fakeIntent = {
  scope: "head",
  revs: { base: "base-sha", head: "head-sha" },
  headRevs: { base: "base-sha", head: "head-sha" },
  change: { kind: "check" as const, verdicts: new Map([["a.ts", true]]) },
  seq: 1,
};

/** A queued intent whose request never answers; reports whether it was settled (dropped). */
const queueIntent = (ref: typeof testPr) => {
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
const pendingMutation = (ref: typeof testPr) => {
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
    expect(actingQuery(testPr).gcTime).toBeUndefined();
  });

  it("an answer read for a PR with no tab goes after gcTime", async () => {
    vi.useFakeTimers();
    try {
      server(() => json(acting(), "rev-work"));
      await act(async () => {
        await ensureActing(testPr);
      });
      expect(queryClient.getQueryData(actingKey(testPr))).toBeDefined();
      await act(() => vi.advanceTimersByTimeAsync(gcTime() + 1));
      expect(queryClient.getQueryData(actingKey(testPr))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an open tab's answer outlives gcTime, and goes once its tab is no longer open", async () => {
    vi.useFakeTimers();
    try {
      const net = server(() => json(acting(), "rev-work"));
      const { rerender } = renderHook(
        ({ tabs }: { tabs: readonly (typeof testPr)[] }) => useOpenTabRevisionsValue(tabs),
        { wrapper: clientWrapper, initialProps: { tabs: [testPr] } },
      );
      // The keeper itself asks for nothing.
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(net.count("acting")).toBe(0);
      await act(async () => {
        await ensureActing(testPr);
      });
      // A background tab: nothing else observes its answer.
      await act(() => vi.advanceTimersByTimeAsync(gcTime() * 2));
      expect(prRevisionOf(testPr)).toBe("rev-work");
      expect(net.count("acting")).toBe(1);
      rerender({ tabs: [] });
      await act(() => vi.advanceTimersByTimeAsync(gcTime() + 1));
      expect(queryClient.getQueryData(actingKey(testPr))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the open tabs' revisions", () => {
  it("observe every open tab's acting answer once, fetching nothing, however many hooks read them", async () => {
    resetUi({ pr: null, tabs: [testPr, otherRef] });
    const net = server(() => json(acting(), "rev-work"));
    const { result } = renderHook(
      () =>
        [
          usePrRevisions([testPr, otherRef]),
          usePrRevisions([testPr]),
          usePrRevisions([otherRef, testPr]),
        ] as const,
      { wrapper: openTabsWrapper },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.count("acting")).toBe(0);
    expect(result.current).toEqual([",", "", ","]);
    for (const tab of [testPr, otherRef]) {
      const query = queryClient.getQueryCache().find({ queryKey: actingKey(tab), exact: true });
      expect(query?.getObserversCount()).toBe(1);
    }
  });

  it("re-render their readers when a tab's answer lands or moves", async () => {
    resetUi({ pr: null, tabs: [testPr, otherRef] });
    server(() => json({}));
    const { result } = renderHook(() => usePrRevisions([otherRef, testPr]), {
      wrapper: openTabsWrapper,
    });
    expect(result.current).toBe(",");
    act(() => {
      queryClient.setQueryData(actingKey(testPr), { ...acting(), previousRevision: null });
    });
    await vi.waitFor(() => expect(result.current).toBe(",rev-work"));
    act(() => {
      queryClient.setQueryData(actingKey(otherRef), {
        ...acting({ revision: "rev-home" }),
        previousRevision: null,
      });
    });
    await vi.waitFor(() => expect(result.current).toBe("rev-home,rev-work"));
  });

  it("a reader outside their provider throws while PR scoping is installed", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => renderHook(() => usePrRevisions([testPr]), { wrapper: clientWrapper })).toThrow(
        /usePrRevisions rendered outside an OpenTabRevisionsProvider/,
      );
    } finally {
      quiet.mockRestore();
    }
  });
});

describe("a background tab's acting answer, when told to re-read", () => {
  // Each open tab's answer is held by `OpenTabRevisionsProvider`'s disabled
  // keep-alive observer, which `invalidateQueries({ refetchType: "all" })`
  // skips (`Query.isDisabled()`): the re-read must still go out at once.
  const backgroundTabs = async (
    answer: (path: string) => PrActingPayload = () => acting(),
    read: readonly (typeof testPr)[] = [testPr, otherRef],
  ): Promise<string[]> => {
    resetUi({ pr: null, tabs: [testPr, otherRef] });
    const reads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = urlOf(input).split("?")[0] ?? "";
        reads.push(path);
        return Promise.resolve(json(answer(path)));
      }),
    );
    renderHook(() => usePrRevisions([testPr, otherRef]), { wrapper: openTabsWrapper });
    await act(async () => {
      for (const tab of read) await ensureActing(tab);
    });
    for (const tab of [testPr, otherRef]) {
      const query = queryClient.getQueryCache().find({ queryKey: actingKey(tab), exact: true });
      expect(query?.observers.every((observer) => !observer.options.enabled)).toBe(true);
    }
    reads.length = 0;
    return reads;
  };

  it("staleActing re-reads it at once", async () => {
    const reads = await backgroundTabs();
    await act(async () => {
      staleActing(prKey(otherRef));
    });
    await vi.waitFor(() => expect(reads).toEqual([`${OTHER}/acting`]));
  });

  it("rereadActing re-reads every open tab's answer at once", async () => {
    const reads = await backgroundTabs();
    await act(() => rereadActing());
    expect(reads.toSorted()).toEqual([`${PR}/acting`, `${OTHER}/acting`]);
  });

  it("rereadUnansweredGuesses re-reads only the guessed tab's answer", async () => {
    const reads = await backgroundTabs((path) =>
      path === `${OTHER}/acting` ? acting({ notice: { reason: "default", from: null } }) : acting(),
    );
    await act(() => rereadUnansweredGuesses());
    expect(reads).toEqual([`${OTHER}/acting`]);
  });

  it("a global account change re-reads the default-served tab's answer at once", async () => {
    await setAccountRevision("rev-1");
    const reads = await backgroundTabs((path) =>
      path === `${PR}/acting`
        ? acting({ revision: "rev-1" })
        : acting({ identityKey: "u-home", revision: "rev-home" }),
    );
    await setAccountRevision("rev-2");
    await act(() => handleAccountRevisionChange(TEST_HOST));
    await vi.waitFor(() => expect(reads).toEqual([`${PR}/acting`]));
  });

  // An open tab that was never read (restored, never activated) has only the
  // keep-alive's empty cache entry: a re-read leaves it for its first read,
  // as TanStack leaves an unobserved query that never fetched.
  it("staleActing does not read another open tab's answer that something else invalidated", async () => {
    const reads = await backgroundTabs();
    await queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "none" });
    await act(async () => {
      staleActing(prKey(otherRef));
    });
    await vi.waitFor(() => expect(reads).toEqual([`${OTHER}/acting`]));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(reads).toEqual([`${OTHER}/acting`]);
  });

  it("staleActing does not read a never-read open tab", async () => {
    const reads = await backgroundTabs(undefined, [testPr]);
    await act(async () => {
      staleActing(prKey(otherRef));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(reads).toEqual([]);
  });

  it("rereadActing does not read a never-read open tab", async () => {
    const reads = await backgroundTabs(undefined, [testPr]);
    await act(() => rereadActing());
    expect(reads).toEqual([`${PR}/acting`]);
  });

  it("rereadUnansweredGuesses does not read a never-read open tab", async () => {
    const reads = await backgroundTabs(
      (path) =>
        path === `${PR}/acting` ? acting({ notice: { reason: "default", from: null } }) : acting(),
      [testPr],
    );
    await act(() => rereadUnansweredGuesses());
    expect(reads).toEqual([`${PR}/acting`]);
  });

  it("a global account change does not read a never-read open tab", async () => {
    await setAccountRevision("rev-1");
    const reads = await backgroundTabs(() => acting({ revision: "rev-1" }), [testPr]);
    await setAccountRevision("rev-2");
    await act(() => handleAccountRevisionChange(TEST_HOST));
    await vi.waitFor(() => expect(reads).toContain(`${PR}/acting`));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(reads).toEqual([`${PR}/acting`]);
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
          useSnapshotId(testPr),
          useConsumerSession(),
        ] as const,
      { wrapper },
    );
    await vi.waitFor(() => expect(result.current[0].data).toBeDefined());
    await vi.waitFor(() => expect(result.current[2].data).toBeDefined());
    expect(net.count("acting")).toBe(1);
    expect(sessionKey(testPr).at(-1)).toBe("account:rev-work");
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: actingKey(testPr), exact: true })
        ?.getObserversCount(),
    ).toBe(1);
  });

  it("an active PR's hook outside its provider throws while PR scoping is installed", () => {
    server(() => json(acting(), "rev-work"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => renderHook(() => useStatus(), { wrapper: clientWrapper })).toThrow(
        /test:L7: a PR hook rendered outside a PrRevisionProvider/,
      );
    } finally {
      quiet.mockRestore();
    }
  });

  it("when PrRevisionProvider is mounted for another PR, useActivePrRevision falls back to cached actingOf(ref)", async () => {
    const secondRef = {
      locator: "test:L8",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 8,
      needsAccount: true,
    };
    const secondPr = prApiPath(secondRef);
    server((path) => {
      if (path === `${secondPr}/acting`)
        return json(acting({ revision: "rev-other" }), "rev-other");
      return json(acting({ revision: "rev-work" }), "rev-work");
    });
    await ensureActing(secondRef);
    const { result } = renderHook(() => useActivePrRevision(secondRef), { wrapper });
    expect(result.current).toBe("rev-other");
  });
});

describe("a tab's remembered identity", () => {
  it("adoptActing records the tab's identity", async () => {
    let answer = acting();
    server((path) => (path === `${PR}/acting` ? json(answer, answer.revision) : json({})));
    await ensureActing(testPr);
    expect(useUi.getState().tabActing).toEqual({ "test:L7": "u-work" });
    expect(readSession().tabActing).toEqual({ "test:L7": "u-work" });

    // The same identity again changes nothing (no render, no write).
    const before = useUi.getState();
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(useUi.getState()).toBe(before);

    // Re-routed to another identity: the tab remembers that one.
    answer = acting({ identityKey: "u-home", login: "home", revision: "rev-home" });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({ "test:L7": "u-home" });

    // An answer naming no identity (the default user not known yet) forgets it.
    answer = acting({ identityKey: null, login: null, revision: "rev-none" });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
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
            ? json(
                acting({ identityKey: "u-home", login: "home", revision: "rev-home" }),
                "rev-home",
              )
            : json(acting(), "rev-work"),
        ),
      ),
    );
    await ensureActing(testPr);
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper });
    await act(() => result.current.mutateAsync({ identityKey: "u-home" }));
    expect(useUi.getState().tabActing).toEqual({ "test:L7": "u-home" });
  });

  it("a restored tab names its remembered identity on its first acting request", async () => {
    resetUi({ pr: testPr, tabs: [testPr], routeSettled: true, tabActing: { "test:L7": "u-home" } });
    const sent = identityServer((path) =>
      path === `${PR}/acting`
        ? json(acting({ identityKey: "u-home", login: "home", revision: "rev-home" }), "rev-home")
        : json(makeStatus(), "rev-home"),
    );
    await ensureActing(testPr);
    await api(`${PR}/status`);
    expect(sent).toEqual([
      { path: `${PR}/acting`, identity: "u-home" },
      { path: `${PR}/status`, identity: "u-home" },
    ]);
  });

  it("once answered, the tab names the answer's identity, not the remembered one", async () => {
    resetUi({ pr: testPr, tabs: [testPr], routeSettled: true, tabActing: { "test:L7": "u-gone" } });
    // The remembered identity was removed: the server re-routed the tab.
    const sent = identityServer((path) =>
      path === `${PR}/acting` ? json(acting(), "rev-work") : json(makeStatus(), "rev-work"),
    );
    await ensureActing(testPr);
    await api(`${PR}/status`);
    expect(sent.map((s) => s.identity)).toEqual(["u-gone", "u-work"]);
    expect(useUi.getState().tabActing).toEqual({ "test:L7": "u-work" });
  });

  it("an answer naming no identity outranks a remembered one on a re-read", async () => {
    resetUi({ pr: testPr, tabs: [testPr], routeSettled: true, tabActing: { "test:L7": "u-home" } });
    queryClient.setQueryData(actingKey(testPr), {
      ...acting({ identityKey: null, login: null }),
      previousRevision: null,
    });
    const sent = identityServer(() => json(acting({ identityKey: null, login: null }), "rev-work"));
    await queryClient.fetchQuery({ ...actingQuery(testPr), staleTime: 0 });
    expect(sent).toEqual([{ path: `${PR}/acting`, identity: null }]);
  });

  it("a tab with no remembered identity names none on its first acting request", async () => {
    const sent = identityServer((path) =>
      path === `${PR}/acting` ? json(acting(), "rev-work") : json({}, "rev-work"),
    );
    await ensureActing(testPr);
    expect(sent).toEqual([{ path: `${PR}/acting`, identity: null }]);
  });

  it("a PR request whose acting answer could not be read names no identity, remembered or not", async () => {
    resetUi({ pr: testPr, tabs: [testPr], routeSettled: true, tabActing: { "test:L7": "u-home" } });
    const sent = identityServer((path) =>
      path === `${PR}/acting`
        ? new Response(JSON.stringify({ error: "signed out", code: "signed-out" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          })
        : json({}),
    );
    await expect(ensureActing(testPr)).resolves.toBeNull();
    await api(`${PR}/status`).catch(() => {});
    expect(sent).toEqual([
      { path: `${PR}/acting`, identity: "u-home" },
      { path: `${PR}/status`, identity: null },
    ]);
  });
});

/** A routed tab's unanswered guess (spec §8.1): no identity it was moved from. */
const guessed = (over: Partial<PrActingPayload> = {}): PrActingPayload =>
  acting({
    notice: { reason: "default", from: null },
    choices: [{ identityKey: "u-home", login: "home" }],
    remembered: null,
    ...over,
  });

/** Records every request's method, path, body and named identity; `route` answers it. */
const callServer = (route: (method: string, path: string) => Response) => {
  const calls: { method: string; path: string; body: unknown; identity: string | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = urlOf(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({
        method,
        path,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        identity: new Headers(init?.headers).get("x-purr-identity"),
      });
      return Promise.resolve(route(method, path));
    }),
  );
  return calls;
};

describe("unanswered guesses and remembered choices", () => {
  it("an unanswered notice is not saved as the tab's identity", async () => {
    let answer = guessed();
    server((path) => (path === `${PR}/acting` ? json(answer, answer.revision) : json({})));
    await ensureActing(testPr);
    expect(useUi.getState().tabActing).toEqual({});
    expect(readSession().tabActing ?? {}).toEqual({});

    // Keep answers it: the notice is gone, and the tab records its identity.
    answer = guessed({ notice: null });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({ "test:L7": "u-work" });
    expect(readSession().tabActing).toEqual({ "test:L7": "u-work" });

    // An unanswered re-route notice (`from` set) also forgets it until answered.
    answer = guessed({
      notice: { reason: "default", from: { identityKey: "u-gone", login: "gone" } },
    });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({});
    expect(readSession().tabActing ?? {}).toEqual({});

    // Answered again: recorded; a guess again forgets it; Keep records it.
    answer = guessed({ notice: null });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({ "test:L7": "u-work" });

    answer = guessed();
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({});

    answer = guessed({ notice: null });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(useUi.getState().tabActing).toEqual({ "test:L7": "u-work" });
    expect(readSession().tabActing).toEqual({ "test:L7": "u-work" });
  });

  it("a relaunched tab with an unanswered re-route notice sends no identity on its first acting GET", async () => {
    resetUi({
      pr: testPr,
      tabs: [testPr],
      routeSettled: true,
      tabActing: { "test:L7": "u-gone" },
    });
    const calls = callServer(() =>
      json(
        guessed({ notice: { reason: "default", from: { identityKey: "u-gone", login: "gone" } } }),
        "rev-work",
      ),
    );
    await ensureActing(testPr);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, "u-gone"]]);
    expect(useUi.getState().tabActing).toEqual({});
    expect(readSession().tabActing ?? {}).toEqual({});

    // Relaunch: restore persisted session state with a fresh query cache.
    queryClient.removeQueries({ queryKey: actingKey(testPr), exact: true });
    resetUi({
      pr: testPr,
      tabs: [testPr],
      routeSettled: true,
      tabActing: readSession().tabActing ?? {},
    });
    calls.length = 0;
    await ensureActing(testPr);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);
  });

  it("a switch with a scope sends remember, and one without sends none", async () => {
    const calls = callServer((method) =>
      method === "PUT"
        ? json(
            guessed({
              notice: null,
              remembered: { scope: "owner", identityKey: "u-work", login: "work" },
            }),
            "rev-work",
          )
        : json(guessed(), "rev-work"),
    );
    await ensureActing(testPr);
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper });
    await act(() => result.current.mutateAsync({ identityKey: "u-work", remember: "owner" }));
    await act(() => result.current.mutateAsync({ identityKey: "u-work" }));
    expect(calls.filter((call) => call.method === "PUT").map((call) => call.body)).toEqual([
      { identityKey: "u-work", remember: "owner" },
      { identityKey: "u-work" },
    ]);
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.remembered).toEqual({
      scope: "owner",
      identityKey: "u-work",
      login: "work",
    });
  });

  it("forget adopts the answer without a remembered choice", async () => {
    const remembered = { scope: "repo" as const, identityKey: "u-work", login: "work" };
    const calls = callServer((method, path) =>
      method === "DELETE" && path === `${PR}/acting/remembered`
        ? json(guessed({ notice: null, remembered: null }), "rev-work")
        : json(guessed({ notice: null, remembered }), "rev-work"),
    );
    await ensureActing(testPr);
    const { result } = renderHook(() => useForgetRemembered(testPr), { wrapper });
    await act(() => result.current.mutateAsync(remembered));
    // The choice the tab shows: forgotten only while it is still the one remembered.
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([
      {
        method: "DELETE",
        path: `${PR}/acting/remembered`,
        body: { scope: "repo", identityKey: "u-work" },
        identity: "u-work",
      },
    ]);
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.remembered).toBeNull();
    expect(
      queryClient.getMutationCache().find({ mutationKey: actingSwitchKey(testPr) }),
    ).toBeDefined();
  });

  it("forget sends the choice shown when the user acted, not one adopted while it waited", async () => {
    const shown = { scope: "repo" as const, identityKey: "u-work", login: "work" };
    const other = { scope: "owner" as const, identityKey: "u-home", login: "home" };
    const { promise: putHeld, resolve: releasePut } = Promise.withResolvers<void>();
    const calls: { method: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push({
          method,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        if (method === "PUT") {
          await putHeld;
          // Another window remembered someone else meanwhile: this answer shows it.
          return json(guessed({ notice: null, remembered: other }), "rev-work");
        }
        if (method === "DELETE")
          return json(guessed({ notice: null, remembered: null }), "rev-work");
        void urlOf(input);
        return json(guessed({ notice: null, remembered: shown }), "rev-work");
      }),
    );
    await ensureActing(testPr);
    const keep = renderHook(() => useSwitchActing(testPr), { wrapper });
    const forget = renderHook(() => useForgetRemembered(testPr), { wrapper });
    // A Keep is in flight; Forget, clicked meanwhile, waits behind it (one scope per PR).
    let kept: Promise<unknown> = Promise.resolve();
    let forgot: Promise<unknown> = Promise.resolve();
    act(() => {
      kept = keep.result.current.mutateAsync({ identityKey: "u-work" });
      forgot = forget.result.current.mutateAsync(shown);
    });
    releasePut();
    await act(async () => {
      await kept;
      await forgot;
    });
    // The DELETE names what the user saw (repo → work), never the owner choice adopted later,
    // so the server can refuse it as changed instead of forgetting a choice nobody was shown.
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.body)).toEqual([
      { scope: "repo", identityKey: "u-work" },
    ]);
  });

  it("a forget refused because the remembered choice changed re-reads the answer", async () => {
    const shown = { scope: "repo" as const, identityKey: "u-work", login: "work" };
    let remembered = shown;
    const calls = callServer((method) =>
      method === "DELETE"
        ? new Response(
            JSON.stringify({ error: "the remembered choice changed", code: "remembered-changed" }),
            { status: 409, headers: { "content-type": "application/json" } },
          )
        : json(guessed({ notice: null, remembered }), "rev-work"),
    );
    await ensureActing(testPr);
    // Another window remembered someone else meanwhile.
    remembered = { scope: "repo", identityKey: "u-home", login: "home" };
    const { result } = renderHook(() => useForgetRemembered(testPr), { wrapper });
    await act(() => expect(result.current.mutateAsync(shown)).rejects.toThrow());
    await vi.waitFor(() =>
      expect(
        queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.remembered?.identityKey,
      ).toBe("u-home"),
    );
    expect(calls.filter((call) => call.method === "GET")).toHaveLength(2);
  });

  it("the acting re-read after a server restart names no identity while the guess is unanswered", async () => {
    let answer = guessed();
    const calls = callServer((_method, path) =>
      path === `${PR}/acting` ? json(answer, answer.revision) : json(makeStatus(), "rev-work"),
    );
    await ensureActing(testPr);
    calls.length = 0;

    // The stream reconnects (a restarted server lost the binding): the guess is read again,
    // naming no identity, so the server routes the PR again and the guess still asks.
    handleEventsOpen(true);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await flush();
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);

    // Answered (another window kept it): the answer is re-read, then names its identity.
    answer = guessed({ notice: null });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    calls.length = 0;
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    await api(`${PR}/status`);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([
      [`${PR}/acting`, "u-work"],
      [`${PR}/status`, "u-work"],
    ]);
    // A reconnect re-reads no answered tab.
    calls.length = 0;
    handleEventsOpen(true);
    await flush();
    expect(calls.filter((call) => call.path === `${PR}/acting`)).toEqual([]);
  });
});

describe("a stream reconnect's re-read of a guess is a forced rebind", () => {
  it("a re-routed answer refuses the writes not yet sent and leaves the one out its own outcome", async () => {
    let answer = guessed();
    callServer((_method, path) =>
      path === `${PR}/acting` ? json(answer, answer.revision) : json({}, answer.revision),
    );
    await ensureActing(testPr);
    // The first is out (its send never answers); the second waits behind it.
    const out = queueIntent(testPr);
    const waiting = queueIntent(testPr);
    await flush();

    // The restarted server routed the PR to another identity.
    answer = guessed({ identityKey: "u-home", login: "home", revision: "rev-home" });
    handleEventsOpen(true);
    await vi.waitFor(() =>
      expect(waiting.outcome()).toMatchObject({ kind: "refused", code: "account-changed" }),
    );
    expect(out.outcome()).toBeNull();
  });
});

describe("a guessed tab's requests", () => {
  it("its reads name no identity, and its writes, switch and forget name it", async () => {
    const remembered = { scope: "repo" as const, identityKey: "u-work", login: "work" };
    const calls = callServer((method, path) =>
      path === `${PR}/acting` || path === `${PR}/acting/remembered`
        ? json(guessed({ remembered, ...(method === "GET" ? {} : { notice: null }) }), "rev-work")
        : json({}, "rev-work"),
    );
    await ensureActing(testPr);
    calls.length = 0;

    // Sent before any reconnect re-read: a server that lost the binding must not bind the
    // guessed id from a read.
    await api(`${PR}/status`);
    await apiBytes(`${PR}/blob/abc`);
    // A write names it: the server refuses a named write on a PR it has not bound.
    await post(`${PR}/review/conversation`, { body: "hi" });
    expect(calls.map((call) => [call.method, call.path, call.identity])).toEqual([
      ["GET", `${PR}/status`, null],
      ["GET", `${PR}/blob/abc`, null],
      ["POST", `${PR}/review/conversation`, "u-work"],
    ]);

    // Forget and Keep name it too: the server checks them against the tab's binding.
    calls.length = 0;
    const forget = renderHook(() => useForgetRemembered(testPr), { wrapper });
    await act(() =>
      forget.result.current.mutateAsync({ scope: "repo", identityKey: "u-work", login: "work" }),
    );
    const keep = renderHook(() => useSwitchActing(testPr), { wrapper });
    await act(() => keep.result.current.mutateAsync({ identityKey: "u-work" }));
    expect(calls.map((call) => [call.method, call.path, call.identity])).toEqual([
      ["DELETE", `${PR}/acting/remembered`, "u-work"],
      ["PUT", `${PR}/acting`, "u-work"],
    ]);
  });

  it("a re-routed tab's reads name no identity while its notice is unanswered", async () => {
    const answer = guessed({
      notice: { reason: "default", from: { identityKey: "u-gone", login: "gone" } },
    });
    const calls = callServer((_method, path) =>
      path === `${PR}/acting` ? json(answer, answer.revision) : json({}, "rev-work"),
    );
    await ensureActing(testPr);
    calls.length = 0;
    await api(`${PR}/status`);
    await post(`${PR}/review/conversation`, { body: "hi" });
    expect(calls.map((call) => [call.method, call.path, call.identity])).toEqual([
      ["GET", `${PR}/status`, null],
      ["POST", `${PR}/review/conversation`, "u-work"],
    ]);

    // A stream reconnect re-reads unanswered re-route notices too, naming no identity.
    calls.length = 0;
    handleEventsOpen(true);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await flush();
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);
  });

  it("a read queued behind a re-read that answers the guess names the identity", async () => {
    const reread = Promise.withResolvers<Response>();
    const calls = callServer((_method, path) =>
      path === `${PR}/acting` ? json(guessed(), "rev-work") : json({}, "rev-work"),
    );
    await ensureActing(testPr);
    // Hold the re-read so the read below waits on it.
    vi.mocked(fetch).mockImplementationOnce((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        method: "GET",
        path: urlOf(input),
        body: undefined,
        identity: new Headers(init?.headers).get("x-purr-identity"),
      });
      return reread.promise;
    });
    void queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" });
    const read = api(`${PR}/status`);
    await flush();
    reread.resolve(json(guessed({ notice: null }), "rev-work"));
    await read;
    expect(calls.slice(1).map((call) => [call.path, call.identity])).toEqual([
      [`${PR}/acting`, null],
      [`${PR}/status`, "u-work"],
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
            json(
              acting({ identityKey: "u-home", login: "home", revision: "rev-home" }),
              "rev-home",
            ),
          );
        }
        return Promise.resolve(json(acting(), "rev-work"));
      }),
    );
    await ensureActing(testPr);
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper });
    await act(() => result.current.mutateAsync({ identityKey: "u-home" }));
    expect(bodies).toEqual([{ identityKey: "u-home" }]);
    const answer = queryClient.getQueryData<PrActingPayload & { previousRevision: string | null }>(
      actingKey(testPr),
    );
    expect(answer).toMatchObject({
      identityKey: "u-home",
      login: "home",
      revision: "rev-home",
      previousRevision: "rev-work",
    });
    expect(statusKey(testPr).at(-1)).toBe("account:rev-home");
  });

  it("a revision change removes the PR's viewer queries of the old revision", async () => {
    let answer = acting();
    server((path) => (path === `${PR}/acting` ? json(answer, answer.revision) : json({})));
    await ensureActing(testPr);
    const oldReview = reviewKey(testPr);
    const oldStatus = statusKey(testPr);
    queryClient.setQueryData(oldReview, makeReview());
    queryClient.setQueryData(oldStatus, makeStatus());
    answer = acting({ identityKey: "u-home", login: "home", revision: "rev-home" });
    await queryClient.refetchQueries({ queryKey: actingKey(testPr) });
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
          ? json(acting({ identityKey: "u-x", revision: "rev-x" }), "rev-x")
          : json({}),
    );
    await ensureActing(testPr);
    await ensureActing(otherRef);
    const otherReview = reviewKey(otherRef);
    queryClient.setQueryData(otherReview, makeReview());
    const otherMutation = pendingMutation(otherRef);
    const ownMutation = pendingMutation(testPr);
    const otherIntent = queueIntent(otherRef);
    // The first is out (its send never answers); the second waits behind it.
    const ownOut = queueIntent(testPr);
    const ownIntent = queueIntent(testPr);
    const otherEpoch = getClientEpoch("test:L8");
    const ownEpoch = getClientEpoch("test:L7");
    answer = acting({ identityKey: "u-home", login: "home", revision: "rev-home" });
    await queryClient.refetchQueries({ queryKey: actingKey(testPr) });
    await flush();
    expect(ownMutation()).toBe(false);
    expect(ownIntent.outcome()).toMatchObject({ kind: "refused", code: "account-changed" });
    // The write already handed to fetch keeps its own outcome.
    expect(ownOut.outcome()).toBeNull();
    expect(getClientEpoch("test:L7")).toBe(ownEpoch + 1);
    expect(otherMutation()).toBe(true);
    expect(otherIntent.outcome()).toBeNull();
    expect(queryClient.getQueryData(otherReview)).toBeDefined();
    expect(getClientEpoch("test:L8")).toBe(otherEpoch);
  });

  it("a global reset moves the epoch of a default-served PR and not of a PR served by another identity", async () => {
    resetUi({ pr: null, tabs: [] });
    await setAccountRevision("rev-1");
    server((path) =>
      path === `${PR}/acting`
        ? json(acting({ revision: "rev-1" }), "rev-1")
        : path === `${OTHER}/acting`
          ? json(acting({ identityKey: "u-x", revision: "rev-x" }), "rev-x")
          : json({}),
    );
    await ensureActing(testPr);
    await ensureActing(otherRef);
    const served = getClientEpoch("test:L7");
    const elsewhere = getClientEpoch("test:L8");
    const global = getHostEpoch(TEST_HOST);
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange(TEST_HOST);
    expect(getHostEpoch(TEST_HOST)).toBe(global + 1);
    expect(getClientEpoch("test:L7")).toBeGreaterThan(served);
    expect(getClientEpoch("test:L8")).toBe(elsewhere);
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
    await ensureActing(testPr);
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper });
    let switched: PrActingPayload | undefined;
    const done = act(async () => {
      switched = await result.current.mutateAsync({ identityKey: "u-home" });
    });
    await vi.waitFor(() =>
      expect(
        queryClient.getMutationCache().find({ mutationKey: actingSwitchKey(testPr) }),
      ).toBeDefined(),
    );
    put.resolve(
      json(acting({ identityKey: "u-home", login: "home", revision: "rev-home" }), "rev-home"),
    );
    await done;
    await flush();
    expect(switched?.revision).toBe("rev-home");
    const mutation = queryClient.getMutationCache().find({ mutationKey: actingSwitchKey(testPr) });
    expect(mutation?.state.status).toBe("success");
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.revision).toBe("rev-home");
  });
});

describe("PR-scoped answers across a global change", () => {
  it("a highlight batch of a PR served by another identity lands across a global change", async () => {
    resetUi({ pr: null, tabs: [] });
    resolvedRef(otherRef);
    await setAccountRevision("rev-1");
    const batch = Promise.withResolvers<Response>();
    server((path) =>
      path === `${OTHER}/acting`
        ? json(acting({ identityKey: "u-x", revision: "rev-x" }), "rev-x")
        : path === `${OTHER}/highlight/bulk`
          ? batch.promise
          : json({}),
    );
    await ensureActing(otherRef);
    const side = { blob: "b1", rev: "head", path: "a.ts" };
    const read = queryClient.fetchQuery(highlightBulkQuery(otherRef, [side]));
    await flush();
    await setAccountRevision("rev-2");
    await handleAccountRevisionChange(TEST_HOST);
    batch.resolve(json({ sides: [{ blob: "b1", language: "ts", lines: ["x"] }] }, "rev-x"));
    await expect(read).resolves.toEqual(["head:a.ts"]);
    expect(queryClient.getQueryData(highlightKey(otherRef, "b1", "head", "a.ts"))).toMatchObject({
      language: "ts",
    });
  });
});

describe("the browse-row input (?via=, spec §8.1 step 3)", () => {
  it("a restored tab's remembered identity wins over via", async () => {
    resetUi({
      pr: testPr,
      tabs: [testPr],
      routeSettled: true,
      tabActing: { "test:L7": "u-home" },
    });
    openPr(testPr, undefined, ["u-work"]);
    expect(useUi.getState().tabRouteVia).toEqual({ "test:L7": ["u-work"] });

    const calls = callServer(() =>
      json(acting({ identityKey: "u-home", login: "home", revision: "rev-home" }), "rev-home"),
    );
    await ensureActing(testPr);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, "u-home"]]);
    expect(useUi.getState().tabRouteVia).toEqual({});
  });

  it("via is sent only until the first acting answer", async () => {
    resetUi({ pr: null, tabs: [], routeSettled: true });
    openPr(testPr, undefined, ["u-work+1="]);
    expect(useUi.getState().tabRouteVia).toEqual({ "test:L7": ["u-work+1="] });
    expect("tabRouteVia" in readSession()).toBe(false);

    let answer = guessed();
    const calls = callServer((_method, path) =>
      path.startsWith(`${PR}/acting`) ? json(answer, answer.revision) : json({}),
    );
    await ensureActing(testPr);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([
      [`${PR}/acting?via=u-work%2B1%3D`, null],
    ]);
    // Cleared on adoption: neither an invalidation nor a fresh fetch after cache eviction resends via.
    expect(useUi.getState().tabRouteVia).toEqual({});

    calls.length = 0;
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);

    calls.length = 0;
    queryClient.removeQueries({ queryKey: actingKey(testPr) });
    await ensureActing(testPr);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);

    // Re-opening a tab that already has an acting answer cached (even an unanswered guess, where
    // `tabActing` is empty) skips setting `tabRouteVia`, so neither a re-read nor a fetch after
    // cache eviction sends `?via=`.
    openPr(testPr, undefined, ["u-work"]);
    openPrBackground(testPr, undefined, ["u-work"]);
    expect(useUi.getState().tabRouteVia).toEqual({});
    queryClient.removeQueries({ queryKey: actingKey(testPr) });
    calls.length = 0;
    await ensureActing(testPr);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);
    openPr(testPr, undefined, ["u-work"]);
    expect(useUi.getState().tabRouteVia).toEqual({});
    calls.length = 0;
    answer = guessed({ notice: null });
    await act(() =>
      queryClient.invalidateQueries({ queryKey: actingKey(testPr), refetchType: "all" }),
    );
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);

    // `closeTab` also clears `tabRouteVia` when a tab closes before any acting answer is adopted.
    queryClient.removeQueries({ queryKey: actingKey(testPr) });
    resetUi({ pr: null, tabs: [], routeSettled: true });
    openPr(testPr, undefined, ["u-work"]);
    expect(useUi.getState().tabRouteVia).toEqual({ "test:L7": ["u-work"] });
    closeTab(testPr);
    expect(useUi.getState().tabRouteVia).toEqual({});
    openPr(testPr);
    calls.length = 0;
    await ensureActing(testPr);
    expect(calls.map((call) => [call.path, call.identity])).toEqual([[`${PR}/acting`, null]]);
  });

  it("a row with two identities sends both as repeated via params", async () => {
    resetUi({ pr: testPr, tabs: [testPr], routeSettled: true });
    openPr(testPr, undefined, ["u-work", "u-home"]);
    const calls = callServer((_method, path) =>
      path.startsWith(`${PR}/acting`) ? json(guessed(), guessed().revision) : json({}),
    );
    await ensureActing(testPr);
    expect(calls.map((call) => call.path)).toEqual([`${PR}/acting?via=u-work&via=u-home`]);
  });

  it("via survives a retried acting read", async () => {
    vi.useFakeTimers();
    try {
      resetUi({ pr: null, tabs: [], routeSettled: true });
      openPr(testPr, undefined, ["u-work"]);

      let reachable = false;
      let discardedOnce = false;
      const paths: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          paths.push(urlOf(input));
          if (!reachable) return Promise.reject(new TypeError("Failed to fetch"));
          if (!discardedOnce) {
            discardedOnce = true;
            // Header/payload revision mismatch throws `DiscardedResponseError`, making TanStack
            // re-run `actingQuery.queryFn` itself before any answer is adopted.
            return Promise.resolve(json(acting({ revision: "rev-work" }), "rev-other"));
          }
          return Promise.resolve(json(acting({ revision: "rev-work" }), "rev-work"));
        }),
      );

      const { result } = renderHook(() => usePrRevision(testPr), { wrapper });
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(result.current).toBeUndefined();
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.every((p) => p === `${PR}/acting?via=u-work`)).toBe(true);
      expect(useUi.getState().tabRouteVia).toEqual({ "test:L7": ["u-work"] });

      const callsDuringOutage = paths.length;
      reachable = true;
      await act(() => vi.advanceTimersByTimeAsync(ACTING_RECOVERY_MS + 1_000));
      expect(result.current).toBe("rev-work");
      // Recovery ran `queryFn` twice more (discarded once, then adopted), both carrying `?via=`.
      expect(paths.slice(callsDuringOutage)).toEqual([
        `${PR}/acting?via=u-work`,
        `${PR}/acting?via=u-work`,
      ]);
      expect(useUi.getState().tabRouteVia).toEqual({});
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a switch against acting reads in flight", () => {
  const home = acting({ identityKey: "u-home", login: "home", revision: "rev-home" });
  const work = acting({ choices: [{ identityKey: "u-home", login: "home" }] });

  /** GETs answer from `gets` in order (each held until released); PUT answers the switch. */
  const heldServer = (put: () => Promise<Response>) => {
    const gets: { method: string; release: (body: PrActingPayload) => void }[] = [];
    const methods: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        methods.push(method);
        if (method === "PUT") return put();
        const { promise, resolve } = Promise.withResolvers<Response>();
        gets.push({ method, release: (body) => resolve(json(body, body.revision)) });
        return promise;
      }),
    );
    return { gets, methods };
  };

  it("an older read landing after the switch keeps the switched identity", async () => {
    const net = heldServer(() => Promise.resolve(json(work, work.revision)));
    const first = ensureActing(testPr);
    await vi.waitFor(() => expect(net.gets.length).toBe(1));
    net.gets[0]!.release({ ...home, choices: [{ identityKey: "u-work", login: "work" }] });
    await first;
    staleActing(prKey(testPr));
    await vi.waitFor(() => expect(net.gets.length).toBe(2));
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper });
    await act(() => result.current.mutateAsync({ identityKey: "u-work" }));
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.identityKey).toBe(
      "u-work",
    );
    // The read started before the switch answers last, with the old identity.
    await act(async () => {
      net.gets[1]!.release({ ...home, choices: [{ identityKey: "u-work", login: "work" }] });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.identityKey).toBe(
      "u-work",
    );
    expect(useUi.getState().tabActing[prKey(testPr)]).toBe("u-work");
  });

  it("a re-read asked for while the switch posts is read again after it", async () => {
    const { promise: putHeld, resolve: releasePut } = Promise.withResolvers<void>();
    const net = heldServer(async () => {
      await putHeld;
      return json(work, work.revision);
    });
    const first = ensureActing(testPr);
    await vi.waitFor(() => expect(net.gets.length).toBe(1));
    net.gets[0]!.release({ ...home, choices: [{ identityKey: "u-work", login: "work" }] });
    await first;
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper });
    let switched: Promise<unknown> = Promise.resolve();
    act(() => {
      switched = result.current.mutateAsync({ identityKey: "u-work" });
    });
    await vi.waitFor(() => expect(net.methods).toContain("PUT"));
    // A `pr-acting` re-read arrives while the PUT is posting; its answer predates the switch.
    staleActing(prKey(testPr));
    await vi.waitFor(() => expect(net.gets.length).toBe(2));
    releasePut();
    await act(async () => {
      await switched;
    });
    // The in-flight read is superseded by a fresh one, sent after the switch.
    await vi.waitFor(() => expect(net.gets.length).toBe(3));
    await act(async () => {
      net.gets[1]!.release({ ...home, choices: [{ identityKey: "u-work", login: "work" }] });
      net.gets[2]!.release(work);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.identityKey).toBe(
      "u-work",
    );
    expect(useUi.getState().tabActing[prKey(testPr)]).toBe("u-work");
  });

  it("a switch answering after the tab went to the background re-reads a newer answer that landed meanwhile", async () => {
    resetUi({ pr: testPr, routeSettled: true, tabs: [testPr, otherRef] });
    let current: PrActingPayload = { ...home, choices: [{ identityKey: "u-work", login: "work" }] };
    const { promise: putHeld, resolve: releasePut } = Promise.withResolvers<void>();
    const methods: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        methods.push(method);
        if (method === "PUT") {
          await putHeld;
          return json(work, work.revision);
        }
        return json(current, current.revision);
      }),
    );
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper: appWrapper });
    await act(async () => {
      await ensureActing(testPr);
    });
    let switched: Promise<unknown> = Promise.resolve();
    act(() => {
      switched = result.current.mutateAsync({ identityKey: "u-work" });
    });
    await vi.waitFor(() => expect(methods).toContain("PUT"));
    // The user moves to another tab; another window then switches this PR again.
    act(() => useUi.setState({ pr: otherRef }));
    current = acting({ identityKey: "u-carol", login: "carol", revision: "rev-carol" });
    await act(async () => {
      staleActing(prKey(testPr));
    });
    await vi.waitFor(() =>
      expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.identityKey).toBe(
        "u-carol",
      ),
    );
    releasePut();
    await act(async () => {
      await switched;
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(testPr))?.identityKey).toBe(
      "u-carol",
    );
    expect(useUi.getState().tabActing[prKey(testPr)]).toBe("u-carol");
  });

  it("a failed switch reads again in place of the read it cancelled", async () => {
    const net = heldServer(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "nope" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const first = ensureActing(testPr);
    await vi.waitFor(() => expect(net.gets.length).toBe(1));
    net.gets[0]!.release({ ...home, choices: [{ identityKey: "u-work", login: "work" }] });
    await first;
    staleActing(prKey(testPr));
    await vi.waitFor(() => expect(net.gets.length).toBe(2));
    const { result } = renderHook(() => useSwitchActing(testPr), { wrapper });
    await act(() => result.current.mutateAsync({ identityKey: "u-work" }).catch(() => undefined));
    await vi.waitFor(() => expect(net.gets.length).toBe(3));
  });
});
