import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { SessionPayload } from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import {
  checkAnnotationsKey,
  diffKey,
  marksKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { DiffPane } from "./DiffPane.tsx";

const testMarksKey = (scope: string) => marksKey(fixtureRef, "unbound", scope, "shown");

const smallDiff = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      oldBlob: `old-${path}`,
      newBlob: `new-${path}`,
      displayPath: path,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 4,
          newStart: 6,
          lines: [
            { type: "del", oldNumber: 4, newNumber: null, text: `del in ${path}` },
            { type: "context", oldNumber: 5, newNumber: 7, text: `ctx in ${path}` },
            { type: "add", oldNumber: null, newNumber: 8, text: `add in ${path}` },
          ],
        },
      ],
    },
  ],
});

const threeFileSession = (): SessionPayload =>
  makeSession({
    headFiles: [
      makeFile("src/a.ts", { additions: 1, deletions: 1 }),
      makeFile("src/b.ts", { additions: 1, deletions: 1 }),
      makeFile("yarn.lock", { additions: 1, deletions: 1, generated: true }),
    ],
  });

const seedDiff = (path: string): void => {
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, true), smallDiff(path));
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

/** What the fake server answers per path (default: `smallDiff`). */
const diffs: Record<string, (path: string) => unknown> = {};

/** A request's JSON body. No cast: `JSON.parse` returns `any`, which the return type annotates. */
const bodyOf = (
  init?: RequestInit,
): { paths?: string[]; sides?: { rev: string; path: string }[]; context?: number } =>
  typeof init?.body === "string" ? JSON.parse(init.body) : {};

const json = (payload: unknown): Response =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

describe("DiffPane prefetch", () => {
  const requests: { url: string; body: ReturnType<typeof bodyOf> }[] = [];
  /** Every side a highlight request asked for, as `rev=…&path=…`. */
  const highlights = (): string[] =>
    requests.flatMap((request) =>
      request.url.includes("/highlight/bulk")
        ? (request.body.sides ?? []).map((side) => new URLSearchParams(side).toString())
        : request.url.includes("/highlight?")
          ? [new URL(request.url, "http://localhost").searchParams.toString()]
          : [],
    );

  beforeEach(() => {
    requests.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const body = bodyOf(init);
        requests.push({ url, body });
        if (url.includes("/diff/bulk")) {
          return json({
            diffs: (body.paths ?? []).map((path) => (diffs[path] ?? smallDiff)(path)),
          });
        }
        if (url.includes("/diff?")) {
          const parsed = new URL(url, "http://localhost");
          const path = parsed.searchParams.get("path") ?? "unknown";
          return json((diffs[path] ?? smallDiff)(path));
        }
        if (url.includes("/highlight/bulk")) {
          return json({
            sides: (body.sides ?? []).map(() => ({ blob: "blob", language: null, lines: null })),
          });
        }
        return json({});
      }),
    );

    queryClient.setQueryData(sessionKey(fixtureRef), threeFileSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);

    seedDiff("src/a.ts");
    seedDiff("src/b.ts");
    seedDiff("yarn.lock");
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
    for (const path of Object.keys(diffs)) delete diffs[path];
  });

  it("prefetches each side's highlighting by the blob the fetched diff names, and none for an absent side", async () => {
    // An added file: the diff has no old side (the session's file view still
    // names an old path, as it does for every file).
    diffs["src/b.ts"] = (path) => {
      const base = smallDiff(path);
      return {
        ...base,
        files: [{ ...base.files[0]!, status: "added", oldPath: null, oldBlob: null }],
      };
    };
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/b.ts", 3, true),
      diffs["src/b.ts"]("src/b.ts"),
    );
    resetUi({
      scope: "head",
      dir: "",
      path: "src/a.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      loadedLargeDiffs: new Set(),
      pr: fixtureRef,
    });
    render(<DiffPane />, { wrapper });
    await waitFor(
      () => {
        expect(highlights()).toContain("rev=head-sha&path=src%2Fb.ts");
        expect(highlights()).toContain("rev=base-sha&path=src%2Fa.ts");
      },
      { timeout: 2000 },
    );
    // The idle prefetch fetched b's Full diff, then whatever highlighting it names.
    await waitFor(
      () =>
        expect(
          queryClient.getQueryData(
            diffKey(fixtureRef, "unbound", "head", "src/b.ts", 100000, true),
          ),
        ).toBeDefined(),
      { timeout: 2000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(highlights()).not.toContain("rev=base-sha&path=src%2Fb.ts");
  });

  it("prefetches full diff and highlighting for in-view hand-written files while idle, skipping generated, postponing on scroll, and prefetching on gate hover", async () => {
    resetUi({
      scope: "head",
      dir: "",
      path: "src/a.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      loadedLargeDiffs: new Set(["yarn.lock"]),
      pr: fixtureRef,
    });

    render(<DiffPane />, { wrapper });

    // Wait ~200ms of real time with no scroll for the idle prefetch queue
    await waitFor(
      () => {
        expect(
          queryClient.getQueryData(
            diffKey(fixtureRef, "unbound", "head", "src/a.ts", 100000, true),
          ),
        ).toBeDefined();
        expect(
          queryClient.getQueryData(
            diffKey(fixtureRef, "unbound", "head", "src/b.ts", 100000, true),
          ),
        ).toBeDefined();
      },
      { timeout: 2000 },
    );

    // Full context key is NOT in queryClient for yarn.lock
    expect(
      queryClient.getQueryData(diffKey(fixtureRef, "unbound", "head", "yarn.lock", 100000, true)),
    ).toBeUndefined();

    // No recorded URL mentions yarn.lock with context=100000 or /highlight?
    const yarnFullOrHighlight = requests.some(
      ({ url, body }) =>
        (url.includes("/diff/bulk") && (body.paths ?? []).includes("yarn.lock")) ||
        highlights().some((side) => side.includes("yarn.lock")) ||
        (url.includes("yarn.lock") && url.includes("context=100000")),
    );
    expect(yarnFullOrHighlight).toBe(false);

    // Dispatch a scroll on .diff, and assert no new request starts within 100ms
    const countBefore = requests.length;
    const diffContainer = document.querySelector(".diff");
    expect(diffContainer).toBeTruthy();
    fireEvent.scroll(diffContainer!, { target: { scrollTop: 50 } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests.length).toBe(countBefore);

    // Second render where yarn.lock is not loaded: hover "Load diff" triggers context-3 prefetch
    cleanup();
    queryClient.clear();
    requests.length = 0;

    resetUi({
      scope: "head",
      dir: "",
      path: "src/a.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      loadedLargeDiffs: new Set(),
      pr: fixtureRef,
    });

    queryClient.setQueryData(sessionKey(fixtureRef), threeFileSession());
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
    seedDiff("src/a.ts");
    seedDiff("src/b.ts");

    render(<DiffPane />, { wrapper });

    const loadDiffBtn = await screen.findByText("Load diff");
    expect(loadDiffBtn).toBeTruthy();

    fireEvent.mouseEnter(loadDiffBtn);

    await waitFor(() => {
      const hasContext3Diff = requests.some(
        ({ url }) =>
          url.includes("/diff?") && url.includes("yarn.lock") && url.includes("context=3"),
      );
      expect(hasContext3Diff).toBe(true);
    });
  });
});
