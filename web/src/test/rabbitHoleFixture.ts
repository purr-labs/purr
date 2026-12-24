import type {
  BootPayload,
  DiffResponse,
  HighlightPayload,
  MarksPayload,
  RabbitHolePayload,
} from "@purr/api-types";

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
import { rabbitHoleKey, type RabbitHoleQueryParams } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import type { RabbitHoleSeed } from "../store.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeMarks,
  makeSession,
} from "./fixtures.tsx";

/** A trace of `synced`: a changed root, an untouched callee (`message`) and a producer. */
export const BASE_SEED: RabbitHoleSeed = {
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

export const ROOT_PARAMS: RabbitHoleQueryParams = {
  commit: "head-sha-222",
  scope: "head",
  path: "src/components/OfflineIndicator.tsx",
  line: 159,
  column: 25,
  side: "RIGHT",
  surface: "diff",
};

export const TOAST_PARAMS_FROM_159: RabbitHoleQueryParams = {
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

export const TOAST_PARAMS_FROM_162: RabbitHoleQueryParams = {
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

export const UP_PARAMS_FROM_155: RabbitHoleQueryParams = {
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

export const ROOT_SCOPE_KEY = "verify-blob-111:synced:null";
export const TOAST_SCOPE_KEY = "store-blob-222:message:null";
export const UP_SCOPE_KEY = "sync-blob-333:synced:null";

export const ROOT_PAYLOAD: RabbitHolePayload = {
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

export const TOAST_PAYLOAD: RabbitHolePayload = {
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

export const UP_PAYLOAD: RabbitHolePayload = {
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

export const OFFLINE_INDICATOR_DIFF: DiffResponse = {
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

export const makeStoreLines = (): string[] => {
  const lines = Array.from({ length: 3140 }, (_, i) => `// line ${i + 1}`);
  lines[3119] = "export function toast(message: string) {";
  lines[3127] = 'showBanner("message", message);';
  return lines;
};

export const makeOfflineLines = (): string[] => {
  const lines = Array.from({ length: 175 }, (_, i) => `// line ${i + 1}`);
  lines[149] = "const initial = synced;";
  lines[154] = "const synced = lastSync.synced;";
  lines[158] = "if (!synced) return null;";
  lines[159] = 'toast("synced", synced);';
  lines[160] = 'const msg = format("synced", synced);';
  lines[161] = "toast(synced);";
  return lines;
};

export const seedQueryData = (marks?: MarksPayload): void => {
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
