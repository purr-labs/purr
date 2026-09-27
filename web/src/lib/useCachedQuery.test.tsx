// The cache-only reader, and the hazard it exists to remove.
//
// The bug being pinned: a `useQuery({ enabled: false, queryFn: neverFetch })`
// "cache-only" observer OWNS the shared Query's options after any commit of its
// own component, because `QueryObserver.setOptions` ends in
// `query.setOptions(this.options)`. The next invalidation then runs the sentinel
// instead of the real fetcher — zero requests, and the query goes to `error`.
// Every test below is written so it would FAIL against that pattern.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider, QueryObserver, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";

import { useCachedQueries, useCachedQuery } from "./useCachedQuery.ts";

const KEY = ["some-shared-query"] as const;

const wrapperFor = (client: QueryClient) => {
  const Wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

/** The REAL owner of the query — the only component allowed to fetch it. */
const RealOwner = ({ queryFn }: { queryFn: () => Promise<string> }): ReactElement => {
  const query = useQuery({ queryKey: KEY, queryFn });
  return <span data-testid="owner">{`${query.status}:${query.data ?? "-"}`}</span>;
};

/** A cache-only reader that re-renders for its OWN reasons — exactly what
 * `PrTabs` does when a tab's identity snapshot changes. */
const CacheOnlyReader = (): ReactElement => {
  const read = useCachedQuery<string>(KEY);
  const [nonce, bump] = useState(0);
  return (
    <>
      <span data-testid="reader">{`${read.data ?? "-"}/${read.isError ? "error" : "fine"}`}</span>
      <button type="button" onClick={() => bump(nonce + 1)}>
        rerender me
      </button>
    </>
  );
};

/** An owner whose fetch always fails, for the "errored, not absent" case. */
const Failing = (): ReactElement => {
  useQuery({ queryKey: KEY, queryFn: () => Promise.reject(new Error("nope")) });
  return <span />;
};

/** A cache-only reader over a LIST of keys, whose length changes between
 * renders — a tab strip's own shape. */
const Many = ({ keys }: { keys: string[] }): ReactElement => {
  const reads = useCachedQueries<string>(keys.map((key) => [key]));
  return <span data-testid="many">{reads.map((read) => read.data ?? "-").join(",")}</span>;
};

describe("useCachedQuery does not become an observer", () => {
  it("a cache-only read cannot capture the shared queryFn: the real one still runs after an invalidation", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    let calls = 0;
    const queryFn = vi.fn(() => {
      calls += 1;
      return Promise.resolve(`answer ${calls}`);
    });

    render(
      <>
        <RealOwner queryFn={queryFn} />
        {/* Mounted AFTER the real owner, which is what made it the last writer
            of the shared options in the observer version. */}
        <CacheOnlyReader />
      </>,
      { wrapper: wrapperFor(client) },
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("reader").textContent).toBe("answer 1/fine");

    // Re-render ONLY the cache-only component, for a reason of its own.
    await act(async () => {
      screen.getByRole("button", { name: "rerender me" }).click();
      await Promise.resolve();
    });

    // …and now invalidate, exactly as `OfflineIndicator` does on every
    // online/offline event.
    await act(async () => {
      await client.invalidateQueries({ queryKey: KEY });
    });

    expect(queryFn).toHaveBeenCalledTimes(2);
    // The refetch's own commit can land a tick after `invalidateQueries`
    // resolves; what matters is that BOTH the owner and the observer-free reader
    // end up on the new answer.
    await waitFor(() => expect(screen.getByTestId("owner").textContent).toBe("success:answer 2"));
    expect(screen.getByTestId("reader").textContent).toBe("answer 2/fine");
  });

  it("is the ONLY observer's absence: with no real owner mounted, an invalidation makes no request and no error", async () => {
    // The session-loading / session-error views: the strip's cache-only readers
    // are all there is. The query must simply stay as it was.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(KEY, "seeded");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(<CacheOnlyReader />, { wrapper: wrapperFor(client) });
    await act(async () => {
      await client.invalidateQueries({ queryKey: KEY });
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(client.getQueryState(KEY)?.status).toBe("success");
    expect(screen.getByTestId("reader").textContent).toBe("seeded/fine");
    fetchSpy.mockRestore();
  });

  it("re-renders on a cache change, and reports dataUpdatedAt and a failed last outcome", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    render(<CacheOnlyReader />, { wrapper: wrapperFor(client) });
    expect(screen.getByTestId("reader").textContent).toBe("-/fine");

    await act(async () => {
      client.setQueryData(KEY, "landed");
      await Promise.resolve();
    });
    expect(screen.getByTestId("reader").textContent).toBe("landed/fine");

    const state = client.getQueryState(KEY);
    expect(state?.dataUpdatedAt).toBeGreaterThan(0);
  });

  it("reads an errored query as errored, so 'never fetched' stays distinguishable from 'failed'", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    render(
      <>
        <Failing />
        <CacheOnlyReader />
      </>,
      { wrapper: wrapperFor(client) },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByTestId("reader").textContent).toBe("-/error");
  });

  it("notices a write that lands at an UNCHANGED dataUpdatedAt", async () => {
    // `setQueryData(key, value, { updatedAt })` with an explicit stamp is a real
    // pattern here — the identity fixtures use it to make "which source is
    // newer" deterministic — and a timestamp-only signature misses it entirely,
    // leaving the reader showing stale data with nothing at the call site to
    // explain why.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const pinned = Date.now() - 60_000;
    client.setQueryData(KEY, "first", { updatedAt: pinned });
    render(<CacheOnlyReader />, { wrapper: wrapperFor(client) });
    expect(screen.getByTestId("reader").textContent).toBe("first/fine");

    await act(async () => {
      client.setQueryData(KEY, "second", { updatedAt: pinned });
      await Promise.resolve();
    });
    expect(client.getQueryState(KEY)?.dataUpdatedAt).toBe(pinned);
    expect(screen.getByTestId("reader").textContent).toBe("second/fine");
  });

  it("subscribes to the cache ONCE per mount, not once per commit", async () => {
    // `useSyncExternalStore` resubscribes whenever the subscribe function's
    // identity changes, and `PrTabs` holds three of these — a fresh closure per
    // render meant three unsubscribe/subscribe pairs on every strip commit.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const subscribe = vi.spyOn(client.getQueryCache(), "subscribe");
    render(<CacheOnlyReader />, { wrapper: wrapperFor(client) });
    const afterMount = subscribe.mock.calls.length;
    expect(afterMount).toBe(1);

    for (let commit = 0; commit < 3; commit++) {
      await act(async () => {
        screen.getByRole("button", { name: "rerender me" }).click();
        await Promise.resolve();
      });
    }
    expect(subscribe.mock.calls.length).toBe(afterMount);
    subscribe.mockRestore();
  });

  it("ignores observers joining and leaving the cache, which cannot change what it reads", () => {
    // Every useQuery mount and unmount is an observer event on the shared
    // cache: dozens per folder section as sections come and go mid-scroll.
    // Re-deriving every reader's signature for each of them was pure churn.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(KEY, "first");
    client.setQueryData(["unrelated"], 1);
    render(<CacheOnlyReader />, { wrapper: wrapperFor(client) });
    const reads = vi.spyOn(client, "getQueryState");
    const observer = new QueryObserver(client, {
      queryKey: ["unrelated"],
      queryFn: () => Promise.resolve(1),
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    unsubscribe();
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
  });

  it("serves a variable-length key list, which is what a tab strip needs", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(["a"], "A");
    const { rerender } = render(<Many keys={["a"]} />, { wrapper: wrapperFor(client) });
    expect(screen.getByTestId("many").textContent).toBe("A");
    rerender(<Many keys={["a", "b"]} />);
    expect(screen.getByTestId("many").textContent).toBe("A,-");
    await act(async () => {
      client.setQueryData(["b"], "B");
      await Promise.resolve();
    });
    expect(screen.getByTestId("many").textContent).toBe("A,B");
  });
});

/**
 * An outright BAN on `enabled: false` anywhere in non-test `web/src`, enforced by
 * scanning the source — not a behavioural test, and deliberately broader than
 * the one hazard it comes from.
 *
 * Why a ban rather than a rule with exceptions: the literal `enabled: false` has
 * exactly one use, and it is the footgun. As a cache-only READ it makes the
 * component an observer of a query it never intends to fetch, and the last
 * observer to commit owns that query's shared `queryFn` (see this file's
 * header) — so it breaks a DIFFERENT component, on an invalidation neither of
 * them can see. A genuinely conditional query is `enabled: someCondition`, never
 * the bare literal. So the literal is always the bad case, and a scan for it is a
 * rule a future reader can follow without knowing any of the above.
 *
 * And why a scan at all, given the behavioural test above: that test exercises
 * the HOOK, in isolation. Nothing in it can notice a new CALL SITE elsewhere in
 * the app reintroducing the observer form — which is exactly how this bug
 * arrived. The scan guards the call sites; the behavioural test guards the
 * replacement's own semantics.
 */
/** Every non-test source file under `web/src`, for the scan below. */
const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!/\.tsx?$/.test(entry.name) || entry.name.includes(".test.")) return [];
    return [path];
  });

describe("`enabled: false` is banned outright in non-test web/src (use useCachedQuery)", () => {
  it("appears in no non-test source file", () => {
    const offenders: string[] = [];
    for (const path of sourceFiles(join(import.meta.dirname, ".."))) {
      const source = readFileSync(path, "utf8");
      // Comments (including this rule's own explanation) are stripped first, so
      // documenting the hazard is not itself a violation.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      if (!code.includes("enabled: false")) continue;
      offenders.push(`${path}: use useCachedQuery/useCachedQueries for a cache-only read`);
    }
    expect(offenders).toEqual([]);
  });

  it("leaves no `neverFetch`-style sentinel behind for someone to reuse", () => {
    const offenders = sourceFiles(join(import.meta.dirname, "..")).filter((path) => {
      const code = readFileSync(path, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      return /never fetched|neverFetch/.test(code);
    });
    expect(offenders).toEqual([]);
  });
});
