import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import {
  act,
  cleanup as unmountAll,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import type {
  DefinitionPayload,
  DefinitionsPayload,
  DiffResponse,
  HighlightPayload,
} from "@purr/api-types";
import { resetGestureTrackingForTests } from "../lib/gesture.ts";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";

import {
  definitionKey,
  diffKey,
  highlightKey,
  marksQueryOptions,
  notesKey,
  repoDefinitionKey,
  repoHighlightKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { definitionQuery } from "../queries/definition.ts";
import { queryClient } from "../queryClient.ts";
import { ackRequest } from "../navTransaction.ts";
import { goBack } from "../reviewNavigation.ts";
import { jumpToDefinition, selectFile } from "../actions.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { movePointerOnto, slideUnderPointer } from "../test/pointer.ts";
import { useUi } from "../store.ts";
import { selectSearch, selectSearchMode, selectSearchOpen } from "../lib/searchTabs.ts";
import { setupSelectionOccurrences } from "../lib/selectionOccurrences.ts";
import { clampPeekPosition, pointInsideTokenRect, useDefinitionPeek } from "./DefinitionPeek.tsx";
import { DiffPane } from "./DiffPane.tsx";

const DIFF_FIXTURE: DiffResponse = {
  revs: { left: "base-sha-111", right: "head-sha-222" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/review/oldScheduler.ts",
      path: "src/review/scheduler.ts",
      oldBlob: "old-blob-111",
      newBlob: "new-blob-222",
      status: "renamed",
      binary: false,
      displayPath: "src/review/scheduler.ts",
      additions: 2,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 10,
          newStart: 10,
          lines: [
            {
              type: "del",
              oldNumber: 10,
              newNumber: null,
              text: "  legacyCall(attempt);",
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 10,
              text: "  await backoffDelay(attempt);",
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 11,
              text: "  job.report(123);",
            },
          ],
        },
      ],
    },
  ],
};

const RETRY_DIFF_FIXTURE: DiffResponse = {
  revs: { left: "base-sha-111", right: "head-sha-222" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: null,
      path: "src/review/retry.ts",
      oldBlob: null,
      newBlob: "retry-blob-333",
      status: "added",
      binary: false,
      displayPath: "src/review/retry.ts",
      additions: 3,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: [
            {
              type: "add",
              oldNumber: null,
              newNumber: 1,
              text: "/* Exponential backoff */",
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 2,
              text: "export function backoffDelay(attempt: number) {",
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 3,
              text: "  return attempt * 250;",
            },
          ],
        },
      ],
    },
  ],
};

const renderDiffPane = (seed?: (client: QueryClient) => void): QueryClient => {
  const session = makeSession({
    base: "base-sha-111",
    head: "head-sha-222",
    headFiles: [
      makeFile("src/review/scheduler.ts", {
        oldPath: "src/review/oldScheduler.ts",
        status: "renamed",
      }),
      makeFile("src/review/retry.ts", { status: "added", blob: "retry-blob-333" }),
      makeFile("src/telemetry/reporter.ts", { status: "modified", blob: "reporter-blob-444" }),
    ],
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  for (const c of [client, queryClient]) {
    c.setQueryData(sessionKey(fixtureRef), session);
    c.setQueryData(reviewKey(fixtureRef), emptyReview);
    c.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    for (const mode of ["hidden", "shown"] as const) {
      c.setQueryData(marksQueryOptions(fixtureRef, "unbound", "head", mode).queryKey, {
        base: "base-sha-111",
        head: "head-sha-222",
        coverage: {},
        stamp: { epoch: 1, revision: 1 },
        identity: "m-id",
        complete: true,
        mode,
      });
    }
    c.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/review/scheduler.ts", 3, true),
      DIFF_FIXTURE,
    );
    c.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/review/scheduler.ts", 100000, true),
      DIFF_FIXTURE,
    );
    c.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/review/retry.ts", 3, true),
      RETRY_DIFF_FIXTURE,
    );
    c.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/review/retry.ts", 100000, true),
      RETRY_DIFF_FIXTURE,
    );
    seed?.(c);
  }
  render(
    <QueryClientProvider client={client}>
      <DiffPane panelId={useUi.getState().panels.active} />
    </QueryClientProvider>,
  );
  return client;
};

const selectInCell = (cell: HTMLElement, target: string): void => {
  const root = cell.querySelector(".code-body") ?? cell;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n = walker.nextNode();
  while (n) {
    if (n instanceof Text && !n.parentElement?.closest(".marker") && n.data.includes(target)) {
      const idx = n.data.indexOf(target);
      const range = document.createRange();
      range.setStart(n, idx);
      range.setEnd(n, idx + target.length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
    n = walker.nextNode();
  }
  throw new Error(`Text node for ${target} not found`);
};

describe("DefinitionPeek and ⌘-hover / ⌘-click / F12", () => {
  beforeEach(() => {
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/review/scheduler.ts",
      hideWhitespace: true,
      booted: true,
    });
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("underlines an identifier on ⌘-mousemove only while ⌘/Ctrl is held and cleans up on keyup", () => {
    renderDiffPane((c) => {
      const hl: HighlightPayload = {
        blob: "new-blob-222",
        language: "typescript",
        lines: [
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(attempt);',
          '  job.<span class="hl-fn">report</span>(123);',
        ],
      };
      c.setQueryData(
        highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
        hl,
      );
    });

    const tokenSpan = screen.getByText("backoffDelay");
    // Plain mousemove without ⌘ does not underline
    fireEvent.mouseMove(tokenSpan, { metaKey: false });
    expect(tokenSpan.hasAttribute("data-def-hover")).toBe(false);

    // ⌘-mousemove underlines the identifier span in-place
    fireEvent.mouseMove(tokenSpan, { metaKey: true });
    expect(tokenSpan.hasAttribute("data-def-hover")).toBe(true);

    // Releasing Meta removes the underline immediately
    fireEvent.keyUp(window, { key: "Meta", metaKey: false });
    expect(tokenSpan.hasAttribute("data-def-hover")).toBe(false);
  });

  it("underlines an identifier on ⌥⇧-mousemove and resting ⌥⇧ keydown, and opens Rabbit Hole on ⌥⇧-click", () => {
    renderDiffPane((c) => {
      const hl: HighlightPayload = {
        blob: "new-blob-222",
        language: "typescript",
        lines: [
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(attempt);',
          '  job.<span class="hl-fn">report</span>(123);',
        ],
      };
      c.setQueryData(
        highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
        hl,
      );
    });

    const tokenSpan = screen.getByText("backoffDelay");
    // ⌥⇧-mousemove underlines the identifier span
    fireEvent.mouseMove(tokenSpan, { altKey: true, shiftKey: true });
    expect(tokenSpan.hasAttribute("data-def-hover")).toBe(true);

    // Releasing Shift removes the underline immediately
    fireEvent.keyUp(window, { key: "Shift", altKey: true, shiftKey: false });
    expect(tokenSpan.hasAttribute("data-def-hover")).toBe(false);

    // Pressing ⌥⇧ while the pointer is already resting over the token underlines without mousemove
    fireEvent.keyDown(document, { key: "Shift", altKey: true, shiftKey: true });
    expect(tokenSpan.hasAttribute("data-def-hover")).toBe(true);

    // ⌥⇧-click clears the hover underline and opens Rabbit Hole on that identifier
    fireEvent.click(tokenSpan, { altKey: true, shiftKey: true });
    expect(tokenSpan.hasAttribute("data-def-hover")).toBe(false);
    expect(useUi.getState().rabbitHole).toMatchObject({
      path: "src/review/scheduler.ts",
      line: 10,
      column: 8,
      side: "RIGHT",
      symbolHint: "backoffDelay",
    });
  });

  it("wraps and unwraps a synthetic [data-def-hover] span cleanly on plain unhighlighted text, skipping keywords (F5)", () => {
    renderDiffPane();
    const cells = document.querySelectorAll<HTMLElement>("td[data-code-cell]");
    const addCell = cells[1]!;

    fireEvent.mouseMove(addCell, { metaKey: true });
    const hoverEl = addCell.querySelector("[data-def-hover]");
    expect(hoverEl).toBeTruthy();
    // Skips `await` keyword and underlines `backoffDelay`
    expect(hoverEl?.textContent).toBe("backoffDelay");

    // Moving without ⌘ unwraps the synthetic span and normalizes text nodes
    fireEvent.mouseMove(addCell, { metaKey: false });
    expect(addCell.querySelector("[data-def-hover]")).toBeNull();
    expect(addCell.textContent).toContain("await backoffDelay(attempt);");
  });

  it("does not underline keywords, comments, strings, or rendered-markdown cells (F5)", () => {
    renderDiffPane((c) => {
      c.setQueryData(
        highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
        {
          blob: "new-blob-222",
          language: "typescript",
          lines: [
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(<span class="hl-comment">/* note */</span> <span class="hl-string">"strTok"</span>);',
            '  job.<span class="hl-fn">report</span>(123);',
          ],
        } satisfies HighlightPayload,
      );
    });

    const keywordSpan = screen.getByText("await");
    fireEvent.mouseMove(keywordSpan, { metaKey: true });
    expect(keywordSpan.hasAttribute("data-def-hover")).toBe(false);

    const commentSpan = screen.getByText("/* note */");
    fireEvent.mouseMove(commentSpan, { metaKey: true });
    expect(commentSpan.hasAttribute("data-def-hover")).toBe(false);

    const stringSpan = screen.getByText('"strTok"');
    fireEvent.mouseMove(stringSpan, { metaKey: true });
    expect(stringSpan.hasAttribute("data-def-hover")).toBe(false);

    // Rendered-markdown prose cell is ignored
    const addCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;
    addCell.classList.add("md-prose-cell");
    const fnSpan = screen.getByText("backoffDelay");
    fireEvent.mouseMove(fnSpan, { metaKey: true });
    expect(fnSpan.hasAttribute("data-def-hover")).toBe(false);
    addCell.classList.remove("md-prose-cell");
  });

  it("does not hit the last identifier when ⌘-hovering or ⌘-clicking in blank space to the right of a line (B5)", () => {
    renderDiffPane();
    const cells = document.querySelectorAll<HTMLElement>("td[data-code-cell]");
    const addCell = cells[1]!;

    // Pointer in blank space inside the cell (clientX=500, clientY=20) where
    // caretPositionFromPoint returns null or offset at end of text
    fireEvent.mouseMove(addCell, { metaKey: true, clientX: 500, clientY: 20 });
    expect(addCell.querySelector("[data-def-hover]")).toBeNull();

    fireEvent.click(addCell, { metaKey: true, clientX: 500, clientY: 20 });
    expect(document.querySelector("[data-definition-peek]")).toBeNull();

    // Direct unit check on pointInsideTokenRect
    const rect = {
      left: 40,
      right: 120,
      top: 10,
      bottom: 28,
      width: 80,
      height: 18,
      x: 40,
      y: 10,
      toJSON: () => ({}),
    } satisfies DOMRect;
    expect(pointInsideTokenRect(rect, 80, 18)).toBe(true);
    expect(pointInsideTokenRect(rect, 220, 18)).toBe(false);
  });

  it("clamps peek position to viewport width on the right and anchors by bottom when flipped above (B6, F1, F2)", () => {
    const rightEdge = clampPeekPosition(
      { top: 100, bottom: 120, left: 900 },
      { width: 1024, height: 768 },
      { width: 680, height: 240 },
    );
    expect(rightEdge.placement).toBe("below");
    expect(rightEdge.left).toBe(1024 - 680 - 12);
    expect(rightEdge.top).toBe(124);
    expect(rightEdge.bottom).toBeUndefined();

    const bottomEdge = clampPeekPosition(
      { top: 680, bottom: 700, left: 100 },
      { width: 1024, height: 768 },
      { width: 680, height: 240 },
    );
    expect(bottomEdge.placement).toBe("above");
    expect(bottomEdge.bottom).toBe(768 - 680 + 4);
    expect(bottomEdge.top).toBeUndefined();
    expect(bottomEdge.left).toBe(100);
    expect(bottomEdge.maxHeight).toBe(768 - (768 - 680 + 4) - 12);

    // Pin tokenPosition's use of clampPeekPosition on the rendered .peek-surface (F1, F2)
    renderDiffPane((c) => {
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 8,
        }),
        { name: "backoffDelay", complete: true, candidates: [] } satisfies DefinitionPayload,
      );
    });
    const addCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        top: 680,
        bottom: 700,
        left: 900,
        right: 960,
        width: 60,
        height: 20,
        x: 900,
        y: 680,
        toJSON: () => ({}),
      }),
    });
    try {
      fireEvent.click(addCell, { metaKey: true });
      const dialog = screen.getByRole("dialog", { name: "Definition of backoffDelay" });
      expect(dialog.style.left).toBe(`${1024 - 680 - 12}px`);
      expect(dialog.style.bottom).toBe(`${768 - 680 + 4}px`);
      expect(dialog.style.top).toBe("");
    } finally {
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  });

  it("allows member names and contextual identifiers like event.type, store.delete, and const { type, module } = options (R1)", () => {
    const customDiff: DiffResponse = {
      ...DIFF_FIXTURE,
      files: [
        {
          ...DIFF_FIXTURE.files[0]!,
          hunks: [
            {
              header: "",
              oldStart: 10,
              newStart: 10,
              lines: [
                {
                  type: "add",
                  oldNumber: null,
                  newNumber: 10,
                  text: "  event.type; store.delete(id); const { type, module } = options;",
                },
              ],
            },
          ],
        },
      ],
    };
    renderDiffPane((c) => {
      c.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/review/scheduler.ts", 3, true),
        customDiff,
      );
      c.setQueryData(
        highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
        {
          blob: "new-blob-222",
          language: "typescript",
          lines: [
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            '  event.<span class="hl-attr">type</span>; store.<span class="hl-fn">delete</span>(id); <span class="hl-keyword">const</span> { type, module } = options;',
          ],
        } satisfies HighlightPayload,
      );
    });

    const typeSpan = screen.getByText("type");
    fireEvent.mouseMove(typeSpan, { metaKey: true });
    expect(typeSpan.hasAttribute("data-def-hover")).toBe(true);

    const deleteSpan = screen.getByText("delete");
    fireEvent.mouseMove(deleteSpan, { metaKey: true });
    expect(deleteSpan.hasAttribute("data-def-hover")).toBe(true);

    // Also verify on bare (unhighlighted) text: `store.delete` and `const { type, module }`
    const cell = document.querySelector<HTMLElement>("td[data-code-cell]")!;
    const body = cell.querySelector(".code-body") ?? cell;
    body.textContent = "  event.type; store.delete(id); const { type, module } = options;";
    const textNode = body.firstChild!;

    // Point at `delete` in `store.delete` (offset 20)
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => ({ offsetNode: textNode, offset: 20, getClientRect: () => null }),
    });
    try {
      fireEvent.mouseMove(cell, { metaKey: true, clientX: 50, clientY: 15 });
      expect(cell.querySelector("[data-def-hover]")?.textContent).toBe("delete");
      fireEvent.mouseMove(cell, { metaKey: false });

      // Point at `module` in `const { type, module }` (offset 46)
      Object.defineProperty(document, "caretPositionFromPoint", {
        configurable: true,
        value: () => ({ offsetNode: textNode, offset: 46, getClientRect: () => null }),
      });
      fireEvent.mouseMove(cell, { metaKey: true, clientX: 80, clientY: 15 });
      expect(cell.querySelector("[data-def-hover]")?.textContent).toBe("module");
    } finally {
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    }
  });

  it("resolves the identifier when pointing at the right half of its last character (caret one past end, pointer inside rect) (R2)", () => {
    renderDiffPane((c) => {
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 21,
        }),
        { name: "attempt", complete: true, candidates: [] } satisfies DefinitionPayload,
      );
    });
    const addCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;
    // In `"  await backoffDelay(attempt);"`, `attempt` is at [21, 28) and `)` is at offset 28.
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => {
        const w = document.createTreeWalker(addCell, NodeFilter.SHOW_TEXT);
        let n: Node | null = w.nextNode();
        while (n && !n.textContent?.includes("attempt")) {
          n = w.nextNode();
        }
        const text = n?.textContent ?? "";
        const endOfAttempt = text.indexOf("attempt") + "attempt".length;
        return { offsetNode: n, offset: endOfAttempt, getClientRect: () => null };
      },
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        left: 140,
        right: 190,
        top: 10,
        bottom: 28,
        width: 50,
        height: 18,
        x: 140,
        y: 10,
        toJSON: () => ({}),
      }),
    });
    try {
      // Pointer at x=189 (right half of `t` in `attempt`, inside rect [140, 190])
      fireEvent.mouseMove(addCell, { metaKey: true, clientX: 189, clientY: 18 });
      expect(addCell.querySelector("[data-def-hover]")?.textContent).toBe("attempt");

      // Clicking at x=189 opens the peek with column = ident.start (21), not 28
      fireEvent.click(addCell, { metaKey: true, clientX: 189, clientY: 18 });
      expect(screen.getByRole("dialog", { name: "Definition of attempt" })).toBeTruthy();

      // Pointer at x=300 (blank space outside rect [140, 190]) does NOT hit `attempt`
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.mouseMove(addCell, { metaKey: true, clientX: 300, clientY: 18 });
      expect(addCell.querySelector("[data-def-hover]")).toBeNull();
    } finally {
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    }
  });

  // ⌘-hover wraps a plain-text identifier in its own underline span, and a
  // real click lands on that span. The click cleared the underline (detaching
  // the span) before resolving the token from the click's target, so ⌘-click
  // did nothing until a click happened to land without an underline drawn.
  it("⌘-click on the underline ⌘-hover drew opens the peek", () => {
    renderDiffPane((c) => {
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 21,
        }),
        { name: "attempt", complete: true, candidates: [] } satisfies DefinitionPayload,
      );
    });
    const addCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;
    Object.defineProperty(document, "caretPositionFromPoint", {
      configurable: true,
      value: () => {
        const w = document.createTreeWalker(addCell, NodeFilter.SHOW_TEXT);
        let n: Node | null = w.nextNode();
        while (n && !n.textContent?.includes("attempt")) n = w.nextNode();
        const text = n?.textContent ?? "";
        return { offsetNode: n, offset: text.indexOf("attempt") + 2, getClientRect: () => null };
      },
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        left: 140,
        right: 190,
        top: 10,
        bottom: 28,
        width: 50,
        height: 18,
        x: 140,
        y: 10,
        toJSON: () => ({}),
      }),
    });
    try {
      fireEvent.mouseMove(addCell, { metaKey: true, clientX: 160, clientY: 18 });
      const underline = addCell.querySelector<HTMLElement>("[data-def-hover]")!;
      expect(underline.textContent).toBe("attempt");
      // A real click lands on the innermost node under the pointer: the underline.
      fireEvent.click(underline, { metaKey: true, clientX: 160, clientY: 18 });
      expect(screen.queryByRole("dialog", { name: "Definition of attempt" })).toBeTruthy();
    } finally {
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
      Reflect.deleteProperty(document, "caretPositionFromPoint");
    }
  });

  it("uses snapshotApi in definitionQuery with rev, side, and snapshot pin query param (F1)", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ name: "fn", candidates: [], complete: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const def = definitionQuery(fixtureRef, "snap-42", {
        commit: "head-sha-222",
        scope: "head",
        side: "LEFT",
        path: "src/a.ts",
        line: 4,
        column: 2,
      });
      await queryClient.fetchQuery(def);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = String((fetchMock.mock.calls as unknown[][])[0]![0]);
      expect(calledUrl).toContain("rev=head-sha-222");
      expect(calledUrl).toContain("side=LEFT");
      expect(calledUrl).toContain("snapshot=snap-42");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("⌘-click on a RIGHT token opens a role=dialog peek, and Open records the jump via landing ack and supports goBack (B4, F8)", async () => {
    renderDiffPane((c) => {
      c.setQueryData(
        highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
        {
          blob: "new-blob-222",
          language: "typescript",
          lines: [
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(attempt);',
            '  job.<span class="hl-fn">report</span>(123);',
          ],
        } satisfies HighlightPayload,
      );
      c.setQueryData(
        highlightKey(fixtureRef, "retry-blob-333", "head-sha-222", "src/review/retry.ts"),
        {
          blob: "retry-blob-333",
          language: "typescript",
          lines: [
            '<span class="hl-comment">/* Exponential backoff */</span>',
            '<span class="hl-keyword">export function</span> <span class="hl-fn">backoffDelay</span>(attempt: number) {',
            "  const base = 250 * 2 ** (attempt - 1);",
            "  const jitter = Math.random() * base * 0.2;",
            "  return Math.min(base + jitter, 10_000);",
            "}",
            "// trailing line 7",
          ],
        } satisfies HighlightPayload,
      );
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 8,
        }),
        {
          name: "backoffDelay",
          complete: true,
          candidates: [
            {
              path: "src/review/retry.ts",
              line: 2,
              kind: "function",
              name: "backoffDelay",
              prStatus: "added",
            },
          ],
        } satisfies DefinitionPayload,
      );
    });

    fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });

    const dialog = screen.getByRole("dialog", { name: "Definition of backoffDelay" });
    expect(dialog).toBeTruthy();

    const peek = document.querySelector<HTMLElement>("[data-definition-peek]");
    expect(peek).toBeTruthy();
    expect(peek?.textContent).toContain("Definition");
    expect(peek?.textContent).toContain("function");
    expect(peek?.textContent).toContain("src/review/retry.ts:2");
    expect(peek?.textContent).toContain("A added in this PR");

    // 6-line snippet (lines 1..6) rendered from cached highlight data
    const snippetRows = peek?.querySelectorAll("[data-snippet-line]");
    expect(snippetRows?.length).toBe(6);
    expect(snippetRows?.[0]?.getAttribute("data-snippet-line")).toBe("1");
    expect(snippetRows?.[5]?.getAttribute("data-snippet-line")).toBe("6");
    expect(snippetRows?.[1]?.textContent).toContain("export function backoffDelay");

    // Clicking Open jumps to src/review/retry.ts:2 and records the visit via landing ack (B4)
    const openBtn = screen.getByRole("button", { name: "Open" });
    fireEvent.click(openBtn);
    expect(useUi.getState().path).toBe("src/review/retry.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:2");

    await vi.waitFor(() => {
      expect(useUi.getState().visits.stack.map((p) => p.path)).toEqual([
        "src/review/scheduler.ts",
        "src/review/retry.ts",
      ]);
    });
    expect(useUi.getState().visits.at).toBe(1);

    // Back (goBack) returns to the caller file via landing acknowledgement
    const unsub = useUi.subscribe((state, prev) => {
      const intent = state.restoreIntent;
      if (intent && intent !== prev.restoreIntent) {
        queueMicrotask(() => ackRequest(intent.id, true));
      }
      const req = state.revealRequest;
      if (req && req !== prev.revealRequest && req.scroll !== "expand") {
        queueMicrotask(() => ackRequest(req.id, true));
      }
    });
    try {
      await goBack();
      expect(useUi.getState().path).toBe("src/review/scheduler.ts");
      expect(useUi.getState().visits.at).toBe(0);
    } finally {
      unsub();
    }

    // A failed jump (nack) does not record a visit in visits.stack
    useUi.setState({ visits: { stack: [], at: -1 } });
    jumpToDefinition({
      path: "src/review/retry.ts",
      line: 999,
      kind: "function",
      name: "missing",
      prStatus: "added",
    });
    const pendingReq = useUi.getState().revealRequest;
    if (pendingReq) ackRequest(pendingReq.id, false);
    await Promise.resolve();
    expect(useUi.getState().visits.stack).toEqual([]);
  });

  it("⌘-click on a LEFT (deleted) token queries GET definition with side=LEFT and loads LEFT snippet with blob '' (F2, F7)", () => {
    renderDiffPane((c) => {
      c.setQueryData(highlightKey(fixtureRef, "", "base-sha-111", "src/review/oldScheduler.ts"), {
        blob: "old-blob-111",
        language: "typescript",
        lines: [
          "// line 1",
          "// line 2",
          '<span class="hl-keyword">export function</span> <span class="hl-fn">legacyCall</span>(attempt: number) {',
          "  return attempt;",
          "}",
        ],
      } satisfies HighlightPayload);
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "base-sha-111",
          scope: "head",
          side: "LEFT",
          path: "src/review/oldScheduler.ts",
          line: 10,
          column: 2,
        }),
        {
          name: "legacyCall",
          complete: true,
          candidates: [
            {
              path: "src/review/oldScheduler.ts",
              line: 3,
              kind: "function",
              name: "legacyCall",
              prStatus: "modified",
            },
          ],
        } satisfies DefinitionPayload,
      );
    });

    const delCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[0]!;
    fireEvent.click(delCell, { metaKey: true });

    const peek = document.querySelector<HTMLElement>("[data-definition-peek]");
    expect(peek).toBeTruthy();
    expect(peek?.textContent).toContain("src/review/oldScheduler.ts:3");
    expect(peek?.textContent).toContain("M modified in this PR");
    expect(peek?.textContent).toContain("export function legacyCall");
  });

  it("closes the peek on scroll and on file change (F6)", () => {
    renderDiffPane((c) => {
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 8,
        }),
        {
          name: "backoffDelay",
          complete: true,
          candidates: [],
        } satisfies DefinitionPayload,
      );
    });

    const addCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;
    fireEvent.click(addCell, { metaKey: true });
    expect(document.querySelector("[data-definition-peek]")).toBeTruthy();

    // Scrolling the diff pane closes the peek
    const pane = document.querySelector<HTMLElement>("[data-diff-root]")!;
    fireEvent.scroll(pane);
    expect(document.querySelector("[data-definition-peek]")).toBeNull();

    // Reopen, then switch file -> closes the peek
    fireEvent.click(addCell, { metaKey: true });
    expect(document.querySelector("[data-definition-peek]")).toBeTruthy();
    act(() => {
      selectFile("src/review/retry.ts");
    });
    expect(document.querySelector("[data-definition-peek]")).toBeNull();
  });

  it("F12 prioritizes pointer token over focused line, and skips leading keywords on focused line (F4)", () => {
    renderDiffPane((c) => {
      c.setQueryData(
        highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
        {
          blob: "new-blob-222",
          language: "typescript",
          lines: [
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(attempt);',
            '  job.<span class="hl-fn">report</span>(123);',
          ],
        } satisfies HighlightPayload,
      );
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 8,
        }),
        {
          name: "backoffDelay",
          complete: true,
          candidates: [],
        } satisfies DefinitionPayload,
      );
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 11,
          column: 6,
        }),
        {
          name: "report",
          complete: true,
          candidates: [],
        } satisfies DefinitionPayload,
      );
    });

    // Focus line 10 (`await backoffDelay(attempt);`): F12 with no pointer skips `await` and picks `backoffDelay`
    act(() => {
      useUi.setState({ focusLine: "RIGHT:10" });
    });
    fireEvent.keyDown(document, { key: "F12" });
    expect(screen.getByRole("dialog", { name: "Definition of backoffDelay" })).toBeTruthy();

    // Move pointer over `report` on line 11 while focusLine is still RIGHT:10 -> F12 picks pointer token `report`
    fireEvent.keyDown(document, { key: "Escape" });
    const reportSpan = screen.getByText("report");
    fireEvent.mouseMove(reportSpan);
    fireEvent.keyDown(document, { key: "F12" });
    expect(screen.getByRole("dialog", { name: "Definition of report" })).toBeTruthy();
  });

  it("renders a multi-candidate list ('N definitions named … · matched by name') and supports keyboard navigation and Find uses (s)", () => {
    renderDiffPane((c) => {
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 11,
          column: 2,
        }),
        {
          name: "report",
          complete: true,
          candidates: [
            {
              path: "src/review/job.ts",
              line: 14,
              kind: "method",
              name: "report",
              prStatus: "none",
            },
            {
              path: "src/telemetry/reporter.ts",
              line: 8,
              kind: "function",
              name: "report",
              prStatus: "added",
            },
            {
              path: "src/review/scheduler.test.ts",
              line: 36,
              kind: "property",
              name: "report",
              prStatus: "modified",
            },
          ],
        } satisfies DefinitionPayload,
      );
    });

    // Trigger via F12 on focused line 11
    act(() => {
      useUi.setState({ focusLine: "RIGHT:11" });
    });
    fireEvent.keyDown(document, { key: "F12" });

    const peek = document.querySelector<HTMLElement>("[data-definition-peek]");
    expect(peek).toBeTruthy();
    expect(peek?.textContent).toContain("3 definitions named report · matched by name");

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");

    // ArrowDown moves selection to second candidate (src/telemetry/reporter.ts:8)
    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(options[1]?.getAttribute("aria-selected")).toBe("true");

    // Pressing 's' opens Find uses (whole-tree search pre-filled with /\breport\b/)
    fireEvent.keyDown(document, { key: "s" });
    expect(document.querySelector("[data-definition-peek]")).toBeNull();
    expect(selectSearchOpen(useUi.getState())).toBe(true);
    expect(selectSearchMode(useUi.getState())).toBe("repo");
    expect(selectSearch(useUi.getState())).toMatchObject({
      query: String.raw`/\breport\b/`,
      include: "",
    });
  });

  it("shows '· first 40 files' only when filesCapped is true, '· incomplete' otherwise, and retains list previews past the 8th after pointer leaves (F3, F5)", () => {
    const nineCandidates = Array.from({ length: 9 }, (_, i) => ({
      path: `src/extra/cand${i + 1}.ts`,
      line: 1,
      kind: "function" as const,
      name: "report",
      prStatus: "none" as const,
    }));
    const client = renderDiffPane((c) => {
      c.setQueryData(highlightKey(fixtureRef, "", "head-sha-222", "src/extra/cand9.ts"), {
        blob: "b9",
        language: "typescript",
        lines: ["export function reportFromCand9() {}"],
      } satisfies HighlightPayload);
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 11,
          column: 2,
        }),
        {
          name: "report",
          complete: false,
          candidates: nineCandidates,
        } satisfies DefinitionPayload,
      );
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 8,
        }),
        {
          name: "backoffDelay",
          complete: false,
          filesCapped: true,
          candidates: nineCandidates,
        } satisfies DefinitionPayload,
      );
    });
    void client;

    act(() => {
      useUi.setState({ focusLine: "RIGHT:11" });
    });
    fireEvent.keyDown(document, { key: "F12" });

    const peek = document.querySelector<HTMLElement>("[data-definition-peek]")!;
    // Without filesCapped, incomplete payload says "· incomplete", not "· first 40 files"
    expect(peek.textContent).toContain("· matched by name · incomplete");
    expect(peek.textContent).not.toContain("first 40 files");

    // 9th candidate (index 8) initially shows fallback (`function report`), not highlighted line
    const options = screen.getAllByRole("option");
    expect(options[8]?.textContent).toContain("function report");
    expect(options[8]?.textContent).not.toContain("reportFromCand9");

    // Hovering 9th candidate enables its preview
    // A candidate that appears under a resting pointer does not take the selection
    slideUnderPointer(options[8]!);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    movePointerOnto(options[8]!);
    expect(options[8]?.getAttribute("aria-selected")).toBe("true");
    expect(options[8]?.textContent).toContain("export function reportFromCand9() {}");

    // Moving pointer to 1st candidate keeps the 9th candidate's loaded preview (F5)
    movePointerOnto(options[0]!);
    expect(options[8]?.textContent).toContain("export function reportFromCand9() {}");

    // When filesCapped: true (on line 10), header says "· first 40 files"
    fireEvent.keyDown(document, { key: "Escape" });
    act(() => {
      useUi.setState({ focusLine: "RIGHT:10" });
    });
    fireEvent.keyDown(document, { key: "F12" });
    const cappedPeek = document.querySelector<HTMLElement>("[data-definition-peek]")!;
    expect(cappedPeek.textContent).toContain("· matched by name · first 40 files");
  });

  it("recovers from current-file transient OutlineUnavailableError (503): fails once then succeeds -> reopening yields the definition", async () => {
    let attempts = 0;
    const fetchMock = vi.fn((url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("/definition")) {
        attempts++;
        if (attempts === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: "Outline worker job failed", code: "outline_unavailable" }),
              {
                status: 503,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              name: "backoffDelay",
              complete: true,
              candidates: [
                {
                  path: "src/review/retry.ts",
                  line: 2,
                  kind: "function",
                  name: "backoffDelay",
                  prStatus: "added",
                },
              ],
            } satisfies DefinitionPayload),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      renderDiffPane((c) => {
        c.setQueryData(
          highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
          {
            blob: "new-blob-222",
            language: "typescript",
            lines: [
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(attempt);',
            ],
          } satisfies HighlightPayload,
        );
        c.setQueryData(
          highlightKey(fixtureRef, "retry-blob-333", "head-sha-222", "src/review/retry.ts"),
          {
            blob: "retry-blob-333",
            language: "typescript",
            lines: [
              '<span class="hl-keyword">export function</span> <span class="hl-fn">backoffDelay</span>() {}',
            ],
          } satisfies HighlightPayload,
        );
      });

      // 1. First open: fetch returns 503
      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });

      await vi.waitFor(() => {
        expect(
          document.querySelector<HTMLElement>("[data-definition-peek]")?.textContent,
        ).toContain("Could not look up backoffDelay");
      });
      expect(attempts).toBe(1);

      // Peek has Retry button in error state
      const errPeek = document.querySelector<HTMLElement>("[data-definition-peek]")!;
      expect(within(errPeek).getByRole("button", { name: "Retry" })).toBeTruthy();

      // 2. Close peek (e.g. scroll or Escape)
      const pane = document.querySelector<HTMLElement>("[data-diff-root]")!;
      fireEvent.scroll(pane);
      expect(document.querySelector("[data-definition-peek]")).toBeNull();

      // 3. Reopen peek: service has recovered, second fetch succeeds
      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });

      await vi.waitFor(() => {
        const peek = document.querySelector<HTMLElement>("[data-definition-peek]");
        expect(peek?.textContent).toContain("Definition");
        expect(peek?.textContent).toContain("src/review/retry.ts:2");
      });
      expect(attempts).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recovers from cross-file transient failure (transient: true): fails once then succeeds -> reopening yields the definition", async () => {
    let attempts = 0;
    const fetchMock = vi.fn((url: string | URL | Request) => {
      const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (urlStr.includes("/definition")) {
        attempts++;
        if (attempts === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                name: "backoffDelay",
                candidates: [],
                complete: false,
                transient: true,
              } satisfies DefinitionPayload),
              {
                status: 200,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              name: "backoffDelay",
              complete: true,
              candidates: [
                {
                  path: "src/review/retry.ts",
                  line: 2,
                  kind: "function",
                  name: "backoffDelay",
                  prStatus: "added",
                },
              ],
            } satisfies DefinitionPayload),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      renderDiffPane((c) => {
        c.setQueryData(
          highlightKey(fixtureRef, "new-blob-222", "head-sha-222", "src/review/scheduler.ts"),
          {
            blob: "new-blob-222",
            language: "typescript",
            lines: [
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              "",
              '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(attempt);',
            ],
          } satisfies HighlightPayload,
        );
        c.setQueryData(
          highlightKey(fixtureRef, "retry-blob-333", "head-sha-222", "src/review/retry.ts"),
          {
            blob: "retry-blob-333",
            language: "typescript",
            lines: [
              '<span class="hl-keyword">export function</span> <span class="hl-fn">backoffDelay</span>() {}',
            ],
          } satisfies HighlightPayload,
        );
      });

      // 1. First open: transient empty result returned
      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });

      await vi.waitFor(() => {
        expect(
          document.querySelector<HTMLElement>("[data-definition-peek]")?.textContent,
        ).toContain("No definition found for backoffDelay");
      });
      expect(attempts).toBe(1);

      // 2. Close peek
      const pane = document.querySelector<HTMLElement>("[data-diff-root]")!;
      fireEvent.scroll(pane);
      expect(document.querySelector("[data-definition-peek]")).toBeNull();

      // 3. Reopen peek: because transient: true sets staleTime: 0 and refetchOnMount: true, it refetches and succeeds
      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });

      await vi.waitFor(() => {
        const peek = document.querySelector<HTMLElement>("[data-definition-peek]");
        expect(peek?.textContent).toContain("Definition");
        expect(peek?.textContent).toContain("src/review/retry.ts:2");
      });
      expect(attempts).toBe(2);

      // 4. Close and reopen again with deterministic result: does NOT refetch (staleTime: Infinity)
      fireEvent.scroll(pane);
      expect(document.querySelector("[data-definition-peek]")).toBeNull();

      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });
      expect(document.querySelector("[data-definition-peek]")).toBeTruthy();
      expect(attempts).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows floating 'Definition' and 'Find uses' actions when a single identifier is selected, not for multi-word or keyword selections, and triggers peek / Find uses", async () => {
    const cleanup = setupSelectionOccurrences({ debounceMs: 10 });
    try {
      renderDiffPane((c) => {
        c.setQueryData(
          definitionKey(fixtureRef, "unbound", {
            commit: "head-sha-222",
            scope: "head",
            side: "RIGHT",
            path: "src/review/scheduler.ts",
            line: 10,
            column: 8,
          }),
          {
            name: "backoffDelay",
            complete: true,
            candidates: [
              {
                path: "src/review/retry.ts",
                line: 2,
                kind: "function",
                name: "backoffDelay",
                prStatus: "added",
              },
            ],
          } satisfies DefinitionPayload,
        );
      });

      const addCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;

      // 1. Multi-word selection ("await backoffDelay") -> occurrence marks qualify,
      //    but wholeWord is false so selection actions do NOT appear.
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectInCell(addCell, "await backoffDelay");
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(useUi.getState().occurrence?.term).toBe("await backoffDelay");
      });
      expect(document.querySelector("[data-selection-actions]")).toBeNull();

      // Clear selection before next step so text nodes normalize
      act(() => {
        window.getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
      });
      await vi.waitFor(() => {
        expect(useUi.getState().occurrence).toBeNull();
      });

      // 2. Keyword selection ("await") -> rejected as reserved keyword.
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectInCell(addCell, "await");
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(useUi.getState().occurrence?.term).toBe("await");
      });
      expect(document.querySelector("[data-selection-actions]")).toBeNull();

      // 3. Single identifier selection ("backoffDelay") -> selection actions appear!
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectInCell(addCell, "backoffDelay");
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });

      await vi.waitFor(() => {
        expect(document.querySelector("[data-selection-actions]")).toBeTruthy();
      });
      const toolbar = screen.getByRole("toolbar", { name: "Actions for backoffDelay" });
      const defBtn = within(toolbar).getByRole("button", { name: "Definition" });
      const usesBtn = within(toolbar).getByRole("button", { name: "Find uses" });
      expect(defBtn).toBeTruthy();
      expect(usesBtn).toBeTruthy();

      // 4. Clicking "Definition" opens the exact same peek as ⌘-click on backoffDelay
      fireEvent.click(defBtn);
      const peek = document.querySelector<HTMLElement>("[data-definition-peek]");
      expect(peek).toBeTruthy();
      expect(peek?.textContent).toContain("src/review/retry.ts:2");
      expect(document.querySelector("[data-selection-actions]")).toBeNull();

      // Close the peek with Escape
      fireEvent.keyDown(document, { key: "Escape" });
      expect(document.querySelector("[data-definition-peek]")).toBeNull();

      // 5. Re-select "report" on line 11 (`  job.report(123);`) and click "Find uses"
      const secondAddCell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[2]!;
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectInCell(secondAddCell, "report");
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });

      await vi.waitFor(() => {
        expect(screen.getByRole("toolbar", { name: "Actions for report" })).toBeTruthy();
      });
      const reportToolbar = screen.getByRole("toolbar", { name: "Actions for report" });
      fireEvent.click(within(reportToolbar).getByRole("button", { name: "Find uses" }));

      expect(selectSearchOpen(useUi.getState())).toBe(true);
      expect(selectSearchMode(useUi.getState())).toBe("repo");
      expect(selectSearch(useUi.getState())).toMatchObject({
        query: String.raw`/\breport\b/`,
        include: "",
      });

      // 6. Collapsing the selection dismisses the actions
      act(() => {
        window.getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
      });
      await vi.waitFor(() => {
        expect(document.querySelector("[data-selection-actions]")).toBeNull();
      });
    } finally {
      cleanup();
    }
  });

  it("hides the selection toolbar when extending the selection across cells or after opening the peek with F12 and closing it", async () => {
    const cleanup = setupSelectionOccurrences({ debounceMs: 10 });
    try {
      renderDiffPane((c) => {
        c.setQueryData(
          definitionKey(fixtureRef, "unbound", {
            commit: "head-sha-222",
            scope: "head",
            side: "RIGHT",
            path: "src/review/scheduler.ts",
            line: 10,
            column: 8,
          }),
          {
            name: "backoffDelay",
            complete: true,
            candidates: [
              {
                path: "src/review/retry.ts",
                line: 2,
                kind: "function",
                name: "backoffDelay",
                prStatus: "added",
                match: "import",
              },
            ],
          } satisfies DefinitionPayload,
        );
      });

      const cells = document.querySelectorAll<HTMLElement>("td[data-code-cell]");
      const addCell = cells[1]!;
      const secondAddCell = cells[2]!;

      // 1. Select single identifier "backoffDelay" in addCell -> toolbar appears
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectInCell(addCell, "backoffDelay");
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(document.querySelector("[data-selection-actions]")).toBeTruthy();
      });

      // 2. Extend the selection across cells (from addCell into secondAddCell):
      //    `state.occurrence` intentionally retains the old "backoffDelay" highlight,
      //    but the selection toolbar must hide immediately!
      act(() => {
        const startRoot = addCell.querySelector(".code-body") ?? addCell;
        const endRoot = secondAddCell.querySelector(".code-body") ?? secondAddCell;
        const startText = document.createTreeWalker(startRoot, NodeFilter.SHOW_TEXT).nextNode()!;
        const endText = document.createTreeWalker(endRoot, NodeFilter.SHOW_TEXT).nextNode()!;
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        const range = document.createRange();
        range.setStart(startText, 0);
        range.setEnd(endText, 1);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(document.querySelector("[data-selection-actions]")).toBeNull();
      });
      expect(useUi.getState().occurrence?.term).toBe("backoffDelay");

      // 3. Re-select single identifier "backoffDelay" -> toolbar reappears
      act(() => {
        window.getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
      });
      await vi.waitFor(() => {
        expect(useUi.getState().occurrence).toBeNull();
      });

      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectInCell(addCell, "backoffDelay");
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(document.querySelector("[data-selection-actions]")).toBeTruthy();
      });

      // 4. Press F12 to open the definition peek -> toolbar hides, and closing the peek
      //    with Escape does NOT resurrect the toolbar!
      fireEvent.keyDown(document, { key: "F12" });
      expect(document.querySelector("[data-definition-peek]")).toBeTruthy();
      expect(document.querySelector("[data-selection-actions]")).toBeNull();

      fireEvent.keyDown(document, { key: "Escape" });
      expect(document.querySelector("[data-definition-peek]")).toBeNull();
      expect(document.querySelector("[data-selection-actions]")).toBeNull();

      // 5. Select a new identifier "report" on line 11 -> toolbar appears; then
      //    perform a complete mousedown -> mouseup -> click sequence on the
      //    "Definition" button, wait past requestAnimationFrame, and press Escape ->
      //    the toolbar must NOT resurrect!
      act(() => {
        document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
        selectInCell(secondAddCell, "report");
        window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
      });
      await vi.waitFor(() => {
        expect(screen.getByRole("toolbar", { name: "Actions for report" })).toBeTruthy();
      });

      const reportToolbar = screen.getByRole("toolbar", { name: "Actions for report" });
      const defButton = within(reportToolbar).getByRole("button", { name: "Definition" });

      fireEvent.mouseDown(defButton, { button: 0 });
      fireEvent.mouseUp(defButton, { button: 0 });
      fireEvent.click(defButton, { button: 0 });

      expect(document.querySelector("[data-definition-peek]")).toBeTruthy();
      expect(document.querySelector("[data-selection-actions]")).toBeNull();

      // Wait past any pending requestAnimationFrame / debounce settle callbacks
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      });

      fireEvent.keyDown(document, { key: "Escape" });
      expect(document.querySelector("[data-definition-peek]")).toBeNull();
      expect(document.querySelector("[data-selection-actions]")).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("shows 'matched by name' only for name-only matches based on candidate provenance", () => {
    renderDiffPane((c) => {
      // Line 10 (`backoffDelay`): 1 candidate with `match: "name"` -> shows "· matched by name"
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 10,
          column: 8,
        }),
        {
          name: "backoffDelay",
          complete: true,
          candidates: [
            {
              path: "src/review/retry.ts",
              line: 2,
              kind: "function",
              name: "backoffDelay",
              prStatus: "added",
              match: "name",
            },
          ],
        } satisfies DefinitionPayload,
      );
      // Line 11 (`report` at col 2): 2 candidates both with `match: "member"` -> does NOT show "matched by name"
      c.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 11,
          column: 2,
        }),
        {
          name: "count",
          complete: true,
          candidates: [
            {
              path: "src/review/scheduler.ts",
              line: 15,
              kind: "method",
              name: "count",
              prStatus: "none",
              match: "member",
            },
            {
              path: "src/review/scheduler.ts",
              line: 18,
              kind: "method",
              name: "count",
              prStatus: "none",
              match: "member",
            },
          ],
        } satisfies DefinitionPayload,
      );
    });

    // 1. Single candidate with `match: "name"` includes "· matched by name"
    act(() => {
      useUi.setState({ focusLine: "RIGHT:10" });
    });
    fireEvent.keyDown(document, { key: "F12" });
    const singleNamePeek = document.querySelector<HTMLElement>("[data-definition-peek]")!;
    expect(singleNamePeek.textContent).toContain("· matched by name");
    fireEvent.keyDown(document, { key: "Escape" });

    // 2. Multiple candidates all with `match: "member"` do NOT say "matched by name"
    act(() => {
      useUi.setState({ focusLine: "RIGHT:11" });
    });
    fireEvent.keyDown(document, { key: "F12" });
    const memberListPeek = document.querySelector<HTMLElement>("[data-definition-peek]")!;
    expect(memberListPeek.textContent).toContain("2 definitions named count");
    expect(memberListPeek.textContent).not.toContain("matched by name");
  });
});

interface SurfaceRow {
  line: number;
  side?: "LEFT" | "RIGHT";
  html: string;
}

/**
 * A pane of one code table in the attribute contract `BlobPane` (`data-rev`)
 * and `CommitViewer` (`data-commit`) render, hosting `useDefinitionPeek`.
 */
const SurfaceHarness = ({
  table,
  rows,
  panelId,
}: {
  table: Record<string, string>;
  rows: readonly SurfaceRow[];
  panelId: string;
}): ReactNode => {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const peek = useDefinitionPeek(paneRef, true);
  return (
    <div ref={paneRef} data-panel-id={panelId}>
      <table data-panel-id={panelId} {...table}>
        <tbody>
          {rows.map((row) => (
            <tr
              key={`${row.side ?? ""}${row.line}`}
              data-left-key={row.side === "LEFT" ? `LEFT:${row.line}` : undefined}
              data-right-key={row.side === "RIGHT" ? `RIGHT:${row.line}` : undefined}
            >
              <td
                data-code-cell
                data-line={row.side ? undefined : row.line}
                {...(row.side ? { "data-side": row.side } : {})}
                dangerouslySetInnerHTML={{ __html: row.html }}
              />
            </tr>
          ))}
        </tbody>
      </table>
      {peek}
    </div>
  );
};

const renderSurface = (props: {
  table: Record<string, string>;
  rows: readonly SurfaceRow[];
  panelId: string;
}): void => {
  render(
    <QueryClientProvider client={queryClient}>
      <SurfaceHarness {...props} />
    </QueryClientProvider>,
  );
};

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

const urlOf = (url: string | URL | Request): string =>
  typeof url === "string" ? url : url instanceof URL ? url.href : url.url;

const placeCaret = (cell: HTMLElement, target: string, inside = 2): void => {
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n instanceof Text && n.data.includes(target)) {
      const range = document.createRange();
      range.setStart(n, n.data.indexOf(target) + inside);
      range.collapse(true);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      return;
    }
  }
  throw new Error(`Text node for ${target} not found`);
};

const BLOB_ROWS: readonly SurfaceRow[] = [
  {
    line: 1,
    html: '<span class="hl-keyword">import</span> { x } <span class="hl-keyword">from</span> "y";',
  },
  {
    line: 2,
    html: '  <span class="hl-keyword">await</span> <span class="hl-fn">backoffDelay</span>(attempt);',
  },
];

const COMMIT_ROWS: readonly SurfaceRow[] = [
  { line: 4, side: "LEFT", html: "  legacyCall(attempt);" },
  { line: 4, side: "RIGHT", html: '  <span class="hl-fn">backoffDelay</span>(attempt);' },
];

const backoffCandidate = (
  prStatus: "added" | "modified" | "none",
  path = "src/review/retry.ts",
): DefinitionPayload => ({
  name: "backoffDelay",
  complete: true,
  candidates: [{ path, line: 2, kind: "function", name: "backoffDelay", prStatus }],
});

const surfaceSession = (): ReturnType<typeof makeSession> =>
  makeSession({
    base: "base-sha-111",
    head: "head-sha-222",
    headFiles: [
      makeFile("src/review/scheduler.ts", { status: "modified" }),
      makeFile("src/review/retry.ts", { status: "added", blob: "retry-blob-333" }),
    ],
  });

const blobTable = (rev: string): Record<string, string> => ({
  "data-repo": "octo/purr",
  "data-path": "src/review/scheduler.ts",
  "data-rev": rev,
});

describe("DefinitionPeek on blob and commit surfaces", () => {
  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
    window.getSelection()?.removeAllRanges();
  });

  describe("a file at a revision (BlobPane contract)", () => {
    beforeEach(() => {
      resetUi({ pr: fixtureRef, scope: "head", path: "src/review/scheduler.ts", booted: true });
      queryClient.setQueryData(sessionKey(fixtureRef), surfaceSession());
    });

    it("⌘-hover underlines, ⌘-click peeks at the blob's own revision, and Open from a historical revision stays at that revision", () => {
      queryClient.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "old-blame-sha",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 2,
          column: 8,
        }),
        backoffCandidate("added"),
      );
      renderSurface({ table: blobTable("old-blame-sha"), rows: BLOB_ROWS, panelId: "blob-1" });

      const token = screen.getByText("backoffDelay");
      fireEvent.mouseMove(token, { metaKey: true });
      expect(token.hasAttribute("data-def-hover")).toBe(true);
      fireEvent.keyUp(window, { key: "Meta", metaKey: false });
      expect(token.hasAttribute("data-def-hover")).toBe(false);

      fireEvent.click(token, { metaKey: true });
      const peek = document.querySelector<HTMLElement>("[data-definition-peek]")!;
      expect(peek.textContent).toContain("src/review/retry.ts:2");
      expect(peek.textContent).toContain("A added in this PR");
      expect(peek.textContent).toContain("open");
      expect(peek.textContent).not.toContain("open in diff");

      // retry.ts is in the PR's diff at head, but line 2 is a line of
      // old-blame-sha: the diff would show another revision's line 2.
      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      const opened = useUi.getState().panels.panels.find((p) => p.kind === "blob");
      expect(opened).toMatchObject({ path: "src/review/retry.ts", rev: "old-blame-sha", line: 2 });
      expect(useUi.getState().path).not.toBe("src/review/retry.ts");
    });

    it("F12 peeks at the identifier under the caret in a blob", () => {
      queryClient.setQueryData(
        definitionKey(fixtureRef, "unbound", {
          commit: "old-blame-sha",
          scope: "head",
          side: "RIGHT",
          path: "src/review/scheduler.ts",
          line: 2,
          column: 8,
        }),
        backoffCandidate("added"),
      );
      renderSurface({ table: blobTable("old-blame-sha"), rows: BLOB_ROWS, panelId: "blob-1" });
      const cell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;
      placeCaret(cell, "backoffDelay");
      fireEvent.keyDown(document, { key: "F12" });
      const peek = document.querySelector<HTMLElement>("[data-definition-peek]");
      expect(peek?.textContent).toContain("src/review/retry.ts:2");
    });

    it("a settled single-identifier selection in a blob offers Definition and Find uses", async () => {
      const cleanup = setupSelectionOccurrences({ debounceMs: 10 });
      try {
        queryClient.setQueryData(
          definitionKey(fixtureRef, "unbound", {
            commit: "old-blame-sha",
            scope: "head",
            side: "RIGHT",
            path: "src/review/scheduler.ts",
            line: 2,
            column: 8,
          }),
          backoffCandidate("added"),
        );
        renderSurface({ table: blobTable("old-blame-sha"), rows: BLOB_ROWS, panelId: "blob-1" });
        const cell = document.querySelectorAll<HTMLElement>("td[data-code-cell]")[1]!;
        act(() => {
          document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
          selectInCell(cell, "backoffDelay");
          window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        });
        const toolbar = await screen.findByRole("toolbar", { name: "Actions for backoffDelay" });
        fireEvent.click(within(toolbar).getByRole("button", { name: "Definition" }));
        expect(document.querySelector("[data-definition-peek]")?.textContent).toContain(
          "src/review/retry.ts:2",
        );
        fireEvent.keyDown(document, { key: "Escape" });

        act(() => {
          window.getSelection()?.removeAllRanges();
          document.dispatchEvent(new Event("selectionchange"));
        });
        await vi.waitFor(() => expect(useUi.getState().occurrence).toBeNull());
        act(() => {
          document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
          selectInCell(cell, "attempt");
          window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        });
        const second = await screen.findByRole("toolbar", { name: "Actions for attempt" });
        fireEvent.click(within(second).getByRole("button", { name: "Find uses" }));
        expect(selectSearchOpen(useUi.getState())).toBe(true);
        expect(selectSearch(useUi.getState())).toMatchObject({
          query: String.raw`/\battempt\b/`,
          include: "",
        });
      } finally {
        cleanup();
      }
    });

    it("from a blob at the scope's head revision, Open lands in the diff when the file is in it and opens the file otherwise", () => {
      jumpToDefinition(backoffCandidate("added").candidates[0]!, {
        scope: "head",
        rev: "head-sha-222",
        surface: "blob",
      });
      expect(useUi.getState().path).toBe("src/review/retry.ts");
      expect(useUi.getState().focusLine).toBe("RIGHT:2");
      expect(useUi.getState().panels.panels.some((p) => p.kind === "blob")).toBe(false);

      jumpToDefinition(backoffCandidate("none", "src/untouched.ts").candidates[0]!, {
        scope: "head",
        rev: "head-sha-222",
        surface: "blob",
      });
      expect(useUi.getState().panels.panels.find((p) => p.kind === "blob")).toMatchObject({
        path: "src/untouched.ts",
        rev: "head-sha-222",
        line: 2,
      });
    });
  });

  describe("⌘-hover preloads the peek", () => {
    const definitionUrl = /^\/api\/hosts\/github\.com\/repos\/octo\/lib\/definition\?/;
    const highlightUrl = /^\/api\/hosts\/github\.com\/repos\/octo\/lib\/highlight\?/;
    const highlighted: HighlightPayload = {
      blob: "b-blob",
      language: "typescript",
      lines: ["// b", '<span class="hl-fn">backoffDelay</span>'],
    };
    let asked: { url: string; signal: AbortSignal | null | undefined }[];
    let answer: (url: string, init?: RequestInit) => Promise<Response>;
    const definitions = () => asked.filter((r) => definitionUrl.test(r.url));
    const columns = () =>
      definitions().map((r) => new URL(r.url, "http://localhost").searchParams.get("column"));

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      resetUi({
        pr: null,
        tabs: [],
        activeCommit: { repoPath: "octo/lib", oid: "c0ffee", path: "src/a.ts", tab: "t1" },
        booted: true,
      });
      asked = [];
      answer = (url) =>
        Promise.resolve(
          jsonResponse(
            highlightUrl.test(url) ? highlighted : backoffCandidate("modified", "src/b.ts"),
          ),
        );
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request, init?: RequestInit) => {
          asked.push({ url: urlOf(url), signal: init?.signal });
          return answer(urlOf(url));
        }),
      );
      renderSurface({
        table: { "data-repo": "octo/lib", "data-commit": "c0ffee", "data-path": "src/a.ts" },
        rows: [
          {
            line: 4,
            side: "RIGHT",
            html: '<span class="hl-fn">backoffDelay</span>(<span class="hl-fn">other</span>)',
          },
        ],
        panelId: "main",
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const rest = (ms = 60) => act(() => vi.advanceTimersByTimeAsync(ms));

    it("fetches the definition and its snippet, so the click shows both at once and asks nothing", async () => {
      fireEvent.mouseMove(screen.getByText("backoffDelay"), { metaKey: true });
      await rest();
      expect(columns()).toEqual(["0"]);
      expect(asked.filter((r) => highlightUrl.test(r.url))).toHaveLength(1);

      const before = asked.length;
      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });
      const peek = document.querySelector("[data-definition-peek]")!;
      expect(peek.textContent).toContain("src/b.ts:2");
      // Only the highlighting is answered here, so the line's text is its.
      expect(peek.querySelector("[data-snippet-line='2']")?.textContent).toContain("backoffDelay");
      await rest();
      expect(asked).toHaveLength(before);
    });

    it("a click before the answer joins the request, and releasing ⌘ does not cancel it", async () => {
      const slow = Promise.withResolvers<Response>();
      answer = (url) =>
        definitionUrl.test(url) ? slow.promise : Promise.resolve(jsonResponse(highlighted));
      fireEvent.mouseMove(screen.getByText("backoffDelay"), { metaKey: true });
      await rest();
      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });
      fireEvent.keyUp(window, { key: "Meta", metaKey: false });
      await rest();
      expect(definitions()).toHaveLength(1);
      // Nor does ⌘ resting on another token while the peek waits.
      fireEvent.mouseMove(screen.getByText("other"), { metaKey: true });
      await rest();
      expect(columns()).toEqual(["0", "13"]);
      expect(definitions()[0]!.signal?.aborted).toBe(false);
      slow.resolve(jsonResponse(backoffCandidate("modified", "src/b.ts")));
      await rest();
      expect(document.querySelector("[data-definition-peek]")?.textContent).toContain("src/b.ts:2");
    });

    it("asks nothing for a token the pointer only passes, and drops the request of one it leaves", async () => {
      answer = () => new Promise(() => {});
      fireEvent.mouseMove(screen.getByText("backoffDelay"), { metaKey: true });
      await rest(20);
      fireEvent.mouseMove(screen.getByText("other"), { metaKey: true });
      await rest();
      expect(columns()).toEqual(["13"]);
      fireEvent.keyUp(window, { key: "Meta", metaKey: false });
      await rest(0);
      expect(definitions()[0]!.signal?.aborted).toBe(true);
    });

    it("leaving a token drops the snippet it was fetching too", async () => {
      answer = (url) =>
        highlightUrl.test(url)
          ? new Promise(() => {})
          : Promise.resolve(jsonResponse(backoffCandidate("modified", "src/b.ts")));
      fireEvent.mouseMove(screen.getByText("backoffDelay"), { metaKey: true });
      await rest();
      const snippet = asked.find((r) => highlightUrl.test(r.url));
      expect(snippet?.signal?.aborted).toBe(false);
      fireEvent.mouseMove(screen.getByText("backoffDelay"));
      await rest(0);
      expect(snippet?.signal?.aborted).toBe(true);
    });

    it("a token split over several elements asks once, and is dropped when the pointer leaves", async () => {
      unmountAll();
      renderSurface({
        table: { "data-repo": "octo/lib", "data-commit": "c0ffee", "data-path": "src/a.ts" },
        rows: [{ line: 4, side: "RIGHT", html: "<b>back</b><b>off</b>()" }],
        panelId: "main",
      });
      answer = () => new Promise(() => {});
      fireEvent.mouseMove(screen.getByText("back"), { metaKey: true });
      await rest();
      fireEvent.mouseMove(screen.getByText("back"), { metaKey: true });
      await rest();
      expect(columns()).toEqual(["0"]);
      expect(definitions()[0]!.signal?.aborted).toBe(false);
      fireEvent.mouseMove(screen.getByText("back"));
      await rest(0);
      expect(definitions()[0]!.signal?.aborted).toBe(true);
    });

    it("⇧ pressed and let go while ⌘ stays down fetches the token again", async () => {
      const token = screen.getByText("backoffDelay");
      answer = () => new Promise(() => {});
      fireEvent.mouseMove(token, { metaKey: true });
      await rest();
      fireEvent.keyDown(document, { key: "Shift", metaKey: true, shiftKey: true });
      await rest(0);
      expect(definitions()[0]!.signal?.aborted).toBe(true);
      fireEvent.keyUp(window, { key: "Shift", metaKey: true });
      await rest(0);
      expect(token.hasAttribute("data-def-hover")).toBe(true);
      expect(columns()).toEqual(["0", "0"]);
    });

    it("pressing ⌘ over a token asks at once; ⌥⇧ (Trace flow) asks for no definition", async () => {
      const token = screen.getByText("backoffDelay");
      fireEvent.mouseMove(token);
      fireEvent.keyDown(document, { key: "Alt", altKey: true, shiftKey: true });
      expect(token.hasAttribute("data-def-hover")).toBe(true);
      await rest();
      expect(definitions()).toHaveLength(0);
      fireEvent.keyUp(window, { key: "Alt" });
      fireEvent.keyDown(document, { key: "Meta", metaKey: true });
      await rest(0);
      expect(columns()).toEqual(["0"]);
    });
  });

  describe("the definitions of the lines in view are fetched before any click", () => {
    const blockUrl = /^\/api\/hosts\/github\.com\/repos\/octo\/lib\/definitions\?/;
    const ROW = 20;
    let asked: string[];
    let scrollTop: number;
    let answer: (url: string, init?: RequestInit) => Promise<Response>;
    const blocks = () =>
      asked
        .filter((url) => blockUrl.test(url))
        .map((url) => {
          const params = new URL(url, "http://localhost").searchParams;
          return `${params.get("side")} ${params.get("from")}-${params.get("to")}`;
        });

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      resetGestureTrackingForTests();
      resetUi({
        pr: null,
        tabs: [],
        activeCommit: { repoPath: "octo/lib", oid: "c0ffee", path: "src/a.ts", tab: "t1" },
        booted: true,
      });
      asked = [];
      scrollTop = 0;
      answer = () =>
        Promise.resolve(
          jsonResponse({
            answers: [{ at: [[2, 0]], definition: backoffCandidate("modified", "src/b.ts") }],
          } satisfies DefinitionsPayload),
        );
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request, init?: RequestInit) => {
          asked.push(urlOf(url));
          return answer(urlOf(url), init);
        }),
      );
      // Rows of 20px in a pane 200px high, laid out as the scroller has them.
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        const box = (top: number, height: number) => new DOMRect(0, top, 800, height);
        const rows = [...document.querySelectorAll("tr")];
        if (this instanceof HTMLTableRowElement) {
          return box(rows.indexOf(this) * ROW - scrollTop, ROW);
        }
        if (this instanceof HTMLTableElement || this instanceof HTMLTableSectionElement) {
          return box(-scrollTop, rows.length * ROW);
        }
        return this.matches("div[data-panel-id]") ? box(0, 200) : box(0, 0);
      });
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      resetGestureTrackingForTests();
    });

    const settle = (ms = 400) => act(() => vi.advanceTimersByTimeAsync(ms));
    const show = (count = 400): void => {
      renderSurface({
        table: { "data-repo": "octo/lib", "data-commit": "c0ffee", "data-path": "src/a.ts" },
        rows: Array.from({ length: count }, (_, i) => ({
          line: i + 1,
          side: "RIGHT" as const,
          html: i === 1 ? "backoffDelay()" : "x",
        })),
        panelId: "main",
      });
    };
    const scrollTo = (line: number): void => {
      scrollTop = (line - 1) * ROW;
      fireEvent.scroll(document.querySelector("div[data-panel-id]")!);
    };

    it("asks for the block in view once, and a ⌘-click there shows its answer without asking", async () => {
      show();
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      const before = asked.filter((url) => !blockUrl.test(url)).length;
      expect(before).toBe(0);
      fireEvent.click(screen.getByText("backoffDelay()"), { metaKey: true });
      expect(document.querySelector("[data-definition-peek]")?.textContent).toContain("src/b.ts:2");
      expect(asked.filter((url) => url.includes("/definition?"))).toEqual([]);
    });

    /** A read a component shown now waits for, until `land`. */
    const awaited = (queryKey: readonly unknown[]) => {
      const response = Promise.withResolvers<null>();
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: () => response.promise,
      });
      return { leave: observer.subscribe(() => {}), land: () => response.resolve(null) };
    };

    it.each([
      ["diff", ["pr", "p", "diff", "s"]],
      ["commit diff", ["pr", "p", "commitDiff", "s"]],
      ["colour", ["global", "highlight", "p"]],
      ["marks", ["pr", "p", "symbols", "s"]],
    ])("waits for what the reader waits for: the %s on its way", async (_what, queryKey) => {
      const shown = awaited(queryKey);
      show();
      await settle(1000);
      expect(blocks()).toEqual([]);
      shown.land();
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      shown.leave();
    });

    it("does not wait for code fetched ahead, which nobody is shown", async () => {
      const ahead = Promise.withResolvers<null>();
      void queryClient.fetchQuery({
        queryKey: ["global", "highlight", "p", "bulk"],
        queryFn: () => ahead.promise,
      });
      show();
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      ahead.resolve(null);
    });

    it("goes on once the code waited for is no longer shown", async () => {
      const shown = awaited(["pr", "p", "diff", "s"]);
      show();
      await settle(1000);
      expect(blocks()).toEqual([]);
      shown.leave();
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
    });

    it("starts no block it had waiting once other code is on its way", async () => {
      const slow = Promise.withResolvers<Response>();
      answer = () => slow.promise.then((response) => response.clone());
      show();
      scrollTo(96);
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      const next = awaited(["pr", "p", "diff", "other"]);
      slow.resolve(jsonResponse({ answers: [] } satisfies DefinitionsPayload));
      await settle(1000);
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      next.land();
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100", "RIGHT 101-200"]);
      next.leave();
    });

    it("says how long the file has been shown, however long a block waited its turn", async () => {
      const first = Promise.withResolvers<Response>();
      answer = () => first.promise.then((response) => response.clone());
      show();
      scrollTo(96);
      await settle(1500);
      first.resolve(jsonResponse({ answers: [] } satisfies DefinitionsPayload));
      await settle();
      const shownFor = asked
        .filter((url) => blockUrl.test(url))
        .map((url) => Number(new URL(url, "http://localhost").searchParams.get("shownFor")));
      expect(shownFor).toHaveLength(2);
      expect(shownFor[0]).toBeLessThan(500);
      expect(shownFor[1]).toBeGreaterThan(1000);
    });

    it("asks nothing while scrolling, then for where the reader stopped", async () => {
      show();
      await settle();
      for (let line = 20; line <= 200; line += 20) {
        scrollTo(line);
        await settle(50);
      }
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      scrollTo(296);
      await settle();
      // Lines 296 to 305 are in two blocks; the ones passed over are asked for by nobody.
      expect(blocks()).toEqual(["RIGHT 1-100", "RIGHT 201-300", "RIGHT 301-400"]);
      scrollTo(1);
      await settle();
      expect(blocks()).toHaveLength(3);
    });

    it("starts no block of the view a scroll has left, though one under way finishes", async () => {
      const slow = Promise.withResolvers<Response>();
      const signals: (AbortSignal | null | undefined)[] = [];
      answer = (_url, init) => {
        signals.push(init?.signal);
        return slow.promise.then((response) => response.clone());
      };
      show();
      scrollTo(96);
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      scrollTo(250);
      await settle(50);
      expect(signals[0]?.aborted).toBe(false);
      slow.resolve(jsonResponse({ answers: [] } satisfies DefinitionsPayload));
      // The queue is idle again 150ms after the scroll, before the pane is looked at.
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100", "RIGHT 201-300"]);
    });

    it("does not watch for rows during a scroll, and does again after it", async () => {
      const calls: string[] = [];
      const native = MutationObserver;
      vi.stubGlobal(
        "MutationObserver",
        class extends native {
          override observe(target: Node, options?: MutationObserverInit): void {
            if (target instanceof Element && target.matches("[data-panel-id]")) calls.push("watch");
            super.observe(target, options);
          }
          override disconnect(): void {
            calls.push("stop");
            super.disconnect();
          }
        },
      );
      show();
      await settle();
      expect(calls).toEqual(["watch"]);
      for (let line = 20; line <= 100; line += 20) {
        scrollTo(line);
        await settle(50);
      }
      expect(calls).toEqual(["watch", "stop"]);
      await settle();
      expect(calls).toEqual(["watch", "stop", "watch"]);
    });

    it("has one request under way at a time", async () => {
      const slow = Promise.withResolvers<Response>();
      answer = () => slow.promise;
      show();
      scrollTo(96);
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      slow.resolve(jsonResponse({ answers: [] } satisfies DefinitionsPayload));
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100", "RIGHT 101-200"]);
    });

    it("cancels a block that left the view, and asks for it again when it comes back", async () => {
      const signals: (AbortSignal | null | undefined)[] = [];
      answer = (_url, init) => {
        signals.push(init?.signal);
        return new Promise(() => {});
      };
      show();
      await settle();
      scrollTo(250);
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100", "RIGHT 201-300"]);
      expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
      scrollTo(1);
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100", "RIGHT 201-300", "RIGHT 1-100"]);
      unmountAll();
      expect(signals.map((signal) => signal?.aborted)).toEqual([true, true, true]);
    });

    it("asks again for a block that failed, but not for one refused", async () => {
      for (const [status, times] of [
        [500, 2],
        [400, 1],
      ] as const) {
        queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey.includes("block") });
        asked = [];
        answer = () => Promise.resolve(new Response('{"error":"no"}', { status }));
        show();
        await settle();
        scrollTo(2);
        await settle();
        expect(blocks()).toHaveLength(times);
        unmountAll();
      }
    });

    it("still knows a block's answers once a click's own copy is gone", async () => {
      show();
      await settle();
      const click = () => fireEvent.click(screen.getByText("backoffDelay()"), { metaKey: true });
      click();
      queryClient.removeQueries({
        predicate: ({ queryKey }) => queryKey.includes("definition") && !queryKey.includes("block"),
      });
      unmountAll();
      show();
      click();
      expect(document.querySelector("[data-definition-peek]")?.textContent).toContain("src/b.ts:2");
      expect(asked.filter((url) => url.includes("/definition?"))).toEqual([]);
    });

    it("asks for rows that come into the document later", async () => {
      show(0);
      await settle();
      expect(blocks()).toEqual([]);
      const body = document.querySelector("tbody")!;
      const row = document.createElement("tr");
      row.setAttribute("data-right-key", "RIGHT:7");
      row.innerHTML = '<td data-code-cell data-side="RIGHT">run()</td>';
      body.append(row);
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
    });

    it("leaves an answer a click already has alone", async () => {
      const key = repoDefinitionKey(GLOBAL_READ_SCOPE, "octo/lib", {
        commit: "c0ffee",
        scope: "head",
        side: "RIGHT",
        path: "src/a.ts",
        line: 2,
        column: 0,
        diffOid: "c0ffee",
      });
      const clicked = backoffCandidate("none", "src/clicked.ts");
      queryClient.setQueryData(key, clicked);
      show();
      await settle();
      expect(blocks()).toEqual(["RIGHT 1-100"]);
      expect(queryClient.getQueryData(key)).toBe(clicked);
    });
  });

  describe("a commit's diff (CommitViewer contract), no PR open", () => {
    const tab = {
      repoPath: "octo/lib",
      oid: "c0ffee",
      parent: "p2",
      path: "src/a.ts",
      tab: "t1",
    };
    const commitTable = {
      "data-repo": "octo/lib",
      "data-commit": "c0ffee",
      "data-parent": "p2",
      "data-path": "src/a.ts",
      "data-old-path": "src/old-a.ts",
    };

    beforeEach(() => {
      resetUi({ pr: null, tabs: [], activeCommit: tab, commitTabs: [tab], booted: true });
    });

    it("asks the repository route with the diff's commit and parent, renders the snippet in the commit's repository, and Open focuses the line in the commit", async () => {
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request) => {
          const href = urlOf(url);
          urls.push(href);
          if (href.startsWith("/api/hosts/github.com/repos/octo/lib/definition?")) {
            return Promise.resolve(jsonResponse(backoffCandidate("modified", "src/b.ts")));
          }
          return Promise.resolve(new Response("not found", { status: 404 }));
        }),
      );
      queryClient.setQueryData(
        repoHighlightKey(GLOBAL_READ_SCOPE, "octo/lib", "", "c0ffee", "src/b.ts"),
        {
          blob: "b-blob",
          language: "typescript",
          lines: [
            "// b",
            '<span class="hl-keyword">export function</span> <span class="hl-fn">backoffDelay</span>() {}',
          ],
        } satisfies HighlightPayload,
      );
      renderSurface({ table: commitTable, rows: COMMIT_ROWS, panelId: "main" });

      fireEvent.click(screen.getByText("backoffDelay"), { metaKey: true });
      const peek = await vi.waitFor(() => {
        const node = document.querySelector<HTMLElement>("[data-definition-peek]");
        expect(node?.textContent).toContain("src/b.ts:2");
        return node!;
      });
      const asked = new URL(
        urls.find((u) => u.includes("/definition?"))!,
        "http://localhost",
      );
      expect(asked.pathname).toBe("/api/hosts/github.com/repos/octo/lib/definition");
      expect(Object.fromEntries(asked.searchParams)).toEqual({
        rev: "c0ffee",
        side: "RIGHT",
        path: "src/a.ts",
        line: "4",
        column: "2",
        diffOid: "c0ffee",
        parent: "p2",
      });
      expect(peek.textContent).toContain("M modified in this commit");
      const snippet = peek.querySelector("[data-snippet-line='2']");
      expect(snippet?.querySelector(".hl-fn")?.textContent).toBe("backoffDelay");

      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      const focused = useUi.getState().activeCommit;
      expect(focused?.focus).toEqual({
        path: "src/b.ts",
        line: 2,
        side: "RIGHT",
        fullContext: true,
        seq: 1,
      });
      expect(focused?.path).toBe("src/b.ts");
      expect(useUi.getState().commitTabs[0]).toBe(focused);
    });

    it("a LEFT token asks at the parent, and a candidate outside the commit opens the file at that revision", async () => {
      const urls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request) => {
          const href = urlOf(url);
          urls.push(href);
          if (href.startsWith("/api/hosts/github.com/repos/octo/lib/definition?")) {
            return Promise.resolve(
              jsonResponse({
                ...backoffCandidate("none", "src/legacy.ts"),
                name: "legacyCall",
                candidates: [
                  {
                    path: "src/legacy.ts",
                    line: 9,
                    kind: "function",
                    name: "legacyCall",
                    prStatus: "none",
                  },
                ],
              }),
            );
          }
          if (href.startsWith("/api/hosts/github.com/repos/octo/lib/blob?")) {
            return Promise.resolve(
              jsonResponse({ lines: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`) }),
            );
          }
          return Promise.resolve(new Response("not found", { status: 404 }));
        }),
      );
      renderSurface({ table: commitTable, rows: COMMIT_ROWS, panelId: "main" });

      fireEvent.click(screen.getByText(/legacyCall/), { metaKey: true });
      await vi.waitFor(() =>
        expect(document.querySelector("[data-definition-peek]")?.textContent).toContain(
          "src/legacy.ts:9",
        ),
      );
      const asked = new URL(
        urls.find((u) => u.includes("/definition?"))!,
        "http://localhost",
      );
      expect(asked.searchParams.get("rev")).toBe("p2");
      expect(asked.searchParams.get("side")).toBe("LEFT");
      expect(asked.searchParams.get("path")).toBe("src/old-a.ts");
      // The snippet's plain lines come from the commit's repository at the parent.
      await vi.waitFor(() =>
        expect(
          urls.some((u) =>
            u.startsWith("/api/hosts/github.com/repos/octo/lib/blob?path=src%2Flegacy.ts&rev=p2"),
          ),
        ).toBe(true),
      );

      fireEvent.click(screen.getByRole("button", { name: "Open" }));
      expect(useUi.getState().activeCommit?.blob).toMatchObject({
        path: "src/legacy.ts",
        rev: "p2",
        line: 9,
      });
      expect(useUi.getState().panels.panels.some((p) => p.kind === "blob")).toBe(false);
      expect(useUi.getState().activeCommit?.focus).toBeUndefined();
    });

    it("F12 on a caret and Find uses (s) work in a commit's diff", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request) =>
          Promise.resolve(
            urlOf(url).includes("/definition?")
              ? jsonResponse(backoffCandidate("modified", "src/b.ts"))
              : new Response("not found", { status: 404 }),
          ),
        ),
      );
      renderSurface({ table: commitTable, rows: COMMIT_ROWS, panelId: "main" });
      const right = document.querySelector<HTMLElement>('td[data-code-cell][data-side="RIGHT"]')!;
      placeCaret(right, "backoffDelay");
      fireEvent.keyDown(document, { key: "F12" });
      await vi.waitFor(() =>
        expect(document.querySelector("[data-definition-peek]")?.textContent).toContain(
          "src/b.ts:2",
        ),
      );
      fireEvent.keyDown(document, { key: "s" });
      expect(selectSearchOpen(useUi.getState())).toBe(true);
      expect(selectSearchMode(useUi.getState())).toBe("repo");
      expect(selectSearch(useUi.getState())).toMatchObject({
        query: String.raw`/\bbackoffDelay\b/`,
        include: "",
      });
    });

    it("a settled single-identifier selection in a commit's diff offers Definition", async () => {
      const cleanup = setupSelectionOccurrences({ debounceMs: 10 });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string | URL | Request) =>
          Promise.resolve(
            urlOf(url).includes("/definition?")
              ? jsonResponse(backoffCandidate("modified", "src/b.ts"))
              : new Response("not found", { status: 404 }),
          ),
        ),
      );
      try {
        renderSurface({ table: commitTable, rows: COMMIT_ROWS, panelId: "main" });
        const right = document.querySelector<HTMLElement>('td[data-code-cell][data-side="RIGHT"]')!;
        act(() => {
          document.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
          selectInCell(right, "backoffDelay");
          window.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
        });
        const toolbar = await screen.findByRole("toolbar", { name: "Actions for backoffDelay" });
        fireEvent.click(within(toolbar).getByRole("button", { name: "Definition" }));
        await vi.waitFor(() =>
          expect(document.querySelector("[data-definition-peek]")?.textContent).toContain(
            "src/b.ts:2",
          ),
        );
      } finally {
        cleanup();
      }
    });
  });
});
