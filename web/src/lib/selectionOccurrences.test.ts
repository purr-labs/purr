// Note: jsdom's `Selection.toString()` is purely DOM-based and ignores CSS
// `user-select: none`, so browser-level exclusion of `.marker` from a drag
// selection's `toString()` cannot be exercised in jsdom (the TreeWalker's own
// `.marker` / `.chip-cluster` exclusion is tested below).

import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup as cleanupRender, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prReadScope } from "./prRef.ts";
import { BlobPane } from "../components/BlobPane.tsx";
import { CommitViewer } from "../components/CommitViewer.tsx";
import { DiffPane } from "../components/DiffPane.tsx";
import * as MoveUI from "../components/MoveMarkers.tsx";
import { initialLayout, openSplit } from "./panels.ts";
import {
  blobKey,
  checkAnnotationsKey,
  repoCommitDetailKey,
  repoCommitDiffKey,
  diffKey,
  marksKey,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { openBlobPanel, projectFind, useUi, type OccurrenceState } from "../store.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
  seedSession as seedSessionFixture,
} from "../test/fixtures.tsx";
import { selectionQuery } from "./findKeys.ts";
import {
  RESTORE_ONLY_KEY,
  SELECTION_DEBOUNCE_MS,
  cellAt,
  codeCellOf,
  findOccurrenceOffsets,
  isIdentifierTerm,
  occurrenceKeyForCell,
  occurrenceKeyForText,
  occurrenceSegments,
  occurrenceSegmentsForKey,
  qualifySelectionTerm,
  restoreSelectionInCell,
  setupSelectionOccurrences,
} from "./selectionOccurrences.ts";
import { useSplitSelectionIsolation } from "./useSplitSelectionIsolation.ts";

const selectRange = (
  startNode: Node,
  startOffset: number,
  endNode: Node = startNode,
  endOffset: number = startNode.textContent?.length ?? 0,
): Range => {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
};

describe("selectionOccurrences pure matcher", () => {
  describe("qualifySelectionTerm", () => {
    it("rejects strings shorter than 2 or longer than 200 characters", () => {
      expect(qualifySelectionTerm("")).toBeNull();
      expect(qualifySelectionTerm("a")).toBeNull();
      expect(qualifySelectionTerm("x".repeat(201))).toBeNull();
      expect(qualifySelectionTerm("ab")).toEqual({ term: "ab", wholeWord: true });
      expect(qualifySelectionTerm("x".repeat(200))).toEqual({
        term: "x".repeat(200),
        wholeWord: true,
      });
    });

    it("rejects whitespace-only strings and strings containing newlines", () => {
      expect(qualifySelectionTerm("  ")).toBeNull();
      expect(qualifySelectionTerm("\t\t")).toBeNull();
      expect(qualifySelectionTerm("foo\nbar")).toBeNull();
      expect(qualifySelectionTerm("foo\rbar")).toBeNull();
    });

    it("preserves leading and trailing whitespace without trimming", () => {
      expect(qualifySelectionTerm(" foo ")).toEqual({
        term: " foo ",
        wholeWord: false,
      });
      expect(qualifySelectionTerm("  a")).toEqual({
        term: "  a",
        wholeWord: false,
      });
    });

    it("marks identifier-ish words as wholeWord only when wordBounded is true", () => {
      expect(isIdentifierTerm("fooBar_123$")).toBe(true);
      expect(isIdentifierTerm("λValue")).toBe(true);
      expect(isIdentifierTerm("foo.bar")).toBe(false);
      expect(isIdentifierTerm("a + b")).toBe(false);
      expect(isIdentifierTerm("===")).toBe(false);

      expect(qualifySelectionTerm("my_var$1", true)).toEqual({
        term: "my_var$1",
        wholeWord: true,
      });
      expect(qualifySelectionTerm("my_var$1", false)).toEqual({
        term: "my_var$1",
        wholeWord: false,
      });
      expect(qualifySelectionTerm("a.b", true)).toEqual({
        term: "a.b",
        wholeWord: false,
      });
    });
  });

  describe("findOccurrenceOffsets", () => {
    it("matches whole words only when the term is an identifier", () => {
      const line = "const foo = foobar + barfoo + _foo + foo$ + (foo) + foo;";
      expect(findOccurrenceOffsets(line, "foo")).toEqual([
        { start: 6, end: 9 },
        { start: 45, end: 48 },
        { start: 52, end: 55 },
      ]);
    });

    it("matches substrings when wholeWord is false", () => {
      const line = "a.b() + xx_a.b_yy + a.b";
      expect(findOccurrenceOffsets(line, "a.b")).toEqual([
        { start: 0, end: 3 },
        { start: 11, end: 14 },
        { start: 20, end: 23 },
      ]);
      expect(findOccurrenceOffsets("const token = tok + tokenExtra;", "tok", false)).toEqual([
        { start: 6, end: 9 },
        { start: 14, end: 17 },
        { start: 20, end: 23 },
      ]);
    });

    it("is strictly case-sensitive and treats regex metacharacters literally", () => {
      expect(findOccurrenceOffsets("Foo foo FOO Foo", "Foo")).toEqual([
        { start: 0, end: 3 },
        { start: 12, end: 15 },
      ]);
      expect(findOccurrenceOffsets("a.*b + axb + a.*b[0]", "a.*b")).toEqual([
        { start: 0, end: 4 },
        { start: 13, end: 17 },
      ]);
    });

    it("respects Unicode and astral-plane word boundaries for whole-word identifier matches", () => {
      expect(findOccurrenceOffsets("πr + 2*πr + αβπr", "πr")).toEqual([
        { start: 0, end: 2 },
        { start: 7, end: 9 },
      ]);
      expect(findOccurrenceOffsets("𝐀foo + foo𝐀 + (foo)", "foo")).toEqual([{ start: 17, end: 20 }]);
    });
  });

  describe("occurrenceSegments & occurrenceKeyForText", () => {
    it("returns reference-stable segments per (text, term, wholeWord) and respects wholeWord", () => {
      expect(occurrenceSegments("const foo = foobar;", "")).toEqual([]);
      expect(occurrenceSegmentsForKey("const foo = foobar;", "")).toEqual([]);
      const whole = occurrenceSegments("const foo = foobar + foo;", "foo", true);
      expect(whole).toEqual([
        { start: 6, end: 9 },
        { start: 21, end: 24 },
      ]);
      expect(occurrenceSegments("const foo = foobar + foo;", "foo", true)).toBe(whole);
      expect(occurrenceSegmentsForKey("const foo = foobar + foo;", "1:foo")).toBe(whole);

      const sub = occurrenceSegments("const foo = foobar + foo;", "foo", false);
      expect(sub).toEqual([
        { start: 6, end: 9 },
        { start: 12, end: 15 },
        { start: 21, end: 24 },
      ]);
      expect(occurrenceSegments("const foo = foobar + foo;", "foo", false)).toBe(sub);
      expect(occurrenceSegmentsForKey("const foo = foobar + foo;", "0:foo")).toBe(sub);
    });

    it("occurrenceKeyForText and occurrenceKeyForCell return slotKey for matching lines and RESTORE_ONLY_KEY for the at row when cleared by Escape", () => {
      const occWhole: OccurrenceState = {
        term: "foo",
        wholeWord: true,
        slotKey: "1:foo",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 1,
          textLength: 14,
          anchorOffset: 6,
          focusOffset: 9,
        },
      };
      expect(occurrenceKeyForText(null, "const foo = 1;")).toBe("");
      expect(occurrenceKeyForText(occWhole, "const foo = 1;")).toBe("1:foo");
      expect(occurrenceKeyForText(occWhole, "const foobar = 1;")).toBe("");
      expect(occurrenceKeyForText(occWhole, "const bar = 1;")).toBe("");

      const occCleared: OccurrenceState = {
        term: "",
        wholeWord: false,
        slotKey: "",
        at: occWhole.at,
      };
      expect(occurrenceKeyForText(occCleared, "const foo = 1;")).toBe("");
      expect(
        occurrenceKeyForCell(occCleared, "const foo = 1;", {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 1,
        }),
      ).toBe(RESTORE_ONLY_KEY);
      expect(
        occurrenceKeyForCell(occCleared, "const foo = 1;", {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 2,
        }),
      ).toBe("");
      expect(occurrenceSegmentsForKey("const foo = 1;", RESTORE_ONLY_KEY)).toEqual([]);

      const occSub: OccurrenceState = {
        term: "foo",
        wholeWord: false,
        slotKey: "0:foo",
        at: {
          kind: "diff",
          pane: "commit-main",
          path: "a.ts",
          side: "LEFT",
          line: 3,
          textLength: 17,
          anchorOffset: 6,
          focusOffset: 9,
        },
      };
      expect(occurrenceKeyForText(occSub, "const foobar = 1;")).toBe("0:foo");
    });

    it("cellAt reads structured identity (including panel, textLength, and offsets) from diff and blob table/row attributes", () => {
      const host = document.createElement("div");
      host.innerHTML = `
        <div data-panel-id="split-1"><table data-path="a.ts"><tr data-left-key="LEFT:7"><td id="diff-cell" data-code-cell data-side="LEFT"></td></tr></table></div>
        <div data-panel-id="commit-tab-1"><table data-commit="abc1234" data-path="a.ts"><tr data-right-key="RIGHT:3"><td id="commit-cell" data-code-cell data-side="RIGHT"></td></tr></table></div>
        <table data-panel-id="blob-2" data-path="a.ts" data-rev="rev1"><tr><td id="blob-cell" data-code-cell data-line="9"></td></tr></table>
      `;
      expect(cellAt(host.querySelector<HTMLElement>("#diff-cell")!, 20, 2, 7)).toEqual({
        kind: "diff",
        pane: "split-1",
        path: "a.ts",
        side: "LEFT",
        line: 7,
        textLength: 20,
        anchorOffset: 2,
        focusOffset: 7,
      });
      expect(cellAt(host.querySelector<HTMLElement>("#commit-cell")!, 15, 10, 4)).toEqual({
        kind: "diff",
        pane: "commit-tab-1",
        path: "a.ts",
        side: "RIGHT",
        line: 3,
        textLength: 15,
        anchorOffset: 10,
        focusOffset: 4,
      });
      expect(cellAt(host.querySelector<HTMLElement>("#blob-cell")!, 12, 0, 5)).toEqual({
        kind: "blob",
        panelId: "blob-2",
        path: "a.ts",
        rev: "rev1",
        line: 9,
        textLength: 12,
        anchorOffset: 0,
        focusOffset: 5,
      });
    });

    it("restoreSelectionInCell skips restore if the line's walked text length changed (refresh)", () => {
      const cell = document.createElement("td");
      cell.setAttribute("data-code-cell", "");
      cell.innerHTML = '<div class="code-body"><span>const refreshedLongerLine = 1;</span></div>';
      window.getSelection()?.removeAllRanges();
      // Recorded length was 14, but refreshed line is 30 chars -> skip restore
      restoreSelectionInCell(cell, 6, 11, 14);
      expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
    });
  });
});

describe("selectionOccurrences settle & store lifecycle", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    resetUi();
    host = document.createElement("div");
    document.body.appendChild(host);
    window.getSelection()?.removeAllRanges();
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    host.remove();
    resetUi();
    vi.useRealTimers();
  });

  it("publishes term, wholeWord, and at (with offsets) on mouseup+frame, nothing during mousedown-drag, and avoids store churn", () => {
    host.innerHTML = `
      <div data-panel-id="main">
        <section class="file-section" data-section-path="a.ts">
          <table class="diff-table split" data-path="a.ts">
            <tbody>
              <tr data-left-key="LEFT:1" data-right-key="RIGHT:1">
                <td class="num" data-side="LEFT">1</td>
                <td class="code left" data-code-cell data-side="LEFT">
                  <div class="code-body"><span id="a-left">const token = token + tokenExtra;</span></div>
                </td>
                <td class="num" data-side="RIGHT">1</td>
                <td class="code right" data-code-cell data-side="RIGHT">
                  <div class="code-body"><span id="a-right">const token = 1;</span></div>
                </td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
    `;

    const cleanup = setupSelectionOccurrences();
    try {
      const aLeftText = host.querySelector("#a-left")!.firstChild!;
      let storeNotifications = 0;
      const unsub = useUi.subscribe(() => {
        storeNotifications++;
      });

      // Begin mouse drag
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(aLeftText, 6, aLeftText, 11); // "token"
      document.dispatchEvent(new Event("selectionchange"));

      // Even after debounce/frame time while mouse is still down, nothing is published
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS + 50);
      expect(useUi.getState().occurrence).toBeNull();
      expect(storeNotifications).toBe(0);

      // Release mouse button -> settles after an animation frame
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      expect(useUi.getState().occurrence).toBeNull();

      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toEqual({
        term: "token",
        wholeWord: true,
        slotKey: "1:token",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "LEFT",
          line: 1,
          textLength: 33,
          anchorOffset: 6,
          focusOffset: 11,
        },
      });
      expect(storeNotifications).toBe(1);

      // Settling the exact same selection again causes zero store churn
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(storeNotifications).toBe(1);

      unsub();
    } finally {
      cleanup();
    }
  });

  it("ignores collapsed selectionchange while mousedown is active, clearing only on mouseup settle", () => {
    host.innerHTML = `
      <div>
        <table class="diff-table" data-path="a.ts">
          <tbody>
            <tr data-right-key="RIGHT:1">
              <td class="num">1</td>
              <td class="code" data-code-cell>
                <div class="code-body"><span id="line-1">const token = 1;</span></div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    `;

    const cleanup = setupSelectionOccurrences();
    try {
      const textNode = host.querySelector("#line-1")!.firstChild!;

      // Settle an initial selection
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(textNode, 6, textNode, 11);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toEqual({
        term: "token",
        wholeWord: true,
        slotKey: "1:token",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 1,
          textLength: 16,
          anchorOffset: 6,
          focusOffset: 11,
        },
      });

      let storeNotifications = 0;
      const unsub = useUi.subscribe(() => {
        storeNotifications++;
      });

      // Mousedown collapses the selection in the browser and fires selectionchange
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      window.getSelection()!.collapse(textNode, 0);
      document.dispatchEvent(new Event("selectionchange"));

      // Store occurrence must remain unchanged while mouse is down (no flicker at gesture start)
      expect(useUi.getState().occurrence).toEqual({
        term: "token",
        wholeWord: true,
        slotKey: "1:token",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 1,
          textLength: 16,
          anchorOffset: 6,
          focusOffset: 11,
        },
      });
      expect(storeNotifications).toBe(0);

      // Releasing mouseup on the collapsed selection clears it on the settle frame
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      expect(useUi.getState().occurrence).not.toBeNull();
      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toBeNull();
      expect(storeNotifications).toBe(1);

      unsub();
    } finally {
      cleanup();
    }
  });

  it("sets wholeWord true when selecting a full identifier and false when selecting part of an identifier", () => {
    host.innerHTML = `
      <div>
        <table class="diff-table" data-path="a.ts">
          <tbody>
            <tr data-right-key="RIGHT:4">
              <td class="num">4</td>
              <td class="code" id="cell-1" data-code-cell>
                <div class="code-body"><span>const <span id="tok-part" class="hl-attr">tok</span><span id="en-part">en</span> = tok + tokenExtra;</span></div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    `;

    const cleanup = setupSelectionOccurrences();
    try {
      const tokNode = host.querySelector("#tok-part")!.firstChild!;
      const enNode = host.querySelector("#en-part")!.firstChild!;

      // 1. Selecting the full word "token" across spans -> wholeWord: true
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(tokNode, 0, enNode, 2);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toEqual({
        term: "token",
        wholeWord: true,
        slotKey: "1:token",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 4,
          textLength: 31,
          anchorOffset: 6,
          focusOffset: 11,
        },
      });

      // 2. Selecting "tok" inside "token" -> wholeWord: false
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(tokNode, 0, tokNode, 3);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toEqual({
        term: "tok",
        wholeWord: false,
        slotKey: "0:tok",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 4,
          textLength: 31,
          anchorOffset: 6,
          focusOffset: 9,
        },
      });
    } finally {
      cleanup();
    }
  });

  it("ignores selections in comments, inputs, find bar, gutters, markers, chips, and across two code cells", () => {
    host.innerHTML = `
      <div>
        <table class="diff-table split" data-path="a.ts">
          <tbody>
            <tr data-left-key="LEFT:100" data-right-key="RIGHT:100">
              <td class="num" id="gutter-cell">100</td>
              <td class="code left" data-code-cell data-side="LEFT">
                <div class="code-body">
                  <span class="marker" id="marker-node">++</span>
                  <span id="code-left">sharedWord + sharedWord</span>
                  <span class="chip-cluster"><button class="chip" id="chip-node">sharedWord</button></span>
                </div>
              </td>
              <td class="num">100</td>
              <td class="code right" data-code-cell data-side="RIGHT">
                <div class="code-body"><span id="code-right">sharedWord</span></div>
              </td>
            </tr>
            <tr class="comment-row">
              <td colspan="4">
                <div class="thread">
                  <div class="comment-body" id="comment-node">sharedWord in a review comment</div>
                  <textarea id="comment-input">sharedWord</textarea>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="find-bar"><span id="find-node">sharedWord</span></div>
    `;

    const cleanup = setupSelectionOccurrences();
    try {
      const triggerMouseSelect = (startNode: Node, start: number, endNode: Node, end: number) => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(startNode, start, endNode, end);
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      };

      const commentText = host.querySelector("#comment-node")!.firstChild!;
      triggerMouseSelect(commentText, 0, commentText, 10);
      expect(useUi.getState().occurrence).toBeNull();

      const gutterText = host.querySelector("#gutter-cell")!.firstChild!;
      triggerMouseSelect(gutterText, 0, gutterText, 3);
      expect(useUi.getState().occurrence).toBeNull();

      const markerText = host.querySelector("#marker-node")!.firstChild!;
      triggerMouseSelect(markerText, 0, markerText, 2);
      expect(useUi.getState().occurrence).toBeNull();

      const chipText = host.querySelector("#chip-node")!.firstChild!;
      triggerMouseSelect(chipText, 0, chipText, 10);
      expect(useUi.getState().occurrence).toBeNull();

      const findText = host.querySelector("#find-node")!.firstChild!;
      triggerMouseSelect(findText, 0, findText, 10);
      expect(useUi.getState().occurrence).toBeNull();

      const leftText = host.querySelector("#code-left")!.firstChild!;
      const rightText = host.querySelector("#code-right")!.firstChild!;
      triggerMouseSelect(leftText, 0, rightText, 10);
      expect(useUi.getState().occurrence).toBeNull();

      expect(codeCellOf(host.querySelector("#comment-input"))).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("excludes <span data-chip-cluster=''> subtrees from codeCellOf and collectCodeTextNodes", () => {
    host.innerHTML = `
      <div>
        <table class="diff-table" data-path="a.ts">
          <tbody>
            <tr data-right-key="RIGHT:12">
              <td class="num">12</td>
              <td class="code" id="cell-cluster" data-code-cell data-side="RIGHT">
                <div class="code-body"><span class="marker">+</span><span id="real-code">const sharedWord = 1;</span><span data-chip-cluster=""><span id="cluster-span">sharedWord</span><button id="cluster-btn">chip</button></span></div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    `;

    const cleanup = setupSelectionOccurrences();
    try {
      const clusterSpan = host.querySelector("#cluster-span")!;
      const clusterText = clusterSpan.firstChild!;
      expect(codeCellOf(clusterSpan)).toBeNull();
      expect(codeCellOf(clusterText)).toBeNull();

      // Selecting text inside a non-button span under [data-chip-cluster] does not publish an occurrence
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(clusterText, 0, clusterText, 10);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toBeNull();

      // Selecting real code in the same cell excludes [data-chip-cluster] text from collectCodeTextNodes
      // (textLength reflects only "const sharedWord = 1;" = 21 chars, not the chip cluster text)
      const realCodeText = host.querySelector("#real-code")!.firstChild!;
      expect(codeCellOf(realCodeText)).toBe(host.querySelector("#cell-cluster"));
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(realCodeText, 6, realCodeText, 16); // "sharedWord"
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toEqual({
        term: "sharedWord",
        wholeWord: true,
        slotKey: "1:sharedWord",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 12,
          textLength: 21,
          anchorOffset: 6,
          focusOffset: 16,
        },
      });
    } finally {
      cleanup();
    }
  });

  it("clears when the selection collapses or on Escape, keeps existing marks on a non-collapsed unqualified selection, and debounces keyboard selectionchange", () => {
    host.innerHTML = `
      <div>
        <table class="diff-table" data-path="a.ts">
          <tbody>
            <tr data-right-key="RIGHT:1">
              <td class="num">1</td>
              <td class="code" data-code-cell>
                <div class="code-body"><span id="line-1">alpha beta alpha</span></div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    `;

    const cleanup = setupSelectionOccurrences();
    try {
      const textNode = host.querySelector("#line-1")!.firstChild!;

      // 1. Select "alpha" via mouseup
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(textNode, 0, textNode, 5);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(useUi.getState().occurrence).toEqual({
        term: "alpha",
        wholeWord: true,
        slotKey: "1:alpha",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 1,
          textLength: 16,
          anchorOffset: 0,
          focusOffset: 5,
        },
      });

      // 2. Escape clears the term/slotKey while keeping `at` for selection restore
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(useUi.getState().occurrence).toEqual({
        term: "",
        wholeWord: false,
        slotKey: "",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 1,
          textLength: 16,
          anchorOffset: 0,
          focusOffset: 5,
        },
      });

      // 3. Re-select via keyboard (debounced on selectionchange while no mouse button is down)
      selectRange(textNode, 6, textNode, 10); // "beta"
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS - 20);
      expect(useUi.getState().occurrence?.term).toBe("");
      vi.advanceTimersByTime(30);
      expect(useUi.getState().occurrence).toEqual({
        term: "beta",
        wholeWord: true,
        slotKey: "1:beta",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "RIGHT",
          line: 1,
          textLength: 16,
          anchorOffset: 6,
          focusOffset: 10,
        },
      });

      // 4. Collapsing selection clears immediately
      window.getSelection()!.collapse(textNode, 0);
      document.dispatchEvent(new Event("selectionchange"));
      expect(useUi.getState().occurrence).toBeNull();

      // 5. Re-select "alpha", then change selection to a 1-char unqualified term -> keeps "alpha" (never rewrites rows under a live non-collapsed selection)
      selectRange(textNode, 0, textNode, 5);
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS + 10);
      expect(useUi.getState().occurrence?.term).toBe("alpha");

      selectRange(textNode, 0, textNode, 1); // "a" (length 1 -> unqualified, but non-collapsed)
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS + 10);
      expect(useUi.getState().occurrence?.term).toBe("alpha");
    } finally {
      cleanup();
    }
  });

  it("coexists with useSplitSelectionIsolation and findKeys.selectionQuery", () => {
    host.innerHTML = `
      <div data-diff-root data-panel-id="main">
        <table id="split-table" class="diff-table split" data-path="a.ts">
          <tbody>
            <tr data-left-key="LEFT:1" data-right-key="RIGHT:1">
              <td class="num" data-side="LEFT">1</td>
              <td class="code left" data-code-cell data-side="LEFT">
                <div class="code-body"><span id="left-cell">const item = 1;</span></div>
              </td>
              <td class="num" data-side="RIGHT">1</td>
              <td class="code right" data-code-cell data-side="RIGHT">
                <div class="code-body"><span id="right-cell">const item = 2;</span></div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    `;

    const diffRoot = host.querySelector("[data-diff-root]")!;
    const tableEl = host.querySelector<HTMLTableElement>("#split-table")!;
    const tableRef = { current: tableEl };
    const IsolationHost = () => {
      useSplitSelectionIsolation(tableRef, true);
      return null;
    };
    const rendered = render(createElement(IsolationHost));
    const cleanup = setupSelectionOccurrences();

    try {
      const leftSpan = host.querySelector<HTMLElement>("#left-cell")!;
      const leftText = leftSpan.firstChild!;
      leftSpan.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      expect(tableEl.dataset.selectingSide).toBe("LEFT");

      selectRange(leftText, 6, leftText, 10); // "item"
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);

      expect(tableEl.dataset.selectingSide).toBe("LEFT");
      expect(useUi.getState().occurrence).toEqual({
        term: "item",
        wholeWord: true,
        slotKey: "1:item",
        at: {
          kind: "diff",
          pane: "main",
          path: "a.ts",
          side: "LEFT",
          line: 1,
          textLength: 15,
          anchorOffset: 6,
          focusOffset: 10,
        },
      });
      expect(selectionQuery(window.getSelection(), diffRoot)).toBe("item");
    } finally {
      cleanup();
      rendered.unmount();
    }
  });
});

describe("selectionOccurrences real pane rendering", () => {
  const path = "src/sample.ts";

  const seedPrDiff = (
    lines: Array<{
      type: "context" | "add" | "del";
      oldNumber: number | null;
      newNumber: number | null;
      text: string;
    }>,
  ) => {
    const session = makeSession({
      headFiles: [makeFile(path, { additions: lines.length, deletions: 0 })],
    });
    seedSessionFixture(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
      base: session.base,
      head: session.head,
      moves: [],
      limited: false,
      skippedFiles: 0,
      skippedPaths: [],
    });
    queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
      moves: [],
      pending: false,
      incomplete: false,
    });
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), emptyMarks);
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: path,
          path,
          displayPath: path,
          status: "modified" as const,
          binary: false,
          additions: lines.length,
          deletions: 0,
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines,
            },
          ],
        },
      ],
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    queryClient.clear();
    resetUi();
    window.getSelection()?.removeAllRanges();
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    cleanupRender();
    queryClient.clear();
    resetUi();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("DiffPane unified view: marks ALL matching occurrences, restores selection with direction preserved, keeps live multi-row selections untouched, and preserves selection on Escape", () => {
    const lines = [
      {
        type: "context" as const,
        oldNumber: 1,
        newNumber: 1,
        text: "const token = token + 1;",
      },
      {
        type: "add" as const,
        oldNumber: null,
        newNumber: 2,
        text: "return token + tokenExtra;",
      },
      {
        type: "add" as const,
        oldNumber: null,
        newNumber: 3,
        text: "const tokenExtra = 2;",
      },
      {
        type: "add" as const,
        oldNumber: null,
        newNumber: 4,
        text: "const unrelated = 3;",
      },
    ];
    seedPrDiff(lines);
    resetUi({ path, view: "unified" });

    const rendered = render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(DiffPane)),
    );
    const cleanup = setupSelectionOccurrences();
    try {
      const cell1 = rendered.container.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td[data-code-cell]',
      )!;
      const cell2 = rendered.container.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:2"] td[data-code-cell]',
      )!;
      const cell3 = rendered.container.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:3"] td[data-code-cell]',
      )!;
      const cell4 = rendered.container.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:4"] td[data-code-cell]',
      )!;

      const cell1TextBefore = cell1.querySelector(".code-body > span:not(.marker)")!.firstChild!;
      const renderSpy = vi.spyOn(MoveUI, "useMoveRowClass");

      // 1. Select full word "token" backwards (anchor=11, focus=6) in row 1 -> wholeWord: true
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        window.getSelection()!.setBaseAndExtent(cell1TextBefore, 11, cell1TextBefore, 6);
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });

      // Only row 1 and row 2 have a whole-word match for "token"; row 3 and row 4 did not re-render
      expect(renderSpy.mock.calls.map((c) => c[0])).toEqual([lines[0], lines[1]]);

      // Selected row 1 marks BOTH occurrences of "token" (the selected one AND the second one on row 1)
      const row1Marks = [...cell1.querySelectorAll("mark.occurrence")];
      expect(row1Marks.map((m) => m.textContent)).toEqual(["token", "token"]);

      // Selection was restored inside the first <mark class="occurrence"> on row 1 with backwards direction preserved!
      const sel = window.getSelection()!;
      expect(sel.toString()).toBe("token");
      expect(sel.anchorNode).toBe(row1Marks[0]!.firstChild);
      expect(sel.focusNode).toBe(row1Marks[0]!.firstChild);
      expect(sel.anchorOffset).toBe(5);
      expect(sel.focusOffset).toBe(0);

      // Row 2 marks only the whole word "token", not "tokenExtra"
      expect([...cell2.querySelectorAll("mark.occurrence")].map((m) => m.textContent)).toEqual([
        "token",
      ]);
      expect(cell3.querySelectorAll("mark.occurrence")).toHaveLength(0);
      expect(cell4.querySelectorAll("mark.occurrence")).toHaveLength(0);

      // 2. B1 regression: while "token" occurrence is active (row 2 is marked), drag from inside
      // the marked "token" on row 2 (offset 2) into row 3 -> after settle, marks stay and the
      // multi-row selection's text and exact endpoints are untouched!
      const row2MarkedNode = cell2.querySelector("mark.occurrence")!.firstChild!;
      const row3TextNode = cell3.querySelector(".code-body > span:not(.marker)")!.firstChild!;
      renderSpy.mockClear();
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(row2MarkedNode, 2, row3TextNode, 5);
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });
      expect(renderSpy).not.toHaveBeenCalled();
      expect(sel.anchorNode).toBe(row2MarkedNode);
      expect(sel.anchorOffset).toBe(2);
      expect(sel.focusNode).toBe(row3TextNode);
      expect(sel.focusOffset).toBe(5);
      expect(row2MarkedNode.isConnected).toBe(true);

      // 3. Select partial word "tok" forwards (anchor=0, focus=3 inside first mark on row 1) -> wholeWord: false
      const firstMarkText = cell1.querySelector("mark.occurrence")!.firstChild!;
      renderSpy.mockClear();
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(firstMarkText, 0, firstMarkText, 3); // "tok"
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });

      // Row 4 (unrelated) did not re-render
      expect(renderSpy.mock.calls.some((c) => c[0] === lines[3])).toBe(false);
      expect([...cell1.querySelectorAll("mark.occurrence")].map((m) => m.textContent)).toEqual([
        "tok",
        "tok",
      ]);
      expect([...cell2.querySelectorAll("mark.occurrence")].map((m) => m.textContent)).toEqual([
        "tok",
        "tok",
      ]);
      expect([...cell3.querySelectorAll("mark.occurrence")].map((m) => m.textContent)).toEqual([
        "tok",
      ]);
      expect(cell4.querySelectorAll("mark.occurrence")).toHaveLength(0);
      expect(window.getSelection()?.toString()).toBe("tok");
      expect(window.getSelection()?.anchorOffset).toBe(0);
      expect(window.getSelection()?.focusOffset).toBe(3);

      // 4. Escape clears all marks AND preserves the reader's selection on Row 1!
      renderSpy.mockClear();
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(renderSpy.mock.calls.some((c) => c[0] === lines[3])).toBe(false);
      expect(rendered.container.querySelectorAll("mark.occurrence")).toHaveLength(0);
      expect(window.getSelection()?.toString()).toBe("tok");
      expect(cell1.contains(window.getSelection()!.anchorNode)).toBe(true);
      expect(window.getSelection()?.anchorOffset).toBe(6);
      expect(window.getSelection()?.focusOffset).toBe(9);
    } finally {
      cleanup();
      rendered.unmount();
    }
  });

  it("DiffPane: a re-render that leaves the selected line's html unchanged does not re-apply the old selection", () => {
    const lines = [
      { type: "add" as const, oldNumber: null, newNumber: 1, text: "const token = token + 1;" },
      { type: "add" as const, oldNumber: null, newNumber: 2, text: "return token;" },
    ];
    seedPrDiff(lines);
    resetUi({ path, view: "unified" });

    const rendered = render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(DiffPane)),
    );
    const cleanup = setupSelectionOccurrences();
    try {
      const cell1 = rendered.container.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td[data-code-cell]',
      )!;
      const text = cell1.querySelector(".code-body > span:not(.marker)")!.firstChild!;
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        window.getSelection()!.setBaseAndExtent(text, 6, text, 11);
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });
      expect(window.getSelection()!.toString()).toBe("token");
      const htmlBefore = cell1.innerHTML;

      // The reader presses elsewhere: the selection collapses while the mouse
      // is down, and something re-renders the selected row (here its range
      // highlight) without changing its html.
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        window.getSelection()!.removeAllRanges();
        useUi.setState({ lineSelection: { path, side: "RIGHT", anchor: 1, head: 1 } });
      });

      expect(cell1.innerHTML).toBe(htmlBefore);
      expect(window.getSelection()!.rangeCount).toBe(0);
    } finally {
      act(() => {
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });
      cleanup();
      rendered.unmount();
    }
  });

  it("DiffPane element-boundary selection (B2): maps span-end and code-body-level boundary endpoints to walked offsets and preserves the selection", () => {
    const lines = [
      { type: "context" as const, oldNumber: 1, newNumber: 1, text: "const value" },
      { type: "add" as const, oldNumber: null, newNumber: 2, text: "return value;" },
    ];
    seedPrDiff(lines);
    resetUi({ path, view: "unified" });

    const rendered = render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(DiffPane)),
    );
    const cleanup = setupSelectionOccurrences();
    try {
      const cell1 = rendered.container.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td[data-code-cell]',
      )!;
      const cell2 = rendered.container.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:2"] td[data-code-cell]',
      )!;

      // 1. Span-end boundary: (textNode, 6) -> (codeSpan, codeSpan.childNodes.length)
      const codeSpan = cell1.querySelector<HTMLElement>(".code-body > span:not(.marker)")!;
      const textNode = codeSpan.firstChild!;
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(textNode, 6, codeSpan, codeSpan.childNodes.length); // "value"
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });

      expect(useUi.getState().occurrence).toEqual({
        term: "value",
        wholeWord: true,
        slotKey: "1:value",
        at: {
          kind: "diff",
          pane: "main",
          path,
          side: "RIGHT",
          line: 1,
          textLength: 11,
          anchorOffset: 6,
          focusOffset: 11,
        },
      });
      expect([...cell1.querySelectorAll("mark.occurrence")].map((m) => m.textContent)).toEqual([
        "value",
      ]);
      expect([...cell2.querySelectorAll("mark.occurrence")].map((m) => m.textContent)).toEqual([
        "value",
      ]);
      expect(window.getSelection()?.toString()).toBe("value");

      // 2. Code-body-level boundary: (codeBody, 1) -> (codeBody, codeBody.childNodes.length)
      // (triple-click style across the whole code line while excluding .marker)
      const codeBody = cell1.querySelector<HTMLElement>(".code-body")!;
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(codeBody, 1, codeBody, codeBody.childNodes.length); // "const value"
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });

      expect(useUi.getState().occurrence).toEqual({
        term: "const value",
        wholeWord: false,
        slotKey: "0:const value",
        at: {
          kind: "diff",
          pane: "main",
          path,
          side: "RIGHT",
          line: 1,
          textLength: 11,
          anchorOffset: 0,
          focusOffset: 11,
        },
      });
      expect(window.getSelection()?.toString()).toBe("const value");
    } finally {
      cleanup();
      rendered.unmount();
    }
  });

  it("DiffPane split view & second panel: marks the selected cell, the opposite split side, and the same line in a second panel while restoring selection in the originating panel", () => {
    const lines = [
      { type: "context" as const, oldNumber: 1, newNumber: 1, text: "const value = 1;" },
      { type: "add" as const, oldNumber: null, newNumber: 2, text: "return value + value;" },
      { type: "add" as const, oldNumber: null, newNumber: 3, text: "const other = 0;" },
    ];
    seedPrDiff(lines);
    const splitPanels = openSplit(initialLayout(path), path);
    const mainPanelId = splitPanels.panels[0]!.id;
    const secondPanelId = splitPanels.panels[1]!.id;
    resetUi({ path, view: "split", panels: splitPanels });

    const rendered = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          "div",
          null,
          createElement(() => DiffPane({ panelId: mainPanelId })),
          createElement(() => DiffPane({ panelId: secondPanelId })),
        ),
      ),
    );
    const cleanup = setupSelectionOccurrences();
    try {
      const mainPane = rendered.container.querySelector<HTMLElement>(
        `[data-panel-id="${mainPanelId}"]`,
      )!;
      const secondPane = rendered.container.querySelector<HTMLElement>(
        `[data-panel-id="${secondPanelId}"]`,
      )!;

      const mainRow1Left = mainPane.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td.code[data-side="LEFT"]',
      )!;
      const mainRow1Right = mainPane.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td.code[data-side="RIGHT"]',
      )!;
      const mainRow2Right = mainPane.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:2"] td.code[data-side="RIGHT"]',
      )!;
      const secondRow1Left = secondPane.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td.code[data-side="LEFT"]',
      )!;
      const secondRow1Right = secondPane.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td.code[data-side="RIGHT"]',
      )!;

      const leftTextBefore = mainRow1Left.querySelector(".code-body > span")!.firstChild!;
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(leftTextBefore, 6, leftTextBefore, 11); // "value"
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });

      // Selected LEFT cell on row 1 in main pane is marked AND has the restored selection
      expect(
        [...mainRow1Left.querySelectorAll("mark.occurrence")].map((m) => m.textContent),
      ).toEqual(["value"]);
      expect(window.getSelection()?.toString()).toBe("value");
      expect(mainRow1Left.contains(window.getSelection()!.anchorNode)).toBe(true);

      // Opposite split side in main pane AND both sides of row 1 in the second panel are marked too!
      expect(
        [...mainRow1Right.querySelectorAll("mark.occurrence")].map((m) => m.textContent),
      ).toEqual(["value"]);
      expect(
        [...mainRow2Right.querySelectorAll("mark.occurrence")].map((m) => m.textContent),
      ).toEqual(["value", "value"]);
      expect(
        [...secondRow1Left.querySelectorAll("mark.occurrence")].map((m) => m.textContent),
      ).toEqual(["value"]);
      expect(
        [...secondRow1Right.querySelectorAll("mark.occurrence")].map((m) => m.textContent),
      ).toEqual(["value"]);

      // Open ⌘F for "val" with current match on RIGHT:2 -> find marks nest inside occurrence marks
      act(() => {
        projectFind(mainPanelId, {
          open: true,
          query: "val",
          current: { section: path, side: "RIGHT", line: 2, start: 7 },
        });
      });

      const layeredCurrent = mainRow2Right.querySelector(
        "mark.occurrence mark.find-match mark.find-current",
      );
      expect(layeredCurrent?.textContent).toBe("val");
      expect(mainRow2Right.querySelectorAll("mark.occurrence mark.find-match")).toHaveLength(2);
    } finally {
      cleanup();
      rendered.unmount();
    }
  });

  it("CommitViewer and BlobPane: marks every occurrence including the selected line and restores the selection", () => {
    // Opened from the PR: the commit reads as the PR.
    const commitRef = {
      repoPath: fixtureRef.repoPath,
      oid: "abcdef1234567890abcdef1234567890abcdef12",
      scope: prReadScope(fixtureRef),
    };
    const session = makeSession();
    seedSessionFixture(queryClient, fixtureRef, session);
    queryClient.setQueryData(
      repoCommitDetailKey(commitRef.scope, commitRef.repoPath, commitRef.oid),
      {
        owner: "octo",
        repo: "purr",
        oid: commitRef.oid,
        short: "abcdef1",
        subject: "feat: test",
        body: "",
        author: "Alice",
        authorTime: "2026-09-10T12:00:00Z",
        parents: ["1234567"],
        parent: null,
        files: [makeFile(path, { additions: 2, deletions: 0 })],
        churn: {
          handwritten: { additions: 2, deletions: 0 },
          generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
          suffixes: [],
        },
      },
    );
    queryClient.setQueryData(
      repoCommitDiffKey(commitRef.scope, commitRef.repoPath, commitRef.oid, path, false, undefined),
      {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
        files: [
          {
            oldPath: path,
            path,
            displayPath: path,
            status: "modified" as const,
            binary: false,
            additions: 2,
            deletions: 0,
            hunks: [
              {
                header: "",
                oldStart: 1,
                newStart: 1,
                lines: [
                  {
                    type: "context" as const,
                    oldNumber: 1,
                    newNumber: 1,
                    text: "const item = item + 1;",
                  },
                  { type: "add" as const, oldNumber: null, newNumber: 2, text: "return item;" },
                ],
              },
            ],
          },
        ],
      },
    );

    const rev = "c1oid00000000000000000000000000000000000";
    queryClient.setQueryData(blobKey(fixtureRef, "unbound", path, rev), {
      owner: "octo",
      repo: "purr",
      rev,
      oid: rev,
      path,
      content: "const item = item + 1;\nreturn item;\n",
      lines: ["const item = item + 1;", "return item;"],
      totalLines: 2,
      binary: false,
      size: 36,
    });

    resetUi({ view: "unified" });
    const panelId = openBlobPanel(path, rev, 1);

    const rendered = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          "div",
          null,
          createElement(CommitViewer, { commit: commitRef, panelId: "commit-main" }),
          createElement(BlobPane, { panelId }),
        ),
      ),
    );
    const cleanup = setupSelectionOccurrences();
    try {
      const commitCells = rendered.container.querySelectorAll<HTMLElement>(
        "table[data-commit] td[data-code-cell]",
      );
      expect(commitCells).toHaveLength(2);
      const blobCells = rendered.container.querySelectorAll<HTMLElement>(
        "table[data-rev] td[data-code-cell]",
      );
      expect(blobCells).toHaveLength(2);

      const commitFirstText = commitCells[0]!.querySelector(
        ".code-body > span:not(.marker)",
      )!.firstChild!;
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(commitFirstText, 6, commitFirstText, 10); // first "item"
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });

      // Selected commit cell 0 marks BOTH occurrences of "item" AND restores the selection inside it
      expect(
        [...commitCells[0]!.querySelectorAll("mark.occurrence")].map((m) => m.textContent),
      ).toEqual(["item", "item"]);
      expect(window.getSelection()?.toString()).toBe("item");
      expect(commitCells[0]!.contains(window.getSelection()!.anchorNode)).toBe(true);

      // Commit cell 1 and both BlobPane cells mark "item"
      expect(commitCells[1]!.querySelector("mark.occurrence")?.textContent).toBe("item");
      expect(
        [...blobCells[0]!.querySelectorAll("mark.occurrence")].map((m) => m.textContent),
      ).toEqual(["item", "item"]);
      expect(blobCells[1]!.querySelector("mark.occurrence")?.textContent).toBe("item");

      // Now select "return" in BlobPane cell 1 -> marks "return" in both panes and keeps selection in BlobPane cell 1
      const blobSecondText = blobCells[1]!.firstChild!;
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectRange(blobSecondText, 0, blobSecondText, 6); // "return"
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        vi.advanceTimersByTime(20);
      });
      expect(blobCells[1]!.querySelector("mark.occurrence")?.textContent).toBe("return");
      expect(commitCells[1]!.querySelector("mark.occurrence")?.textContent).toBe("return");
      expect(window.getSelection()?.toString()).toBe("return");
      expect(blobCells[1]!.contains(window.getSelection()!.anchorNode)).toBe(true);
    } finally {
      cleanup();
      rendered.unmount();
    }
  });
});
