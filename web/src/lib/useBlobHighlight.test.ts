import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { highlightKey, highlightSides, repoHighlightKey } from "../queries.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { lineHtml, useBlobHighlight, useFileHighlight } from "./useBlobHighlight.ts";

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

describe("highlightSides", () => {
  it("names both sides' blobs, at the diff's own revs", () => {
    const sides = highlightSides(revs, file);
    expect(sides.left).toEqual({ blob: "old-blob", rev: "left-rev", path: "a.ts" });
    expect(sides.right).toEqual({ blob: "new-blob", rev: "right-rev", path: "a.ts" });
  });

  it("has nothing to highlight on a side the diff has no file on", () => {
    expect(highlightSides(revs, { ...file, oldPath: null, oldBlob: null })).toEqual({
      left: null,
      right: { blob: "new-blob", rev: "right-rev", path: "a.ts" },
    });
  });
});

describe("lineHtml", () => {
  it("returns 1-based indexed server HTML when present and escapes plain text otherwise", () => {
    const lines = ['<span class="hljs-keyword">const</span> a = 1;'];
    expect(lineHtml(lines, 1, "const a = 1;")).toBe(
      '<span class="hljs-keyword">const</span> a = 1;',
    );
    expect(lineHtml(lines, 2, "a < b & c")).toBe("a &lt; b &amp; c");
    expect(lineHtml(null, 1, "<script>")).toBe("&lt;script&gt;");
    expect(lineHtml(lines, null, "<script>")).toBe("&lt;script&gt;");
  });
});

const makeWrapper = (client: QueryClient) => {
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
};

describe("useBlobHighlight & useFileHighlight across PR and repo sessions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetUi();
  });

  it("uses PR highlight route when PR matches the repo, and repo highlight route when pr is null", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const wrapper = makeWrapper(client);

    // 1. PR session
    resetUi({ pr: fixtureRef });
    client.setQueryData(highlightKey(fixtureRef, "new-blob", "right-rev", "a.ts"), {
      blob: "new-blob",
      language: "typescript",
      lines: ['<span class="hljs-keyword">export</span>'],
    });
    const prHook = renderHook(
      () =>
        useFileHighlight(file, revs, false, undefined, {
          owner: fixtureRef.owner,
          repo: fixtureRef.repo,
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(prHook.result.current.right).toEqual(['<span class="hljs-keyword">export</span>']),
    );
    prHook.unmount();

    // 2. Repo session (pr is null)
    resetUi({ pr: null });
    client.setQueryData(repoHighlightKey("octo", "purr", "old-blob", "left-rev", "a.ts"), {
      blob: "old-blob",
      language: "typescript",
      lines: ['<span class="hljs-comment">// old</span>'],
    });
    const repoHook = renderHook(
      () =>
        useFileHighlight(file, revs, false, undefined, {
          owner: "octo",
          repo: "purr",
        }),
      { wrapper },
    );
    await waitFor(() =>
      expect(repoHook.result.current.left).toEqual(['<span class="hljs-comment">// old</span>']),
    );
    repoHook.unmount();
  });

  it("accepts any HighlightPayload when side.blob is empty (rev + path lookup)", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const wrapper = makeWrapper(client);
    resetUi({ pr: null });
    client.setQueryData(repoHighlightKey("octo", "purr", "", "rev-1", "a.ts"), {
      blob: "resolved-server-blob",
      language: "typescript",
      lines: ['<span class="hljs-keyword">let</span> x = 1;'],
    });

    const hook = renderHook(
      () =>
        useBlobHighlight({ blob: "", rev: "rev-1", path: "a.ts" }, { owner: "octo", repo: "purr" }),
      { wrapper },
    );
    await waitFor(() =>
      expect(hook.result.current).toEqual(['<span class="hljs-keyword">let</span> x = 1;']),
    );
    hook.unmount();
  });
});
