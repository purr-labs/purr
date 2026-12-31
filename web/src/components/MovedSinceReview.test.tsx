import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  ChangedSinceReviewEntry,
  DiffResponse,
  MarksPayload,
  MoveComparisonResponse,
  MovedSinceReview,
  MovedSinceReviewPayload,
  WhitespaceMode,
} from "@purr/api-types";
import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import {
  diffKey,
  marksKey,
  movedSinceReviewComparisonKey,
  movedSinceReviewKey,
  movedSinceReviewPrefix,
  movesKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { openSinceNotice, useUi } from "../store.ts";
import { fixtureRef, makeFile, makeMarks, makeSession, resetUi } from "../test/fixtures.tsx";
import { ChangedSinceNotice } from "./ChangedSinceNotice.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { MoveComparison } from "./MoveComparison.tsx";
import { SinceReviewMarkerRow } from "./MoveMarkers.tsx";

const testMarksKey = (scope: string, ws?: WhitespaceMode) => {
  const mode = ws ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  return marksKey(fixtureRef, "unbound", scope, mode);
};

const R = "aaaa111122223333444455556666777788889999";
const SHORT_R = "aaaa111";

const testClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });

const makeWitness = (overrides: Partial<MovedSinceReview> = {}): MovedSinceReview => ({
  id: "w-1",
  reviewedAt: R,
  comparison: { base: R, head: "head-sha" },
  source: { path: "src/old.ts", startLine: 10, endLine: 20 },
  reviewed: [[10, 20]],
  target: { path: "src/new.ts", startLine: 50, endLine: 60 },
  changed: [[50, 60]],
  allChanges: { base: "base-sha", head: "head-sha" },
  anchorLine: 50,
  ...overrides,
});

const comparisonResponse: MoveComparisonResponse = {
  base: R,
  head: "head-sha",
  move: {
    id: "m-1",
    kind: "exact",
    source: { path: "src/old.ts", startLine: 1, endLine: 10 },
    target: { path: "src/new.ts", startLine: 1, endLine: 10 },
  },
  sourceLines: [
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "line 5",
    "line 6",
    "line 7",
    "line 8",
    "line 9",
    "line 10",
  ],
  targetLines: [
    "line 1",
    "line 2",
    "line 3",
    "line 4",
    "line 5",
    "line 6",
    "line 7",
    "line 8",
    "line 9",
    "line 10",
  ],
};

describe("MovedSinceReview — Spec §7 test 14", () => {
  beforeEach(() => {
    resetDismissStackForTests();
    resetUi({ booted: true, pr: fixtureRef, scope: "head" });
    queryClient.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe("Marker wording and visibility", () => {
    it("renders fully reviewed wording and chips", () => {
      const client = testClient();
      const session = makeSession({
        commits: [{ ...makeSession().commits[0]!, oid: R, short: SHORT_R }],
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      const witness = makeWitness({
        source: { path: "config.ts", startLine: 12, endLine: 30 },
        reviewed: [[12, 30]], // 19 of 19
      });

      render(
        <QueryClientProvider client={client}>
          <table>
            <tbody>
              <SinceReviewMarkerRow
                witness={witness}
                columns={4}
                onCompare={vi.fn()}
                onOpenSource={vi.fn()}
              />
            </tbody>
          </table>
        </QueryClientProvider>,
      );

      expect(screen.getByText("Moved from config.ts:12–30")).toBeTruthy();
      expect(screen.getByText("Moved unchanged")).toBeTruthy();
      expect(screen.getByText(`Reviewed at ${SHORT_R}`)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Compare" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Go to source" })).toBeTruthy();
    });

    it("renders 'Moved from lines 4–9' for a same-file witness", () => {
      const client = testClient();
      const session = makeSession({
        commits: [{ ...makeSession().commits[0]!, oid: R, short: SHORT_R }],
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      const witness = makeWitness({
        source: { path: "src/new.ts", startLine: 4, endLine: 9 },
        target: { path: "src/new.ts", startLine: 50, endLine: 60 },
        reviewed: [[4, 9]],
      });

      render(
        <QueryClientProvider client={client}>
          <table>
            <tbody>
              <SinceReviewMarkerRow
                witness={witness}
                columns={4}
                onCompare={vi.fn()}
                onOpenSource={vi.fn()}
              />
            </tbody>
          </table>
        </QueryClientProvider>,
      );

      expect(screen.getByText("Moved from lines 4–9")).toBeTruthy();
      expect(screen.queryByText(/src\/new\.ts/)).toBeNull();
    });

    it("renders partly reviewed wording and chips", () => {
      const client = testClient();
      const session = makeSession({
        commits: [{ ...makeSession().commits[0]!, oid: R, short: SHORT_R }],
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      const witness = makeWitness({
        source: { path: "config.ts", startLine: 12, endLine: 30 },
        reviewed: [[12, 23]], // 12 of 19
      });

      render(
        <QueryClientProvider client={client}>
          <table>
            <tbody>
              <SinceReviewMarkerRow
                witness={witness}
                columns={4}
                onCompare={vi.fn()}
                onOpenSource={vi.fn()}
              />
            </tbody>
          </table>
        </QueryClientProvider>,
      );

      expect(screen.getByText("Moved from config.ts:12–30")).toBeTruthy();
      expect(screen.getByText("Moved unchanged")).toBeTruthy();
      expect(screen.getByText("Partly reviewed · 12 of 19")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Compare" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Go to source" })).toBeTruthy();
    });

    it("marker visibility rule: shown when target changed lines are uncovered, hidden once covered", async () => {
      const client = testClient();
      const session = makeSession({
        headFiles: [makeFile("src/widget.ts")],
        commits: [{ ...makeSession().commits[0]!, oid: R, short: SHORT_R }],
      });
      client.setQueryData(sessionKey(fixtureRef), session);
      queryClient.setQueryData(sessionKey(fixtureRef), session);

      const witness = makeWitness({
        target: { path: "src/widget.ts", startLine: 2, endLine: 3 },
        changed: [[2, 3]],
        anchorLine: 2,
      });

      const payload: MovedSinceReviewPayload = {
        moves: [witness],
        pending: false,
        incomplete: false,
      };
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), payload);
      queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), payload);

      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [],
      });
      queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [],
      });

      const diff: DiffResponse = {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
        files: [
          {
            path: "src/widget.ts",
            displayPath: "src/widget.ts",
            oldPath: null,
            oldBlob: null,
            newBlob: null,
            binary: false,
            additions: 4,
            deletions: 0,
            status: "added",
            hunks: [
              {
                header: "@@ -0,0 +1,4 @@",
                oldStart: 0,
                newStart: 1,
                lines: [
                  { type: "add", oldNumber: null, newNumber: 1, text: "line 1" },
                  { type: "add", oldNumber: null, newNumber: 2, text: "line 2" },
                  { type: "add", oldNumber: null, newNumber: 3, text: "line 3" },
                  { type: "add", oldNumber: null, newNumber: 4, text: "line 4" },
                ],
              },
            ],
          },
        ],
      };
      client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false), diff);
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false),
        diff,
      );

      // Uncovered: marks has no coverage for src/widget.ts
      const uncoveredMarks: MarksPayload = makeMarks(
        {
          "src/widget.ts": {
            newLines: [],
            oldLines: [],
            newOwners: [],
            oldOwners: [],
          },
        },
        { base: "base-sha", head: "head-sha" },
      );
      client.setQueryData(testMarksKey("head"), uncoveredMarks);
      queryClient.setQueryData(testMarksKey("head"), uncoveredMarks);

      resetUi({ path: "src/widget.ts", scope: "head" });

      const { rerender } = render(
        <QueryClientProvider client={client}>
          <DiffPane />
        </QueryClientProvider>,
      );

      // Marker row is present when lines 2-3 are uncovered
      await waitFor(() => {
        expect(document.querySelector(`[data-witness-id="${witness.id}"]`)).toBeTruthy();
      });

      // Now cover all changed lines (lines 2 and 3)
      const coveredMarks: MarksPayload = makeMarks(
        {
          "src/widget.ts": {
            newLines: [2, 3],
            oldLines: [],
            newOwners: [],
            oldOwners: [],
          },
        },
        { base: "base-sha", head: "head-sha" },
      );
      client.setQueryData(testMarksKey("head"), coveredMarks);
      queryClient.setQueryData(testMarksKey("head"), coveredMarks);

      rerender(
        <QueryClientProvider client={client}>
          <DiffPane />
        </QueryClientProvider>,
      );

      // Marker row disappears once covered
      await waitFor(() => {
        expect(document.querySelector(`[data-witness-id="${witness.id}"]`)).toBeNull();
      });
    });

    it("with whitespace hidden and a moved, re-indented block that -w shows as context, no marker is placed", async () => {
      const client = testClient();
      const session = makeSession();
      client.setQueryData(sessionKey(fixtureRef), session);

      const witness = makeWitness({
        id: "w-context-block",
        target: { path: "src/widget.ts", startLine: 2, endLine: 4 },
        changed: [[2, 4]],
        anchorLine: 2,
      });

      const payload: MovedSinceReviewPayload = {
        moves: [witness],
        pending: false,
        incomplete: false,
      };
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), payload);
      queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), payload);

      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [],
      });
      queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [],
      });

      const diff: DiffResponse = {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
        files: [
          {
            path: "src/widget.ts",
            displayPath: "src/widget.ts",
            oldPath: null,
            oldBlob: null,
            newBlob: null,
            binary: false,
            additions: 0,
            deletions: 0,
            status: "modified",
            whitespace: "hidden",
            hunks: [
              {
                header: "@@ -1,4 +1,4 @@",
                oldStart: 1,
                newStart: 1,
                lines: [
                  { type: "context", oldNumber: 1, newNumber: 1, text: "function f() {" },
                  { type: "context", oldNumber: 2, newNumber: 2, text: "    moved 1" },
                  { type: "context", oldNumber: 3, newNumber: 3, text: "    moved 2" },
                  { type: "context", oldNumber: 4, newNumber: 4, text: "    moved 3" },
                ],
              },
            ],
          },
        ],
      };
      client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
        diff,
      );

      const uncoveredMarks: MarksPayload = makeMarks(
        { "src/widget.ts": { newLines: [], oldLines: [], newOwners: [], oldOwners: [] } },
        { base: "base-sha", head: "head-sha" },
      );
      client.setQueryData(testMarksKey("head"), uncoveredMarks);
      queryClient.setQueryData(testMarksKey("head"), uncoveredMarks);

      resetUi({ path: "src/widget.ts", scope: "head", hideWhitespace: true });

      render(
        <QueryClientProvider client={client}>
          <DiffPane />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(document.querySelector(".diff-table")).toBeTruthy();
      });

      expect(document.querySelector(`[data-witness-id="${witness.id}"]`)).toBeNull();
    });

    it("with whitespace hidden and a mixed block, marker anchors at the edited line and clears when covered", async () => {
      resetUi({ path: "src/widget.ts", scope: "head", hideWhitespace: true });
      const client = testClient();
      const session = makeSession();
      client.setQueryData(sessionKey(fixtureRef), session);

      const witness = makeWitness({
        id: "w-mixed",
        target: { path: "src/widget.ts", startLine: 2, endLine: 4 },
        changed: [[2, 4]],
        anchorLine: 2,
      });

      const payload: MovedSinceReviewPayload = {
        moves: [witness],
        pending: false,
        incomplete: false,
      };
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound", "hidden"), payload);
      queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "unbound", "hidden"), payload);

      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [],
      });
      queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [],
      });

      const diff: DiffResponse = {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
        files: [
          {
            path: "src/widget.ts",
            displayPath: "src/widget.ts",
            oldPath: null,
            oldBlob: null,
            newBlob: null,
            binary: false,
            additions: 1,
            deletions: 0,
            status: "modified",
            whitespace: "hidden",
            hunks: [
              {
                header: "@@ -1,4 +1,5 @@",
                oldStart: 1,
                newStart: 1,
                lines: [
                  { type: "context", oldNumber: 1, newNumber: 1, text: "function f() {" },
                  { type: "context", oldNumber: 2, newNumber: 2, text: "    moved 1" },
                  { type: "context", oldNumber: 3, newNumber: 3, text: "    moved 2" },
                  { type: "add", oldNumber: null, newNumber: 4, text: "    edited line" },
                ],
              },
            ],
          },
        ],
      };
      client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
      queryClient.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
        diff,
      );

      const uncoveredMarks: MarksPayload = makeMarks(
        { "src/widget.ts": { newLines: [], oldLines: [], newOwners: [], oldOwners: [] } },
        { base: "base-sha", head: "head-sha" },
      );
      client.setQueryData(testMarksKey("head"), uncoveredMarks);
      queryClient.setQueryData(testMarksKey("head"), uncoveredMarks);

      const { rerender } = render(
        <QueryClientProvider client={client}>
          <DiffPane />
        </QueryClientProvider>,
      );

      // Marker appears, anchored at line 4 (the edited line)
      await waitFor(() => {
        expect(document.querySelector(`[data-witness-id="${witness.id}"]`)).toBeTruthy();
      });

      const markerRow = document.querySelector(`tr[data-witness-id="${witness.id}"]`);
      const row4 = document.querySelector('tr[data-right-key="RIGHT:4"]');
      expect(markerRow?.nextElementSibling).toBe(row4);

      // Now cover line 4
      const coveredMarks: MarksPayload = makeMarks(
        { "src/widget.ts": { newLines: [4], oldLines: [], newOwners: [], oldOwners: [] } },
        { base: "base-sha", head: "head-sha" },
      );
      client.setQueryData(testMarksKey("head"), coveredMarks);
      queryClient.setQueryData(testMarksKey("head"), coveredMarks);

      rerender(
        <QueryClientProvider client={client}>
          <DiffPane />
        </QueryClientProvider>,
      );

      // Marker clears once line 4 is covered
      await waitFor(() => {
        expect(document.querySelector(`[data-witness-id="${witness.id}"]`)).toBeNull();
      });
    });
  });

  describe("Compare placement: collapse, partly reviewed marking, and old place status", () => {
    it("collapses repeated body to first and last lines with 'Show 8 lines you reviewed' (toggleable) when fully reviewed", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-collapse",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
        reviewed: [[1, 10]], // fully reviewed (10 of 10)
        target: { path: "src/new.ts", startLine: 1, endLine: 10 },
      });

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      const session = makeSession({
        commits: [{ ...makeSession().commits[0]!, oid: R, short: SHORT_R }],
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Show 8 lines you reviewed" })).toBeTruthy();
      });

      const showBtn = screen.getByRole("button", { name: "Show 8 lines you reviewed" });
      expect(showBtn.getAttribute("aria-expanded")).toBe("false");

      // Line 1 and Line 10 are visible
      expect(document.querySelector('[data-left-key="LEFT:1"]')).toBeTruthy();
      expect(document.querySelector('[data-left-key="LEFT:10"]')).toBeTruthy();
      // Middle line (line 5) is collapsed initially
      expect(document.querySelector('[data-left-key="LEFT:5"]')).toBeNull();

      // Click to expand
      fireEvent.click(showBtn);

      // All lines are now visible
      await waitFor(() => {
        expect(document.querySelector('[data-left-key="LEFT:5"]')).toBeTruthy();
      });

      const hideBtn = screen.getByRole("button", { name: "Hide lines you reviewed" });
      expect(hideBtn).toBeTruthy();
      expect(hideBtn.getAttribute("aria-expanded")).toBe("true");

      // Click to collapse again
      fireEvent.click(hideBtn);

      await waitFor(() => {
        expect(document.querySelector('[data-left-key="LEFT:5"]')).toBeNull();
      });
      const collapsedAgain = screen.getByRole("button", { name: "Show 8 lines you reviewed" });
      expect(collapsedAgain.getAttribute("aria-expanded")).toBe("false");
    });

    it("the collapsed row reads 'Show 4 lines you reviewed' with aria-expanded='false'; clicking shows body lines and 'Hide lines you reviewed' with aria-expanded='true'; clicking that hides them again; singular label for one line", async () => {
      const client = testClient();
      const witness4 = makeWitness({
        id: "w-collapse-4",
        source: { path: "src/old.ts", startLine: 1, endLine: 6 },
        reviewed: [[1, 6]],
        target: { path: "src/new.ts", startLine: 1, endLine: 6 },
      });
      const comparison4: MoveComparisonResponse = {
        ...comparisonResponse,
        move: {
          ...comparisonResponse.move,
          source: { path: "src/old.ts", startLine: 1, endLine: 6 },
          target: { path: "src/new.ts", startLine: 1, endLine: 6 },
        },
        sourceLines: comparisonResponse.sourceLines.slice(0, 6),
        targetLines: comparisonResponse.targetLines.slice(0, 6),
      };

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness4.id),
        comparison4,
      );
      const session = makeSession({
        commits: [{ ...makeSession().commits[0]!, oid: R, short: SHORT_R }],
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      const { unmount } = render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness4} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Show 4 lines you reviewed" })).toBeTruthy();
      });

      const showBtn = screen.getByRole("button", { name: "Show 4 lines you reviewed" });
      expect(showBtn.getAttribute("aria-expanded")).toBe("false");

      // Lines 2-5 are collapsed
      expect(document.querySelector('[data-left-key="LEFT:3"]')).toBeNull();

      // Click shows body lines and Hide button
      fireEvent.click(showBtn);
      await waitFor(() => {
        expect(document.querySelector('[data-left-key="LEFT:3"]')).toBeTruthy();
      });
      const hideBtn = screen.getByRole("button", { name: "Hide lines you reviewed" });
      expect(hideBtn).toBeTruthy();
      expect(hideBtn.getAttribute("aria-expanded")).toBe("true");

      // Click hides them again
      fireEvent.click(hideBtn);
      await waitFor(() => {
        expect(document.querySelector('[data-left-key="LEFT:3"]')).toBeNull();
      });
      expect(screen.getByRole("button", { name: "Show 4 lines you reviewed" })).toBeTruthy();

      unmount();

      // Singular label test: 3 total lines -> 1 hidden line
      const witness1 = makeWitness({
        id: "w-collapse-1",
        source: { path: "src/old.ts", startLine: 1, endLine: 3 },
        reviewed: [[1, 3]],
        target: { path: "src/new.ts", startLine: 1, endLine: 3 },
      });
      const comparison1: MoveComparisonResponse = {
        ...comparisonResponse,
        move: {
          ...comparisonResponse.move,
          source: { path: "src/old.ts", startLine: 1, endLine: 3 },
          target: { path: "src/new.ts", startLine: 1, endLine: 3 },
        },
        sourceLines: comparisonResponse.sourceLines.slice(0, 3),
        targetLines: comparisonResponse.targetLines.slice(0, 3),
      };
      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness1.id),
        comparison1,
      );

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness1} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Show 1 line you reviewed" })).toBeTruthy();
      });
      const singularBtn = screen.getByRole("button", { name: "Show 1 line you reviewed" });
      expect(singularBtn.getAttribute("aria-expanded")).toBe("false");
    });

    it("marks not-previously-reviewed lines when partly reviewed", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-partial",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
        reviewed: [[1, 5]], // only lines 1-5 reviewed, lines 6-10 not reviewed
        target: { path: "src/new.ts", startLine: 1, endLine: 10 },
      });

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      const session = makeSession({
        commits: [{ ...makeSession().commits[0]!, oid: R, short: SHORT_R }],
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        const notReviewed = document.querySelectorAll('[data-not-previously-reviewed="true"]');
        expect(notReviewed.length).toBeGreaterThan(0);
      });
      expect(screen.getAllByText("Not previously reviewed").length).toBeGreaterThan(0);
    });

    it("old place status variant 1: 'Removal reviewed' when no standing item and analysis complete", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-old-rev",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
      });

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [witness],
        pending: false,
        incomplete: false,
      });

      // No standing changed-since group for src/old.ts
      const session = makeSession({
        summary: { ...makeSession().summary, changedSinceReview: [] },
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("Removal reviewed")).toBeTruthy();
      });
    });

    it("old place status variant 2: 'Removal not yet reviewed' with Mark reviewed button", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-old-notyet",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
      });

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [witness],
        pending: false,
        incomplete: false,
      });

      const entry: ChangedSinceReviewEntry = {
        path: "src/old.ts",
        headPath: null,
        status: "removed",
        lines: 10,
        groups: [
          {
            since: `since:${R}`,
            path: "src/old.ts",
            viewPath: "src/old.ts",
            rows: [{ side: "LEFT", start: 1, end: 10 }],
            viewRows: [{ side: "LEFT", start: 1, end: 10 }],
          },
        ],
      };

      const session = makeSession({
        summary: { ...makeSession().summary, changedSinceReview: [entry] },
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      const markSpy = vi.spyOn(actions, "markOldPlaceReviewed").mockResolvedValue(undefined);

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("Removal not yet reviewed")).toBeTruthy();
      });

      const markBtn = screen.getByRole("button", { name: "Mark reviewed" });
      fireEvent.click(markBtn);

      await waitFor(() => {
        expect(markSpy).toHaveBeenCalledWith(
          entry.groups[0],
          Array.from({ length: 10 }, (_, i) => ({ side: "LEFT", start: i + 1, end: i + 1 })),
          witness.comparison.head,
        );
      });
    });

    it("old place status variant 3: 'Review the removal in Since my review' with Open button when viewPath is null", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-old-nullpath",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
      });

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [witness],
        pending: false,
        incomplete: false,
      });

      const entry: ChangedSinceReviewEntry = {
        path: "src/old.ts",
        headPath: null,
        status: "removed",
        lines: 10,
        groups: [
          {
            since: `since:${R}`,
            path: "src/old.ts",
            viewPath: null, // cannot map to since view
            rows: [{ side: "LEFT", start: 1, end: 10 }],
            viewRows: [],
          },
        ],
      };

      const session = makeSession({
        summary: { ...makeSession().summary, changedSinceReview: [entry] },
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText("Review the removal in Since my review")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
      });
    });
  });

  describe("Mark new place reviewed", () => {
    it("is disabled with 'Nothing to review here in All changes' when changed is empty", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-nochanged",
        changed: [], // empty changed
      });

      client.setQueryData(movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id), {
        base: R,
        head: "head-sha",
        move: {
          id: "m-1",
          kind: "exact",
          source: witness.source,
          target: witness.target,
        },
        sourceLines: ["a"],
        targetLines: ["a"],
      });
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [witness],
        pending: false,
        incomplete: false,
      });
      client.setQueryData(sessionKey(fixtureRef), makeSession());

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        const checkbox = screen.getByRole("checkbox", {
          name: "Nothing to review here in All changes",
        });
        expect(checkbox).toBeTruthy();
        expect(checkbox.hasAttribute("disabled")).toBe(true);
      });
    });

    it("offers nothing where All changes shows no change with whitespace hidden", async () => {
      const client = testClient();
      const witness = makeWitness({ id: "w-ws", changed: [[20, 25]] });
      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      const moves = (changed: [number, number][]) => ({
        moves: [{ ...witness, changed }],
        pending: false,
        incomplete: false,
      });
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), moves([[20, 25]]));
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound", "hidden"), moves([]));
      client.setQueryData(sessionKey(fixtureRef), makeSession());

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );
      const tick = await screen.findByRole<HTMLInputElement>("checkbox", {
        name: "Mark new place reviewed",
      });
      expect(tick.disabled).toBe(false);
      act(() => useUi.setState({ hideWhitespace: true }));
      expect(tick.disabled).toBe(true);
      expect(tick.getAttribute("aria-label")).toBe("Nothing to review here in All changes");
    });

    it("sends head write for changed pinned to allChanges revisions", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-write",
        target: { path: "src/dest.ts", startLine: 20, endLine: 25 },
        changed: [[20, 25]],
        allChanges: { base: "all-changes-base", head: "all-changes-head" },
      });

      client.setQueryData(movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id), {
        base: R,
        head: "head-sha",
        move: {
          id: "m-1",
          kind: "exact",
          source: witness.source,
          target: witness.target,
        },
        sourceLines: ["a"],
        targetLines: ["a"],
      });
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [witness],
        pending: false,
        incomplete: false,
      });
      // Session has different head from allChanges to verify M2
      const session = makeSession({
        head: "different-session-head",
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      const batchSpy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue({
        base: "all-changes-base",
        head: "all-changes-head",
        coverage: {},
        files: [],
        summary: makeSession().summary,
        views: [],
        transactionId: "tx-123",
        blocked: [],
        removedLines: 0,
        committed: 1,
        at: 1,
        epoch: 1,
        undoTop: null,
        identities: {},
        mode: "shown",
      });
      const undoSpy = vi.spyOn(actions, "offerUndo").mockImplementation(() => {});

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      const checkbox = await screen.findByRole("checkbox", {
        name: "Mark new place reviewed",
      });
      fireEvent.click(checkbox);

      await waitFor(() => {
        expect(batchSpy).toHaveBeenCalledWith(
          [{ path: "src/dest.ts", side: "RIGHT", start: 20, end: 25, on: true }],
          {
            scope: "head",
            mode: "shown",
            expectedBase: "all-changes-base",
            expectedHead: "all-changes-head",
          },
        );
      });
      expect(undoSpy).toHaveBeenCalledWith(fixtureRef, "Marked reviewed", "tx-123");
    });

    describe("while something of it is not read", () => {
      const witness = makeWitness({
        id: "w-part",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
        changed: [[20, 25]],
      });
      const answer: MovedSinceReviewPayload = {
        moves: [witness],
        pending: false,
        incomplete: false,
      };
      const group = {
        since: `since:${R}`,
        path: "src/old.ts",
        viewPath: "src/old.ts",
        rows: [{ side: "LEFT" as const, start: 1, end: 10 }],
        viewRows: [{ side: "LEFT" as const, start: 1, end: 10 }],
      };

      /** Renders the comparison over a server that answers `respond`, with what `seed` puts there. */
      const show = (respond: () => Promise<Response>, seed: (client: QueryClient) => void) => {
        vi.spyOn(globalThis, "fetch").mockImplementation(respond);
        const client = testClient();
        const entry: ChangedSinceReviewEntry = {
          path: "src/old.ts",
          headPath: null,
          status: "removed",
          lines: 10,
          groups: [group],
        };
        const { summary } = makeSession();
        client.setQueryData(
          sessionKey(fixtureRef),
          makeSession({ summary: { ...summary, changedSinceReview: [entry] } }),
        );
        seed(client);
        const writes = {
          batch: vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined),
          old: vi.spyOn(actions, "markOldPlaceReviewed").mockResolvedValue(undefined),
        };
        render(
          <QueryClientProvider client={client}>
            <MoveComparison witness={witness} onClose={vi.fn()} />
          </QueryClientProvider>,
        );
        return writes;
      };
      const never = () => new Promise<Response>(() => {});
      const refuse = () =>
        Promise.resolve(new Response(JSON.stringify({ error: "no" }), { status: 400 }));
      const seedComparison = (client: QueryClient): void => {
        client.setQueryData(
          movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
          comparisonResponse,
        );
      };
      const seedAnswer = (client: QueryClient): void => {
        client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), answer);
      };

      it.each([
        ["is still read", never, "Still reading what All changes has here"],
        ["cannot be read", refuse, "Couldn't read what All changes has here"],
      ])(
        "marks no line of the other whitespace setting while its own %s",
        async (_, respond, why) => {
          const { batch } = show(respond, (client) => {
            seedComparison(client);
            seedAnswer(client);
          });
          const tick = await screen.findByRole<HTMLInputElement>("checkbox", {
            name: "Mark new place reviewed",
          });
          act(() => useUi.setState({ hideWhitespace: true }));
          await waitFor(() => expect(tick.getAttribute("aria-label")).toBe(why));
          expect(tick.disabled).toBe(true);
          fireEvent.click(tick);
          expect(batch).not.toHaveBeenCalled();
        },
      );

      it.each([
        [true, "Still reading what All changes has here"],
        [false, "Couldn't read what All changes has here"],
      ])("marks nothing where the answer has no such move (pending: %s)", async (pending, why) => {
        const { batch } = show(never, (client) => {
          seedComparison(client);
          client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
            ...answer,
            moves: [],
            pending,
          });
        });
        const tick = await screen.findByRole<HTMLInputElement>("checkbox", { name: why });
        expect(tick.disabled).toBe(true);
        fireEvent.click(tick);
        expect(batch).not.toHaveBeenCalled();
      });

      it.each([
        ["is still read", never, "Loading comparison"],
        ["cannot be read", refuse, "Comparison is stale"],
      ])("marks neither place while the comparison %s", async (_, respond, status) => {
        const { batch, old } = show(respond, seedAnswer);
        await screen.findByText(status, { exact: false });
        const tick = screen.getByRole<HTMLInputElement>("checkbox", {
          name: "There is no comparison to look at yet",
        });
        const mark = screen.getByRole<HTMLButtonElement>("button", { name: "Mark reviewed" });
        expect([tick.disabled, mark.disabled]).toEqual([true, true]);
        fireEvent.click(tick);
        fireEvent.click(mark);
        expect(batch).not.toHaveBeenCalled();
        expect(old).not.toHaveBeenCalled();
        expect(screen.getByRole<HTMLButtonElement>("button", { name: "Close" }).disabled).toBe(
          false,
        );
      });
    });
  });

  describe("Compare defaults and design language discipline", () => {
    it("Compare since-review opens at 3 lines", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-context-default",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
        reviewed: [[1, 10]],
        target: { path: "src/new.ts", startLine: 1, endLine: 10 },
      });

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      client.setQueryData(sessionKey(fixtureRef), makeSession());

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        const btn3 = screen.getByRole("button", { name: "3 lines" });
        expect(btn3.getAttribute("aria-pressed")).toBe("true");
      });
    });

    it("no element in the since-review components has a style attribute", async () => {
      const client = testClient();
      const witness = makeWitness({
        id: "w-style-audit",
        source: { path: "src/old.ts", startLine: 1, endLine: 10 },
        reviewed: [[1, 10]],
        target: { path: "src/new.ts", startLine: 1, endLine: 10 },
      });

      client.setQueryData(
        movedSinceReviewComparisonKey(fixtureRef, "unbound", witness.id),
        comparisonResponse,
      );
      client.setQueryData(sessionKey(fixtureRef), makeSession());

      const { container } = render(
        <QueryClientProvider client={client}>
          <table>
            <tbody>
              <SinceReviewMarkerRow witness={witness} columns={4} />
            </tbody>
          </table>
          <MoveComparison witness={witness} onClose={vi.fn()} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Show 8 lines you reviewed" })).toBeTruthy();
      });

      const dialog = document.querySelector("[data-move-comparison-dialog]");
      expect(dialog).toBeTruthy();
      expect(dialog?.querySelectorAll("[style]").length).toBe(0);
      expect(container.querySelectorAll("[style]").length).toBe(0);
    });
  });

  describe("Changed-since notice: Moved to row and footer lines", () => {
    it("renders 'Moved to <path>:<start>–<end>' with Compare button when group LEFT rows intersect witness source", async () => {
      const client = testClient();
      const witness = makeWitness({
        reviewedAt: R,
        source: { path: "src/widget.ts", startLine: 12, endLine: 20 },
        target: { path: "src/dest.ts", startLine: 50, endLine: 58 },
      });

      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [witness],
        pending: false,
        incomplete: false,
      });

      const entry: ChangedSinceReviewEntry = {
        path: "src/widget.ts",
        headPath: null,
        status: "removed",
        lines: 5,
        groups: [
          {
            since: `since:${R}`,
            path: "src/widget.ts",
            viewPath: "src/widget.ts",
            rows: [{ side: "LEFT", start: 14, end: 16 }], // intersects 12..20
            viewRows: [{ side: "LEFT", start: 14, end: 16 }],
          },
        ],
      };

      const session = makeSession({
        summary: { ...makeSession().summary, changedSinceReview: [entry] },
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      render(
        <QueryClientProvider client={client}>
          <ChangedSinceNotice />
        </QueryClientProvider>,
      );

      act(() => openSinceNotice());

      await waitFor(() => {
        expect(
          screen.getByText(
            (_, element) =>
              element?.tagName.toLowerCase() === "span" &&
              element.textContent === "Moved to src/dest.ts:50–58",
          ),
        ).toBeTruthy();
        expect(screen.getByRole("button", { name: "Compare" })).toBeTruthy();
      });
    });

    it("footer renders 'Looking for moved code…' when pending: true", async () => {
      const client = testClient();
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [],
        pending: true,
        incomplete: false,
      });

      const entry: ChangedSinceReviewEntry = {
        path: "src/widget.ts",
        headPath: null,
        status: "removed",
        lines: 2,
        groups: [],
      };

      const session = makeSession({
        summary: { ...makeSession().summary, changedSinceReview: [entry] },
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      render(
        <QueryClientProvider client={client}>
          <ChangedSinceNotice />
        </QueryClientProvider>,
      );

      act(() => openSinceNotice());

      await waitFor(() => {
        expect(screen.getByText("Looking for moved code…")).toBeTruthy();
      });
    });

    it("footer renders 'Some reviews were not checked for moved code' when incomplete: true", async () => {
      const client = testClient();
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [],
        pending: false,
        incomplete: true,
      });

      const entry: ChangedSinceReviewEntry = {
        path: "src/widget.ts",
        headPath: null,
        status: "removed",
        lines: 2,
        groups: [],
      };

      const session = makeSession({
        summary: { ...makeSession().summary, changedSinceReview: [entry] },
      });
      client.setQueryData(sessionKey(fixtureRef), session);

      render(
        <QueryClientProvider client={client}>
          <ChangedSinceNotice />
        </QueryClientProvider>,
      );

      act(() => openSinceNotice());

      await waitFor(() => {
        expect(screen.getByText("Some reviews were not checked for moved code")).toBeTruthy();
      });
    });
  });

  describe("404 handling", () => {
    it("a 404 from compare endpoint closes dialog and refetches moves/since-review", async () => {
      const client = testClient();
      const session = makeSession();
      client.setQueryData(sessionKey(fixtureRef), session);
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      const witness = makeWitness({ id: "w-404" });
      const onClose = vi.fn();

      vi.spyOn(globalThis, "fetch").mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "Not Found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
        ),
      );

      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

      render(
        <QueryClientProvider client={client}>
          <MoveComparison witness={witness} onClose={onClose} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(onClose).toHaveBeenCalled();
      });
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: movedSinceReviewPrefix(fixtureRef, "unbound"),
      });
    });
  });
});
