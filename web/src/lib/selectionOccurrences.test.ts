// Note: jsdom's `Selection.toString()` is purely DOM-based and ignores CSS
// `user-select: none`, so browser-level exclusion of `.marker` from a drag
// selection's `toString()` cannot be exercised in jsdom (the TreeWalker's own
// `.marker` / `.chip-cluster` exclusion is tested below).

import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup as cleanupRender, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DiffPane } from "../components/DiffPane.tsx";
import {
  checkAnnotationsKey,
  diffKey,
  marksKey,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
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
import { findMarkedHtml } from "./findMarks.ts";
import {
  HIGHLIGHT_NAME,
  MAX_OCCURRENCES,
  SELECTION_DEBOUNCE_MS,
  codeCellOf,
  collectCellOccurrenceRanges,
  findOccurrenceOffsets,
  isIdentifierTerm,
  isSelectionWordBounded,
  qualifySelectionTerm,
  setupSelectionOccurrences,
} from "./selectionOccurrences.ts";
import { useSplitSelectionIsolation } from "./useSplitSelectionIsolation.ts";

class StubHighlight extends Set<AbstractRange> {
  constructor(...ranges: AbstractRange[]) {
    if (ranges.length > 0) {
      throw new Error("Use highlight.add(range) instead of new Highlight(...ranges)");
    }
    super();
  }
}

const installHighlightStub = (): Map<string, StubHighlight> => {
  const registry = new Map<string, StubHighlight>();
  Object.defineProperty(globalThis, "Highlight", {
    configurable: true,
    writable: true,
    value: StubHighlight,
  });
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    writable: true,
    value: {
      ...(typeof CSS !== "undefined" ? CSS : {}),
      highlights: registry,
    },
  });
  return registry;
};

const rangeText = (r: AbstractRange): string => {
  const live = document.createRange();
  live.setStart(r.startContainer, r.startOffset);
  live.setEnd(r.endContainer, r.endOffset);
  return live.toString();
};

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

const highlightedTexts = (registry: Map<string, StubHighlight>): string[] => {
  const hl = registry.get(HIGHLIGHT_NAME);
  if (!hl) return [];
  return [...hl].map(rangeText);
};

describe("selectionOccurrences pure matcher", () => {
  beforeEach(() => {
    installHighlightStub();
  });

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

  describe("collectCellOccurrenceRanges", () => {
    it("builds live Range instances spanning multiple syntax-highlight <span> and <mark> elements", () => {
      const cell = document.createElement("td");
      cell.setAttribute("data-code-cell", "");
      cell.innerHTML =
        '<div class="code-body"><span class="marker">+</span><span><span class="hl-keyword">con</span><span class="hl-fn">st</span> foo = <span class="hl-attr">fo</span><span>o</span> + foobar;</span><span class="chip-cluster"><button class="chip">foo</button></span></div>';

      const fooRanges = collectCellOccurrenceRanges(cell, "foo");
      expect(fooRanges).toHaveLength(2);
      expect(fooRanges[0]).toBeInstanceOf(Range);
      expect(fooRanges.map(rangeText)).toEqual(["foo", "foo"]);

      const constRanges = collectCellOccurrenceRanges(cell, "const");
      expect(constRanges).toHaveLength(1);
      expect(rangeText(constRanges[0]!)).toBe("const");

      const exprRanges = collectCellOccurrenceRanges(cell, "foo = foo");
      expect(exprRanges).toHaveLength(1);
      expect(rangeText(exprRanges[0]!)).toBe("foo = foo");
    });

    it("coexists with ⌘F find-match and find-current <mark> elements without losing matches", () => {
      const cell = document.createElement("td");
      cell.setAttribute("data-code-cell", "");
      const marked = findMarkedHtml(
        '<span class="hl-fn">compute</span>(targetValue) + targetValue',
        [
          { start: 8, end: 19 },
          { start: 23, end: 34 },
        ],
        8,
      );
      cell.innerHTML = `<div class="code-body"><span>${marked}</span></div>`;

      const ranges = collectCellOccurrenceRanges(cell, "targetValue");
      expect(ranges).toHaveLength(2);
      expect(ranges.map(rangeText)).toEqual(["targetValue", "targetValue"]);
      expect(cell.querySelectorAll("mark.find-match")).toHaveLength(2);
      expect(cell.querySelectorAll("mark.find-current")).toHaveLength(1);
    });
  });
});

describe("selectionOccurrences DOM & hook lifecycle", () => {
  let registry: Map<string, StubHighlight>;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    registry = installHighlightStub();
    host = document.createElement("div");
    document.body.appendChild(host);
    window.getSelection()?.removeAllRanges();
  });

  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    host.remove();
    vi.useRealTimers();
  });

  it("highlights every occurrence across two rendered files and both split sides on mouseup, and builds no ranges during mousedown-drag", () => {
    host.innerHTML = `
      <div data-code-pane>
        <section class="file-section" data-section-path="a.ts">
          <table class="diff-table split">
            <tbody>
              <tr>
                <td class="num" data-side="LEFT">1</td>
                <td class="code left" data-code-cell data-side="LEFT">
                  <div class="code-body"><span id="a-left">const token = token + tokenExtra;</span></div>
                </td>
                <td class="num" data-side="RIGHT">1</td>
                <td class="code right" data-code-cell data-side="RIGHT">
                  <div class="code-body"><span id="a-right">const <span class="hl-attr">tok</span><span>en</span> = 1;</span></div>
                </td>
              </tr>
            </tbody>
          </table>
        </section>
        <section class="file-section" data-section-path="b.ts">
          <table class="diff-table split">
            <tbody>
              <tr>
                <td class="num" data-side="LEFT">1</td>
                <td class="code left" data-code-cell data-side="LEFT">
                  <div class="code-body"><span id="b-left">return token;</span></div>
                </td>
                <td class="num" data-side="RIGHT">1</td>
                <td class="code right" data-code-cell data-side="RIGHT">
                  <div class="code-body"><span id="b-right">return token + token;</span></div>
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

      // Begin mouse drag
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(aLeftText, 6, aLeftText, 11); // "token"
      document.dispatchEvent(new Event("selectionchange"));

      // Even after debounce/frame time while mouse is still down, no ranges are built
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS + 50);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      // Release mouse button -> settles after a frame
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      vi.advanceTimersByTime(20);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(true);
      // 2 in a-left ("token = token"), 1 in a-right (spanning <span>s), 1 in b-left, 2 in b-right = 6 total
      expect(highlightedTexts(registry)).toEqual([
        "token",
        "token",
        "token",
        "token",
        "token",
        "token",
      ]);
      // Copy still yields the exact selected text
      expect(window.getSelection()?.toString()).toBe("token");
    } finally {
      cleanup();
    }
  });

  it("matches whole words when selecting a full identifier, but matches substrings when selecting part of an identifier", () => {
    host.innerHTML = `
      <div data-code-pane>
        <table class="diff-table">
          <tbody>
            <tr>
              <td class="num">1</td>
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
      const cell = host.querySelector("#cell-1")!;
      const tokNode = host.querySelector("#tok-part")!.firstChild!;
      const enNode = host.querySelector("#en-part")!.firstChild!;

      // 1. Selecting the full word "token" (across <span id="tok-part"> and <span id="en-part">) is word-bounded -> whole-word only
      expect(isSelectionWordBounded(cell, tokNode, 0, enNode, 2)).toBe(true);
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(tokNode, 0, enNode, 2); // "token"
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(highlightedTexts(registry)).toEqual(["token"]);

      // 2. Selecting "tok" out of "token" is NOT word-bounded at its end -> matches all 3 substring occurrences of "tok"
      expect(isSelectionWordBounded(cell, tokNode, 0, tokNode, 3)).toBe(false);
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(tokNode, 0, tokNode, 3); // "tok" inside "token"
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(highlightedTexts(registry)).toEqual(["tok", "tok", "tok"]);
    } finally {
      cleanup();
    }
  });

  it("ignores selections in comments, inputs, find bar, gutters, and across two code cells", () => {
    host.innerHTML = `
      <div data-code-pane>
        <table class="diff-table split">
          <tbody>
            <tr>
              <td class="num" id="gutter-cell">100</td>
              <td class="code left" data-code-cell data-side="LEFT">
                <div class="code-body"><span id="code-left">sharedWord + sharedWord</span></div>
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

      // Selection in comment body -> ignored
      const commentText = host.querySelector("#comment-node")!.firstChild!;
      triggerMouseSelect(commentText, 0, commentText, 10);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      // Selection in gutter -> ignored
      const gutterText = host.querySelector("#gutter-cell")!.firstChild!;
      triggerMouseSelect(gutterText, 0, gutterText, 3);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      // Selection in find bar -> ignored
      const findText = host.querySelector("#find-node")!.firstChild!;
      triggerMouseSelect(findText, 0, findText, 10);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      // Selection spanning two code cells -> ignored
      const leftText = host.querySelector("#code-left")!.firstChild!;
      const rightText = host.querySelector("#code-right")!.firstChild!;
      triggerMouseSelect(leftText, 0, rightText, 10);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      expect(codeCellOf(host.querySelector("#comment-input"))).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("clears when the selection collapses, on Escape, when the term no longer qualifies, or when the selected row is removed", async () => {
    host.innerHTML = `
      <div data-code-pane>
        <table class="diff-table">
          <tbody id="rows">
            <tr id="row-1">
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
      expect(highlightedTexts(registry)).toEqual(["alpha", "alpha"]);

      // 2. Escape clears immediately
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      // 3. Re-select via keyboard (debounced ~150ms on selectionchange while no mouse button is down)
      selectRange(textNode, 6, textNode, 10); // "beta"
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS - 20);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);
      vi.advanceTimersByTime(30);
      expect(highlightedTexts(registry)).toEqual(["beta"]);

      // 4. Collapsing selection clears
      window.getSelection()!.collapse(textNode, 0);
      document.dispatchEvent(new Event("selectionchange"));
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      // 5. Re-select "alpha", then change selection to a 1-char unqualified term -> clears
      selectRange(textNode, 0, textNode, 5);
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS + 10);
      expect(highlightedTexts(registry)).toEqual(["alpha", "alpha"]);

      selectRange(textNode, 0, textNode, 1); // "a" (length 1 -> unqualified)
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS + 10);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);

      // 6. Re-select "alpha", then replace the pane's rows (removing the selected row) -> clears
      selectRange(textNode, 0, textNode, 5);
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(SELECTION_DEBOUNCE_MS + 10);
      expect(highlightedTexts(registry)).toEqual(["alpha", "alpha"]);

      const tbody = host.querySelector("#rows")!;
      tbody.innerHTML = `
        <tr>
          <td class="num">1</td>
          <td class="code" data-code-cell>
            <div class="code-body"><span>alpha in new document</span></div>
          </td>
        </tr>
      `;
      await Promise.resolve();
      vi.advanceTimersByTime(20);
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("updates highlights on recycled row mount and newly mounted [data-code-pane] without calling Selection.toString on mutation frames, and disconnects when cleared", async () => {
    host.innerHTML = `
      <div data-code-pane>
        <table class="diff-table">
          <tbody id="rows">
            <tr>
              <td class="num">1</td>
              <td class="code" data-code-cell>
                <div class="code-body"><span id="initial">needle + other</span></div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div id="unrelated-toast"></div>
    `;

    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");
    const cleanup = setupSelectionOccurrences();
    try {
      const textNode = host.querySelector("#initial")!.firstChild!;
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(textNode, 0, textNode, 6); // "needle"
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(highlightedTexts(registry)).toEqual(["needle"]);

      const sel = window.getSelection()!;
      const toStringSpy = vi.spyOn(sel, "toString");
      const getSelectionSpy = vi.spyOn(window, "getSelection");

      // Appending a node directly to document.body (e.g. a Tooltip/Hovercard portal) does not trigger CSS.highlights.set
      const setSpy = vi.spyOn(registry, "set");
      const portalEl = document.createElement("div");
      portalEl.textContent = "tooltip portal";
      document.body.appendChild(portalEl);
      try {
        await Promise.resolve();
        vi.advanceTimersByTime(20);
        expect(setSpy).not.toHaveBeenCalled();
      } finally {
        portalEl.remove();
      }

      // Mount a recycled row with two more occurrences of "needle"
      const tbody = host.querySelector("#rows")!;
      const newRow = document.createElement("tr");
      newRow.innerHTML = `
        <td class="num">2</td>
        <td class="code" data-code-cell>
          <div class="code-body"><span>needle === <span class="hl-fn">nee</span><span>dle</span></span></div>
        </td>
      `;
      tbody.appendChild(newRow);

      await Promise.resolve();
      vi.advanceTimersByTime(20);

      expect(highlightedTexts(registry)).toEqual(["needle", "needle", "needle"]);
      expect(toStringSpy).not.toHaveBeenCalled();
      expect(getSelectionSpy).not.toHaveBeenCalled();

      // Mount an entire new [data-code-pane] (e.g. split panel opened after settle)
      const secondPane = document.createElement("div");
      secondPane.setAttribute("data-code-pane", "");
      secondPane.innerHTML = `
        <table class="diff-table">
          <tbody>
            <tr>
              <td class="num">1</td>
              <td class="code" data-code-cell>
                <div class="code-body"><span>second pane needle</span></div>
              </td>
            </tr>
          </tbody>
        </table>
      `;
      host.appendChild(secondPane);

      await Promise.resolve();
      vi.advanceTimersByTime(20);

      expect(highlightedTexts(registry)).toEqual(["needle", "needle", "needle", "needle"]);
      expect(toStringSpy).not.toHaveBeenCalled();
      expect(getSelectionSpy).not.toHaveBeenCalled();

      // Clearing disconnects the MutationObserver
      disconnectSpy.mockClear();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(registry.has(HIGHLIGHT_NAME)).toBe(false);
      expect(disconnectSpy).toHaveBeenCalled();
      toStringSpy.mockRestore();
      getSelectionSpy.mockRestore();
      setSpy.mockRestore();
    } finally {
      cleanup();
      disconnectSpy.mockRestore();
    }
  });

  it("highlights at most MAX_OCCURRENCES occurrences per rebuild, nearest the selection first", () => {
    const rows = Array.from(
      { length: MAX_OCCURRENCES + 5 },
      (_, i) =>
        `<tr><td class="code" data-code-cell><div class="code-body"><span${
          i === MAX_OCCURRENCES + 4 ? ' id="last"' : ""
        }>token</span></div></td></tr>`,
    ).join("");
    host.innerHTML = `<div data-code-pane><table><tbody>${rows}</tbody></table></div>`;

    const cleanup = setupSelectionOccurrences();
    try {
      const text = host.querySelector("#last")!.firstChild!;
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(text, 0, text, 5);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      const highlight = registry.get(HIGHLIGHT_NAME)!;
      expect(highlight.size).toBe(MAX_OCCURRENCES);
      // The cap drops the farthest occurrences: the selected (last) line is kept.
      expect([...highlight].some((r) => r.startContainer === text)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("coexists with useSplitSelectionIsolation", () => {
    host.innerHTML = `
      <div data-code-pane>
        <table id="split-table" class="diff-table split">
          <tbody>
            <tr>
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
      expect(highlightedTexts(registry)).toEqual(["item", "item"]);
    } finally {
      cleanup();
      rendered.unmount();
    }
  });

  it("renders data-code-cell on real DiffPane code cells (excluding .empty split cells) and highlights occurrences", () => {
    const path = "src/sample.ts";
    const session = makeSession({
      headFiles: [makeFile(path, { additions: 2, deletions: 0 })],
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
    const diff = {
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
                { type: "context" as const, oldNumber: 1, newNumber: 1, text: "const value = 1;" },
                { type: "add" as const, oldNumber: null, newNumber: 2, text: "return value;" },
              ],
            },
          ],
        },
      ],
    };
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), diff);
    resetUi({ path, view: "split" });

    const rendered = render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(DiffPane)),
    );
    const cleanup = setupSelectionOccurrences();
    try {
      const codeCells = rendered.container.querySelectorAll("td[data-code-cell]");
      // Row 1 (context) has LEFT and RIGHT code cells; Row 2 (add) has an empty LEFT cell and a RIGHT code cell = 3 code cells
      expect(codeCells).toHaveLength(3);
      const emptyCells = rendered.container.querySelectorAll("td.code.empty");
      expect(emptyCells).toHaveLength(1);
      expect(emptyCells[0]?.hasAttribute("data-code-cell")).toBe(false);

      const firstText = codeCells[0]!.querySelector(".code-body span")!.firstChild!;
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(firstText, 6, firstText, 11); // "value"
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);

      expect(highlightedTexts(registry)).toEqual(["value", "value", "value"]);
    } finally {
      cleanup();
      rendered.unmount();
      cleanupRender();
      queryClient.clear();
      resetUi();
    }
  });

  it("is a no-op when CSS.highlights is unavailable", () => {
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: {},
    });
    host.innerHTML = `
      <div data-code-pane>
        <table><tbody><tr><td data-code-cell><span id="t">hello hello</span></td></tr></tbody></table>
      </div>
    `;
    const cleanup = setupSelectionOccurrences();
    try {
      const textNode = host.querySelector("#t")!.firstChild!;
      document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
      selectRange(textNode, 0, textNode, 5);
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      vi.advanceTimersByTime(20);
      expect(registry.size).toBe(0);
    } finally {
      cleanup();
    }
  });
});
