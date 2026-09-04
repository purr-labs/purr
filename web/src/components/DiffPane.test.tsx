import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { ReviewPayload } from "@purr/api-types";

import { reviewKey, sessionKey } from "../queries.ts";
import {
  emptyReview,
  fixtureRef,
  makeComment,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { DiffPane, openComposer } from "./DiffPane.tsx";

/** `queries.ts`'s `prKey` isn't exported; the diff query key mirrors it directly. */
const prKey = "octo/purr#7";

const renderDiffPane = (diffData: unknown, review: ReviewPayload = emptyReview): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, true], diffData);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<DiffPane />, { wrapper });
};

describe("DiffPane whitespace-only empty state", () => {
  beforeEach(() =>
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true }),
  );

  it("shows a distinct message when hiding whitespace emptied the diff", () => {
    renderDiffPane({ files: [], whitespaceOnly: true });
    expect(screen.getByText("Only whitespace changes (hidden)")).toBeTruthy();
  });

  it("falls back to the generic empty message for a genuinely diff-less file", () => {
    renderDiffPane({ files: [], whitespaceOnly: false });
    expect(screen.getByText("No textual diff for this file")).toBeTruthy();
  });
});

/** One unified-view file: a context line (5/7) between a del (4) and an add (8). */
const DIFF_WITH_CONTEXT = {
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      displayPath: "src/widget.ts",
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
            { type: "del", oldNumber: 4, newNumber: null, text: "gone" },
            { type: "context", oldNumber: 5, newNumber: 7, text: "unchanged" },
            { type: "add", oldNumber: null, newNumber: 8, text: "fresh" },
          ],
        },
      ],
    },
  ],
};

describe("DiffPane unified view anchoring", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("renders a LEFT-side thread anchored to a context line (via its old number)", () => {
    // GitHub threads with diffSide LEFT on unchanged lines have no del row to
    // live on — the context row representing that old number must host them.
    const review = makeReview({
      threads: [
        makeThread({
          side: "LEFT",
          line: 5,
          originalLine: 5,
          comments: [makeComment({ body: "left-side note on a context line" })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText("left-side note on a context line")).toBeTruthy();
  });

  it("renders a composer opened on a context row whichever side it targets", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    // The LEFT gutter of a context row anchors RIGHT:newNumber (GitHub's
    // unified normalization) — a composer at RIGHT:7 renders on that row.
    act(() => openComposer("RIGHT", 7));
    expect(useUi.getState().composer).toEqual({ side: "RIGHT", line: 7 });
    expect(screen.getByText("New comment on line 7")).toBeTruthy();
  });

  it("never leaves a LEFT composer on a del row unrenderable", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("LEFT", 4));
    expect(screen.getByText("New comment on line 4")).toBeTruthy();
  });
});
