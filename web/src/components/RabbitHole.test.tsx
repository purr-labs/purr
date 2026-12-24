import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  BootPayload,
  DiffResponse,
  HighlightPayload,
  MarksPayload,
  RabbitHolePayload,
  RabbitHoleReturnContext,
} from "@purr/api-types";

import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import {
  blobKey,
  bootKey,
  diffKey,
  highlightKey,
  marksKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { rabbitHoleKey, repoRabbitHoleKey, type RabbitHoleQueryParams } from "../queries/keys.ts";
import { rabbitHoleQuery } from "../queries/rabbitHole.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeCommit,
  makeFile,
  makeMarks,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import {
  lineDraftKey,
  openExclusiveModal,
  openRabbitHole,
  saveDraft,
  setRabbitHolePlacement,
  setView,
  useUi,
  type RabbitHoleSeed,
} from "../store.ts";
import { DefinitionPeekCard } from "./DefinitionPeek.tsx";
import { Inspector } from "./Inspector.tsx";
import { effectiveRabbitHolePlacement, RabbitHoleDock, RabbitHolePeek } from "./RabbitHole.tsx";
import { SettingsModal } from "./SettingsModal.tsx";
import { WebOriginContext } from "../queries/auth.ts";

const BASE_SEED: RabbitHoleSeed = {
  commit: "head-sha-222",
  scope: "head",
  path: "src/components/OfflineIndicator.tsx",
  line: 159,
  column: 25,
  side: "RIGHT",
  surface: "diff",
  symbolHint: "synced",
  anchorRect: { top: 120, bottom: 140, left: 200, right: 260 },
};

const ROOT_PARAMS: RabbitHoleQueryParams = {
  commit: "head-sha-222",
  scope: "head",
  path: "src/components/OfflineIndicator.tsx",
  line: 159,
  column: 25,
  side: "RIGHT",
  surface: "diff",
};

const TOAST_PARAMS_FROM_159: RabbitHoleQueryParams = {
  commit: "head-sha-222",
  scope: "head",
  path: "src/store.ts",
  line: 3120,
  column: 22,
  side: "RIGHT",
  paramIndex: 0,
  transferLabel: "arg 1 → message",
  surface: "diff",
};

const TOAST_PARAMS_FROM_162: RabbitHoleQueryParams = {
  commit: "head-sha-222",
  scope: "head",
  path: "src/store.ts",
  line: 3120,
  column: 22,
  side: "RIGHT",
  paramIndex: 0,
  transferLabel: "arg 1 → message · second",
  surface: "diff",
};

const UP_PARAMS_FROM_155: RabbitHoleQueryParams = {
  commit: "head-sha-222",
  scope: "head",
  path: "src/sync/state.ts",
  line: 42,
  column: 10,
  side: "RIGHT",
  memberName: "synced",
  surface: "diff",
  direction: "up",
};

const ROOT_SCOPE_KEY = "verify-blob-111:synced:null";
const TOAST_SCOPE_KEY = "store-blob-222:message:null";
const UP_SCOPE_KEY = "sync-blob-333:synced:null";

const ROOT_PAYLOAD: RabbitHolePayload = {
  scopeKey: ROOT_SCOPE_KEY,
  path: "src/components/OfflineIndicator.tsx",
  side: "RIGHT",
  blob: "verify-blob-111",
  language: "typescript",
  binding: {
    name: "synced",
    displayName: "synced",
    kind: "variable",
  },
  enclosingSymbol: {
    name: "OfflineIndicator",
    kind: "function",
    startLine: 148,
    endLine: 170,
  },
  enclosingChanged: true,
  fileInDiff: true,
  appearances: [
    {
      key: "app-150",
      line: 150,
      col: 16,
      endCol: 22,
      role: "read",
      excerpt: "const initial = synced;",
      diff: { state: "context", footprint: [] },
      edges: [],
    },
    {
      key: "app-155",
      line: 155,
      col: 8,
      endCol: 14,
      role: "def",
      excerpt: "const synced = lastSync.synced;",
      inlineOrigin: "← lastSync.synced",
      diff: { state: "context", footprint: [] },
      edges: [
        {
          id: "up-155",
          kind: "field",
          direction: "up",
          label: "← lastSync.synced",
          destinationKey: UP_SCOPE_KEY,
          targetPath: "src/sync/state.ts",
          targetLine: 42,
          targetSymbol: "lastSync.synced",
          confidence: "exact",
          cursor: {
            path: "src/sync/state.ts",
            line: 42,
            column: 10,
            memberName: "synced",
          },
        },
      ],
    },
    {
      key: "app-159-1",
      line: 159,
      col: 7,
      endCol: 13,
      ordinalOnLine: 1,
      role: "guard",
      excerpt: "if (!synced) return null;",
      diff: {
        state: "modified",
        footprint: [{ side: "RIGHT", start: 159, end: 159 }],
      },
      edges: [],
    },
    {
      key: "app-159-2",
      line: 159,
      col: 25,
      endCol: 31,
      ordinalOnLine: 2,
      role: "arg",
      excerpt: 'toast("synced", synced);',
      diff: {
        state: "context",
        footprint: [],
      },
      edges: [
        {
          id: "down-159",
          kind: "call",
          direction: "down",
          label: "arg 1 → message",
          qualifier: "contains synced",
          destinationKey: TOAST_SCOPE_KEY,
          targetPath: "src/store.ts",
          targetLine: 3120,
          targetSymbol: "message",
          confidence: "exact",
          cursor: {
            path: "src/store.ts",
            line: 3120,
            column: 22,
            paramIndex: 0,
            transferLabel: "arg 1 → message",
          },
          below: { changedCount: 0, complete: true },
        },
      ],
    },
    {
      key: "app-161",
      line: 161,
      col: 29,
      endCol: 35,
      role: "read",
      excerpt: 'const msg = format("synced", synced);',
      diff: { state: "context", footprint: [] },
      edges: [],
    },
    {
      key: "app-162-1",
      line: 162,
      col: 8,
      endCol: 14,
      ordinalOnLine: 1,
      role: "arg",
      excerpt: "toast(synced);",
      diff: {
        state: "added",
        footprint: [{ side: "RIGHT", start: 162, end: 162 }],
      },
      edges: [
        {
          id: "down-162-1",
          kind: "call",
          direction: "down",
          label: "arg 1 → message",
          destinationKey: TOAST_SCOPE_KEY,
          targetPath: "src/store.ts",
          targetLine: 3120,
          targetSymbol: "message",
          confidence: "exact",
          cursor: {
            path: "src/store.ts",
            line: 3120,
            column: 22,
            paramIndex: 0,
            transferLabel: "arg 1 → message · second",
          },
          below: { changedCount: 1, complete: true },
        },
      ],
    },
    {
      key: "app-162-2",
      line: 162,
      col: 25,
      endCol: 31,
      ordinalOnLine: 2,
      role: "return",
      excerpt: "return synced;",
      diff: { state: "context", footprint: [] },
      edges: [],
    },
  ],
  initialAppearanceIndex: 3,
  complete: true,
};

const TOAST_PAYLOAD: RabbitHolePayload = {
  scopeKey: TOAST_SCOPE_KEY,
  path: "src/store.ts",
  side: "RIGHT",
  blob: "store-blob-222",
  language: "typescript",
  binding: {
    name: "message",
    displayName: "message",
    kind: "parameter",
  },
  transferLabel: "arg 1 → message",
  enclosingSymbol: {
    name: "toast",
    kind: "function",
    startLine: 3120,
    endLine: 3134,
  },
  enclosingChanged: false,
  fileInDiff: false,
  appearances: [
    {
      key: "toast-def",
      line: 3120,
      col: 22,
      endCol: 29,
      role: "def",
      excerpt: "export function toast(message: string) {",
      diff: { state: "untouched", footprint: [] },
      edges: [],
    },
    {
      key: "toast-use",
      line: 3128,
      col: 22,
      endCol: 29,
      role: "arg",
      excerpt: 'showBanner("message", message);',
      diff: { state: "untouched", footprint: [] },
      edges: [
        {
          id: "cycle-to-root",
          kind: "call",
          direction: "down",
          label: "→ OfflineIndicator",
          destinationKey: ROOT_SCOPE_KEY,
          targetPath: "src/components/OfflineIndicator.tsx",
          targetLine: 159,
          targetSymbol: "synced",
          confidence: "heuristic",
          cursor: {
            path: "src/components/OfflineIndicator.tsx",
            line: 159,
            column: 25,
          },
        },
      ],
    },
  ],
  initialAppearanceIndex: 0,
  complete: true,
};

const UP_PAYLOAD: RabbitHolePayload = {
  scopeKey: UP_SCOPE_KEY,
  path: "src/sync/state.ts",
  side: "RIGHT",
  blob: "sync-blob-333",
  language: "typescript",
  binding: {
    name: "synced",
    displayName: "lastSync.synced",
    kind: "property",
  },
  transferLabel: "← lastSync.synced",
  enclosingSymbol: {
    name: "SyncState",
    kind: "interface",
    startLine: 40,
    endLine: 46,
  },
  enclosingChanged: false,
  fileInDiff: true,
  appearances: [
    {
      key: "up-def",
      line: 42,
      col: 2,
      endCol: 8,
      role: "def",
      excerpt: "synced: boolean;",
      diff: { state: "context", footprint: [] },
      edges: [],
    },
  ],
  initialAppearanceIndex: 0,
  complete: true,
};

const OFFLINE_INDICATOR_DIFF: DiffResponse = {
  revs: { left: "base-sha-111", right: "head-sha-222" },
  whitespaceOnly: false,
  files: [
    {
      path: "src/components/OfflineIndicator.tsx",
      oldPath: "src/components/OfflineIndicator.tsx",
      displayPath: "src/components/OfflineIndicator.tsx",
      status: "modified",
      additions: 2,
      deletions: 1,
      binary: false,
      newBlob: "verify-blob-111",
      oldBlob: "verify-blob-000",
      hunks: [
        {
          header: "@@ -157,5 +157,6 @@ function OfflineIndicator()",
          oldStart: 157,
          newStart: 157,
          lines: [
            { type: "context", oldNumber: 157, newNumber: 157, text: "const x = 1;" },
            { type: "context", oldNumber: 158, newNumber: 158, text: "const y = 2;" },
            { type: "del", oldNumber: 159, newNumber: null, text: "if (oldCheck) return null;" },
            { type: "add", oldNumber: null, newNumber: 159, text: "if (!synced) return null;" },
            { type: "context", oldNumber: 160, newNumber: 160, text: 'toast("synced", synced);' },
            {
              type: "context",
              oldNumber: 161,
              newNumber: 161,
              text: 'const msg = format("synced", synced);',
            },
            { type: "add", oldNumber: null, newNumber: 162, text: "toast(synced);" },
          ],
        },
      ],
    },
  ],
};

const makeStoreLines = (): string[] => {
  const lines = Array.from({ length: 3140 }, (_, i) => `// line ${i + 1}`);
  lines[3119] = "export function toast(message: string) {";
  lines[3127] = 'showBanner("message", message);';
  return lines;
};

const makeOfflineLines = (): string[] => {
  const lines = Array.from({ length: 175 }, (_, i) => `// line ${i + 1}`);
  lines[149] = "const initial = synced;";
  lines[154] = "const synced = lastSync.synced;";
  lines[158] = "if (!synced) return null;";
  lines[159] = 'toast("synced", synced);';
  lines[160] = 'const msg = format("synced", synced);';
  lines[161] = "toast(synced);";
  return lines;
};

const seedQueryData = (marks?: MarksPayload): void => {
  const session = makeSession({
    base: "base-sha-111",
    head: "head-sha-222",
    headFiles: [
      makeFile("src/components/OfflineIndicator.tsx", {
        status: "modified",
        blob: "verify-blob-111",
        additions: 2,
        deletions: 1,
      }),
      makeFile("src/sync/state.ts", {
        status: "modified",
        blob: "sync-blob-333",
        additions: 1,
        deletions: 0,
      }),
    ],
  });
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData<BootPayload>(bootKey(), {
    initialPr: null,
    currentRepo: "octo/purr",
    viewer: "reviewer",
    historyPolicy: "eager",
    localChanges: [],
    host: "github.com",
  });

  const defaultMarks =
    marks ??
    makeMarks(
      {
        "src/components/OfflineIndicator.tsx": {
          newLines: [159],
          oldLines: [],
        },
      },
      { base: "base-sha-111", head: "head-sha-222" },
    );
  queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), defaultMarks);

  queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", ROOT_PARAMS), ROOT_PAYLOAD);
  queryClient.setQueryData(
    rabbitHoleKey(fixtureRef, "unbound", TOAST_PARAMS_FROM_159),
    TOAST_PAYLOAD,
  );
  queryClient.setQueryData(
    rabbitHoleKey(fixtureRef, "unbound", TOAST_PARAMS_FROM_162),
    TOAST_PAYLOAD,
  );
  queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", UP_PARAMS_FROM_155), UP_PAYLOAD);

  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", "src/components/OfflineIndicator.tsx", 3, false),
    OFFLINE_INDICATOR_DIFF,
  );

  const offlineLines = makeOfflineLines();
  const storeLines = makeStoreLines();

  const offlineHl: HighlightPayload = {
    blob: "verify-blob-111",
    language: "typescript",
    lines: offlineLines.map((l) =>
      l
        .replaceAll('"', "&quot;")
        .replace(/^const\b/, '<span class="tok-keyword">const</span>')
        .replace(/^if\b/, '<span class="tok-keyword">if</span>'),
    ),
  };
  const storeHl: HighlightPayload = {
    blob: "store-blob-222",
    language: "typescript",
    lines: storeLines.map((l) => l.replaceAll('"', "&quot;")),
  };

  queryClient.setQueryData(
    highlightKey(
      fixtureRef,
      "verify-blob-111",
      "head-sha-222",
      "src/components/OfflineIndicator.tsx",
    ),
    offlineHl,
  );
  queryClient.setQueryData(
    highlightKey(fixtureRef, "store-blob-222", "head-sha-222", "src/store.ts"),
    storeHl,
  );
  queryClient.setQueryData(
    blobKey(fixtureRef, "unbound", "src/components/OfflineIndicator.tsx", "head-sha-222"),
    {
      path: "src/components/OfflineIndicator.tsx",
      rev: "head-sha-222",
      lines: offlineLines,
      binary: false,
      size: 1200,
      truncated: false,
    },
  );
  queryClient.setQueryData(blobKey(fixtureRef, "unbound", "src/store.ts", "head-sha-222"), {
    path: "src/store.ts",
    rev: "head-sha-222",
    lines: storeLines,
    binary: false,
    size: 8000,
    truncated: false,
  });
};

/** The tree inside the app root's web origin context (github.com's unless told otherwise). */
const inOrigin = (ui: ReactElement, origin: string | undefined): ReactElement => (
  <QueryClientProvider client={queryClient}>
    <WebOriginContext.Provider value={origin}>{ui}</WebOriginContext.Provider>
  </QueryClientProvider>
);

const renderTree = (ui: ReactElement) => render(inOrigin(ui, "https://github.com"));

/** The changed-ancestor comment composer's draft. */
const draft = (): HTMLTextAreaElement =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment on changed PR ancestor" });

describe("RabbitHole M3+M4 UI", () => {
  beforeEach(() => {
    resetUiState();
    resetDismissStackForTests();
    queryClient.clear();
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/components/OfflineIndicator.tsx",
      booted: true,
      rabbitHolePlacement: "dock",
    });
    seedQueryData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("renders appearance-first tree in strict source order with AST-exact token highlights and trail progress", () => {
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);

    const explorer = container.querySelector<HTMLElement>("[data-rabbit-hole]");
    expect(explorer?.dataset.rabbitPlacement).toBe("dock");

    // Scope header renders once at root with enclosing symbol and short path
    const scopeHeaders = container.querySelectorAll("[data-rabbit-scope-header]");
    expect(scopeHeaders).toHaveLength(1);
    expect(scopeHeaders[0]?.textContent).toContain("OfflineIndicator");
    expect(scopeHeaders[0]?.textContent).toContain("OfflineIndicator.tsx:148");

    // Trail review progress: 159 is marked in defaultMarks, 162 is unreviewed -> 1/2 reviewed
    const progress = container.querySelector("[data-rabbit-progress]");
    expect(progress?.textContent).toBe("1/2 reviewed");

    // Appearances appear in strict source order with line · ordinal labels
    const tree = screen.getByRole("tree", { name: "Value flow tree" });
    const items = within(tree).getAllByRole("treeitem");
    expect(items).toHaveLength(7);
    expect(items.map((el) => el.querySelector("[data-rabbit-line]")?.textContent)).toEqual([
      "150",
      "155",
      "159 · 1",
      "159 · 2",
      "161",
      "162 · 1",
      "162 · 2",
    ]);

    // Initial appearance index (3 -> app-159-2) is selected on open
    expect(items[3]?.getAttribute("aria-selected")).toBe("true");

    // Inline edge badge on 159 · 2 and inlineOrigin on 155
    expect(items[1]?.querySelector("[data-rabbit-origin]")?.textContent).toBe("← lastSync.synced");
    expect(items[3]?.querySelector("[data-rabbit-edge-badge]")?.textContent).toBe(
      "arg 1 → message",
    );

    // Review state glyphs: 159 · 1 is reviewed, 162 · 1 is unreviewed, 150 is unchanged
    expect(items[2]?.querySelector("[data-review-state]")?.getAttribute("data-review-state")).toBe(
      "reviewed",
    );
    expect(items[5]?.querySelector("[data-review-state]")?.getAttribute("data-review-state")).toBe(
      "unreviewed",
    );
    expect(items[0]?.querySelector("[data-review-state]")?.getAttribute("data-review-state")).toBe(
      "unchanged",
    );

    // AST-exact highlight: on line 161 `const msg = format("synced", synced);`, only the identifier `synced` is marked, NOT `"synced"`
    const marksOn161 = items[4]?.querySelectorAll("[data-rabbit-expr-mark]") ?? [];
    expect(marksOn161).toHaveLength(1);
    expect(marksOn161[0]?.textContent).toBe("synced");
    expect(items[4]?.textContent).toContain('"synced"');
  });

  it("preserves appearance order when toggling Down | Up (Zero-Drift Invariant R4) and flips expandable chevrons", () => {
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);
    const tree = screen.getByRole("tree", { name: "Value flow tree" });

    // In Down mode: 159 · 2 and 162 · 1 are expandable; 155 is not
    let items = within(tree).getAllByRole("treeitem");
    expect(items[1]?.getAttribute("aria-expanded")).toBeNull();
    expect(items[3]?.getAttribute("aria-expanded")).toBe("false");
    expect(items[5]?.getAttribute("aria-expanded")).toBe("false");

    // Switch to Up direction
    fireEvent.click(screen.getByRole("radio", { name: "Up" }));
    expect(useUi.getState().rabbitHoleDirection).toBe("up");

    // Same 7 appearances in identical order! Only expandable chevrons flip to 155!
    items = within(tree).getAllByRole("treeitem");
    expect(items).toHaveLength(7);
    expect(items.map((el) => el.querySelector("[data-rabbit-line]")?.textContent)).toEqual([
      "150",
      "155",
      "159 · 1",
      "159 · 2",
      "161",
      "162 · 1",
      "162 · 2",
    ]);
    expect(items[1]?.getAttribute("aria-expanded")).toBe("false");
    expect(items[3]?.getAttribute("aria-expanded")).toBeNull();
    expect(items[5]?.getAttribute("aria-expanded")).toBeNull();
    expect(items[1]?.querySelector("[data-rabbit-edge-badge]")?.textContent).toBe(
      "← lastSync.synced",
    );

    // Expanding 155 in Up mode loads sync/state.ts scope header
    const expand155 = within(items[1]!).getByRole("button", { name: "Expand hop" });
    fireEvent.click(expand155);
    expect(container.textContent).toContain("SyncState");
    expect(container.textContent).toContain("state.ts:40");
  });

  it("expands edges via useRabbitHoleBranches, collapses repeated destinations (R5) with Focus/Show here, and detects ancestor Cycle", async () => {
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);
    const tree = screen.getByRole("tree", { name: "Value flow tree" });

    // Clicking Expand hop on 159 · 2 expands toast() without stealing selection
    const expandButtons = screen.getAllByRole("button", { name: "Expand hop" });
    fireEvent.click(expandButtons[0]!);

    await waitFor(() => {
      expect(container.textContent).toContain("store.ts:3120");
    });

    // Selection remains on 159 · 2 (did not jump away)
    const row159 = container.querySelector('[data-rabbit-appearance="app-159-2"]');
    expect(row159?.getAttribute("aria-selected")).toBe("true");

    // Now expand 162 · 1 (which points to the SAME toastScopeKey!) -> R5 collapse!
    const row162 = container.querySelector<HTMLElement>('[data-rabbit-appearance="app-162-1"]')!;
    fireEvent.click(within(row162).getByRole("button", { name: "Expand hop" }));

    const sameDestRow = container.querySelector<HTMLElement>("[data-rabbit-same-dest]");
    expect(sameDestRow).not.toBeNull();
    expect(sameDestRow?.textContent).toContain("same destination as line 159 · 2");

    // Clicking Focus selects the first destination occurrence
    fireEvent.click(within(sameDestRow!).getByRole("button", { name: "Focus" }));
    expect(
      container
        .querySelector('[data-rabbit-appearance="toast-def"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    // Clicking Show here overrides R5 collapse and renders the full scope inline
    fireEvent.click(within(sameDestRow!).getByRole("button", { name: "Show here" }));
    expect(container.querySelector("[data-rabbit-same-dest]")).toBeNull();
    expect(container.querySelectorAll('[data-rabbit-appearance="toast-use"]')).toHaveLength(2);

    // Expanding toast-use's edge back to ROOT_SCOPE_KEY renders Cycle chip
    const toastUseRow = within(tree)
      .getAllByRole("treeitem")
      .find((el) => el.getAttribute("data-rabbit-appearance") === "toast-use")!;
    fireEvent.click(within(toastUseRow).getByRole("button", { name: "Expand hop" }));
    const cycleChip = container.querySelector("[data-rabbit-cycle]");
    expect(cycleChip?.textContent).toContain("Cycle");
  });

  it("filters All | Changed | Unreviewed while preserving ancestor bridges and hidden counts", () => {
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);

    // Filter to Changed: keeps 159 · 1 (changed), 162 · 1 (changed), and hides 5 unchanged rows
    fireEvent.click(screen.getByRole("radio", { name: "Changed" }));
    expect(useUi.getState().rabbitHoleFilter).toBe("changed");

    const tree = screen.getByRole("tree", { name: "Value flow tree" });
    let items = within(tree).getAllByRole("treeitem");
    expect(items.map((el) => el.querySelector("[data-rabbit-line]")?.textContent)).toEqual([
      "159 · 1",
      "162 · 1",
    ]);
    expect(container.querySelector("[data-rabbit-hidden-count]")?.textContent).toBe("5 hidden");

    // Filter to Unreviewed: keeps only 162 · 1 (159 · 1 is already reviewed!)
    fireEvent.click(screen.getByRole("radio", { name: "Unreviewed" }));
    expect(useUi.getState().rabbitHoleFilter).toBe("unreviewed");
    items = within(tree).getAllByRole("treeitem");
    expect(items.map((el) => el.querySelector("[data-rabbit-line]")?.textContent)).toEqual([
      "162 · 1",
    ]);
    expect(container.querySelector("[data-rabbit-hidden-count]")?.textContent).toBe("6 hidden");
  });

  it("supports n/p unreviewed stepping and Shift+R footprint marking via batchSetMarks", async () => {
    const batchSpy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);
    const tree = screen.getByRole("tree", { name: "Value flow tree" });

    // Initially on 159 · 2 (context). Pressing 'n' jumps directly to unreviewed 162 · 1!
    fireEvent.keyDown(tree, { key: "n" });
    expect(
      container
        .querySelector('[data-rabbit-appearance="app-162-1"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    // Pressing Shift+R marks 162 · 1's footprint via batchSetMarks
    fireEvent.keyDown(tree, { key: "R", shiftKey: true });
    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledWith(
        [
          {
            path: "src/components/OfflineIndicator.tsx",
            side: "RIGHT",
            start: 162,
            end: 162,
            on: true,
          },
        ],
        { scope: "head", expectedBase: "base-sha-111", expectedHead: "head-sha-222" },
      );
    });

    // If marksPayload updates to mark 162 as reviewed, progress updates to 2/2 reviewed
    act(() => {
      queryClient.setQueryData(
        marksKey(fixtureRef, "unbound", "head", "shown"),
        makeMarks(
          {
            "src/components/OfflineIndicator.tsx": {
              newLines: [159, 162],
              oldLines: [],
            },
          },
          { base: "base-sha-111", head: "head-sha-222" },
        ),
      );
    });
    await waitFor(() => {
      expect(container.querySelector("[data-rabbit-progress]")?.textContent).toBe("2/2 reviewed");
    });

    // Pressing 'p' steps backwards when multiple unreviewed footprints exist
    act(() => {
      queryClient.setQueryData(
        marksKey(fixtureRef, "unbound", "head", "shown"),
        makeMarks(
          { "src/components/OfflineIndicator.tsx": { newLines: [], oldLines: [] } },
          { base: "base-sha-111", head: "head-sha-222" },
        ),
      );
    });
    await waitFor(() => {
      expect(container.querySelector("[data-rabbit-progress]")?.textContent).toBe("0/2 reviewed");
    });
    fireEvent.keyDown(tree, { key: "p" });
    expect(
      container
        .querySelector('[data-rabbit-appearance="app-159-1"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("renders real <DiffRowsSlice /> on changed PR lines, Mode B outside diff hunks, and Mode C AST-exact highlights on untouched files", async () => {
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);
    const tree = screen.getByRole("tree", { name: "Value flow tree" });

    // Select 159 · 1 (in diff hunk) -> Mode A: renders real <DiffRowsSlice />
    fireEvent.click(container.querySelector('[data-rabbit-appearance="app-159-1"]')!);
    await waitFor(() => {
      expect(container.querySelector("[data-diff-slice]")).not.toBeNull();
    });
    const slice = container.querySelector<HTMLElement>("[data-diff-slice]")!;
    expect(slice.textContent).toContain("if (oldCheck) return null;");
    expect(slice.textContent).toContain("if (!synced) return null;");

    // Select line 150 (outside hunk 157..162 in changed file) -> Mode B banner + AST highlight
    fireEvent.click(container.querySelector('[data-rabbit-appearance="app-150"]')!);
    expect(container.querySelector("[data-diff-slice]")).toBeNull();
    expect(container.querySelector("[data-rabbit-preview-banner]")?.textContent).toContain(
      "Unchanged in this scope — outside diff hunks",
    );
    expect(container.querySelector('[data-preview-line="150"] mark')?.textContent).toBe("synced");

    // Expand 159 · 2 and select toast-use in untouched src/store.ts -> Mode C + AST-exact highlight!
    fireEvent.click(
      within(
        container.querySelector<HTMLElement>('[data-rabbit-appearance="app-159-2"]')!,
      ).getByRole("button", { name: "Expand hop" }),
    );
    await waitFor(() => {
      expect(container.querySelector('[data-rabbit-appearance="toast-use"]')).not.toBeNull();
    });
    fireEvent.click(container.querySelector('[data-rabbit-appearance="toast-use"]')!);

    expect(container.querySelector('[data-rabbit-preview-state="untouched"]')?.textContent).toBe(
      "Not changed in this PR",
    );
    const previewLine3128 = container.querySelector('[data-preview-line="3128"]')!;
    const marks3128 = previewLine3128.querySelectorAll("mark");
    expect(marks3128).toHaveLength(1);
    expect(marks3128[0]?.textContent).toBe("message");
    expect(previewLine3128.textContent).toContain('"message"');
    void tree;
  });

  it("offers 2-choice untouched-file comment prompt (private blob note vs prefilled changed-ancestor PR comment)", async () => {
    const addCommentSpy = vi
      .spyOn(actions, "addCommentAt")
      .mockResolvedValue({ posted: true, closes: true });
    const createNoteSpy = vi.spyOn(actions, "createNote").mockResolvedValue(undefined);

    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);

    // Expand 162 · 1 (a changed PR line!) -> toast(message) (untouched src/store.ts)
    const row162 = container.querySelector<HTMLElement>('[data-rabbit-appearance="app-162-1"]')!;
    fireEvent.click(within(row162).getByRole("button", { name: "Expand hop" }));
    await waitFor(() => {
      expect(container.querySelector('[data-rabbit-appearance="toast-use"]')).not.toBeNull();
    });
    fireEvent.click(container.querySelector('[data-rabbit-appearance="toast-use"]')!);

    // Press 'c' on untouched file -> opens 2-choice prompt
    const tree = screen.getByRole("tree", { name: "Value flow tree" });
    fireEvent.keyDown(tree, { key: "c" });
    const promptEl = container.querySelector<HTMLElement>("[data-rabbit-untouched-comment]")!;
    expect(promptEl).not.toBeNull();
    expect(promptEl.textContent).toContain("store.ts is not changed in this PR.");

    // Choice 2 draft is prefilled with immutable full-SHA permalink + trail breadcrumb
    const textarea = within(promptEl).getByRole<HTMLTextAreaElement>("textbox", {
      name: "Comment on changed PR ancestor",
    });
    expect(textarea.value).toContain(
      "https://github.com/octo/purr/blob/head-sha-222/src/store.ts#L3128",
    );
    expect(textarea.value).toContain("`synced` (OfflineIndicator.tsx:162)");
    expect(textarea.value).toContain("`message` (store.ts:3128)");

    // Submitting Choice 2 posts PR comment anchored on nearest changed ancestor (OfflineIndicator.tsx:162)
    fireEvent.click(
      within(promptEl).getByRole("button", { name: "Comment on OfflineIndicator.tsx:162" }),
    );
    await waitFor(() => {
      expect(addCommentSpy).toHaveBeenCalledWith(
        expect.objectContaining({ path: "src/components/OfflineIndicator.tsx" }),
        {
          path: "src/components/OfflineIndicator.tsx",
          side: "RIGHT",
          line: 162,
          revs: { left: "base-sha-111", right: "head-sha-222", leftCommit: null },
        },
        expect.stringContaining(
          "https://github.com/octo/purr/blob/head-sha-222/src/store.ts#L3128",
        ),
        "review",
        "head",
        false,
      );
    });

    // Re-open 2-choice prompt via 'c' and pick Choice 1 -> opens private note form for store-blob-222
    fireEvent.keyDown(tree, { key: "c" });
    fireEvent.click(screen.getByRole("button", { name: "Save private note on store.ts:3128" }));
    const labelInput = screen.getByRole("textbox", { name: "Note label" });
    fireEvent.change(labelInput, { target: { value: "Verify toast sanitization" } });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));

    await waitFor(() => {
      expect(createNoteSpy).toHaveBeenCalledWith(
        "RIGHT",
        3128,
        "Verify toast sanitization",
        undefined,
        {
          path: "src/store.ts",
          blobSha: "store-blob-222",
          scope: "head",
        },
      );
    });
  });

  it("builds the ancestor comment's permalink on the Enterprise origin, and keeps a draft typed before the origin was known", async () => {
    openRabbitHole(BASE_SEED);
    const { container, rerender } = render(inOrigin(<RabbitHoleDock />, undefined));
    const row162 = container.querySelector<HTMLElement>('[data-rabbit-appearance="app-162-1"]')!;
    fireEvent.click(within(row162).getByRole("button", { name: "Expand hop" }));
    await waitFor(() => {
      expect(container.querySelector('[data-rabbit-appearance="toast-use"]')).not.toBeNull();
    });
    fireEvent.click(container.querySelector('[data-rabbit-appearance="toast-use"]')!);
    const tree = screen.getByRole("tree", { name: "Value flow tree" });

    // No origin yet: the template names the line without a host.
    fireEvent.keyDown(tree, { key: "c" });
    expect(draft().value).toContain("Downstream in src/store.ts#L3128");
    expect(draft().value).not.toContain("https://");
    fireEvent.change(draft(), { target: { value: "typed before auth resolved" } });

    // The origin arrives: the draft survives.
    rerender(inOrigin(<RabbitHoleDock />, "https://ghe.example:8443"));
    expect(draft().value).toBe("typed before auth resolved");

    // Reopened, the template is built on the origin.
    fireEvent.keyDown(draft(), { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Comment on changed PR ancestor" })).toBeNull(),
    );
    fireEvent.keyDown(tree, { key: "c" });
    expect(draft().value).toContain(
      "https://ghe.example:8443/octo/purr/blob/head-sha-222/src/store.ts#L3128",
    );
  });

  it("supports keyboard navigation (j/k, ArrowRight/l, ArrowLeft/h, t re-root + Back, Enter jump)", async () => {
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);
    const tree = screen.getByRole("tree", { name: "Value flow tree" });

    const items = () => within(tree).getAllByRole("treeitem");
    // Starts at index 3 (159 · 2)
    expect(items()[3]?.getAttribute("aria-selected")).toBe("true");

    // j moves down to 161
    fireEvent.keyDown(tree, { key: "j" });
    expect(items()[4]?.getAttribute("aria-selected")).toBe("true");

    // k moves back up to 159 · 2
    fireEvent.keyDown(tree, { key: "k" });
    expect(items()[3]?.getAttribute("aria-selected")).toBe("true");

    // ArrowRight expands selected appearance 159 · 2, then second ArrowRight steps to first child
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    await waitFor(() => {
      expect(container.querySelector('[data-rabbit-appearance="toast-def"]')).not.toBeNull();
    });
    expect(items()[3]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(tree, { key: "ArrowRight" });
    expect(
      container
        .querySelector('[data-rabbit-appearance="toast-def"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    // t re-roots to toast-def, and Back button pops history
    const rerootParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/store.ts",
      line: 3120,
      column: 22,
      side: "RIGHT",
      surface: "diff",
    };
    queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", rerootParams), TOAST_PAYLOAD);
    fireEvent.keyDown(tree, { key: "t" });
    await waitFor(() => {
      expect(useUi.getState().rabbitHoleHistory).toHaveLength(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "Previous root" }));
    expect(useUi.getState().rabbitHoleHistory).toHaveLength(0);

    // Enter triggers jumpToDefinition (sets revealRequest)
    fireEvent.keyDown(tree, { key: "Enter" });
    await waitFor(() => {
      expect(useUi.getState().revealRequest).not.toBeNull();
    });
  });

  it("switches live across Bottom dock, Floating peek, Inspector tab, and persists in SettingsModal", async () => {
    openRabbitHole(BASE_SEED);
    renderTree(
      <>
        <RabbitHoleDock />
        <RabbitHolePeek />
        <Inspector width={320} />
        <SettingsModal />
      </>,
    );

    expect(document.querySelector("[data-rabbit-dock]")).not.toBeNull();
    expect(document.querySelector("[data-rabbit-peek]")).toBeNull();

    // Switch to Floating peek
    act(() => setRabbitHolePlacement("peek"));
    expect(readGlobal().rabbitHolePlacement).toBe("peek");
    expect(document.querySelector("[data-rabbit-dock]")).toBeNull();
    expect(document.querySelector("[data-rabbit-peek]")).not.toBeNull();

    // Escape closes Floating peek via dismissStack
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().rabbitHole).toBeNull();
    expect(document.querySelector("[data-rabbit-peek]")).toBeNull();

    // Re-open in Inspector tab
    act(() => {
      setRabbitHolePlacement("inspector");
      openRabbitHole(BASE_SEED);
    });
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "rabbit" });
    await waitFor(() => {
      expect(document.querySelector('[data-rabbit-placement="inspector"]')).not.toBeNull();
    });

    // SettingsModal reflects and updates rabbitHolePlacement
    act(() => openExclusiveModal("settings"));
    const group = screen.getByRole("group", { name: "Value flow placement" });
    const dockOpt = within(group).getByRole("radio", { name: "Bottom dock" });
    fireEvent.click(dockOpt);
    expect(useUi.getState().rabbitHolePlacement).toBe("dock");
    expect(readGlobal().rabbitHolePlacement).toBe("dock");

    // Commit tab falls back from inspector -> dock
    expect(effectiveRabbitHolePlacement("inspector", true, true)).toBe("dock");
    expect(effectiveRabbitHolePlacement("inspector", true, false)).toBe("inspector");
  });

  it("launches Rabbit hole from DefinitionPeekCard button and 'r' shortcut", () => {
    const onClose = vi.fn();
    renderTree(
      <DefinitionPeekCard
        target={{
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/components/OfflineIndicator.tsx",
          line: 159,
          column: 25,
          name: "synced",
          surface: "diff",
          position: { top: 100, left: 200 },
        }}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Trace flow" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useUi.getState().rabbitHole?.symbolHint).toBe("synced");
    expect(useUi.getState().rabbitHole?.path).toBe("src/components/OfflineIndicator.tsx");
    expect(useUi.getState().rabbitHole?.line).toBe(159);

    act(() => useUi.setState({ rabbitHole: null }));
    renderTree(
      <DefinitionPeekCard
        target={{
          commit: "head-sha-222",
          scope: "head",
          side: "RIGHT",
          path: "src/components/OfflineIndicator.tsx",
          line: 159,
          column: 25,
          name: "synced",
          surface: "diff",
          position: { top: 100, left: 200 },
        }}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(document.body, { key: "r" });
    expect(useUi.getState().rabbitHole?.symbolHint).toBe("synced");
  });

  it("renders syntax highlighting, focused row + exact active token mark, Unified/Split view toggle, and Context/Function/File scope expansion", async () => {
    const fullContextDiff: DiffResponse = {
      ...OFFLINE_INDICATOR_DIFF,
      files: [
        {
          ...OFFLINE_INDICATOR_DIFF.files[0]!,
          hunks: [
            {
              header: "@@ -148,16 +148,17 @@ function OfflineIndicator()",
              oldStart: 148,
              newStart: 148,
              lines: [
                {
                  type: "context",
                  oldNumber: 150,
                  newNumber: 150,
                  text: "const initial = synced;",
                },
                {
                  type: "context",
                  oldNumber: 155,
                  newNumber: 155,
                  text: "const synced = lastSync.synced;",
                },
                ...OFFLINE_INDICATOR_DIFF.files[0]!.hunks[0]!.lines,
              ],
            },
          ],
        },
      ],
    };
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/components/OfflineIndicator.tsx", 100000, false),
      fullContextDiff,
    );

    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);

    // 1. Server syntax highlighting (`tok-keyword`) renders inside DiffRowsSlice via SessionContext
    await waitFor(() => {
      expect(container.querySelector("[data-diff-slice] .tok-keyword")).not.toBeNull();
    });

    // 2. Selecting appearance `161` focuses `tr[data-right-key="RIGHT:161"]` with `data-slice-focus="true"`
    //    and marks ONLY the identifier `synced` (col 29..35) with `mark.find-current`, NOT `"synced"`!
    fireEvent.click(container.querySelector('[data-rabbit-appearance="app-161"]')!);
    await waitFor(() => {
      const focusedTr = container.querySelector<HTMLElement>(
        '[data-diff-slice] tr[data-slice-focus="true"]',
      );
      expect(focusedTr).not.toBeNull();
      expect(focusedTr?.getAttribute("data-right-key")).toBe("RIGHT:161");
      expect(focusedTr?.classList.contains("focus")).toBe(true);
      const activeMarks = focusedTr?.querySelectorAll("mark.find-current") ?? [];
      expect(activeMarks).toHaveLength(1);
      expect(activeMarks[0]?.textContent).toBe("synced");
    });

    // 3. View mode switch: follows global top-bar `setView` ("split" <-> "unified") with no redundant preview toggle
    expect(screen.queryByRole("group", { name: "Preview diff view" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Note" })).toBeNull();
    act(() => setView("split"));
    await waitFor(() => {
      expect(container.querySelector("table.diff-table.split")).not.toBeNull();
    });
    act(() => setView("unified"));
    await waitFor(() => {
      expect(container.querySelector("table.diff-table.split")).toBeNull();
    });

    // 4. Scope expansion: Context -> Function expands DiffRowsSlice using full-context diff (lines 150 & 155 appear!)
    expect(container.querySelector('tr[data-right-key="RIGHT:150"]')).toBeNull();
    const scopeGroup = screen.getByRole("group", { name: "Preview scope" });
    expect(within(scopeGroup).getByRole("radio", { name: "Context" })).not.toBeNull();
    expect(within(scopeGroup).getByRole("radio", { name: "File" })).not.toBeNull();
    fireEvent.click(within(scopeGroup).getByRole("radio", { name: "Function" }));
    await waitFor(() => {
      expect(container.querySelector('tr[data-right-key="RIGHT:150"]')).not.toBeNull();
      expect(container.querySelector('tr[data-right-key="RIGHT:155"]')).not.toBeNull();
    });

    // 5. Clicking the top-left root crumb reveals the root symbol in the main diff pane
    useUi.setState({ revealRequest: null });
    const rootCrumbBtn = container.querySelector<HTMLButtonElement>(
      "[data-rabbit-hole] > div:first-child button[data-tooltip-trigger]",
    )!;
    fireEvent.click(rootCrumbBtn);
    await waitFor(() => {
      expect(useUi.getState().revealRequest).not.toBeNull();
    });
  });

  it("supports resizing Floating peek and persists rabbitHolePeekWidth / rabbitHolePeekHeight", () => {
    act(() => {
      setRabbitHolePlacement("peek");
      openRabbitHole(BASE_SEED);
    });
    renderTree(<RabbitHolePeek />);

    const peekEl = document.querySelector<HTMLElement>("[data-rabbit-peek]")!;
    expect(peekEl).not.toBeNull();
    vi.spyOn(peekEl, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 60, 820, 440));

    const seHandle = peekEl.querySelector<HTMLElement>('[data-rabbit-peek-resize="se"]')!;
    expect(seHandle).not.toBeNull();
    fireEvent.pointerDown(seHandle, { button: 0, clientX: 900, clientY: 500, pointerId: 1 });
    fireEvent(
      document,
      new PointerEvent("pointermove", { pointerId: 1, clientX: 1120, clientY: 680 }),
    );
    fireEvent(
      document,
      new PointerEvent("pointerup", { pointerId: 1, clientX: 1120, clientY: 680 }),
    );

    // Default jsdom innerWidth is 1024 -> right clamped at 1024 - 12 = 1012 -> width = 1012 - 80 = 932
    expect(useUi.getState().rabbitHolePeekWidth).toBe(932);
    expect(useUi.getState().rabbitHolePeekHeight).toBe(620);
    expect(readGlobal().rabbitHolePeekWidth).toBe(932);
    expect(readGlobal().rabbitHolePeekHeight).toBe(620);

    // Dragging the North resize handle upward cannot cross above the app toolbar / traffic-light band (>= 58px)
    const fakeToolbar = document.createElement("header");
    fakeToolbar.setAttribute("data-toolbar", "");
    vi.spyOn(fakeToolbar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1024, 52));
    document.body.appendChild(fakeToolbar);
    try {
      vi.spyOn(peekEl, "getBoundingClientRect").mockReturnValue(new DOMRect(80, 120, 932, 400));
      const nHandle = peekEl.querySelector<HTMLElement>('[data-rabbit-peek-resize="n"]')!;
      fireEvent.pointerDown(nHandle, { button: 0, clientX: 400, clientY: 120, pointerId: 2 });
      fireEvent(
        document,
        new PointerEvent("pointermove", { pointerId: 2, clientX: 400, clientY: 5 }),
      );
      fireEvent(
        document,
        new PointerEvent("pointerup", { pointerId: 2, clientX: 400, clientY: 5 }),
      );
      expect(peekEl.style.getPropertyValue("--peek-top")).toBe("58px");
    } finally {
      fakeToolbar.remove();
    }
  });

  it("closes the Inspector side panel when switching placement from inspector to peek or dock", async () => {
    act(() => {
      setRabbitHolePlacement("inspector");
      openRabbitHole(BASE_SEED);
    });
    renderTree(
      <>
        <RabbitHoleDock />
        <RabbitHolePeek />
        {useUi.getState().inspector.open && <Inspector width={360} />}
      </>,
    );
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "rabbit" });
    await waitFor(() => {
      expect(document.querySelector('[data-rabbit-placement="inspector"]')).not.toBeNull();
    });
    expect(document.querySelector("[data-rabbit-peek]")).toBeNull();

    // Switch from side panel ("inspector") to Floating peek ("peek")
    act(() => setRabbitHolePlacement("peek"));
    expect(useUi.getState().inspector.open).toBe(false);
    expect(document.querySelector("[data-rabbit-peek]")).not.toBeNull();
    // Even if Inspector stays mounted while open=false in a custom tree, RabbitHoleInspectorPanel refuses to duplicate the explorer
    renderTree(<Inspector width={360} />);
    expect(document.querySelectorAll("[data-rabbit-hole]")).toHaveLength(1);
    expect(document.querySelector('[data-rabbit-placement="inspector"]')).toBeNull();
  });
});

describe("RabbitHole M5 elementCarrier, returnStack, multi-hop below & Expand changed", () => {
  beforeEach(() => {
    resetUiState();
    resetDismissStackForTests();
    queryClient.clear();
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/components/OfflineIndicator.tsx",
      booted: true,
      rabbitHolePlacement: "dock",
    });
    seedQueryData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("round-trips elementCarrier & multi-frame returnStack through rabbitHoleKey, queryFn params, and re-root", async () => {
    const returnStack: RabbitHoleReturnContext[] = [
      {
        path: "src/queue/enqueue.ts",
        line: 24,
        column: 12,
        calleeName: "pushItem",
        callLine: 24,
        callColumn: 21,
        outerSymbol: "enqueueBatch",
      },
      {
        path: "src/worker/run.ts",
        line: 88,
        column: 6,
        calleeName: "enqueueBatch",
        outerSymbol: "runWorker",
      },
    ];

    const elementEdgeKeyParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/queue/store.ts",
      line: 15,
      column: 18,
      side: "RIGHT",
      elementCarrier: true,
      transferLabel: "items.push → items[]",
      returnTo: returnStack[0],
      returnStack,
      surface: "diff",
    };

    // Key uniqueness: elementCarrier and returnStack distinguish query keys on both PR and repo routes
    expect(rabbitHoleKey(fixtureRef, "unbound", elementEdgeKeyParams)).not.toEqual(
      rabbitHoleKey(fixtureRef, "unbound", { ...elementEdgeKeyParams, elementCarrier: false }),
    );
    expect(rabbitHoleKey(fixtureRef, "unbound", elementEdgeKeyParams)).not.toEqual(
      rabbitHoleKey(fixtureRef, "unbound", {
        ...elementEdgeKeyParams,
        returnStack: [returnStack[0]!],
      }),
    );
    // Two calls in one assignment return to the same name.
    expect(rabbitHoleKey(fixtureRef, "unbound", elementEdgeKeyParams)).not.toEqual(
      rabbitHoleKey(fixtureRef, "unbound", {
        ...elementEdgeKeyParams,
        returnStack: [{ ...returnStack[0]!, callColumn: 40 }, returnStack[1]!],
      }),
    );
    expect(repoRabbitHoleKey(GLOBAL_READ_SCOPE, "octo/purr", elementEdgeKeyParams)).not.toEqual(
      repoRabbitHoleKey(GLOBAL_READ_SCOPE, "octo/purr", {
        ...elementEdgeKeyParams,
        elementCarrier: false,
      }),
    );

    const rootSeed: RabbitHoleSeed = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/queue/enqueue.ts",
      line: 24,
      column: 12,
      side: "RIGHT",
      surface: "diff",
      symbolHint: "payload",
    };
    const rootParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/queue/enqueue.ts",
      line: 24,
      column: 12,
      side: "RIGHT",
      surface: "diff",
    };

    const elementRootPayload: RabbitHolePayload = {
      scopeKey: "enqueue-blob:payload:null",
      path: "src/queue/enqueue.ts",
      side: "RIGHT",
      blob: "enqueue-blob",
      language: "typescript",
      binding: { name: "payload", displayName: "payload", kind: "parameter" },
      enclosingSymbol: {
        name: "pushItem",
        kind: "function",
        startLine: 20,
        endLine: 30,
      },
      enclosingChanged: true,
      fileInDiff: true,
      appearances: [
        {
          key: "enq-24",
          line: 24,
          col: 12,
          endCol: 19,
          role: "arg",
          excerpt: "items.push(payload);",
          diff: { state: "context", footprint: [] },
          edges: [
            {
              id: "elem-1",
              kind: "element",
              direction: "down",
              label: "items.push → items[]",
              destinationKey: "queue-store-blob:items:element",
              targetPath: "src/queue/store.ts",
              targetLine: 15,
              targetSymbol: "items[]",
              confidence: "exact",
              cursor: {
                path: "src/queue/store.ts",
                line: 15,
                column: 18,
                elementCarrier: true,
                transferLabel: "items.push → items[]",
                returnTo: returnStack[0],
                returnStack,
              },
              below: { changedCount: 0, complete: true },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    const elementChildPayload: RabbitHolePayload = {
      scopeKey: "queue-store-blob:items:element",
      path: "src/queue/store.ts",
      side: "RIGHT",
      blob: "queue-store-blob",
      language: "typescript",
      binding: {
        name: "items",
        elementCarrier: true,
        displayName: "items[]",
        kind: "variable",
      },
      transferLabel: "items.push → items[]",
      enclosingSymbol: {
        name: "drainQueue",
        kind: "function",
        startLine: 12,
        endLine: 22,
      },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "elem-item-15",
          line: 15,
          col: 18,
          endCol: 23,
          role: "read",
          excerpt: "for (const item of items) {",
          diff: { state: "untouched", footprint: [] },
          edges: [],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", rootParams), elementRootPayload);
    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", elementEdgeKeyParams),
      elementChildPayload,
    );

    openRabbitHole(rootSeed);
    const { container } = renderTree(<RabbitHoleDock />);

    const edgeBadge = container.querySelector<HTMLElement>("[data-rabbit-edge-badge]");
    expect(edgeBadge?.textContent).toBe("items.push → items[]");
    expect(edgeBadge?.getAttribute("data-edge-kind")).toBe("element");

    // Expanding the "element" edge resolves the exact key with elementCarrier + returnStack
    fireEvent.click(screen.getByRole("button", { name: "Expand hop" }));
    await waitFor(() => {
      expect(container.querySelector('[data-rabbit-appearance="elem-item-15"]')).not.toBeNull();
    });
    expect(container.textContent).toContain("for (const item of items) {");
    expect(container.textContent).toContain("store.ts:12");

    // Re-rooting on items[] preserves elementCarrier: true and clears returnStack
    const rerootElementParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/queue/store.ts",
      line: 15,
      column: 18,
      side: "RIGHT",
      elementCarrier: true,
      surface: "diff",
    };
    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", rerootElementParams),
      elementChildPayload,
    );
    fireEvent.click(container.querySelector('[data-rabbit-appearance="elem-item-15"]')!);
    fireEvent.click(screen.getByRole("button", { name: "Trace from here" }));
    expect(useUi.getState().rabbitHole?.elementCarrier).toBe(true);
    expect(useUi.getState().rabbitHole?.returnStack).toBeUndefined();

    // Verify search params serialized by rabbitHoleQuery include elementCarrier=1 & returnStack JSON
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify(elementChildPayload), { status: 200 }));
    const def = rabbitHoleQuery(fixtureRef, "snap-1", elementEdgeKeyParams);
    if (typeof def.queryFn !== "function") {
      throw new Error("Expected rabbitHoleQuery to define a queryFn");
    }
    await def.queryFn({
      client: queryClient,
      queryKey: def.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    });
    const firstArg = fetchSpy.mock.calls[0]?.[0];
    const requestedUrl =
      typeof firstArg === "string" ? firstArg : firstArg instanceof URL ? firstArg.toString() : "";
    const parsedUrl = new URL(requestedUrl, "http://localhost");
    expect(parsedUrl.searchParams.get("elementCarrier")).toBe("1");
    expect(JSON.parse(parsedUrl.searchParams.get("returnStack") ?? "[]")).toEqual(returnStack);
    expect(JSON.parse(parsedUrl.searchParams.get("returnTo") ?? "{}")).toEqual(returnStack[0]);
  });

  it("shows depth-aware below indicator (1 change · 3 hops), keeps bridge in Changed/Unreviewed filters, and auto-expands multi-hop chain via Expand changed", async () => {
    const chainRootParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/chain/root.ts",
      line: 10,
      column: 8,
      side: "RIGHT",
      surface: "diff",
    };
    const hop1Params: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/chain/hop1.ts",
      line: 20,
      column: 14,
      side: "RIGHT",
      paramIndex: 0,
      transferLabel: "arg 1 → val",
      surface: "diff",
    };
    const hop2Params: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/chain/hop2.ts",
      line: 42,
      column: 12,
      side: "RIGHT",
      paramIndex: 0,
      transferLabel: "arg 1 → sink",
      surface: "diff",
    };

    const chainRootPayload: RabbitHolePayload = {
      scopeKey: "chain-root-blob:input:null",
      path: "src/chain/root.ts",
      side: "RIGHT",
      blob: "chain-root-blob",
      language: "typescript",
      binding: { name: "input", displayName: "input", kind: "parameter" },
      enclosingSymbol: { name: "entry", kind: "function", startLine: 8, endLine: 15 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "chain-root-10",
          line: 10,
          col: 8,
          endCol: 13,
          role: "arg",
          excerpt: "passThrough(input);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-hop1",
              kind: "call",
              direction: "down",
              label: "arg 1 → val",
              destinationKey: "hop1-blob:val:null",
              targetPath: "src/chain/hop1.ts",
              targetLine: 20,
              targetSymbol: "val",
              confidence: "exact",
              cursor: {
                path: "src/chain/hop1.ts",
                line: 20,
                column: 14,
                paramIndex: 0,
                transferLabel: "arg 1 → val",
              },
              below: { changedCount: 1, nearestChangedDepth: 3, complete: true },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    const hop1Payload: RabbitHolePayload = {
      scopeKey: "hop1-blob:val:null",
      path: "src/chain/hop1.ts",
      side: "RIGHT",
      blob: "hop1-blob",
      language: "typescript",
      binding: { name: "val", displayName: "val", kind: "parameter" },
      transferLabel: "arg 1 → val",
      enclosingSymbol: { name: "passThrough", kind: "function", startLine: 18, endLine: 24 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "hop1-20",
          line: 20,
          col: 14,
          endCol: 17,
          role: "arg",
          excerpt: "applySink(val);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-hop2",
              kind: "call",
              direction: "down",
              label: "arg 1 → sink",
              destinationKey: "hop2-blob:sink:null",
              targetPath: "src/chain/hop2.ts",
              targetLine: 42,
              targetSymbol: "sink",
              confidence: "exact",
              cursor: {
                path: "src/chain/hop2.ts",
                line: 42,
                column: 12,
                paramIndex: 0,
                transferLabel: "arg 1 → sink",
              },
              below: { changedCount: 1, nearestChangedDepth: 2, complete: true },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    const hop2Payload: RabbitHolePayload = {
      scopeKey: "hop2-blob:sink:null",
      path: "src/chain/hop2.ts",
      side: "RIGHT",
      blob: "hop2-blob",
      language: "typescript",
      binding: { name: "sink", displayName: "sink", kind: "parameter" },
      transferLabel: "arg 1 → sink",
      enclosingSymbol: { name: "applySink", kind: "function", startLine: 40, endLine: 46 },
      enclosingChanged: true,
      fileInDiff: true,
      appearances: [
        {
          key: "hop2-42",
          line: 42,
          col: 12,
          endCol: 16,
          role: "write",
          excerpt: "state.value = sink;",
          diff: {
            state: "modified",
            footprint: [{ side: "RIGHT", start: 42, end: 42 }],
          },
          edges: [],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", chainRootParams),
      chainRootPayload,
    );
    queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", hop1Params), hop1Payload);
    queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", hop2Params), hop2Payload);

    openRabbitHole({
      commit: "head-sha-222",
      scope: "head",
      path: "src/chain/root.ts",
      line: 10,
      column: 8,
      side: "RIGHT",
      surface: "diff",
      symbolHint: "input",
    });

    const { container } = renderTree(<RabbitHoleDock />);

    // Collapsed root shows depth-aware below indicator: 1 change · 3 hops
    const belowBadge = container.querySelector<HTMLElement>("[data-rabbit-below-changed]");
    expect(belowBadge?.getAttribute("data-rabbit-below-changed")).toBe("1");
    expect(belowBadge?.getAttribute("data-rabbit-below-depth")).toBe("3");
    expect(belowBadge?.textContent).toBe("1 change · 3 hops");

    // Changed & Unreviewed filters preserve collapsed root because below.changedCount > 0 (depth 3)
    fireEvent.click(screen.getByRole("radio", { name: "Changed" }));
    expect(container.querySelector('[data-rabbit-appearance="chain-root-10"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Unreviewed" }));
    expect(container.querySelector('[data-rabbit-appearance="chain-root-10"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "All" }));

    // Clicking "Expand changed" expands Root -> Hop 1 -> Hop 2 across both waves
    // and selects the newly revealed changed appearance in Hop 2!
    const expandChangedBtn = container.querySelector<HTMLElement>("[data-rabbit-expand-changed]")!;
    expect(expandChangedBtn).not.toBeNull();
    fireEvent.click(expandChangedBtn);

    await waitFor(() => {
      const hop2Row = container.querySelector('[data-rabbit-appearance="hop2-42"]');
      expect(hop2Row).not.toBeNull();
      expect(hop2Row?.getAttribute("aria-selected")).toBe("true");
    });

    // Both hops are expanded and button hides once no collapsed changed subtrees remain
    expect(container.querySelector('[data-rabbit-appearance="hop1-20"]')).not.toBeNull();
    expect(container.querySelector("[data-rabbit-expand-changed]")).toBeNull();
  });
});

describe("RabbitHole M6 partial-results, Load more & Scan deeper", () => {
  beforeEach(() => {
    resetUiState();
    resetDismissStackForTests();
    queryClient.clear();
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/components/OfflineIndicator.tsx",
      booted: true,
      rabbitHolePlacement: "dock",
    });
    seedQueryData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("distinguishes maxCallsiteFiles, maxCandidates & deepBelow in query keys and serializes search params", async () => {
    const baseParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/lib/format.ts",
      line: 10,
      column: 17,
      side: "RIGHT",
      surface: "diff",
    };

    expect(rabbitHoleKey(fixtureRef, "unbound", baseParams)).not.toEqual(
      rabbitHoleKey(fixtureRef, "unbound", { ...baseParams, maxCallsiteFiles: 42 }),
    );
    expect(rabbitHoleKey(fixtureRef, "unbound", baseParams)).not.toEqual(
      rabbitHoleKey(fixtureRef, "unbound", { ...baseParams, maxCandidates: 48 }),
    );
    expect(rabbitHoleKey(fixtureRef, "unbound", baseParams)).not.toEqual(
      rabbitHoleKey(fixtureRef, "unbound", { ...baseParams, deepBelow: true }),
    );
    expect(repoRabbitHoleKey(GLOBAL_READ_SCOPE, "octo/purr", baseParams)).not.toEqual(
      repoRabbitHoleKey(GLOBAL_READ_SCOPE, "octo/purr", {
        ...baseParams,
        maxCallsiteFiles: 64,
        maxCandidates: 24,
        deepBelow: true,
      }),
    );

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify(ROOT_PAYLOAD), { status: 200 }));
    const def = rabbitHoleQuery(fixtureRef, "snap-1", {
      ...baseParams,
      maxCallsiteFiles: 42,
      maxCandidates: 24,
      deepBelow: true,
    });
    if (typeof def.queryFn !== "function") {
      throw new Error("Expected rabbitHoleQuery to define a queryFn");
    }
    await def.queryFn({
      client: queryClient,
      queryKey: def.queryKey,
      signal: new AbortController().signal,
      meta: undefined,
    });
    const firstArg = fetchSpy.mock.calls[0]?.[0];
    const requestedUrl =
      typeof firstArg === "string" ? firstArg : firstArg instanceof URL ? firstArg.toString() : "";
    const parsedUrl = new URL(requestedUrl, "http://localhost");
    expect(parsedUrl.searchParams.get("maxCallsiteFiles")).toBe("42");
    expect(parsedUrl.searchParams.get("maxCandidates")).toBe("24");
    expect(parsedUrl.searchParams.get("deepBelow")).toBe("1");
  });

  it("renders inline callsite_files truncation + partial chip in Up mode, keeps rows mounted on Load all 42, and expands loaded callers", async () => {
    const partialRootParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/lib/format.ts",
      line: 10,
      column: 17,
      side: "RIGHT",
      surface: "diff",
    };
    const callerScopeParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/pages/Settings.tsx",
      line: 88,
      column: 12,
      side: "RIGHT",
      transferLabel: "← caller Settings",
      surface: "diff",
      direction: "up",
    };

    const truncationCap = {
      kind: "callsite_files" as const,
      direction: "up" as const,
      scanned: 16,
      total: 42,
      nextLimit: 42,
    };

    const partialRootPayload: RabbitHolePayload = {
      scopeKey: "format-blob:formatDate:null",
      path: "src/lib/format.ts",
      side: "RIGHT",
      blob: "format-blob",
      language: "typescript",
      binding: { name: "formatDate", displayName: "formatDate", kind: "function" },
      enclosingSymbol: { name: "formatDate", kind: "function", startLine: 10, endLine: 18 },
      enclosingChanged: true,
      fileInDiff: true,
      appearances: [
        {
          key: "fmt-def-10",
          line: 10,
          col: 17,
          endCol: 27,
          role: "def",
          excerpt: "export function formatDate(input: Date) {",
          diff: { state: "modified", footprint: [{ side: "RIGHT", start: 10, end: 10 }] },
          edges: [],
          truncations: [truncationCap],
        },
      ],
      initialAppearanceIndex: 0,
      truncations: [truncationCap],
      complete: false,
    };

    const fullRootPayload: RabbitHolePayload = {
      ...partialRootPayload,
      appearances: [
        {
          key: "fmt-def-10",
          line: 10,
          col: 17,
          endCol: 27,
          role: "def",
          excerpt: "export function formatDate(input: Date) {",
          diff: { state: "modified", footprint: [{ side: "RIGHT", start: 10, end: 10 }] },
          edges: [
            {
              id: "caller-settings",
              kind: "caller",
              direction: "up",
              label: "← caller Settings",
              destinationKey: "settings-blob:formatDate:null",
              targetPath: "src/pages/Settings.tsx",
              targetLine: 88,
              targetSymbol: "formatDate",
              confidence: "exact",
              cursor: {
                path: "src/pages/Settings.tsx",
                line: 88,
                column: 12,
                transferLabel: "← caller Settings",
              },
            },
          ],
        },
      ],
      truncations: undefined,
      complete: true,
    };

    const callerPayload: RabbitHolePayload = {
      scopeKey: "settings-blob:formatDate:null",
      path: "src/pages/Settings.tsx",
      side: "RIGHT",
      blob: "settings-blob",
      language: "typescript",
      binding: { name: "formatDate", displayName: "formatDate", kind: "function" },
      transferLabel: "← caller Settings",
      enclosingSymbol: { name: "Settings", kind: "function", startLine: 80, endLine: 95 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "settings-call-88",
          line: 88,
          col: 12,
          endCol: 22,
          role: "read",
          excerpt: "const label = formatDate(updatedAt);",
          diff: { state: "untouched", footprint: [] },
          edges: [],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", partialRootParams),
      partialRootPayload,
    );
    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", { ...partialRootParams, direction: "up" }),
      partialRootPayload,
    );
    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", callerScopeParams),
      callerPayload,
    );

    let resolveRabbitFetch!: (value: Response) => void;
    let rabbitHoleUrl = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rabbit-hole")) {
        rabbitHoleUrl = url;
        return new Promise<Response>((resolve) => {
          resolveRabbitFetch = resolve;
        });
      }
      if (url.includes("/diff")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              revs: { left: "base-sha-111", right: "head-sha-222" },
              whitespaceOnly: false,
              files: [],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            lines: [],
            path: "",
            rev: "",
            binary: false,
            size: 0,
            truncated: false,
          }),
          { status: 200 },
        ),
      );
    });

    openRabbitHole({
      commit: "head-sha-222",
      scope: "head",
      path: "src/lib/format.ts",
      line: 10,
      column: 17,
      side: "RIGHT",
      surface: "diff",
      symbolHint: "formatDate",
    });

    const { container } = renderTree(<RabbitHoleDock />);

    // In Down mode, Up-only truncation is hidden
    expect(container.querySelector("[data-rabbit-truncation]")).toBeNull();
    expect(container.querySelector("[data-scope-partial]")).toBeNull();

    // Switch to Up direction -> renders partial chip + truncation notice + Load all 42 button
    fireEvent.click(screen.getByRole("radio", { name: "Up" }));

    expect(container.querySelector("[data-scope-partial]")?.textContent).toBe("partial");
    const truncRow = container.querySelector<HTMLElement>("[data-rabbit-truncation]");
    expect(truncRow).not.toBeNull();
    expect(truncRow?.textContent).toContain("Showing callers from 16 of 42 matching files");

    const loadMoreBtn = container.querySelector<HTMLButtonElement>("[data-rabbit-load-more]")!;
    expect(loadMoreBtn).not.toBeNull();
    expect(loadMoreBtn.textContent).toContain("Load all 42");

    // Clicking Load all 42 starts refetch with maxCallsiteFiles=42 while keeping existing row mounted!
    fireEvent.click(loadMoreBtn);

    await waitFor(() => {
      expect(rabbitHoleUrl).toContain("maxCallsiteFiles=42");
    });
    expect(fetchSpy).toHaveBeenCalled();
    expect(new URL(rabbitHoleUrl, "http://localhost").searchParams.get("maxCallsiteFiles")).toBe(
      "42",
    );

    // Existing row stays mounted (no skeleton!) and Load more button shows busy state
    expect(container.querySelector("[data-rabbit-loading]")).toBeNull();
    expect(container.querySelector('[data-rabbit-appearance="fmt-def-10"]')).not.toBeNull();
    expect(container.querySelector<HTMLButtonElement>("[data-rabbit-load-more]")?.disabled).toBe(
      true,
    );

    // Complete fetch with full payload -> truncation notice disappears & newly loaded caller auto-expands!
    await act(async () => {
      resolveRabbitFetch(new Response(JSON.stringify(fullRootPayload), { status: 200 }));
    });

    await waitFor(() => {
      expect(container.querySelector("[data-rabbit-truncation]")).toBeNull();
      expect(container.querySelector('[data-rabbit-appearance="settings-call-88"]')).not.toBeNull();
    });
    expect(container.querySelector("[data-scope-partial]")).toBeNull();
  });

  it("renders honest 1+ changes · 2 hops and 4+ hops partial lookahead cues, and reveals deep changes on Scan deeper (deepBelow=1)", async () => {
    const lookaheadRootParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/flow/start.ts",
      line: 12,
      column: 10,
      side: "RIGHT",
      surface: "diff",
    };

    const initialPayload: RabbitHolePayload = {
      scopeKey: "flow-start-blob:token:null",
      path: "src/flow/start.ts",
      side: "RIGHT",
      blob: "flow-start-blob",
      language: "typescript",
      binding: { name: "token", displayName: "token", kind: "parameter" },
      enclosingSymbol: { name: "startFlow", kind: "function", startLine: 10, endLine: 25 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "flow-12",
          line: 12,
          col: 10,
          endCol: 15,
          role: "arg",
          excerpt: "stageOne(token);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-stage1",
              kind: "call",
              direction: "down",
              label: "arg 1 → v",
              destinationKey: "stage1-blob:v:null",
              targetPath: "src/flow/stage1.ts",
              targetLine: 5,
              targetSymbol: "v",
              confidence: "exact",
              cursor: { path: "src/flow/stage1.ts", line: 5, column: 8, paramIndex: 0 },
              below: {
                changedCount: 1,
                nearestChangedDepth: 2,
                scannedDepth: 4,
                truncatedReason: "depth",
                complete: false,
              },
            },
          ],
        },
        {
          key: "flow-18",
          line: 18,
          col: 10,
          endCol: 15,
          role: "arg",
          excerpt: "deepOnly(token);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-deep",
              kind: "call",
              direction: "down",
              label: "arg 1 → d",
              destinationKey: "deep-blob:d:null",
              targetPath: "src/flow/deep.ts",
              targetLine: 9,
              targetSymbol: "d",
              confidence: "exact",
              cursor: { path: "src/flow/deep.ts", line: 9, column: 8, paramIndex: 0 },
              below: {
                changedCount: 0,
                scannedDepth: 4,
                truncatedReason: "depth",
                complete: false,
              },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", lookaheadRootParams),
      initialPayload,
    );

    openRabbitHole({
      commit: "head-sha-222",
      scope: "head",
      path: "src/flow/start.ts",
      line: 12,
      column: 10,
      side: "RIGHT",
      surface: "diff",
      symbolHint: "token",
    });

    const { container } = renderTree(<RabbitHoleDock />);

    // Row 12 renders "1+ changes · 2 hops" with data-rabbit-below-partial="true"
    const row12 = container.querySelector<HTMLElement>('[data-rabbit-appearance="flow-12"]')!;
    const changedPartialBadge = row12.querySelector<HTMLElement>("[data-rabbit-below-changed]");
    expect(changedPartialBadge?.textContent).toBe("1+ changes · 2 hops");
    expect(changedPartialBadge?.getAttribute("data-rabbit-below-partial")).toBe("true");

    // Row 18 (changedCount: 0, scannedDepth: 4, truncatedReason: "depth", complete: false) renders "4+ hops"
    const row18 = container.querySelector<HTMLElement>('[data-rabbit-appearance="flow-18"]')!;
    const horizonBadge = row18.querySelector<HTMLElement>("[data-rabbit-below-partial]");
    expect(horizonBadge?.textContent).toBe("4+ hops");

    // Now test Changed filter empty state + Scan deeper revealing a depth-6 change!
    const shallowZeroSeed: RabbitHoleSeed = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/flow/deepRoot.ts",
      line: 5,
      column: 10,
      side: "RIGHT",
      surface: "diff",
      symbolHint: "payload",
    };
    const shallowZeroParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/flow/deepRoot.ts",
      line: 5,
      column: 10,
      side: "RIGHT",
      surface: "diff",
    };
    const shallowZeroPayload: RabbitHolePayload = {
      scopeKey: "deep-root-blob:payload:null",
      path: "src/flow/deepRoot.ts",
      side: "RIGHT",
      blob: "deep-root-blob",
      language: "typescript",
      binding: { name: "payload", displayName: "payload", kind: "parameter" },
      enclosingSymbol: { name: "dispatch", kind: "function", startLine: 3, endLine: 10 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "deep-root-5",
          line: 5,
          col: 10,
          endCol: 17,
          role: "arg",
          excerpt: "forward(payload);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-deep-chain",
              kind: "call",
              direction: "down",
              label: "arg 1 → x",
              destinationKey: "chain-x-blob:x:null",
              targetPath: "src/flow/chain.ts",
              targetLine: 1,
              targetSymbol: "x",
              confidence: "exact",
              cursor: { path: "src/flow/chain.ts", line: 1, column: 8, paramIndex: 0 },
              below: {
                changedCount: 0,
                scannedDepth: 4,
                truncatedReason: "depth",
                complete: false,
              },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    const deepRevealedPayload: RabbitHolePayload = {
      ...shallowZeroPayload,
      appearances: [
        {
          ...shallowZeroPayload.appearances[0]!,
          edges: [
            {
              ...shallowZeroPayload.appearances[0]!.edges[0]!,
              below: {
                changedCount: 1,
                nearestChangedDepth: 6,
                scannedDepth: 8,
                complete: true,
              },
            },
          ],
        },
      ],
    };

    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", shallowZeroParams),
      shallowZeroPayload,
    );
    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", { ...shallowZeroParams, deepBelow: true }),
      deepRevealedPayload,
    );

    act(() => {
      openRabbitHole(shallowZeroSeed);
    });

    fireEvent.click(screen.getByRole("radio", { name: "Changed" }));
    expect(container.textContent).toContain(
      "No changed appearances found within the initial 4-hop lookahead (deeper branches were not scanned).",
    );

    // Click Scan deeper ([data-rabbit-scan-deeper]) -> switches to deepBelow=true and reveals the deep change!
    const scanDeeperBtn = container.querySelector<HTMLElement>("[data-rabbit-scan-deeper]")!;
    expect(scanDeeperBtn).not.toBeNull();
    fireEvent.click(scanDeeperBtn);

    await waitFor(() => {
      expect(container.querySelector('[data-rabbit-appearance="deep-root-5"]')).not.toBeNull();
    });
    expect(
      container.querySelector('[data-rabbit-appearance="deep-root-5"] [data-rabbit-below-changed]')
        ?.textContent,
    ).toBe("1 change · 6 hops");
    expect(container.querySelector("[data-rabbit-scan-deeper]")).toBeNull();
  });
});

describe("RabbitHole instant-expand two-phase below overlay & hover prefetch", () => {
  beforeEach(() => {
    resetUiState();
    resetDismissStackForTests();
    queryClient.clear();
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/components/OfflineIndicator.tsx",
      booted: true,
      rabbitHolePlacement: "dock",
    });
    seedQueryData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("renders fast includeBelow=false scope immediately and overlays below badges without unmounting rows when includeBelow=true resolves", async () => {
    const progRootParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/flow/fastRoot.ts",
      line: 10,
      column: 8,
      side: "RIGHT",
      surface: "diff",
      direction: "down",
    };
    const progChildParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/flow/fastChild.ts",
      line: 20,
      column: 14,
      side: "RIGHT",
      paramIndex: 0,
      transferLabel: "arg 1 → item",
      surface: "diff",
      direction: "down",
    };

    const fastRootPayload: RabbitHolePayload = {
      scopeKey: "fast-root-blob:val:null",
      path: "src/flow/fastRoot.ts",
      side: "RIGHT",
      blob: "fast-root-blob",
      language: "typescript",
      binding: { name: "val", displayName: "val", kind: "parameter" },
      enclosingSymbol: { name: "dispatch", kind: "function", startLine: 8, endLine: 15 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "fast-root-10",
          line: 10,
          col: 8,
          endCol: 11,
          role: "arg",
          excerpt: "stepOne(val);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-fast-child",
              kind: "call",
              direction: "down",
              label: "arg 1 → item",
              destinationKey: "fast-child-blob:item:null",
              targetPath: "src/flow/fastChild.ts",
              targetLine: 20,
              targetSymbol: "item",
              confidence: "exact",
              cursor: {
                path: "src/flow/fastChild.ts",
                line: 20,
                column: 14,
                paramIndex: 0,
                transferLabel: "arg 1 → item",
              },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    const fastChildPayload: RabbitHolePayload = {
      scopeKey: "fast-child-blob:item:null",
      path: "src/flow/fastChild.ts",
      side: "RIGHT",
      blob: "fast-child-blob",
      language: "typescript",
      binding: { name: "item", displayName: "item", kind: "parameter" },
      transferLabel: "arg 1 → item",
      enclosingSymbol: { name: "stepOne", kind: "function", startLine: 18, endLine: 28 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "fast-child-20",
          line: 20,
          col: 14,
          endCol: 18,
          role: "arg",
          excerpt: "stepTwo(item);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-leaf",
              kind: "call",
              direction: "down",
              label: "arg 1 → leaf",
              destinationKey: "leaf-blob:leaf:null",
              targetPath: "src/flow/leaf.ts",
              targetLine: 5,
              targetSymbol: "leaf",
              confidence: "exact",
              cursor: {
                path: "src/flow/leaf.ts",
                line: 5,
                column: 8,
                paramIndex: 0,
                transferLabel: "arg 1 → leaf",
              },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    const fullChildPayload: RabbitHolePayload = {
      ...fastChildPayload,
      appearances: [
        {
          ...fastChildPayload.appearances[0]!,
          edges: [
            {
              ...fastChildPayload.appearances[0]!.edges[0]!,
              below: { changedCount: 1, nearestChangedDepth: 2, complete: true },
            },
          ],
        },
      ],
    };

    // Seed root (full) + child (ONLY fast includeBelow: false!)
    queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", progRootParams), fastRootPayload);
    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", { ...progChildParams, includeBelow: false }),
      fastChildPayload,
    );

    let resolveFullChild!: (value: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rabbit-hole") && url.includes("fastChild.ts")) {
        return new Promise<Response>((resolve) => {
          resolveFullChild = resolve;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            lines: [],
            path: "",
            rev: "",
            binary: false,
            size: 0,
            truncated: false,
          }),
          { status: 200 },
        ),
      );
    });

    openRabbitHole({
      commit: "head-sha-222",
      scope: "head",
      path: "src/flow/fastRoot.ts",
      line: 10,
      column: 8,
      side: "RIGHT",
      surface: "diff",
      symbolHint: "val",
    });

    const { container } = renderTree(<RabbitHoleDock />);

    // Expanding root shows fastChild immediately (0ms wait for below) without any below badge yet
    fireEvent.click(screen.getByRole("button", { name: "Expand hop" }));
    const childRowBefore = container.querySelector<HTMLElement>(
      '[data-rabbit-appearance="fast-child-20"]',
    );
    expect(childRowBefore).not.toBeNull();
    expect(childRowBefore?.querySelector("[data-rabbit-below-changed]")).toBeNull();

    // Now Phase 2 (includeBelow=true) resolves -> overlays 1 change · 2 hops without unmounting childRow!
    await act(async () => {
      resolveFullChild(new Response(JSON.stringify(fullChildPayload), { status: 200 }));
    });

    await waitFor(() => {
      expect(
        container.querySelector(
          '[data-rabbit-appearance="fast-child-20"] [data-rabbit-below-changed]',
        )?.textContent,
      ).toBe("1 change · 2 hops");
    });
    expect(container.querySelector('[data-rabbit-appearance="fast-child-20"]')).toBe(
      childRowBefore,
    );
  });

  it("prefetches includeBelow=0 & direction on pointerEnter over an unexpanded appearance row and shows Tracing hop… on cold expand", async () => {
    const hoverRootParams: RabbitHoleQueryParams = {
      commit: "head-sha-222",
      scope: "head",
      path: "src/hover/root.ts",
      line: 12,
      column: 8,
      side: "RIGHT",
      surface: "diff",
      direction: "down",
    };

    const hoverRootPayload: RabbitHolePayload = {
      scopeKey: "hover-root-blob:arg:null",
      path: "src/hover/root.ts",
      side: "RIGHT",
      blob: "hover-root-blob",
      language: "typescript",
      binding: { name: "arg", displayName: "arg", kind: "parameter" },
      enclosingSymbol: { name: "caller", kind: "function", startLine: 10, endLine: 18 },
      enclosingChanged: false,
      fileInDiff: false,
      appearances: [
        {
          key: "hover-12",
          line: 12,
          col: 8,
          endCol: 11,
          role: "arg",
          excerpt: "callee(arg);",
          diff: { state: "untouched", footprint: [] },
          edges: [
            {
              id: "to-hover-child",
              kind: "call",
              direction: "down",
              label: "arg 1 → p",
              destinationKey: "hover-child-blob:p:null",
              targetPath: "src/hover/child.ts",
              targetLine: 30,
              targetSymbol: "p",
              confidence: "exact",
              cursor: {
                path: "src/hover/child.ts",
                line: 30,
                column: 16,
                paramIndex: 0,
                transferLabel: "arg 1 → p",
              },
            },
          ],
        },
      ],
      initialAppearanceIndex: 0,
      complete: true,
    };

    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", hoverRootParams),
      hoverRootPayload,
    );

    const requestedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/rabbit-hole")) {
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            lines: [],
            path: "",
            rev: "",
            binary: false,
            size: 0,
            truncated: false,
          }),
          { status: 200 },
        ),
      );
    });

    openRabbitHole({
      commit: "head-sha-222",
      scope: "head",
      path: "src/hover/root.ts",
      line: 12,
      column: 8,
      side: "RIGHT",
      surface: "diff",
      symbolHint: "arg",
    });

    const { container } = renderTree(<RabbitHoleDock />);

    const row = container.querySelector<HTMLElement>('[data-rabbit-appearance="hover-12"]')!;
    fireEvent.pointerEnter(row);

    await waitFor(() => {
      expect(
        requestedUrls.some(
          (u) =>
            u.includes("/rabbit-hole") &&
            u.includes("child.ts") &&
            u.includes("direction=down") &&
            u.includes("includeBelow=0"),
        ),
      ).toBe(true);
    });
    expect(fetchSpy).toHaveBeenCalled();

    // Cold click on Expand hop renders inline "Tracing hop…" feedback immediately
    fireEvent.click(screen.getByRole("button", { name: "Expand hop" }));
    expect(container.querySelector("[data-rabbit-branch-loading]")?.textContent).toContain(
      "Tracing hop…",
    );
  });
});

describe("RabbitHole M7 clarity, leak-free shortcuts, scope sync & unified composer", () => {
  beforeEach(() => {
    resetUiState();
    resetDismissStackForTests();
    queryClient.clear();
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/components/OfflineIndicator.tsx",
      booted: true,
      rabbitHolePlacement: "dock",
    });
    seedQueryData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("does not leak 'r' (or other navigation keys) to document even on an unchanged row", async () => {
    const batchSpy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
    const leakedKeys: string[] = [];
    const onDocumentKeyDown = (event: KeyboardEvent): void => {
      leakedKeys.push(event.key);
    };
    document.addEventListener("keydown", onDocumentKeyDown);
    try {
      openRabbitHole(BASE_SEED);
      const { container } = renderTree(<RabbitHoleDock />);
      const tree = screen.getByRole("tree", { name: "Value flow tree" });

      // Select unchanged row app-150 (footprint is empty)
      fireEvent.click(container.querySelector('[data-rabbit-appearance="app-150"]')!);
      fireEvent.keyDown(tree, { key: "r" });
      fireEvent.keyDown(tree, { key: "l" });
      fireEvent.keyDown(tree, { key: "n" });
      expect(batchSpy).not.toHaveBeenCalled();
      expect(leakedKeys).toEqual([]);

      // Pressing lowercase 'r' on changed row app-162-1 marks footprint reviewed without leaking
      fireEvent.click(container.querySelector('[data-rabbit-appearance="app-162-1"]')!);
      fireEvent.keyDown(tree, { key: "r" });
      await waitFor(() => {
        expect(batchSpy).toHaveBeenCalledTimes(1);
      });
      expect(leakedKeys).toEqual([]);
    } finally {
      document.removeEventListener("keydown", onDocumentKeyDown);
    }
  });

  it("closes ONLY untouched-comment / blob-note on Escape without closing RabbitHolePeek", async () => {
    act(() => {
      setRabbitHolePlacement("peek");
      openRabbitHole(BASE_SEED);
    });
    renderTree(<RabbitHolePeek />);

    const row162 = document.querySelector<HTMLElement>('[data-rabbit-appearance="app-162-1"]')!;
    fireEvent.click(within(row162).getByRole("button", { name: "Expand hop" }));
    await waitFor(() => {
      expect(document.querySelector('[data-rabbit-appearance="toast-use"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector('[data-rabbit-appearance="toast-use"]')!);

    const tree = screen.getByRole("tree", { name: "Value flow tree" });
    fireEvent.keyDown(tree, { key: "c" });
    const promptEl = document.querySelector<HTMLElement>("[data-rabbit-untouched-comment]")!;
    expect(promptEl).not.toBeNull();

    const textarea = within(promptEl).getByRole<HTMLTextAreaElement>("textbox", {
      name: "Comment on changed PR ancestor",
    });
    fireEvent.keyDown(textarea, { key: "Escape" });

    // Only the form closed; RabbitHolePeek stays open!
    expect(document.querySelector("[data-rabbit-untouched-comment]")).toBeNull();
    expect(useUi.getState().rabbitHole).not.toBeNull();
    expect(document.querySelector("[data-rabbit-peek]")).not.toBeNull();

    // Pressing 'm' opens blob-note form on untouched file, and Escape closes only it too
    fireEvent.keyDown(tree, { key: "m" });
    const noteForm = document.querySelector<HTMLElement>("[data-rabbit-note-form]")!;
    expect(noteForm).not.toBeNull();
    fireEvent.keyDown(within(noteForm).getByRole("textbox", { name: "Note label" }), {
      key: "Escape",
    });
    expect(document.querySelector("[data-rabbit-note-form]")).toBeNull();
    expect(useUi.getState().rabbitHole).not.toBeNull();
    expect(document.querySelector("[data-rabbit-peek]")).not.toBeNull();

    // Next Escape (with no form open) closes RabbitHolePeek
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useUi.getState().rabbitHole).toBeNull();
    expect(document.querySelector("[data-rabbit-peek]")).toBeNull();
  });

  it("syncs Rabbit Hole's active scope and commit when useUi.scope changes", async () => {
    const commit1Oid = "commit-sha-111";
    const sessionWithCommits = makeSession({
      base: "base-sha-111",
      head: "head-sha-222",
      commits: [
        makeCommit({
          oid: commit1Oid,
          short: "commit1",
          left: "base-sha-111",
          files: [],
        }),
      ],
      headFiles: [
        makeFile("src/components/OfflineIndicator.tsx", {
          status: "modified",
          blob: "verify-blob-111",
          additions: 2,
          deletions: 1,
        }),
      ],
    });
    queryClient.setQueryData(sessionKey(fixtureRef), sessionWithCommits);

    const commitParams: RabbitHoleQueryParams = {
      commit: commit1Oid,
      scope: commit1Oid,
      path: "src/components/OfflineIndicator.tsx",
      line: 159,
      column: 25,
      side: "RIGHT",
      surface: "diff",
    };
    const commitPayload: RabbitHolePayload = {
      ...ROOT_PAYLOAD,
      scopeKey: "commit1-blob:synced:null",
      binding: { name: "synced", displayName: "syncedCommitScope", kind: "variable" },
    };
    queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", commitParams), commitPayload);
    queryClient.setQueryData(
      marksKey(fixtureRef, "unbound", commit1Oid, "shown"),
      makeMarks({}, { base: "base-sha-111", head: commit1Oid }),
    );

    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);
    expect(container.textContent).toContain("synced");

    // Step useUi.scope to commit1Oid -> Rabbit Hole switches to commit1Oid and fetches/renders commitPayload!
    act(() => {
      useUi.setState({ scope: commit1Oid });
    });

    await waitFor(() => {
      expect(container.textContent).toContain("syncedCommitScope");
    });
  });

  it("opens native line composer (panelId: 'rabbit-hole') on 'c' and noteForm on 'm' when <DiffRowsSlice /> is rendered", async () => {
    openRabbitHole(BASE_SEED);
    const { container } = renderTree(<RabbitHoleDock />);
    const tree = screen.getByRole("tree", { name: "Value flow tree" });

    // Select 159 · 1 (in diff hunk) -> <DiffRowsSlice /> mounts
    fireEvent.click(container.querySelector('[data-rabbit-appearance="app-159-1"]')!);
    await waitFor(() => {
      expect(container.querySelector("[data-diff-slice]")).not.toBeNull();
    });

    fireEvent.keyDown(tree, { key: "c" });
    expect(useUi.getState().composer).toEqual(
      expect.objectContaining({
        path: "src/components/OfflineIndicator.tsx",
        side: "RIGHT",
        line: 159,
        panelId: "rabbit-hole",
      }),
    );

    fireEvent.keyDown(tree, { key: "m" });
    expect(useUi.getState().noteForm).toEqual({
      path: "src/components/OfflineIndicator.tsx",
      side: "RIGHT",
      line: 159,
      panelId: "rabbit-hole",
    });
  });

  describe("the comment on a changed ancestor", () => {
    const COMMIT = "c1".repeat(20);
    const FILE = "src/components/OfflineIndicator.tsx";
    /** Three lines land above line 162 after the commit: it is line 165 of the head. */
    const SHIFTED = {
      status: "mapped",
      hunks: [{ fromStart: 10, fromCount: 0, toStart: 11, toCount: 3 }],
    };
    const GONE = {
      status: "mapped",
      hunks: [{ fromStart: 162, fromCount: 1, toStart: 161, toCount: 0 }],
    };

    afterEach(() => vi.unstubAllGlobals());

    /** Answers a comment's post: `landed` unless a test holds it or fails it. */
    let answerPost: () => Promise<unknown>;
    const landed = () => ({ ok: true, status: 200, json: () => Promise.resolve(emptyReview) });
    const failed = () => ({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: "boom" }),
    });
    beforeEach(() => {
      answerPost = () => Promise.resolve(landed());
    });
    /** Holds every post until the returned function answers the first one. */
    const holdPost = (): ((answer: unknown) => Promise<void>) => {
      const waiting: ((answer: unknown) => void)[] = [];
      answerPost = () => new Promise((resolve) => waiting.push(resolve));
      return (answer) => act(async () => waiting.shift()!(answer));
    };

    const stubNetwork = (linemap: unknown): Record<string, unknown>[] => {
      const posts: Record<string, unknown>[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          const ok = !(url.includes("/linemap?") && linemap === "failed");
          if (init?.method === "POST" && url.split("?")[0]!.endsWith("/review/comments")) {
            // oxlint-disable-next-line no-unsafe-type-assertion -- our own JSON body
            posts.push(JSON.parse(init.body as string) as Record<string, unknown>);
            return answerPost();
          }
          const body = !ok
            ? { error: "no line map" }
            : url.includes("/linemap?")
              ? linemap
              : emptyReview;
          return Promise.resolve({
            ok,
            status: ok ? 200 : 400,
            json: () => Promise.resolve(body),
          });
        }),
      );
      return posts;
    };

    const pressComment = (): void => {
      fireEvent.keyDown(screen.getByRole("tree", { name: "Value flow tree" }), { key: "c" });
    };
    const type = (value: string): void => {
      fireEvent.change(draft(), { target: { value } });
    };
    const submitButton = (): HTMLElement =>
      screen.getByRole("button", { name: /^Comment on .*:162$/ });

    /** Opens the trace, and the comment form on its changed line 162 from the untouched hop. */
    const openForm = async (seed: RabbitHoleSeed): Promise<void> => {
      openRabbitHole(seed);
      const { container } = renderTree(<RabbitHoleDock />);
      const row = container.querySelector<HTMLElement>('[data-rabbit-appearance="app-162-1"]')!;
      fireEvent.click(within(row).getByRole("button", { name: "Expand hop" }));
      await waitFor(() =>
        expect(container.querySelector('[data-rabbit-appearance="toast-use"]')).not.toBeNull(),
      );
      fireEvent.click(container.querySelector('[data-rabbit-appearance="toast-use"]')!);
      pressComment();
      type("about line 162");
    };

    /** Comments from a trace opened with one commit in view; answers the posts. */
    const commentFromCommit = async (
      linemap: unknown,
      side: "LEFT" | "RIGHT" = "RIGHT",
      tracedPath = FILE,
      headName = FILE,
    ): Promise<Record<string, unknown>[]> => {
      const posts = stubNetwork(linemap);
      const changed = makeFile(FILE, { oldPath: tracedPath, blob: "verify-blob-111" });
      queryClient.setQueryData(
        sessionKey(fixtureRef),
        makeSession({
          base: "base-sha-111",
          head: "head-sha-222",
          headFiles: [makeFile(headName)],
          commits: [
            makeCommit({ oid: COMMIT, left: "parent-sha", files: [changed] }),
            makeCommit({
              oid: "head-sha-222",
              left: COMMIT,
              files: [makeFile(headName, { oldPath: FILE })],
            }),
          ],
        }),
      );
      queryClient.setQueryData(
        marksKey(fixtureRef, "unbound", COMMIT, "shown"),
        makeMarks({}, { base: "parent-sha", head: COMMIT }),
      );
      const at = { commit: side === "LEFT" ? "parent-sha" : COMMIT, scope: COMMIT, side };
      const root = { ...at, path: tracedPath };
      queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", { ...ROOT_PARAMS, ...root }), {
        ...ROOT_PAYLOAD,
        side,
        path: tracedPath,
      });
      queryClient.setQueryData(
        rabbitHoleKey(fixtureRef, "unbound", { ...TOAST_PARAMS_FROM_162, ...at }),
        { ...TOAST_PAYLOAD, side },
      );
      useUi.setState({ scope: COMMIT });
      await openForm({ ...BASE_SEED, ...root });
      fireEvent.click(submitButton());
      return posts;
    };

    const formBox = (): HTMLElement | null =>
      screen.queryByRole("textbox", { name: "Comment on changed PR ancestor" });
    const disabledOf = (element: HTMLElement): unknown => Reflect.get(element, "disabled");

    it("posts at the line's place in the head", async () => {
      const posts = await commentFromCommit(SHIFTED);
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toEqual({
        path: FILE,
        side: "RIGHT",
        line: 165,
        body: "about line 162",
        mode: "review",
      });
      await waitFor(() => expect(formBox()).toBeNull());
    });

    it("posts at the commit when the head no longer has the line", async () => {
      const posts = await commentFromCommit(GONE);
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({ path: FILE, side: "RIGHT", line: 162, commit: COMMIT });
    });

    it("posts a deleted line of a renamed file under the name the diff has now", async () => {
      const posts = await commentFromCommit(SHIFTED, "LEFT", "src/components/Old.tsx");
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({ path: FILE, side: "LEFT", line: 165 });
    });

    it("posts under the name a later commit gave the file", async () => {
      const posts = await commentFromCommit(SHIFTED, "RIGHT", FILE, "src/components/Later.tsx");
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({
        path: "src/components/Later.tsx",
        side: "RIGHT",
        line: 165,
      });
    });

    it("posts at the line's new place when a push lands under a trace of All changes", async () => {
      // A trace opened on a file's own view stays on the revision it was read at.
      const seed: RabbitHoleSeed = { ...BASE_SEED, surface: "blob" };
      queryClient.setQueryData(
        rabbitHoleKey(fixtureRef, "unbound", { ...ROOT_PARAMS, surface: "blob" }),
        ROOT_PAYLOAD,
      );
      queryClient.setQueryData(
        rabbitHoleKey(fixtureRef, "unbound", { ...TOAST_PARAMS_FROM_162, surface: "blob" }),
        TOAST_PAYLOAD,
      );
      const posts = stubNetwork(SHIFTED);
      await openForm(seed);
      act(() => {
        queryClient.setQueryData(
          sessionKey(fixtureRef),
          makeSession({
            base: "base-sha-111",
            head: "new-head",
            headFiles: [makeFile(FILE)],
            commits: [
              makeCommit({ oid: "head-sha-222", left: "base-sha-111", files: [makeFile(FILE)] }),
              makeCommit({ oid: "new-head", left: "head-sha-222", files: [makeFile(FILE)] }),
            ],
          }),
        );
      });
      expect(draft().value).toBe("about line 162");
      fireEvent.click(submitButton());
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({ path: FILE, side: "RIGHT", line: 165 });
    });

    it("is disabled with its text while its post is out, then closes", async () => {
      const answer = holdPost();
      const posts = await commentFromCommit(SHIFTED);
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(draft().value).toBe("about line 162");
      for (const control of [
        draft(),
        submitButton(),
        screen.getByRole("button", { name: /^Save private note on/ }),
        screen.getByRole("button", { name: "Cancel" }),
      ]) {
        expect(disabledOf(control)).toBe(true);
      }
      await answer(landed());
      await waitFor(() => expect(formBox()).toBeNull());
    });

    it.each([
      ["its line can't be mapped", "failed", "Comment failed: no line map", 0],
      ["its post fails", SHIFTED, "Comment failed: boom", 1],
    ])("keeps its text, ready to send again, when %s", async (_, linemap, reason, sent) => {
      answerPost = () => Promise.resolve(failed());
      const posts = await commentFromCommit(linemap);
      await waitFor(() => expect(useUi.getState().toast?.message).toBe(reason));
      expect(posts).toHaveLength(sent);
      // The text is here: "Show" would open the line's own, empty composer.
      expect(useUi.getState().toast?.action).toBeUndefined();
      await waitFor(() => expect(disabledOf(submitButton())).toBe(false));
      expect(draft().value).toBe("about line 162");
      expect(disabledOf(draft())).toBe(false);
    });

    it("keeps its text when the post is refused before it is sent", async () => {
      const posts = stubNetwork(SHIFTED);
      const scope = `since:${COMMIT}`;
      const at = { scope, surface: "blob" as const };
      queryClient.setQueryData(
        rabbitHoleKey(fixtureRef, "unbound", { ...ROOT_PARAMS, ...at }),
        ROOT_PAYLOAD,
      );
      queryClient.setQueryData(
        rabbitHoleKey(fixtureRef, "unbound", { ...TOAST_PARAMS_FROM_162, ...at }),
        TOAST_PAYLOAD,
      );
      await openForm({ ...BASE_SEED, ...at });
      fireEvent.click(submitButton());
      await waitFor(() =>
        expect(useUi.getState().toast?.message).toBe(actions.BASELINE_PENDING_TOAST),
      );
      expect(posts).toEqual([]);
      await waitFor(() => expect(disabledOf(submitButton())).toBe(false));
      expect(draft().value).toBe("about line 162");
    });

    it("an edited retry leaves no draft behind, and another draft on the line is untouched", async () => {
      const key = lineDraftKey(FILE, "RIGHT", 162);
      answerPost = () => Promise.resolve(failed());
      const posts = await commentFromCommit(SHIFTED);
      await waitFor(() => expect(useUi.getState().toast?.message).toBe("Comment failed: boom"));
      expect(useUi.getState().drafts[key]).toBeUndefined();
      saveDraft(key, "an earlier draft");
      await waitFor(() => expect(disabledOf(submitButton())).toBe(false));
      type("edited");
      answerPost = () => Promise.resolve(landed());
      fireEvent.click(submitButton());
      await waitFor(() => expect(formBox()).toBeNull());
      expect(posts[1]).toMatchObject({ line: 165, body: "edited" });
      expect(useUi.getState().drafts).toEqual({ [key]: "an earlier draft" });
    });

    it("a late post leaves a note form opened since alone", async () => {
      saveDraft(lineDraftKey(FILE, "RIGHT", 162), "an earlier draft");
      const answer = holdPost();
      const posts = await commentFromCommit(SHIFTED);
      await waitFor(() => expect(posts).toHaveLength(1));
      fireEvent.keyDown(screen.getByRole("tree", { name: "Value flow tree" }), { key: "m" });
      const label = screen.getByRole<HTMLInputElement>("textbox", { name: "Note label" });
      fireEvent.change(label, { target: { value: "my note" } });
      await answer(landed());
      expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Note label" }).value).toBe(
        "my note",
      );
    });

    it("a second comment on the line waits for the first, and is not taken for it", async () => {
      const answer = holdPost();
      const posts = await commentFromCommit(SHIFTED);
      await waitFor(() => expect(posts).toHaveLength(1));
      fireEvent.keyDown(draft(), { key: "Escape" });
      await waitFor(() => expect(formBox()).toBeNull());
      pressComment();
      type("a second comment");
      expect(disabledOf(draft())).toBe(false);
      expect(disabledOf(submitButton())).toBe(true);
      fireEvent.click(submitButton());

      // The first lands: this form, on the same line, is another one.
      await answer(landed());
      await waitFor(() => expect(disabledOf(submitButton())).toBe(false));
      expect(draft().value).toBe("a second comment");
      fireEvent.click(submitButton());
      await waitFor(() => expect(posts).toHaveLength(2));
      expect(posts[1]).toMatchObject({ line: 165, body: "a second comment" });
      await answer(landed());
      await waitFor(() => expect(formBox()).toBeNull());
    });
  });
});
