// The diff pane expands context around a thread on an unchanged line the
// context setting left out (GitHub's behaviour), in the head scope and in a
// commit scope, and says exactly why the genuinely unplaceable ones stay out.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { BlobLinesPayload, LineMapPayload } from "@purr/api-types";

import { labelsKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyLabels,
  emptyReview,
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { DiffPane } from "./DiffPane.tsx";

const prKey = "octo/purr#7";
const C1 = "c1oid";
const PATH = "src/widget.ts";

/** Head diff at context 3: one hunk, new 4..9 (line 6 inserted). */
const HEAD_DIFF = {
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "fn a()",
          oldStart: 4,
          newStart: 4,
          lines: [
            { type: "context", oldNumber: 4, newNumber: 4, text: "L4" },
            { type: "context", oldNumber: 5, newNumber: 5, text: "L5" },
            { type: "add", oldNumber: null, newNumber: 6, text: "L6" },
            { type: "context", oldNumber: 6, newNumber: 7, text: "L7" },
            { type: "context", oldNumber: 7, newNumber: 8, text: "L8" },
            { type: "context", oldNumber: 8, newNumber: 9, text: "L9" },
          ],
        },
      ],
    },
  ],
};

/** C1's own diff: C1 lacks head's lines 6-7 (a later commit inserted them). */
const C1_DIFF = {
  whitespaceOnly: false,
  files: [
    {
      ...HEAD_DIFF.files[0]!,
      hunks: [
        {
          header: "fn a()",
          oldStart: 2,
          newStart: 2,
          lines: [
            { type: "context", oldNumber: 2, newNumber: 2, text: "L2" },
            { type: "add", oldNumber: null, newNumber: 3, text: "c1 change" },
            { type: "context", oldNumber: 3, newNumber: 4, text: "L4" },
          ],
        },
      ],
    },
  ],
};

const HEAD_TO_C1: LineMapPayload = {
  status: "mapped",
  hunks: [{ fromStart: 6, fromCount: 2, toStart: 5, toCount: 0 }],
};

const session = makeSession({
  base: "base-sha",
  head: "head-sha",
  commits: [
    {
      oid: C1,
      short: "c1oid00",
      author: "octocat",
      date: "2026-08-30",
      subject: "add widget core",
      body: "",
      files: [makeFile(PATH, { blob: "blob-at-c1" })],
      reviewedCount: 0,
      checks: null,
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    },
  ],
  headFiles: [makeFile(PATH, { blob: "blob-at-head" })],
});

/** Answers GET .../lines from a 40-line blob ("L<n>", or "c1:L<n>" for C1) and GET .../linemap. */
const stubFetch = (requested: string[]): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/lines?")) {
        const params = new URL(url, "http://x").searchParams;
        const from = Number(params.get("from"));
        const to = Math.min(Number(params.get("to")), 40);
        const rev = params.get("rev") ?? "";
        requested.push(`lines ${rev} ${from}-${to}`);
        const payload: BlobLinesPayload = {
          rev,
          path: params.get("path") ?? "",
          from,
          to,
          lines: Array.from({ length: to - from + 1 }, (_, i) =>
            rev === C1 ? `c1:L${from + i}` : `L${from + i}`,
          ),
        };
        return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
      }
      if (url.includes("/linemap?")) {
        requested.push("linemap");
        return Promise.resolve({ ok: true, json: () => Promise.resolve(HEAD_TO_C1) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
    }),
  );
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderScope = (
  scope: string,
  diff: unknown,
  threads: ReturnType<typeof makeThread>[],
): void => {
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(labelsKey(fixtureRef), emptyLabels);
  queryClient.setQueryData(["diff", prKey, scope, PATH, 3, true], diff);
  render(<DiffPane />, { wrapper });
};

const rowText = (rightKey: string): string | null =>
  document.querySelector(`tr[data-right-key="${rightKey}"] .code-body`)?.textContent ?? null;
const threadUnder = (rightKey: string): string | null => {
  const next = document.querySelector(`tr[data-right-key="${rightKey}"]`)?.nextElementSibling;
  return next?.classList.contains("comment-row") ? (next.textContent ?? "") : null;
};

describe("context expansion around a thread on an unchanged line", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  describe("head scope", () => {
    beforeEach(() =>
      resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" }),
    );

    it("renders the thread under its line inside a spliced ±3 hunk, not in the unplaced block", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await screen.findByText("L4");
      // Before the rows arrive the thread is "still locating", never listed as unplaced.
      expect(document.querySelector(".unplaced-reason")).toBeNull();
      await waitFor(() => expect(threadUnder("RIGHT:20")).toContain("a comment"));
      expect(requested).toEqual(["lines head-sha 17-23"]);
      expect(rowText("RIGHT:20")).toContain("L20");
      expect(rowText("RIGHT:17")).toContain("L17");
      expect(rowText("RIGHT:23")).toContain("L23");
      expect(document.querySelector('tr[data-right-key="RIGHT:16"]')).toBeNull();
      // The spliced hunk announces itself; the original hunk head is untouched.
      const heads = [...document.querySelectorAll("tr.hunk-head")].map((tr) => tr.textContent);
      expect(heads).toHaveLength(2);
      expect(heads[0]).toContain("fn a()");
      expect(heads[1]).toContain("context expanded around a comment");
      expect(document.querySelector(".unplaced-threads")).toBeNull();
    });

    it("a thread inside an existing hunk's margin extends that hunk — no duplicate rows", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      renderScope("head", HEAD_DIFF, [makeThread({ id: "T", line: 11, side: "RIGHT" })]);
      await waitFor(() => expect(threadUnder("RIGHT:11")).toContain("a comment"));
      expect(document.querySelectorAll("tr.hunk-head")).toHaveLength(1);
      const rows = [...document.querySelectorAll("tr[data-right-key]")].map((tr) =>
        tr.getAttribute("data-right-key"),
      );
      expect(rows).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((n) => `RIGHT:${n}`));
    });
  });

  describe("commit scope", () => {
    beforeEach(() =>
      resetUi({ scope: C1, path: PATH, hideWhitespace: true, booted: true, view: "unified" }),
    );

    it("expands around the MAPPED line (head 20 → C1 18) with rows from C1's blob", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      renderScope(C1, C1_DIFF, [makeThread({ id: "T", line: 20, side: "RIGHT" })]);
      await waitFor(() => expect(threadUnder("RIGHT:18")).toContain("a comment"));
      expect(rowText("RIGHT:18")).toContain("c1:L18");
      expect(requested).toEqual(["linemap", `lines ${C1} 15-21`]);
      expect(threadUnder("RIGHT:20")).toBeNull();
    });

    it("a thread on code that isn't in this commit stays in the block, and the block says so by name", async () => {
      const requested: string[] = [];
      stubFetch(requested);
      // Head's line 6 was inserted after C1 — the map has no line for it.
      renderScope(C1, C1_DIFF, [makeThread({ id: "T", line: 6, side: "RIGHT" })]);
      const reason = await screen.findByText(/This line isn't in commit c1oid00/);
      expect(reason.className).toBe("unplaced-reason");
      expect(screen.getByText(/1 comment thread on lines not in this view/)).toBeTruthy();
      expect(requested).toEqual(["linemap"]);
    });
  });
});
