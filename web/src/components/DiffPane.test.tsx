import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { ReviewPayload } from "@purr/api-types";

import type { LabelsPayload } from "@purr/api-types";

import { labelsKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyLabels,
  emptyReview,
  fixtureRef,
  makeComment,
  makeLabel,
  makeLabels,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { openLabelForm, useUi } from "../store.ts";
import { DiffPane, openComposer } from "./DiffPane.tsx";

/** `queries.ts`'s `prKey` isn't exported; the diff query key mirrors it directly. */
const prKey = "octo/purr#7";

const renderDiffPane = (
  diffData: unknown,
  review: ReviewPayload = emptyReview,
  labels: LabelsPayload = emptyLabels,
): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(labelsKey(fixtureRef), labels);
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

describe("DiffPane labels", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    // `createLabel` reads the session off the actions module's own query
    // client singleton (imperative reads/writes, not the render tree's), so
    // it needs seeding independently of `renderDiffPane`'s per-test client.
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("renders a chip for a label resolved to the current file and scope", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([makeLabel({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    expect(screen.getByText(/needs-tests/)).toBeTruthy();
  });

  it("renders a chip by blob match even when `resolved.scope` names a different scope", () => {
    // `resolved` only records ONE canonical scope (head, when the blob is
    // there) — a label whose blob is untouched between an earlier commit and
    // head still applies to BOTH, and chip visibility is keyed off the blob
    // actually on screen, not off `resolved.scope`.
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([
        makeLabel({
          name: "still-here",
          side: "RIGHT",
          line: 8,
          blobSha: "blob-src/widget.ts", // matches makeSession()'s head blob for this path
          resolved: { scope: "some-other-commit", path: "src/widget.ts" },
        }),
      ]),
    );
    expect(screen.getByText(/still-here/)).toBeTruthy();
  });

  it("does not render a chip whose blob doesn't match the file's blob in the current scope", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([
        makeLabel({
          name: "elsewhere",
          side: "RIGHT",
          line: 8,
          blobSha: "some-unrelated-blob",
          resolved: { scope: "head", path: "src/widget.ts" },
        }),
      ]),
    );
    expect(screen.queryByText(/elsewhere/)).toBeNull();
  });

  it("opening the label form and submitting a name posts a new label and closes the form", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const created = makeLabel({ id: "new-label", name: "follow up", side: "RIGHT", line: 8 });
    const fetchSpy = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/labels") && init?.method === "POST") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeLabels([created])),
        });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchSpy);

    act(() => openLabelForm("RIGHT", 8));
    expect(screen.getByPlaceholderText("Name (required)")).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("Name (required)"), {
      target: { value: "follow up" },
    });
    fireEvent.click(screen.getByText("Add label"));

    await waitFor(() => expect(useUi.getState().labelForm).toBeNull());
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/labels"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("Escape closes the label form without posting anything", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openLabelForm("RIGHT", 8));
    fireEvent.keyDown(screen.getByPlaceholderText("Name (required)"), { key: "Escape" });
    expect(useUi.getState().labelForm).toBeNull();
  });

  it("renders a LEFT-side label anchored to a context line (via its old number)", () => {
    // Mirrors the LEFT-side-thread test above: a context row has no del row
    // to live on in unified view, so LEFT labels must render on the context
    // row itself, keyed by the OLD line number (5), not the normalized
    // RIGHT:7 the row's gutter cells anchor comments to.
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([makeLabel({ name: "old-side-note", side: "LEFT", line: 5 })]),
    );
    expect(screen.getByText(/old-side-note/)).toBeTruthy();
  });

  it("gives a unified context row a LEFT scroll/flash anchor distinct from its RIGHT one", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const row = document.querySelector('[data-left-key="LEFT:5"]');
    expect(row).toBeTruthy();
    expect(row?.getAttribute("data-right-key")).toBe("RIGHT:7");
  });

  it("flashes a context row for a LEFT-anchored jump even though its gutter cells are both RIGHT-keyed", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => useUi.setState({ flashLine: "LEFT:5" }));
    const row = document.querySelector('[data-left-key="LEFT:5"]');
    expect(row?.className).toContain("label-flash");
  });

  it("toasts when the flash target's line isn't rendered in the current diff, instead of silently no-oping", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    // No row anywhere carries this key — out of range for this diff/context.
    act(() => useUi.setState({ flashLine: "RIGHT:99999" }));
    expect(useUi.getState().toast).toMatch(/not visible/i);
  });
});

describe("DiffPane label chip popover dismissal", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("Escape closes an open chip popover", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([makeLabel({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    expect(document.querySelector(".label-popover")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".label-popover")).toBeNull();
  });

  it("a pointerdown outside the popover closes it", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([makeLabel({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    expect(document.querySelector(".label-popover")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(document.querySelector(".label-popover")).toBeNull();
  });

  it("a pointerdown INSIDE the popover does not close it", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([makeLabel({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    const popover = document.querySelector(".label-popover");
    expect(popover).toBeTruthy();
    if (popover) fireEvent.pointerDown(popover);
    expect(document.querySelector(".label-popover")).toBeTruthy();
  });
});
