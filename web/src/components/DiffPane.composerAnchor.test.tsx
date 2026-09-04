// F4: the composer posts HEAD line numbers, whatever scope it is opened in.
// GitHub anchors every review comment at the PR head; a row of a commit
// scope's diff is numbered in THAT commit's blob, so posting its number as-is
// recorded the wrong line — and, under content placement, the new thread then
// appeared on a different row than the one clicked. The composer now
// translates through the same blob line map (`resolveHeadAnchor`), and
// refuses when the line is not part of the PR's current diff.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { LineMapPayload, ReviewPayload } from "@purr/api-types";

import { NOT_AT_HEAD_TOAST } from "../actions.ts";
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
import { useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const prKey = "octo/purr#7";
const C1 = "c1oid";
const PATH = "src/widget.ts";

// Head inserted two lines after C1's line 1, and deleted C1's line 6.
//   C1 line 5 ("clicked") → head line 7;  C1 line 6 ("doomed") → gone at head.
const C1_TO_HEAD: LineMapPayload = {
  status: "mapped",
  hunks: [
    { fromStart: 1, fromCount: 0, toStart: 2, toCount: 2 },
    { fromStart: 6, fromCount: 1, toStart: 8, toCount: 0 },
  ],
};
const HEAD_TO_C1: LineMapPayload = {
  status: "mapped",
  hunks: [
    { fromStart: 2, fromCount: 2, toStart: 1, toCount: 0 },
    { fromStart: 7, fromCount: 0, toStart: 6, toCount: 1 },
  ],
};

/** C1's own diff (parent..C1): numbered in C1's blob. */
const C1_DIFF = {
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
          header: "",
          oldStart: 4,
          newStart: 4,
          lines: [
            { type: "context", oldNumber: 4, newNumber: 4, text: "a" },
            { type: "add", oldNumber: null, newNumber: 5, text: "clicked" },
            { type: "context", oldNumber: 5, newNumber: 6, text: "doomed" },
          ],
        },
      ],
    },
  ],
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

interface Posted {
  url: string;
  body: Record<string, unknown>;
}

/**
 * A fetch stub for the two requests this flow makes: the line map (answered by
 * DIRECTION — `from=` tells which way) and the comment POST, which answers
 * with a review payload holding the new thread at the line GitHub was told.
 */
const stubFetch = (posted: Posted[]): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/linemap?")) {
        const from = new URL(url, "http://x").searchParams.get("from");
        const payload = from === C1 ? C1_TO_HEAD : HEAD_TO_C1;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
      }
      if (url.endsWith("/review/comments") && init?.method === "POST") {
        // oxlint-disable-next-line no-unsafe-type-assertion -- test-side parse of our own JSON body
        const body = JSON.parse(typeof init.body === "string" ? init.body : "{}") as Record<
          string,
          unknown
        >;
        posted.push({ url, body });
        const review: ReviewPayload = makeReview({
          threads: [
            makeThread({
              id: "PRRT_new",
              path: String(body.path),
              line: Number(body.line),
              startLine: body.startLine === undefined ? null : Number(body.startLine),
              originalLine: Number(body.line),
              originalCommit: "head-sha",
              side: "RIGHT",
            }),
          ],
        });
        return Promise.resolve({ ok: true, json: () => Promise.resolve(review) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
    }),
  );
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderInCommitScope = (): void => {
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(labelsKey(fixtureRef), emptyLabels);
  queryClient.setQueryData(["diff", prKey, C1, PATH, 3, true], C1_DIFF);
  render(<DiffPane />, { wrapper });
};

const commentButtonOnRow = (rightKey: string): HTMLElement => {
  const row = document.querySelector(`tr[data-right-key="${rightKey}"]`);
  const button = row?.querySelector<HTMLElement>("button.comment-button");
  if (!button) throw new Error(`no comment button on ${rightKey}`);
  return button;
};

describe("composer posts head line numbers from a commit scope", () => {
  beforeEach(() => {
    resetUi({ scope: C1, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("translates the clicked C1 row (line 5) to its head line (7) and the new thread lands on the clicked row", async () => {
    const posted: Posted[] = [];
    stubFetch(posted);
    renderInCommitScope();
    await screen.findByText("clicked");
    fireEvent.click(commentButtonOnRow("RIGHT:5"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "from a commit scope" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    // GitHub is told the HEAD line, under the HEAD path.
    expect(posted[0]!.body).toMatchObject({ path: PATH, side: "RIGHT", line: 7 });
    expect(posted[0]!.body.startLine).toBeUndefined();
    // …and the thread GitHub hands back (line 7 at head) renders under the
    // row that was clicked (C1's line 5), via the head→C1 map.
    await waitFor(() => {
      const row = document.querySelector('tr[data-right-key="RIGHT:5"]');
      const next = row?.nextElementSibling;
      expect(next?.classList.contains("comment-row")).toBe(true);
      expect(next?.textContent).toContain("a comment");
    });
    expect(useUi.getState().toast).toBeNull();
  });

  it("refuses a row whose line is not in the PR's current diff — no POST, an honest toast, draft kept", async () => {
    const posted: Posted[] = [];
    stubFetch(posted);
    renderInCommitScope();
    await screen.findByText("doomed");
    fireEvent.click(commentButtonOnRow("RIGHT:6"));
    const textarea = screen.getByPlaceholderText("Leave a comment…");
    fireEvent.change(textarea, { target: { value: "on a line head no longer has" } });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(useUi.getState().toast).toBe(NOT_AT_HEAD_TOAST));
    expect(posted).toEqual([]);
    // The composer stays open with the draft, so nothing typed is lost.
    expect(screen.getByPlaceholderText("Leave a comment…")).toBe(textarea);
    expect(useUi.getState().composer).toEqual({ side: "RIGHT", line: 6 });
  });
});
