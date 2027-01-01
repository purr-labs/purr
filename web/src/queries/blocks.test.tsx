import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CodeBlock } from "@purr/api-types";

import { runFullPrefetchBatch, fullPrefetchItem } from "../lib/fullPrefetch.ts";
import { useFileBlocks } from "../lib/useFileBlocks.ts";
import { highlightKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";

const file = {
  path: "a.ts",
  oldPath: "a.ts",
  oldBlob: "old-blob",
  newBlob: "new-blob",
  displayPath: "a.ts",
  status: "modified" as const,
  binary: false,
  additions: 1,
  deletions: 1,
  hunks: [],
};
const revs = { left: "left-rev", right: "right-rev" };
const block: CodeBlock = {
  kind: "function",
  start: { line: 1, column: 0 },
  openerEnd: { line: 1, column: 1 },
  close: 3,
  parent: null,
};
const none = { left: null, right: null };
const both = { left: ["x"], right: ["y"] };

/** Every URL asked for; each side's blocks are answered for the blob `blobFor` names. */
const stubFetch = (
  blobFor: (rev: string) => string = (rev) => (rev === "left-rev" ? "old-blob" : "new-blob"),
  statusFor: (url: string) => number = () => 200,
): string[] => {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const status = statusFor(input);
      urls.push(input);
      const rev = new URL(input, "http://x").searchParams.get("rev") ?? "";
      const body =
        status === 200
          ? { blob: blobFor(rev), language: "typescript", blocks: [block] }
          : { error: "Blocks worker job failed" };
      return new Response(JSON.stringify(body), { status });
    }),
  );
  return urls;
};

interface Props {
  highlighted: { left: readonly string[] | null; right: readonly string[] | null };
  placeholder: boolean;
  enabled: boolean;
}
const ready: Props = { highlighted: both, placeholder: false, enabled: true };

/** A client that retries at once, so a test need not wait out the delay. */
const newClient = (): QueryClient =>
  new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });

const render = (initial: Props, client = newClient()) => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  return renderHook(
    ({ highlighted, ...options }: Props) => useFileBlocks(file, revs, highlighted, options),
    { wrapper, initialProps: initial },
  );
};

const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

describe("useFileBlocks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    resetUi();
  });

  it("asks nothing while off, while a placeholder, or before highlighting is in", async () => {
    const urls = stubFetch();
    resetUi({ pr: fixtureRef });
    const hook = render({ ...ready, enabled: false });
    await settle();
    hook.rerender({ ...ready, placeholder: true });
    await settle();
    hook.rerender({ ...ready, highlighted: none });
    await settle();
    expect(urls).toEqual([]);
    expect(hook.result.current).toEqual(none);
  });

  it("asks once for each side, as that side's highlighting comes in", async () => {
    const urls = stubFetch();
    resetUi({ pr: fixtureRef });
    const hook = render({ ...ready, highlighted: { left: null, right: ["y"] } });
    await waitFor(() => expect(hook.result.current.right).toEqual([block]));
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/blocks?rev=right-rev&path=a.ts");
    expect(urls[0]).not.toContain("/repos/");
    hook.rerender(ready);
    await waitFor(() => expect(hook.result.current.left).toEqual([block]));
    expect(urls).toHaveLength(2);
    const settled = hook.result.current;
    hook.rerender({ ...ready });
    expect(hook.result.current).toBe(settled);
    expect(urls).toHaveLength(2);
  });

  it("drops an answer for a blob that is not the one displayed", async () => {
    const urls = stubFetch((rev) => (rev === "left-rev" ? "old-blob" : "moved-on"));
    resetUi({ pr: fixtureRef });
    const hook = render(ready);
    await waitFor(() => expect(hook.result.current.left).toEqual([block]));
    expect(urls).toHaveLength(2);
    expect(hook.result.current.right).toBeNull();
  });

  it("asks the repo route on a commit tab", async () => {
    const urls = stubFetch();
    resetUi({
      pr: fixtureRef,
      activeCommit: { repoPath: "octo/purr", oid: "right-rev", tab: "commit" },
    });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const hook = renderHook(
      () =>
        useFileBlocks(file, revs, both, {
          placeholder: false,
          enabled: true,
          repo: { repoPath: "octo/purr" },
        }),
      { wrapper },
    );
    await waitFor(() => expect(hook.result.current.right).toEqual([block]));
    expect(
      urls.every((url) => url.startsWith("/api/hosts/github.com/repos/octo/purr/blocks?")),
    ).toBe(true);
  });

  it("asks once more after a failure, and the blocks arrive", async () => {
    const failed = new Set<string>();
    const urls = stubFetch(undefined, (url) => {
      if (failed.has(url)) return 200;
      failed.add(url);
      return 503;
    });
    resetUi({ pr: fixtureRef });
    const hook = render(ready);
    await waitFor(() => expect(hook.result.current).toEqual({ left: [block], right: [block] }));
    expect(failed.size).toBe(2);
    expect(urls).toHaveLength(4);
  });

  it("tries twice at a time, and recovers on a later mount", async () => {
    let status = 503;
    const urls = stubFetch(undefined, () => status);
    resetUi({ pr: fixtureRef });
    const client = newClient();
    const first = render(ready, client);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await settle();
    expect(first.result.current).toEqual({ left: [], right: [] });
    expect(urls).toHaveLength(4);
    first.unmount();
    status = 200;
    const second = render(ready, client);
    await waitFor(() => expect(second.result.current).toEqual({ left: [block], right: [block] }));
    expect(urls).toHaveLength(6);
  });

  it.each([
    ["answered without lines", { blob: "old-blob", language: null, lines: null }, []],
    ["answered for another blob", { blob: "moved-on", language: null, lines: null }, null],
    ["couldn't be got", null, []],
  ])("says what a side has whose highlighting %s", async (_what, answer, expected) => {
    const urls = stubFetch();
    resetUi({ pr: fixtureRef });
    const client = newClient();
    const hook = render({ ...ready, highlighted: { left: null, right: ["y"] } }, client);
    await waitFor(() => expect(hook.result.current.right).toEqual([block]));
    expect(hook.result.current.left).toBeNull();
    await act(() =>
      client.prefetchQuery({
        queryKey: highlightKey(fixtureRef, "old-blob", "left-rev", "a.ts"),
        queryFn: () => answer ?? Promise.reject(new Error("offline")),
      }),
    );
    await settle();
    expect(hook.result.current.left).toEqual(expected);
    expect(urls).toHaveLength(1);
  });

  it("is not asked for by prefetching a diff", async () => {
    const urls = stubFetch();
    const session = makeSession();
    await runFullPrefetchBatch([fullPrefetchItem(fixtureRef, session, "head", "a.ts", true)]);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((url) => url.includes("/blocks"))).toEqual([]);
  });
});
