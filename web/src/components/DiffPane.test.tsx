import { configure as configureTestingLibrary } from "@testing-library/react";
import { runReviewMutation } from "../queries/reviewMutations.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  type RenderResult,
} from "@testing-library/react";
import { createElement, type ReactElement, type ReactNode } from "react";
import type {
  HighlightPayload,
  NotesPayload,
  RangeViewPayload,
  ReviewPayload,
  SessionPayload,
  WhitespaceMode,
} from "@purr/api-types";

import { commentKey, fileCommentKey, isInflight, replyKey } from "../lib/inflight.ts";
import { COLLAPSE_LINES } from "../lib/largeDiff.ts";
import {
  highlightKey,
  marksKey,
  marksPrefix,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
  checkAnnotationsKey,
  dependencyChangesKey,
  diffKey,
  movesQuery,
  sessionQuery,
  useMentionUrlResolver,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import * as appActions from "../actions.ts";
import { selectFile, switchScope } from "../actions.ts";
import type { SessionWithRanges } from "../lib/scope.ts";
import { COALESCE_WINDOW_MS, handleScopeBaselineChanged } from "../lib/events.ts";
import {
  clientOnOrigin,
  emptyAnnotations,
  emptyDependencyChanges,
  emptyChurn,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeCommit,
  makeConversationComment,
  makeFileThread,
  makeNote,
  makeNotes,
  makeRangeView,
  makeReview,
  makeFile,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
  seedSession,
  diffAt,
  expectNoMutations,
  getSeededReview,
  setSeededReview,
  testRef,
} from "../test/fixtures.tsx";
import {
  closePanelById,
  openFileComposer,
  openNoteForm,
  saveDraft,
  setHideWhitespace,
  setWrap,
  useUi,
} from "../store.ts";
import { fileDraftKey, lineDraftKey, replyDraftKey } from "../lib/drafts.ts";
const testMarksKey = (scope: string, ws?: WhitespaceMode) => {
  const mode = ws ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  return marksKey(fixtureRef, "unbound", scope, mode);
};
import {
  cleanupGutterDrag,
  CommentBody,
  DiffPane,
  GUTTER_WIDTH,
  openComposer,
  ScopeContextBanner,
  splitColumnLayout,
  splitTableColumns,
} from "./DiffPane.tsx";

const acting = vi.hoisted(() => ({ login: null as string | null }));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: () => acting.login,
}));

/** A recorded `fetch` call aimed at the review-comments route (edits, deletes,
 * posts) — as opposed to the tab layout's debounced persistence, which also
 * goes through `fetch` and can interleave with the call under test. */
const isReviewCommentCall = (call: unknown[]): boolean =>
  String(call[0]).includes("/review/comments");

interface DeferredUpload {
  promise: Promise<string>;
  resolve: (url: string) => void;
}

/** An upload the test resolves by hand, to act during the in-flight window. */
const deferredUpload = (): DeferredUpload => {
  let resolve: (url: string) => void = noopResolve;
  const promise = new Promise<string>((r) => {
    resolve = r;
  });
  return { promise, resolve: (url) => resolve(url) };
};

function noopResolve(): void {
  // replaced synchronously by the Promise executor above
}

const frame = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });

type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

const renderDiffPane = (
  diffData: unknown,
  review: ReviewPayload = emptyReview,
  notes: NotesPayload = emptyNotes,
  session: SessionPayload = makeSession(),
  /** The ACTIVE panel's path (must match `resetUi({ path })`) — defaults to
   * every existing caller's fixture path. */
  path = "src/widget.ts",
  /** Each side's highlighting, for the blobs `diffData`'s file names. */
  highlightData?: { base?: HighlightPayload; head?: HighlightPayload },
): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  seedSession(client, fixtureRef, session);
  setSeededReview(fixtureRef, review);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(notesKey(fixtureRef, "unbound"), notes);
  client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
    base: session.base,
    head: session.head,
    moves: [],
    limited: false,
    skippedFiles: 0,
    skippedPaths: [],
  });
  client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
    moves: [],
    pending: false,
    incomplete: false,
  });
  client.setQueryData(testMarksKey("head"), emptyMarks);
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
  client.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
  client.setQueryData(
    dependencyChangesKey(fixtureRef, "unbound", "head", session.base, session.head),
    emptyDependencyChanges,
  );
  // Each payload names the blob it answers for, which the fixture's diff names too.
  if (highlightData?.base) {
    client.setQueryData(
      highlightKey(fixtureRef, highlightData.base.blob, session.base, path),
      highlightData.base,
    );
  }
  if (highlightData?.head) {
    client.setQueryData(
      highlightKey(fixtureRef, highlightData.head.blob, session.head, path),
      highlightData.head,
    );
  }
  client.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, true), diffData);
  client.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), diffData);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<DiffPane />, { wrapper });
};

// Transient failures settle after the production quick-retry window.
configureTestingLibrary({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

/** A component that only resolves a mention, as every rendered comment does. */
const MentionProbe = (): ReactNode => {
  useMentionUrlResolver()("octocat");
  return null;
};
/** Session and review query observers with `count` mention resolvers rendered. */
const observersWith = (count: number): number => {
  resetUi();
  const client = clientOnOrigin("https://github.com");
  const { unmount } = renderWithData(
    <>
      {Array.from({ length: count }, (_unused, i) => (
        <MentionProbe key={i} />
      ))}
    </>,
    { client },
  );
  const total = client
    .getQueryCache()
    .getAll()
    .filter((query) => /"(session|review)"/.test(JSON.stringify(query.queryKey)))
    .reduce((sum, query) => sum + query.getObserversCount(), 0);
  unmount();
  return total;
};

describe("DiffPane whitespace-only empty state", () => {
  beforeEach(() =>
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true }),
  );

  it("shows a distinct message when hiding whitespace emptied the diff", () => {
    renderDiffPane({
      files: [],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: true,
    });
    expect(screen.getByText("Only whitespace changes (hidden)")).toBeTruthy();
  });

  it("falls back to the generic empty message for a genuinely diff-less file", () => {
    renderDiffPane({
      files: [],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    });
    expect(screen.getByText("No textual diff for this file")).toBeTruthy();
  });
});

describe("DiffPane error state", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("shows error notice with Retry when diff route answers 500, and renders diff on Retry", async () => {
    let failDiff = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/diff?")) {
        if (failDiff) {
          return new Response(JSON.stringify({ error: "git diff failed" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            files: [
              {
                path: "src/widget.ts",
                displayPath: "src/widget.ts",
                oldPath: null,
                oldBlob: "b1",
                newBlob: "b2",
                status: "modified",
                binary: false,
                hunks: [
                  {
                    oldStart: 1,
                    oldLines: 1,
                    newStart: 1,
                    newLines: 1,
                    header: "test hunk",
                    lines: [{ type: "add", text: "const x = 1;", newNumber: 1, oldNumber: null }],
                  },
                ],
                additions: 1,
                deletions: 0,
              },
            ],
            revs: { left: "base-sha", right: "head-sha" },
            whitespaceOnly: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const session = makeSession();
    seedSession(client, fixtureRef, session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), emptyMarks);
    client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    client.setQueryData(checkAnnotationsKey(fixtureRef, "head"), emptyAnnotations);
    client.setQueryData(
      dependencyChangesKey(fixtureRef, "head", session.base, session.head),
      emptyDependencyChanges,
    );

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    // The pane shows the error text and a Retry button, not "No textual diff for this file"
    const notice = await screen.findByText(/Couldn't load this diff: git diff failed/i);
    expect(notice).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    expect(retryBtn).toBeTruthy();
    expect(screen.queryByText("No textual diff for this file")).toBeNull();

    // Clicking Retry refetches and, when the route then answers, the diff renders
    failDiff = false;
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    await screen.findByText("const x = 1;");
    expect(screen.queryByText(/Couldn't load this diff/i)).toBeNull();
    expect(screen.queryByText("No textual diff for this file")).toBeNull();
  });

  it("shows 'purr\\'s local copy of this PR is gone' and Refresh button when diff fails with local-copy-gone, and clicking Refresh calls refresh and recovers", async () => {
    let failWithGone = true;
    let refreshCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/refresh")) {
        refreshCalls++;
        failWithGone = false;
        return new Response(JSON.stringify(makeSession()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/diff?")) {
        if (failWithGone) {
          return new Response(
            JSON.stringify({
              error: "purr's local copy of this PR is gone",
              code: "local-copy-gone",
            }),
            {
              status: 503,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(
          JSON.stringify({
            files: [
              {
                path: "src/widget.ts",
                displayPath: "src/widget.ts",
                oldPath: null,
                oldBlob: "b1",
                newBlob: "b2",
                status: "modified",
                binary: false,
                hunks: [
                  {
                    oldStart: 1,
                    oldLines: 1,
                    newStart: 1,
                    newLines: 1,
                    header: "test hunk",
                    lines: [{ type: "add", text: "const x = 1;", newNumber: 1, oldNumber: null }],
                  },
                ],
                additions: 1,
                deletions: 0,
              },
            ],
            revs: { left: "base-sha", right: "head-sha" },
            whitespaceOnly: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const client = queryClient;
    const session = makeSession();
    seedSession(client, fixtureRef, session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), emptyMarks);
    client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
    client.setQueryData(checkAnnotationsKey(fixtureRef, "head"), emptyAnnotations);
    client.setQueryData(
      dependencyChangesKey(fixtureRef, "head", session.base, session.head),
      emptyDependencyChanges,
    );

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    const notice = await screen.findByText(/purr's local copy of this PR is gone/i);
    expect(notice).toBeTruthy();
    const refreshBtn = screen.getByRole("button", { name: "Refresh" });
    expect(refreshBtn).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByText("No textual diff for this file")).toBeNull();

    // Clicking Refresh calls refresh action and recovers
    await act(async () => {
      fireEvent.click(refreshBtn);
    });

    expect(refreshCalls).toBe(1);
    await screen.findByText("const x = 1;");
    expect(screen.queryByText(/purr's local copy of this PR is gone/i)).toBeNull();
  });
});

describe("DiffPane mode changes", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "bin/script.sh", hideWhitespace: true, booted: true });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders ModeChangedNote with 'now executable' suffix for a mode-only file", () => {
    renderDiffPane(
      {
        files: [
          {
            path: "bin/script.sh",
            displayPath: "bin/script.sh",
            oldPath: null,
            oldBlob: "blob1",
            newBlob: "blob1",
            oldMode: "100644",
            newMode: "100755",
            status: "modified",
            binary: false,
            hunks: [],
            additions: 0,
            deletions: 0,
          },
        ],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      emptyReview,
      emptyNotes,
      makeSession(),
      "bin/script.sh",
    );

    const note = screen.getByRole("note");
    expect(note).toBeTruthy();
    expect(note.hasAttribute("data-scope-context-banner")).toBe(true);
    expect(note.textContent).toBe("File mode changed from 100644 to 100755 · now executable");
  });

  it("renders ModeChangedNote with 'no longer executable' suffix for a file with changed lines", () => {
    renderDiffPane(
      {
        files: [
          {
            path: "bin/script.sh",
            displayPath: "bin/script.sh",
            oldPath: null,
            oldBlob: "blob1",
            newBlob: "blob2",
            oldMode: "100755",
            newMode: "100644",
            status: "modified",
            binary: false,
            hunks: [
              {
                header: "@@ -1,1 +1,1 @@",
                oldStart: 1,
                newStart: 1,
                lines: [
                  { type: "del", oldNumber: 1, newNumber: null, text: "#!/bin/bash" },
                  { type: "add", oldNumber: null, newNumber: 1, text: "#!/usr/bin/env bash" },
                ],
              },
            ],
            additions: 1,
            deletions: 1,
          },
        ],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      emptyReview,
      emptyNotes,
      makeSession(),
      "bin/script.sh",
    );

    const note = screen.getByRole("note");
    expect(note).toBeTruthy();
    expect(note.textContent).toBe("File mode changed from 100755 to 100644 · no longer executable");
  });

  it("does not render when modes are equal", () => {
    renderDiffPane(
      {
        files: [
          {
            path: "bin/script.sh",
            displayPath: "bin/script.sh",
            oldPath: null,
            oldBlob: "blob1",
            newBlob: "blob1",
            oldMode: "100644",
            newMode: "100644",
            status: "modified",
            binary: false,
            hunks: [],
            additions: 0,
            deletions: 0,
          },
        ],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      emptyReview,
      emptyNotes,
      makeSession(),
      "bin/script.sh",
    );

    expect(screen.queryByRole("note")).toBeNull();
  });

  it("does not render when a side mode is absent (null or undefined)", () => {
    renderDiffPane(
      {
        files: [
          {
            path: "bin/script.sh",
            displayPath: "bin/script.sh",
            oldPath: null,
            oldBlob: null,
            newBlob: "blob1",
            oldMode: null,
            newMode: "100755",
            status: "added",
            binary: false,
            hunks: [],
            additions: 0,
            deletions: 0,
          },
        ],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      },
      emptyReview,
      emptyNotes,
      makeSession(),
      "bin/script.sh",
    );

    expect(screen.queryByRole("note")).toBeNull();
  });
});

describe("DiffPane single-file loading", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows a loading line while the file's own diff fetch is in flight — not a blank pane", () => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedSession(client, fixtureRef, makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    // The diff query itself is deliberately left unseeded — its fetch hangs
    // (the stubbed `fetch` above never resolves), so `FileDiffBody` is in
    // its `diff.isPending` branch for the life of this test.
    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });
    expect(screen.getByRole("status").textContent).toBe("Loading diff…");
    // A whole pane waiting: the kraken, not the small spinner.
    expect(screen.getByRole("status").querySelector('[style*="--kraken-sprite"]')).toBeTruthy();
  });
});

/** One unified-view file: a context line (5/7) between a del (4) and an add (8). */
const DIFF_WITH_CONTEXT = {
  revs: { left: "base-sha", right: "head-sha" },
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

describe("DiffPane file-level threads", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("renders a file-level thread in its own block above the first hunk", () => {
    const review = makeReview({
      threads: [
        makeFileThread({ comments: [makeComment({ body: "this whole file needs work" })] }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const block = document.querySelector("[data-file-threads-block]");
    expect(block).toBeTruthy();
    expect(block!.textContent).toContain("this whole file needs work");
    // It renders BEFORE the diff table, not inside it — the diff table has no
    // per-line home for an anchor-less thread.
    const table = document.querySelector(".diff-table");
    expect(table).toBeTruthy();
    expect(table!.textContent).not.toContain("this whole file needs work");
    const wrap = document.querySelector(".diff-table-wrap");
    expect(block!.compareDocumentPosition(wrap!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opening the file composer renders it in the file-threads block", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    const block = document.querySelector("[data-file-threads-block]");
    expect(block?.textContent).toContain("New comment on this file");
    // The file composer wears `data-pin` — one of `isPinned`'s DOM sources.
    expect(block?.querySelector("[data-file-comment-composer][data-pin]")).toBeTruthy();
  });

  it("shows no block at all when there's neither a thread nor an open composer", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    expect(document.querySelector("[data-file-threads-block]")).toBeNull();
  });

  it("submitting the file composer via 'Start a review' posts subjectType FILE, mode review, and closes on success", async () => {
    const fetchSpy = vi.fn<FakeFetch>().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(emptyReview),
    });
    vi.stubGlobal("fetch", fetchSpy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    const textarea = screen.getByPlaceholderText("Leave a comment on the whole file…");
    fireEvent.change(textarea, { target: { value: "needs a rewrite" } });
    // No pending review in this fixture, so the review-mode button reads
    // "Start a review" (see ComposerRow's identical label flip).
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.anything(),
      ),
    );
    const postCall = fetchSpy.mock.calls.find(([url]) => url.includes("/review/comments"))!;
    const [, init] = postCall;
    if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
    const body: unknown = JSON.parse(init.body);
    expect(body).toEqual({
      path: "src/widget.ts",
      subjectType: "FILE",
      body: "needs a rewrite",
      mode: "review",
    });
    await waitFor(() => expect(useUi.getState().fileComposerPath).toBeNull());
  });

  it("submitting the file composer via 'Add single comment' posts mode single", async () => {
    const fetchSpy = vi.fn<FakeFetch>().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(emptyReview),
    });
    vi.stubGlobal("fetch", fetchSpy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    const textarea = screen.getByPlaceholderText("Leave a comment on the whole file…");
    fireEvent.change(textarea, { target: { value: "single-comment note" } });
    fireEvent.click(screen.getByRole("button", { name: "Add single comment" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.anything(),
      ),
    );
    const postCall = fetchSpy.mock.calls.find(([url]) => url.includes("/review/comments"))!;
    const [, init] = postCall;
    if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
    const body: unknown = JSON.parse(init.body);
    expect(body).toEqual({
      path: "src/widget.ts",
      subjectType: "FILE",
      body: "single-comment note",
      mode: "single",
    });
    await waitFor(() => expect(useUi.getState().fileComposerPath).toBeNull());
  });

  it("flips the review button's label to 'Add review comment' once a pending review exists", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      makeReview({ pending: { id: "PRR_1", body: "" }, threads: [] }),
    );
    act(() => openFileComposer("src/widget.ts"));
    expect(screen.getByRole("button", { name: "Add review comment" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start a review" })).toBeNull();
  });

  it("is single-flight through the registry: a double-click posts ONE file comment", async () => {
    // Was a per-composer `submittingRef` plus a per-path set inside
    // `addFileComment`; both are now the one `fileCommentKey` guard.
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment on the whole file…"), {
      target: { value: "one file comment only" },
    });
    const submit = screen.getByRole("button", { name: "Start a review" });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    release();
    await waitFor(() => expect(useUi.getState().fileComposerPath).toBeNull());
    expect(commentPosts(spy)).toBe(1);
  });

  it("a file comment that lands keeps the composer open once it holds other text, another account's", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment on the whole file…"), {
      target: { value: "A's note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    // Another account now acts and writes its own note on the same file.
    act(() => saveDraft(fileDraftKey("src/widget.ts"), "B's note"));
    const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>(
      "Leave a comment on the whole file…",
    );
    fireEvent.change(textarea, { target: { value: "B's note" } });
    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Posting…" })).toBeNull());

    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");
    expect(
      screen.getByPlaceholderText<HTMLTextAreaElement>("Leave a comment on the whole file…").value,
    ).toBe("B's note");
  });

  it("a file comment that lands after a switch leaves the same file's composer on the other PR open", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment on the whole file…"), {
      target: { value: "A's note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    // The reader switches to another PR and opens the same file's composer there.
    const other = testRef(8);
    act(() => useUi.setState({ pr: other, tabs: [fixtureRef, other] }));
    act(() => openFileComposer("src/widget.ts"));
    release();
    await waitFor(() =>
      expect(isInflight(fileCommentKey(fixtureRef, "src/widget.ts"))).toBe(false),
    );
    await frame();

    expect(useUi.getState().pr).toBe(other);
    expect(useUi.getState().fileComposerPath).toBe("src/widget.ts");
  });

  it("spans both submit modes with one key, and shows the clicked one as posting", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment on the whole file…"), {
      target: { value: "just once" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add single comment" }));
    // The other mode's button is inert too — one draft, one comment.
    expect(screen.getByRole("button", { name: "Start a review" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    const posting = await screen.findByRole("button", { name: "Posting…" });
    expect(posting.hasAttribute("disabled")).toBe(true);
    const postCall = spy.mock.calls.find(([url]) => url.includes("/review/comments"));
    const sentBody = postCall?.[1]?.body;
    expect(typeof sentBody === "string" ? JSON.parse(sentBody) : {}).toMatchObject({
      subjectType: "FILE",
      mode: "single",
    });
    release();
    await waitFor(() => expect(useUi.getState().fileComposerPath).toBeNull());
  });

  it("keys file comments per PR, so the same path in another tab stays actionable", () => {
    // `comment:<pr>:<path>:file` — the old per-path set had no PR ref, so two
    // tabs commenting on the same file would have blocked each other.
    const other = testRef(8);
    expect(fileCommentKey(fixtureRef, "src/widget.ts")).not.toBe(
      fileCommentKey(other, "src/widget.ts"),
    );
    // And it can never collide with a LINE comment's key on the same path.
    expect(fileCommentKey(fixtureRef, "src/widget.ts")).not.toBe(
      commentKey(fixtureRef, "src/widget.ts", "RIGHT", 3),
    );
  });
});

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
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 7,
      // The rows it was opened on, recorded on the target.
      revs: {
        left: "base-sha",
        right: "head-sha",
        leftCommit: null,
        leftPath: "src/widget.ts",
      },
    });
    expect(screen.getByText("New comment on line R7")).toBeTruthy();
    // The composer wears `data-pin` — one of `isPinned`'s DOM sources.
    expect(document.querySelector('[data-comment-card][data-draft="true"][data-pin]')).toBeTruthy();
    // Its row is a place-keeper block of its own (lib/placeKeeper.ts's `PlaceRow`).
    expect(document.querySelector("tr.comment-row.composer[data-place-block]")).toBeTruthy();
  });

  it("never leaves a LEFT composer on a del row unrenderable", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("LEFT", 4));
    expect(screen.getByText("New comment on line L4")).toBeTruthy();
  });
});

/** A renamed file: old.ts -> new.ts, with a del (pre-image) and add (post-image) line. */
const DIFF_RENAMED = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "old.ts",
      path: "new.ts",
      displayPath: "new.ts",
      status: "renamed",
      binary: false,
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "old content" },
            { type: "add", oldNumber: null, newNumber: 1, text: "new content" },
          ],
        },
      ],
    },
  ],
};

const DIFF_RENAMED_WITHOUT_CHANGES = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "old.ts",
      path: "new.ts",
      displayPath: "new.ts",
      status: "renamed",
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
    },
  ],
};

describe("DiffPane blame gutter affordance", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("renders the note gutter button with an N glyph and the note-this-line name", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const host = document.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const button = screen.getByRole("button", { name: "Note this line" });
    expect(button.textContent).toBe("N");
  });

  it("clicking a RIGHT-side line's Blame button opens the panel with that line's target", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const row = document.querySelector('tr[data-right-key="RIGHT:8"]')!;
    const host = row.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const button = screen.getByRole("button", { name: "Blame this line" });
    fireEvent.click(button);
    expect(useUi.getState().blamePanelOpen).toBe(true);
    expect(useUi.getState().blameTarget).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 8,
    });
  });

  it("clicking a LEFT-side (del) line's Blame button targets that side/line", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const row = document.querySelector('tr[data-left-key="LEFT:4"]')!;
    const host = row.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const button = screen.getByRole("button", { name: "Blame this line" });
    fireEvent.click(button);
    expect(useUi.getState().blameTarget).toEqual({
      path: "src/widget.ts",
      side: "LEFT",
      line: 4,
    });
  });

  // SHOULD-FIX 4's regression: a LEFT (pre-image) line only exists at the
  // scope's BASE rev — for a renamed file that's under the OLD path, which
  // doesn't exist yet at the base rev under the NEW path. The gutter button
  // used to pass the file's current (post-image) path for BOTH sides,
  // which `requireKnownPath` admits (it matches on path OR oldPath without
  // knowing which applies at which rev) but always 400s once it reaches
  // `git blame <base-rev> -- <new-path>`.
  it("on a renamed file, a LEFT blame targets the OLD path and a RIGHT blame targets the NEW path", async () => {
    resetUi({ scope: "head", path: "new.ts", hideWhitespace: true, booted: true, view: "unified" });
    renderDiffPane(DIFF_RENAMED, emptyReview, emptyNotes, makeSession(), "new.ts");
    const delRow = document.querySelector('tr[data-left-key="LEFT:1"]')!;
    const delHost = delRow.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(delHost);
    await frame();
    const delButton = screen.getByRole("button", { name: "Blame this line" });
    fireEvent.click(delButton);
    expect(useUi.getState().blameTarget).toEqual({ path: "old.ts", side: "LEFT", line: 1 });

    appActions.closeBlame();
    const addRow = document.querySelector('tr[data-right-key="RIGHT:1"]')!;
    const addHost = addRow.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(addHost);
    await frame();
    const addButton = screen.getByRole("button", { name: "Blame this line" });
    fireEvent.click(addButton);
    expect(useUi.getState().blameTarget).toEqual({ path: "new.ts", side: "RIGHT", line: 1 });
  });

  it("renders 'File renamed without changes' instead of diff table when renamed file has no changes", () => {
    resetUi({ scope: "head", path: "new.ts", hideWhitespace: true, booted: true, view: "unified" });
    renderDiffPane(DIFF_RENAMED_WITHOUT_CHANGES, emptyReview, emptyNotes, makeSession(), "new.ts");
    expect(screen.getByText("File renamed without changes")).toBeTruthy();
    expect(document.querySelector(".diff-table")).toBeNull();
  });

  it("renders Blame popover anchored to the gutter button when clicked", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const row = document.querySelector('tr[data-right-key="RIGHT:8"]')!;
    const host = row.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const button = screen.getByRole("button", { name: "Blame this line" });
    fireEvent.click(button);

    expect(useUi.getState().blamePanelOpen).toBe(true);
    const popover = screen.getByRole("dialog", { name: "Blame" });
    expect(popover).toBeTruthy();
    expect(popover.hasAttribute("data-blame-popover")).toBe(true);

    // The open trigger stays mounted as the popover's anchor (the strip
    // would otherwise unmount on mouse-leave and take the anchor with it).
    expect(button.getAttribute("data-blame-open")).toBe("true");
    // …and it wears `data-pin`: the open blame popover's host, one of
    // `isPinned`'s DOM sources (lib/pin.ts).
    expect(button.getAttribute("data-pin")).toBe("true");

    // Close button dismisses popover
    const closeBtn = popover.querySelector("header button")!;
    fireEvent.click(closeBtn);
    expect(useUi.getState().blamePanelOpen).toBe(false);
  });
});

describe("DiffPane notes", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    // `createNote` reads the session off the actions module's own query
    // client singleton (imperative reads/writes, not the render tree's), so
    // it needs seeding independently of `renderDiffPane`'s per-test client.
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("renders a chip for a note resolved to the current file and scope", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeNotes([makeNote({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    expect(screen.getByText(/needs-tests/)).toBeTruthy();
  });

  it("renders a chip by blob match even when `resolved.scope` names a different scope", () => {
    // `resolved` only records ONE canonical scope (head, when the blob is
    // there) — a note whose blob is untouched between an earlier commit and
    // head still applies to BOTH, and chip visibility is keyed off the blob
    // actually on screen, not off `resolved.scope`.
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeNotes([
        makeNote({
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
      makeNotes([
        makeNote({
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

  it("opening the note form and submitting a name posts a new note and closes the form", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const created = makeNote({ id: "new-note", name: "follow up", side: "RIGHT", line: 8 });
    const fetchSpy = vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/notes") && init?.method === "POST") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeNotes([created])),
        });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal("fetch", fetchSpy);

    act(() => openNoteForm("RIGHT", 8));
    expect(screen.getByPlaceholderText("Name (required)")).toBeTruthy();
    // The note form wears `data-pin` — one of `isPinned`'s DOM sources.
    expect(document.querySelector("[data-note-form][data-pin]")).toBeTruthy();
    // Its row is a place-keeper block of its own (lib/placeKeeper.ts's `PlaceRow`).
    expect(
      document.querySelector("[data-note-form]")?.closest("tr")?.hasAttribute("data-place-block"),
    ).toBe(true);

    fireEvent.change(screen.getByPlaceholderText("Name (required)"), {
      target: { value: "follow up" },
    });
    fireEvent.click(screen.getByText("Add note"));

    await waitFor(() => expect(useUi.getState().noteForm).toBeNull());
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/notes"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("Escape closes the note form without posting anything", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openNoteForm("RIGHT", 8));
    fireEvent.keyDown(screen.getByPlaceholderText("Name (required)"), { key: "Escape" });
    expect(useUi.getState().noteForm).toBeNull();
  });

  it("renders a LEFT-side note anchored to a context line (via its old number)", () => {
    // Mirrors the LEFT-side-thread test above: a context row has no del row
    // to live on in unified view, so LEFT notes must render on the context
    // row itself, keyed by the OLD line number (5), not the normalized
    // RIGHT:7 the row's gutter cells anchor comments to.
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeNotes([makeNote({ name: "old-side-note", side: "LEFT", line: 5 })]),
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
    expect(row?.className).toContain("note-flash");
    // The flashed row wears `data-pin` — one of `isPinned`'s DOM sources.
    expect(row?.getAttribute("data-pin")).toBe("true");
  });

  it("toasts when the flash target's line isn't rendered in the current diff, instead of silently no-oping", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    // No row anywhere carries this key — out of range for this diff/context.
    act(() => useUi.setState({ flashLine: "RIGHT:99999" }));
    // Lines that are being added to the diff get a moment to come.
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/not visible/i));
  });
});

describe("DiffPane note chip popover dismissal", () => {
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
      makeNotes([makeNote({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    expect(document.querySelector("[data-note-popover]")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector("[data-note-popover]")).toBeNull();
  });

  it("a pointerdown outside the popover closes it", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeNotes([makeNote({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    expect(document.querySelector("[data-note-popover]")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(document.querySelector("[data-note-popover]")).toBeNull();
  });

  it("a pointerdown INSIDE the popover does not close it", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeNotes([makeNote({ name: "needs-tests", side: "RIGHT", line: 8 })]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    const popover = document.querySelector("[data-note-popover]");
    expect(popover).toBeTruthy();
    if (popover) fireEvent.pointerDown(popover);
    expect(document.querySelector("[data-note-popover]")).toBeTruthy();
  });

  // `renameNote` used to be void, and this popover closed on Save
  // unconditionally — a failed PATCH silently discarded a typed name/note.
  it("a failed rename keeps the popover open with the typed name/note intact", async () => {
    const fetchSpy = stubFailingFetch();
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeNotes([
        makeNote({ id: "note-1", name: "needs-tests", note: "", side: "RIGHT", line: 8 }),
      ]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    const nameInput = screen.getByPlaceholderText<HTMLInputElement>("Name");
    const noteInput = screen.getByPlaceholderText<HTMLInputElement>("Note (optional)");
    fireEvent.change(nameInput, { target: { value: "actually done" } });
    fireEvent.change(noteInput, { target: { value: "fixed in the last commit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Rename failed/i));
    // Still open, with the typed edits intact — not discarded.
    expect(document.querySelector("[data-note-popover]")).toBeTruthy();
    expect(nameInput.value).toBe("actually done");
    expect(noteInput.value).toBe("fixed in the last commit");
  });
});

/** A fetch stub answering any review mutation with an empty review payload. */
const stubReviewFetch = (): ReturnType<typeof vi.fn> => {
  const fetchSpy = vi.fn((_url: string, init?: RequestInit) =>
    Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve(
          (init?.method ?? "GET") === "GET"
            ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
                getSeededReview(fixtureRef) ??
                emptyReview)
            : emptyReview,
        ),
    }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

/** A fetch stub answering EVERY request with a 500 — for proving a failed
 * mutation keeps the user's edit in place rather than discarding it. */
const stubFailingFetch = (): ReturnType<typeof vi.fn> => {
  const fetchSpy = vi.fn(() =>
    Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "kaboom" }) }),
  );
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

describe("DiffPane comment editing", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    // The edit actions read the active PR's review off the actions module's
    // own query-client singleton, same as `createNote` above.
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // Spies (e.g. on uploadAttachment) must not leak into later tests in
    // this file — a left-installed mock changes behaviour for everything after.
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("offers Edit and Delete on a PUBLISHED review comment the viewer may update", async () => {
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ pending: false, viewerCanUpdate: true, viewerCanDelete: true })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeTruthy();
  });

  it("offers neither on a comment the viewer may not touch", async () => {
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [
            makeComment({ pending: false, viewerCanUpdate: false, viewerCanDelete: false }),
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    await screen.findByRole("menuitem", { name: "Copy markdown" });
    expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
  });

  it("saving an edited review comment PATCHes review/comments with the new body", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ id: "PRRC_pub", pending: false, viewerCanUpdate: true })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    fireEvent.click(screen.getByText("Edit"));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea");
    expect(textarea?.value).toBe("a comment");
    // The open edit draft wears `data-pin` on its card — one of `isPinned`'s
    // DOM sources.
    expect(textarea?.closest("[data-comment-card]")?.getAttribute("data-pin")).toBe("true");
    fireEvent.change(textarea!, { target: { value: "sharper wording" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ id: "PRRC_pub", body: "sharper wording" }),
        }),
      ),
    );
  });

  // `updateComment` used to be void, and this editor closed unconditionally
  // on Save — a failed PATCH silently discarded the revised body. The SAME
  // pending comment also renders in the ReviewBar drawer's
  // `PendingCommentRow` (see "ReviewBar" > "a failed Save keeps..."); both
  // must behave identically since they share `editCommentKey`.
  it("a failed PATCH keeps the editor open with the revised body intact", async () => {
    const fetchSpy = stubFailingFetch();
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ id: "PRRC_pub", pending: false, viewerCanUpdate: true })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    fireEvent.click(screen.getByText("Edit"));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea")!;
    fireEvent.change(textarea, { target: { value: "a paragraph of careful feedback" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Edit failed/i));
    // Still editing — the Save/Cancel buttons are still there — and the
    // typed revision is still in the (still-mounted) textarea.
    expect(screen.getByText("Save")).toBeTruthy();
    expect(textarea.value).toBe("a paragraph of careful feedback");
  });

  /**
   * Submitting mid-upload posts the literal `![Uploading …]()` placeholder and
   * then drops the real URL into an unmounting textarea — and the orphaned
   * asset can never be deleted (no delete API). Every composer must refuse to
   * submit while an attachment is in flight; the shared `CommentEditor`'s own
   * Save is the one the action-level in-flight registry does not reach.
   */
  it("edit Save is disabled while an attachment is uploading, and posts no placeholder", async () => {
    const fetchSpy = stubReviewFetch();
    const pending = deferredUpload();
    const upload = vi.spyOn(appActions, "uploadAttachment").mockReturnValue(pending.promise);
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ id: "PRRC_pub", pending: false, viewerCanUpdate: true })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    fireEvent.click(screen.getByText("Edit"));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea")!;

    const file = new File([new Uint8Array([137, 80])], "s.png", { type: "image/png" });
    fireEvent.paste(textarea, { clipboardData: { files: [file], types: ["Files"] } });
    // The placeholder lands synchronously; the upload itself is queued (uploads
    // are serialized), so it starts a microtask later.
    expect(textarea.value).toContain("Uploading s.png…");
    await waitFor(() => expect(upload).toHaveBeenCalled());

    // Disabled, relabelled, and a click while disabled sends nothing.
    const save = screen.getByRole("button", { name: "Uploading…" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(save);
    // Asserts only against review-comment writes; idle /diff/bulk prefetch calls can land concurrently.
    expect(fetchSpy.mock.calls.some(isReviewCommentCall)).toBe(false);

    pending.resolve("https://x.test/a.png");
    await waitFor(() => {
      expect(textarea.value).toContain("![s.png](https://x.test/a.png)");
    });
    // Save is usable again, and what it sends carries the URL, not the placeholder.
    const ready = screen.getByRole("button", { name: "Save" });
    expect(ready.hasAttribute("disabled")).toBe(false);
    fireEvent.click(ready);
    // The edit's PATCH specifically — the tab layout's debounced persistence
    // also goes through `fetch` and can land first, so `calls[0]` is not it.
    await waitFor(() => expect(fetchSpy.mock.calls.some(isReviewCommentCall)).toBe(true));
    const sent = String(fetchSpy.mock.calls.find(isReviewCommentCall)?.[1]?.body);
    expect(sent).toContain("https://x.test/a.png");
    expect(sent).not.toContain("Uploading");
  });

  it("cancelling an edit restores the comment without any request", () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ pending: false, viewerCanUpdate: true })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("Edit"));
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.getByText("a comment")).toBeTruthy();
    expectNoMutations(fetchSpy);
  });

  // SHOULD-FIX 3: `CommentEditor` (shared by the diff view AND the review
  // bar's pending-comment rows) had no `onKeyDown` at all — ⌘↵ fell through
  // to the global keymap (`App.tsx`'s `useKeyboard`, which runs BEFORE its
  // own `if (typing) return`) and popped the review drawer open instead of
  // saving; Escape didn't cancel either.
  it("⌘↵ saves the edit and does not also open the review bar", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ id: "PRRC_pub", pending: false, viewerCanUpdate: true })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("Edit"));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea")!;
    fireEvent.change(textarea, { target: { value: "sharper wording" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  it("Escape cancels the edit and does not also open the review bar", () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ pending: false, viewerCanUpdate: true })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("Edit"));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea")!;
    fireEvent.change(textarea, { target: { value: "abandoned edit" } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.getByText("a comment")).toBeTruthy(); // back to the read view, unsaved
    expectNoMutations(fetchSpy);
    expect(useUi.getState().drawerOpen).toBe(false);
  });
});

/** Stubs `navigator.clipboard.writeText` so copy-link tests can assert on it. */
const stubClipboard = (): { writeText: ReturnType<typeof vi.fn> } => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return { writeText };
};

describe("DiffPane comment affordances", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    // Undo `stubClipboard`'s `defineProperty` so a stub from one test never
    // leaks into the next — the clipboard-guard test below depends on
    // `navigator.clipboard` being genuinely absent, regardless of run order.
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("copies a review comment's GitHub URL and toasts on success", async () => {
    const { writeText } = stubClipboard();
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ url: "https://github.com/octo/purr/pull/7#discussion_r1" })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy link" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://github.com/octo/purr/pull/7#discussion_r1"),
    );
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Link copied"));
  });

  it("offers Copy link and permalink for a synced pending review comment, and withholds them when url is null", async () => {
    const { writeText } = stubClipboard();
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [
            makeComment({
              pending: true,
              url: "https://github.com/octo/purr/pull/7#discussion_r1",
            }),
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText(/ago$/).closest("a")?.getAttribute("href")).toBe(
      "https://github.com/octo/purr/pull/7#discussion_r1",
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy link" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://github.com/octo/purr/pull/7#discussion_r1"),
    );
  });

  it("guards against an unavailable clipboard (insecure context) instead of throwing", async () => {
    // jsdom has no `navigator.clipboard` or `document.execCommand` by default.
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [makeComment({ url: "https://github.com/octo/purr/pull/7#discussion_r1" })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    const copyLink = await screen.findByRole("menuitem", { name: "Copy link" });
    expect(() => fireEvent.click(copyLink)).not.toThrow();
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Could not copy link"));
  });

  it("Quote reply opens the thread's reply box with the quoted markdown, and Done replies + resolves", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      threads: [
        makeThread({
          id: "PRRT_q",
          line: 8,
          originalLine: 8,
          isResolved: false,
          viewerCanResolve: true,
          comments: [makeComment({ id: "PRRC_q", body: "rename `foo` to `bar`" })],
        }),
      ],
    });
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    renderDiffPane(DIFF_WITH_CONTEXT, review);

    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote reply" }));
    const replyInput = screen.getByPlaceholderText<HTMLTextAreaElement>("Reply…");
    expect(replyInput.value).toBe("> rename `foo` to `bar`\n\n");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/replies"),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ threadId: "PRRT_q", body: "Done" }),
        }),
      ),
    );
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/resolve"),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ threadId: "PRRT_q" }),
        }),
      ),
    );
  });

  it("renders the comment timestamp as a permalink with the exact time as its tooltip", () => {
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [
            makeComment({
              createdAt: "2026-08-30T00:00:00Z",
              url: "https://github.com/octo/purr/pull/7#discussion_r1",
            }),
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const link = screen.getByText(/ago$/).closest("a");
    expect(link?.getAttribute("href")).toBe("https://github.com/octo/purr/pull/7#discussion_r1");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("title")).toBeNull();
    fireEvent.focus(link!);
    expect(screen.getByRole("tooltip").textContent).toMatch(/GMT/);
  });

  it("renders an outdated thread's chip as 'Outdated' with an explanatory tooltip", () => {
    const review = makeReview({
      threads: [makeThread({ line: null, originalLine: 8, isOutdated: true })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const chip = screen.getByText("Outdated");
    expect(chip.hasAttribute("data-outdated-chip")).toBe(true);
    expect(chip.getAttribute("title")).toBeNull();
    // The chip span isn't a native focus target (decorative info, not an
    // interactive affordance — see Tooltip.tsx's opt-in `tabIndex`), so its
    // tooltip is hover-only: mouseenter, then the ~400ms intent delay,
    // rather than an instant `fireEvent.focus`.
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(chip);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toBe(
        "This comment refers to an earlier version of this line.",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("DiffPane comment image load errors", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("renders image error box with alt text strictly as text", () => {
    const review = makeReview({
      threads: [
        makeThread({
          line: 8,
          originalLine: 8,
          comments: [
            makeComment({
              body: '![<img src=x onerror="x">](https://nonexistent.invalid/a.png)',
            }),
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);

    const img = document.querySelector<HTMLImageElement>("img.comment-image");
    expect(img).not.toBeNull();
    fireEvent.error(img!);

    const errorBox = document.querySelector<HTMLDivElement>(".comment-image-error-box");
    expect(errorBox).not.toBeNull();
    expect(img!.nextElementSibling).toBe(errorBox);
    expect(errorBox!.querySelector("img")).toBeNull();
    expect(errorBox!.querySelectorAll("*")).toHaveLength(1);
    expect(errorBox!.textContent).toContain("<img src=x onerror=");
  });
});

/** The POST review/comments request body shape, for asserting what the composer sent. */
interface ReviewCommentRequest {
  mode: string;
  body: string;
}

const isReviewCommentRequest = (value: unknown): value is ReviewCommentRequest =>
  typeof value === "object" &&
  value !== null &&
  "mode" in value &&
  typeof value.mode === "string" &&
  "body" in value &&
  typeof value.body === "string";

/** Parses a fetch call's POST review/comments JSON body — sent via `JSON.stringify`. */
const jsonCommentBody = (init: RequestInit | undefined): ReviewCommentRequest => {
  if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
  const parsed: unknown = JSON.parse(init.body);
  if (!isReviewCommentRequest(parsed)) throw new Error("expected a review-comment request body");
  return parsed;
};

describe("DiffPane single-comment composer", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  afterEach(() => vi.unstubAllGlobals());

  it("offers 'Add single comment' and 'Start a review' when there is no pending review", () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ pending: null }));
    act(() => openComposer("RIGHT", 7));
    expect(screen.getByRole("button", { name: "Add single comment" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start a review" })).toBeTruthy();
  });

  it("flips the review button's label to 'Add review comment' once a pending review exists", () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ pending: { id: "PRR_1", body: "" } }));
    act(() => openComposer("RIGHT", 7));
    expect(screen.getByRole("button", { name: "Add review comment" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start a review" })).toBeNull();
    // Single comment is withheld — GitHub refuses one (422 "can only have
    // one pending review") while a review is pending, as github.com hides it.
    expect(screen.getByRole("button", { name: "Add single comment" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("clicking 'Add single comment' posts mode: single when no review is pending", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ pending: null }));
    act(() => openComposer("RIGHT", 7));
    const fetchSpy = vi
      .fn()
      .mockResolvedValue({ ok: true, json: () => Promise.resolve(emptyReview) });
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "single note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add single comment" }));
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    const sent = jsonCommentBody(fetchSpy.mock.calls[0]?.[1]);
    expect(sent.mode).toBe("single");
    expect(sent.body).toBe("single note");
  });

  it("⌘↵ still defaults to a review comment, unchanged by the new single-comment button", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("RIGHT", 7));
    const fetchSpy = vi
      .fn()
      .mockResolvedValue({ ok: true, json: () => Promise.resolve(emptyReview) });
    vi.stubGlobal("fetch", fetchSpy);
    const textarea = screen.getByPlaceholderText("Leave a comment…");
    fireEvent.change(textarea, { target: { value: "review note" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    expect(jsonCommentBody(fetchSpy.mock.calls[0]?.[1]).mode).toBe("review");
  });

  it("ignores a repeat click while the first submit is still in flight", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("RIGHT", 7));
    let resolveFetch!: (value: unknown) => void;
    const fetchSpy = vi.fn((url: string) =>
      url.includes("/review/comments")
        ? new Promise((resolve) => {
            resolveFetch = resolve;
          })
        : Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "slow note" },
    });
    const button = screen.getByRole("button", { name: "Start a review" });
    fireEvent.click(button);
    fireEvent.click(button); // an impatient double-click
    await waitFor(() => expect(fetchSpy.mock.calls.filter(isReviewCommentCall)).toHaveLength(1));
    resolveFetch({ ok: true, json: () => Promise.resolve(emptyReview) });
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    expect(fetchSpy.mock.calls.filter(isReviewCommentCall)).toHaveLength(1);
  });
});

// SHOULD-FIX 3: `ReplyBox` had no `onKeyDown` at all — same bug as
// `CommentEditor`'s (see that describe block): ⌘↵ fell through to the
// global keymap and popped the review drawer open instead of replying, and
// Escape didn't close the reply box.
describe("DiffPane thread reply composer", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  afterEach(() => vi.unstubAllGlobals());

  it("⌘↵ sends the reply and does not also open the review bar", async () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      makeReview({ threads: [makeThread({ line: 8, originalLine: 8 })] }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const textarea = screen.getByPlaceholderText("Reply…");
    // The reply box wears `data-pin` — one of `isPinned`'s DOM sources.
    expect(document.querySelector("[data-reply-box][data-pin]")).toBeTruthy();
    fireEvent.change(textarea, { target: { value: "sounds good" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/replies"),
        expect.anything(),
      ),
    );
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  it("a reply that lands keeps the reply box open once it holds other text, another account's", async () => {
    const { spy, release } = heldPost("/review/replies");
    vi.stubGlobal("fetch", spy);
    const thread = makeThread({ line: 8, originalLine: 8 });
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [thread] }));
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const textarea = screen.getByPlaceholderText<HTMLTextAreaElement>("Reply…");
    fireEvent.change(textarea, { target: { value: "A's reply" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(isInflight(replyKey(thread.id))).toBe(true));
    // Another account now acts and writes its own reply to the same thread.
    act(() => saveDraft(replyDraftKey(thread.id), "B's reply"));
    fireEvent.change(textarea, { target: { value: "B's reply" } });
    release();
    await waitFor(() => expect(isInflight(replyKey(thread.id))).toBe(false));
    await frame();

    expect(useUi.getState().replyTo).toBe(thread.id);
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Reply…").value).toBe("B's reply");
  });

  it("Escape closes the reply box and does not also open the review bar", () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      makeReview({ threads: [makeThread({ line: 8, originalLine: 8 })] }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const textarea = screen.getByPlaceholderText("Reply…");
    fireEvent.change(textarea, { target: { value: "never mind" } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Reply…")).toBeNull();
    expectNoMutations(fetchSpy);
    expect(useUi.getState().drawerOpen).toBe(false);
  });
});

/** One published thread comment the viewer may delete. */
const deletableReview = (): ReviewPayload =>
  makeReview({
    threads: [
      makeThread({
        line: 8,
        originalLine: 8,
        comments: [makeComment({ id: "PRRC_del", pending: false, viewerCanDelete: true })],
      }),
    ],
  });

describe("DiffPane delete confirmation", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("selecting Delete in the menu only arms the confirmation — nothing is deleted yet", async () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
    expectNoMutations(fetchSpy);
  });

  it("confirming the armed button deletes", async () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/comments"),
        expect.objectContaining({
          method: "DELETE",
          body: JSON.stringify({ id: "PRRC_del" }),
        }),
      ),
    );
  });

  it("Escape disarms the confirmation without deleting", async () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Comment actions" })).toBeTruthy();
    expectNoMutations(fetchSpy);
  });

  it("Cancel disarms the confirmation without deleting", async () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expectNoMutations(fetchSpy);
  });
});

describe("DiffPane truncated thread notice", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
  });

  it("renders the notice on a thread whose comment drain came up short", () => {
    const review = makeReview({
      threads: [makeThread({ line: 8, originalLine: 8, commentsTruncated: true })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText(/Some comments could not be loaded/)).toBeTruthy();
  });

  it("renders no notice on a fully drained thread", () => {
    const review = makeReview({
      threads: [makeThread({ line: 8, originalLine: 8 })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.queryByText(/Some comments could not be loaded/)).toBeNull();
  });
});

/* ------------------------------------------------- split view highlighting */

/**
 * Representative lines a reviewer actually hits: the user-reported import
 * change, JSX, a template literal, and comments. Del/add pairs share a split
 * row; the trailing context lines render on both sides.
 */
const HIGHLIGHT_LINES = [
  { type: "del", oldNumber: 1, newNumber: null, text: 'import SampleText from "../SampleText";' },
  {
    type: "add",
    oldNumber: null,
    newNumber: 1,
    text: 'import { SampleText } from "../SampleText";',
  },
  { type: "del", oldNumber: 2, newNumber: null, text: "return <SampleText kind={kind} />;" },
  { type: "add", oldNumber: null, newNumber: 2, text: 'return <SampleText kind="plain" />;' },
  { type: "context", oldNumber: 3, newNumber: 3, text: "const label = `count: ${total + 1}`;" },
  { type: "context", oldNumber: 4, newNumber: 4, text: "// trailing comment /* nested */" },
  { type: "context", oldNumber: 5, newNumber: 5, text: "type Props = { kind?: string };" },
];

/** HIGHLIGHT_DIFF's blobs, highlighted as plain text: nothing is fetched for them. */
const PLAIN_HIGHLIGHT = {
  base: { blob: "b", language: null, lines: null },
  head: { blob: "h", language: null, lines: null },
};

const HIGHLIGHT_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      oldBlob: "b",
      newBlob: "h",
      displayPath: "src/widget.ts",
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 2,
      hunks: [{ header: "", oldStart: 1, newStart: 1, lines: HIGHLIGHT_LINES }],
    },
  ],
};

/** Every code line's highlighted HTML, keyed by its visible text. */
const highlightedByText = (): Map<string, string> => {
  const map = new Map<string, string>();
  for (const cell of document.querySelectorAll("td.code")) {
    // The highlighted span is inside `.code-body` now (a direct CHILD of the
    // cell, not the cell itself, isolates nowrap's horizontal scroll from
    // `.line-actions` — see styles.css) — search descendants, not children.
    const span = [...cell.querySelectorAll("span")].find(
      (child) =>
        !child.classList.contains("marker") &&
        !child.classList.contains("line-actions") &&
        !child.hasAttribute("data-chip-cluster") &&
        child.closest(".line-actions") === null,
    );
    if (span) map.set(span.textContent ?? "", span.innerHTML);
  }
  return map;
};

/** One paired del/add line differing only by a trailing comma. */
const COMMA_LINES = [
  { type: "del", oldNumber: 1, newNumber: null, text: "foo(a b)" },
  { type: "add", oldNumber: null, newNumber: 1, text: "foo(a, b)" },
];

const COMMA_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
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
      hunks: [{ header: "", oldStart: 1, newStart: 1, lines: COMMA_LINES }],
    },
  ],
};

describe("DiffPane intraline marks", () => {
  it("wraps exactly the added comma in the add row's highlighted HTML (unified)", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    renderDiffPane(COMMA_DIFF);
    const addRow = rowContaining("foo(a, b)");
    const marks = [...addRow.querySelectorAll("mark.intraline")];
    expect(marks.map((mark) => mark.textContent)).toEqual([","]);
    // The del row has nothing removed — the comma is purely an addition.
    const delRow = rowContaining("foo(a b)");
    expect(delRow.querySelectorAll("mark.intraline")).toHaveLength(0);
  });

  it("wraps exactly the added comma in the add cell's highlighted HTML (split)", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
    });
    renderDiffPane(COMMA_DIFF);
    const row = rowContaining("foo(a, b)");
    const [, leftCode, , rightCode] = cellsOf(row);
    expect(leftCode?.querySelectorAll("mark.intraline")).toHaveLength(0);
    const marks = [...(rightCode?.querySelectorAll("mark.intraline") ?? [])];
    expect(marks.map((mark) => mark.textContent)).toEqual([","]);
  });
});

/** An inserted line above two edited ones: position pairs the wrong lines. */
const INSERT_ABOVE_LINES = [
  {
    type: "del",
    oldNumber: 228,
    newNumber: null,
    text: "  const isAvatarView = !!cardContent.avatarData;",
  },
  {
    type: "del",
    oldNumber: 229,
    newNumber: null,
    text: "  const isImageView = !!cardContent.imageData;",
  },
  {
    type: "add",
    oldNumber: null,
    newNumber: 230,
    text: "  const { avatarData, imageData } = cardContent;",
  },
  { type: "add", oldNumber: null, newNumber: 231, text: "  const isAvatarView = !!avatarData;" },
  { type: "add", oldNumber: null, newNumber: 232, text: "  const isImageView = !!imageData;" },
];

/** A Python line dedented out of a block: only its indentation changed. */
const DEDENT_LINES = [
  { type: "del", oldNumber: 10, newNumber: null, text: "    bar()" },
  { type: "add", oldNumber: null, newNumber: 10, text: "bar()" },
];

/** COMMA_DIFF's file with other lines. */
const blockDiff = (lines: typeof INSERT_ABOVE_LINES) => ({
  revs: COMMA_DIFF.revs,
  whitespaceOnly: false,
  files: [
    {
      ...COMMA_DIFF.files[0]!,
      additions: lines.filter((line) => line.type === "add").length,
      deletions: lines.filter((line) => line.type === "del").length,
      hunks: [{ header: "", oldStart: lines[0]!.oldNumber ?? 1, newStart: 1, lines }],
    },
  ],
});

/** The text of every intraline mark inside `element`, joined. */
const markedText = (element: Element | undefined): string =>
  [...(element?.querySelectorAll("mark.intraline") ?? [])].map((mark) => mark.textContent).join("");

const ui = (view: "split" | "unified") =>
  resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true, view });

describe("DiffPane whole-block intraline", () => {
  it("sits each edited line beside its new version in split view", () => {
    ui("split");
    renderDiffPane(blockDiff(INSERT_ABOVE_LINES));
    const [, insertedLeft, , insertedRight] = cellsOf(
      rowContaining("const { avatarData, imageData }"),
    );
    expect(insertedLeft?.textContent ?? "").not.toContain("isAvatarView");
    expect(markedText(insertedRight)).toBe("");
    const [, leftCode, , rightCode] = cellsOf(rowContaining("const isAvatarView = !!avatarData;"));
    expect(leftCode?.textContent).toContain("const isAvatarView = !!cardContent.avatarData;");
    expect(markedText(leftCode)).toBe("cardContent.");
    expect(markedText(rightCode)).toBe("");
  });

  it("marks the same text in unified view", () => {
    ui("unified");
    renderDiffPane(blockDiff(INSERT_ABOVE_LINES));
    expect(markedText(rowContaining("!!cardContent.avatarData;"))).toBe("cardContent.");
    expect(markedText(rowContaining("!!cardContent.imageData;"))).toBe("cardContent.");
    expect(markedText(rowContaining("const { avatarData, imageData }"))).toBe("");
  });

  it("marks a dedent's removed indentation, in both views", () => {
    ui("unified");
    const { unmount } = renderDiffPane(blockDiff(DEDENT_LINES));
    expect(markedText(rowContaining("    bar()"))).toBe("    ");
    unmount();
    ui("split");
    renderDiffPane(blockDiff(DEDENT_LINES));
    const [, leftCode, , rightCode] = cellsOf(rowContaining("bar()"));
    expect(markedText(leftCode)).toBe("    ");
    expect(markedText(rightCode)).toBe("");
  });

  it("notes kept indentation on a file where the server kept it", () => {
    ui("unified");
    const diff = blockDiff(DEDENT_LINES);
    renderDiffPane({ ...diff, files: [{ ...diff.files[0]!, whitespace: "indentation" }] });
    const note = document.querySelector('[role="note"]');
    expect(note?.textContent).toContain("Indentation is significant in this file");
    expect(markedText(rowContaining("    bar()"))).toBe("    ");
  });

  it("notes a file whose replay conflicted with the base, and only that file", () => {
    ui("unified");
    const diff = blockDiff(DEDENT_LINES);
    renderDiffPane({ ...diff, files: [{ ...diff.files[0]!, replayConflict: true }] });
    const note = document.querySelector('[role="note"]');
    expect(note?.textContent).toContain("conflicted with main");
    expect(note?.textContent).toContain("may include changes from main");
  });

  it("notes a conflicted file that is only renamed, where no rows render", () => {
    ui("unified");
    const diff = blockDiff(DEDENT_LINES);
    renderDiffPane({
      ...diff,
      files: [
        {
          ...diff.files[0]!,
          status: "renamed",
          oldPath: "src/old-widget.ts",
          hunks: [],
          additions: 0,
          deletions: 0,
          replayConflict: true,
        },
      ],
    });
    expect(document.body.textContent).toContain("File renamed without changes");
    expect(document.querySelector('[role="note"]')?.textContent).toContain("conflicted with main");
  });

  it("marks no trailing whitespace where the server hid only trailing whitespace", () => {
    ui("unified");
    const diff = blockDiff([
      { type: "del", oldNumber: 10, newNumber: null, text: "    return old  " },
      { type: "add", oldNumber: null, newNumber: 10, text: "return new" },
    ]);
    renderDiffPane({ ...diff, files: [{ ...diff.files[0]!, whitespace: "indentation" }] });
    expect(markedText(rowContaining("return old"))).toBe("    old");
    expect(markedText(rowContaining("return new"))).toBe("new");
  });

  it("marks no whitespace where the server hid whitespace", () => {
    ui("unified");
    const diff = blockDiff([
      { type: "del", oldNumber: 10, newNumber: null, text: "    foo(1)" },
      { type: "add", oldNumber: null, newNumber: 10, text: "foo(2)" },
    ]);
    renderDiffPane({ ...diff, files: [{ ...diff.files[0]!, whitespace: "hidden" }] });
    expect(document.querySelector('[role="note"]')).toBeNull();
    expect(markedText(rowContaining("    foo(1)"))).toBe("1");
    expect(markedText(rowContaining("foo(2)"))).toBe("2");
  });
});

describe("DiffPane split view highlighting parity", () => {
  const baseLines = [
    '<span class="hl-keyword">import</span> SampleText <span class="hl-keyword">from</span> <span class="hl-string">"../SampleText"</span>;',
    '<span class="hl-keyword">return</span> &lt;<span class="hl-tag">SampleText</span> <span class="hl-attr">kind</span>={kind} /&gt;;',
    '<span class="hl-keyword">const</span> label = <span class="hl-string">`count: ${total + 1}`</span>;',
    '<span class="hl-comment">// trailing comment /* nested */</span>',
    '<span class="hl-keyword">type</span> <span class="hl-type">Props</span> = { kind?: <span class="hl-builtin">string</span> };',
  ];
  const headLines = [
    '<span class="hl-keyword">import</span> { SampleText } <span class="hl-keyword">from</span> <span class="hl-string">"../SampleText"</span>;',
    '<span class="hl-keyword">return</span> &lt;<span class="hl-tag">SampleText</span> <span class="hl-attr">kind</span>=<span class="hl-string">"plain"</span> /&gt;;',
    '<span class="hl-keyword">const</span> label = <span class="hl-string">`count: ${total + 1}`</span>;',
    '<span class="hl-comment">// trailing comment /* nested */</span>',
    '<span class="hl-keyword">type</span> <span class="hl-type">Props</span> = { kind?: <span class="hl-builtin">string</span> };',
  ];

  const renderInView = (view: "unified" | "split"): void => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true, view });
    renderDiffPane(HIGHLIGHT_DIFF, emptyReview, emptyNotes, makeSession(), "src/widget.ts", {
      base: { blob: "b", language: "typescript", lines: baseLines },
      head: { blob: "h", language: "typescript", lines: headLines },
    });
  };

  it("emits token-identical highlight HTML in split and unified views for the same line", () => {
    // The invariant behind the reported bug: same text + same language must
    // produce the same role token spans whichever view renders it.
    renderInView("unified");
    const unified = highlightedByText();
    cleanup();
    renderInView("split");
    const split = highlightedByText();
    for (const line of HIGHLIGHT_LINES) {
      expect(split.get(line.text), line.text).toBe(unified.get(line.text));
      // Highlighting really happened — imports/JSX/templates all tokenize.
      expect(unified.get(line.text), line.text).toContain("hl-");
    }
  });
});

/** A row's line cells, without the move lane's (DiffPane.splitGeometry.test.tsx pins where it sits). */
const cellsOf = (row: Element): Element[] => [...row.querySelectorAll("td:not([data-move-lane])")];
const rowContaining = (text: string): Element => {
  const rows = [...document.querySelectorAll(".diff-table tr")];
  const row = rows.find((candidate) => candidate.textContent?.includes(text));
  expect(row, text).toBeTruthy();
  return row!;
};

describe("DiffPane split view diff coloring", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
    }),
  );

  it("colors a del/add pair per cell — red left, green right — instead of an unstyled row", () => {
    // The reported bug: paired changes got a rowClass ("mixed") no CSS knows,
    // so a changed import line rendered with NO diff coloring in split view.
    renderDiffPane(
      HIGHLIGHT_DIFF,
      emptyReview,
      emptyNotes,
      makeSession(),
      "src/widget.ts",
      PLAIN_HIGHLIGHT,
    );
    const row = rowContaining("import SampleText from");
    expect(row.className).not.toMatch(/\b(add|del|mixed)\b/);
    const [leftNum, leftCode, rightNum, rightCode] = cellsOf(row);
    expect(leftNum?.classList.contains("del")).toBe(true);
    expect(leftCode?.classList.contains("del")).toBe(true);
    expect(rightNum?.classList.contains("add")).toBe(true);
    expect(rightCode?.classList.contains("add")).toBe(true);
  });

  it("keeps the empty side of a one-sided change neutral instead of painting it add/del", () => {
    const oneSided = {
      ...HIGHLIGHT_DIFF,
      files: [
        {
          ...HIGHLIGHT_DIFF.files[0]!,
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldNumber: 1, newNumber: 1, text: "const keep = 1;" },
                { type: "add", oldNumber: null, newNumber: 2, text: "const added = 2;" },
              ],
            },
          ],
        },
      ],
    };
    renderDiffPane(
      oneSided,
      emptyReview,
      emptyNotes,
      makeSession(),
      "src/widget.ts",
      PLAIN_HIGHLIGHT,
    );
    const row = rowContaining("const added = 2;");
    const [leftNum, leftCode, rightNum, rightCode] = cellsOf(row);
    for (const cell of [leftNum, leftCode]) {
      expect(cell?.classList.contains("empty")).toBe(true);
      expect(cell?.classList.contains("add")).toBe(false);
    }
    expect(rightNum?.classList.contains("add")).toBe(true);
    expect(rightCode?.classList.contains("add")).toBe(true);
  });

  it("leaves context cells untoned on both sides", () => {
    renderDiffPane(
      HIGHLIGHT_DIFF,
      emptyReview,
      emptyNotes,
      makeSession(),
      "src/widget.ts",
      PLAIN_HIGHLIGHT,
    );
    const row = rowContaining("const label =");
    for (const cell of cellsOf(row)) {
      expect(cell.classList.contains("add")).toBe(false);
      expect(cell.classList.contains("del")).toBe(false);
      expect(cell.classList.contains("empty")).toBe(false);
    }
  });
});

/* --------------------------------------------------- split layout / resize */

const LONG_LINE = "x".repeat(400);

/** A diff whose LEFT side alone carries one very long unbreakable line. */
const LOPSIDED_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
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
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: LONG_LINE },
            { type: "add", oldNumber: null, newNumber: 1, text: "short" },
          ],
        },
      ],
    },
  ],
};

/**
 * The split colgroup's widths as [leftGutter, leftCode, rightGutter, rightCode],
 * found through `splitColumnLayout`: the move lane between the sides is left out
 * (DiffPane.splitGeometry.test.tsx pins it).
 */
const colWidths = (): string[] => {
  const columns = splitTableColumns(splitColumnLayout(false));
  const cols = [...document.querySelectorAll<HTMLElement>(".diff-table > colgroup > col")];
  return columns.flatMap((column, index) =>
    column === "lane" ? [] : [cols[index]?.style.width ?? ""],
  );
};

/** `table.getBoundingClientRect()` is unmocked-zero in jsdom; stub a fixed layout. */
const stubTableRect = (): void => {
  const table = document.querySelector<HTMLTableElement>("table.diff-table");
  expect(table).toBeTruthy();
  vi.spyOn(table!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 100));
};

describe("DiffPane split view column widths", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: true,
    }),
  );

  it("gives the two code columns equal widths by default, even with a long unbreakable line on one side only", () => {
    renderDiffPane(LOPSIDED_DIFF);
    expect(document.querySelector("table.diff-table")).toBeTruthy();
    const [leftGutter, leftCode, rightGutter, rightCode] = colWidths();
    expect(leftGutter).toBe(rightGutter);
    // Both code columns are the same calc() expression (50/50 split): the
    // left one, with the 400-char line, must not have grabbed extra width.
    expect(leftCode).toBe(rightCode);
  });

  it("reflects the wrap toggle as a class on the table (default: wrap on)", () => {
    renderDiffPane(LOPSIDED_DIFF);
    const table = document.querySelector("table.diff-table")!;
    expect(table.classList.contains("nowrap")).toBe(false);
    cleanup();
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: false,
    });
    renderDiffPane(LOPSIDED_DIFF);
    expect(document.querySelector("table.diff-table")!.classList.contains("nowrap")).toBe(true);
  });
});

describe("DiffPane split resize handle", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: true,
    }),
  );

  it("dragging the handle rebalances the two code columns", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const handle = document.querySelector(".split-resize-handle")!;
    const [, leftCodeBefore] = colWidths();

    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    // Drag near the right edge — left should end up with the larger share.
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    const [, leftCodeAfter, , rightCodeAfter] = colWidths();
    expect(leftCodeAfter).not.toBe(leftCodeBefore);
    expect(leftCodeAfter).not.toBe(rightCodeAfter);
  });

  /**
   * A press with no movement is a CLICK, and must leave the handle exactly
   * where it was.
   *
   * The release path used to run regardless and `removeProperty("left")` on the
   * way out, on the theory that React would re-apply its `style={{ left }}`.
   * React only writes a style property when the rendered value CHANGES, and a
   * release that commits the ratio it already had changes nothing — so the
   * handle was left with no `left` at all, fell back to `auto` (computed 0px),
   * and sat at the far left edge of the wrapper hundreds of px from the
   * divider, where it could never be grabbed again. One click was enough, and
   * double-clicking could not recover, because resetting a split that is
   * already 50/50 is likewise a no-op for React.
   */
  it("leaves the handle in place after a click that is not a drag", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const handle = document.querySelector<HTMLElement>(".split-resize-handle")!;
    const leftBefore = handle.style.left;
    expect(leftBefore).toContain("calc");

    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(handle.style.left, "a click must not strip the offset").toBe(leftBefore);
    // …and the divider is still usable afterwards.
    const [, leftCodeBefore] = colWidths();
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 2 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800, pointerId: 2 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 2 }));
    expect(colWidths()[1], "still draggable after a click").not.toBe(leftCodeBefore);
  });

  /**
   * The reported case: double-clicking an already-centred divider. Both halves
   * of the gesture are clicks, and resetting to a ratio React already holds
   * re-renders nothing — so nothing may depend on a render to put the handle
   * back.
   */
  it("double-clicking an already-centred divider keeps it on the boundary", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const handle = document.querySelector<HTMLElement>(".split-resize-handle")!;
    const leftAtFifty = handle.style.left;
    expect(leftAtFifty).toContain("calc");

    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    fireEvent.dblClick(handle);

    expect(handle.style.left, "handle is still on the boundary").toBe(leftAtFifty);
    const [, leftCode, , rightCode] = colWidths();
    expect(leftCode, "and the split is still even").toBe(rightCode);
  });

  it("double-click after a drag resets the split and the handle together", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const handle = document.querySelector<HTMLElement>(".split-resize-handle")!;
    const leftAtFifty = handle.style.left;

    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 850, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(handle.style.left).not.toBe(leftAtFifty);

    fireEvent.dblClick(handle);

    const [, leftCode, , rightCode] = colWidths();
    expect(leftCode, "columns are even again").toBe(rightCode);
    expect(handle.style.left, "handle is back on the boundary").toBe(leftAtFifty);
  });

  it("double-clicking the handle resets to 50/50", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const handle = document.querySelector(".split-resize-handle")!;

    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 900, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    const [, leftCodeMoved] = colWidths();

    fireEvent.dblClick(handle);
    const [, leftCodeReset, , rightCodeReset] = colWidths();
    expect(leftCodeReset).not.toBe(leftCodeMoved);
    expect(leftCodeReset).toBe(rightCodeReset);
  });

  it("removes the drag listeners on unmount, even mid-drag", () => {
    const { unmount } = renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const handle = document.querySelector(".split-resize-handle")!;
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    const added = addSpy.mock.calls.map(([type]) => type);
    expect(added).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));

    // Unmounting (e.g. a `j`/`k` file switch) mid-drag must not leak these —
    // there's no guaranteed pointerup left to clean them up otherwise.
    unmount();
    const removed = removeSpy.mock.calls.map(([type]) => type);
    expect(removed).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));
  });

  it("elevates a comment row's content wrapper above the handle, not the whole row", () => {
    // Regression: `.comment-row td` used to carry `position: relative;
    // z-index: 3` itself (styles.css), so the handle's full-height overlay
    // (z-index: 2) lost the hit-test across the ENTIRE row width — including
    // the cell's own padding, where no thread/composer content is actually
    // rendered. With several threads/composers open on a file, most of the
    // divider column went dead, which is what got reported as "the split
    // divider flat out doesn't work" (d1cfb69 only ever meant to protect the
    // composer's own textarea, not the whole row — see that commit and the
    // CSS comment above `.comment-row td > .thread, .comment-row td >
    // .comment-card` in styles.css).
    //
    // jsdom has no layout/hit-testing, so this can't assert the actual
    // z-index winner the way a real `elementFromPoint` probe would (that was
    // verified live in a real browser: dragging from a comment row's empty
    // margin now starts a resize, dragging over the card/textarea itself
    // still doesn't). What jsdom CAN pin is the DOM shape the fix's CSS
    // selector depends on: the elevated wrapper must be a DIRECT CHILD of
    // the `<td>` — never the `<td>` itself, or the whole-row dead zone
    // reappears.
    renderDiffPane(
      LOPSIDED_DIFF,
      makeReview({ threads: [makeThread({ line: 1, originalLine: 1, side: "RIGHT" })] }),
    );
    act(() => openComposer("RIGHT", 1));

    // Split view: the composer and the thread share the right half of one row.
    const rows = document.querySelectorAll("tr.comment-row");
    expect(rows).toHaveLength(1);
    const cell = rows[0]!.querySelector('td[data-comment-side="RIGHT"]')!;
    expect(cell.matches("[data-thread], [data-comment-card]")).toBe(false);
    const children = Array.from(cell.children);
    expect(children.every((child) => child.matches("[data-thread], [data-comment-card]"))).toBe(
      true,
    );
    expect(children.some((child) => child.matches("[data-thread]"))).toBe(true);
    expect(children.some((child) => child.matches("[data-comment-card]"))).toBe(true);
  });
});

/**
 * A minimal `ResizeObserver` stub — jsdom has none (see `test/setup.ts`'s
 * always-no-op stand-in) — that hands the test direct control over when a
 * "measured" callback fires, with a real `contentRect.width` payload (unlike
 * `ChurnWidget.test.tsx`'s stub, `useSplitTableWidth` reads the entry, not
 * just re-measures via `getBoundingClientRect`).
 */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  callback: (entries: { contentRect: { width: number } }[]) => void;
  observed: Element[] = [];
  constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.observed.push(target);
  }
  unobserve(): void {}
  disconnect(): void {}
}

/** The pane's own observer, on its `.diff` scroll container. */
const paneObserver = (instance: FakeResizeObserver): boolean =>
  instance.observed.some((element) => element.classList.contains("diff"));

/** The pane's place keeper (lib/placeKeeper.ts), which watches its row chunks among its blocks. */
const placeKeeper = (instance: FakeResizeObserver): boolean =>
  instance.observed.some((element) => element.getAttribute("data-place-block") === "chunk");

/** The observers watching a `.diff-table-wrap`, i.e. the split-table-width
 * ones — as opposed to the pane's single `.diff` container observer. */
const tableWrapObservers = (): FakeResizeObserver[] =>
  FakeResizeObserver.instances.filter((instance) =>
    instance.observed.some((element) => element.classList.contains("diff-table-wrap")),
  );

const fireMeasurement = (widthPx: number): void => {
  expect(FakeResizeObserver.instances.length).toBeGreaterThan(0);
  act(() => {
    for (const instance of FakeResizeObserver.instances) {
      instance.callback([{ contentRect: { width: widthPx } }]);
    }
  });
};

/**
 * Regression coverage for the real bug: real browsers (confirmed live in
 * Chrome) don't reliably re-run fixed-table-layout column sizing when an
 * existing `<col>`'s `width` is reassigned to a NEW `calc()` string — only a
 * later assignment to a plain length (`px`/bare `%`) reliably re-triggers it.
 * That's "the split divider visibly moves but the two code columns don't
 * resize" — the handle's own `left` is a plain `calc()` on an ordinary block
 * element (a DIFFERENT code path, unaffected), so it tracked the drag fine
 * while the colgroup silently didn't.
 *
 * jsdom never lays out a real table, so these tests can't reproduce the
 * broken relayout itself — they pin the STRING the fix produces instead:
 * once the table's real width is "measured" (a stubbed `ResizeObserver`
 * firing, standing in for the real one `useSplitTableWidth` uses), every
 * later ratio change must land as a plain `px` width, never `calc()`, in
 * every rendering mode the bug's matrix covered.
 */
describe("DiffPane split resize handle — measured-width px path (the real relayout bug)", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: true,
    });
  });

  afterEach(() => {
    FakeResizeObserver.instances = [];
    vi.unstubAllGlobals();
  });

  it("switches the code columns to plain px (never calc()) once the table's width is measured, and updates them on drag", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    // Before any measurement: falls back to the original calc() — a STATIC
    // first paint, never a later reassignment, so it isn't exposed to the
    // bug (see the hook's own comment in DiffPane.tsx).
    const [, leftBefore] = colWidths();
    expect(leftBefore).toContain("calc");

    fireMeasurement(1000); // table is 1000px wide once really measured
    const [, leftMeasured, , rightMeasured] = colWidths();
    expect(leftMeasured).not.toContain("calc");
    expect(rightMeasured).not.toContain("calc");
    // codeTotal = 1000 - 2*56 - 16 (the move lane) = 872, split 50/50.
    expect(leftMeasured).toBe("436px");
    expect(rightMeasured).toBe("436px");

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    const [, leftAfterDrag, , rightAfterDrag] = colWidths();
    expect(leftAfterDrag).not.toContain("calc");
    expect(leftAfterDrag).not.toBe(leftMeasured);
    expect(leftAfterDrag).not.toBe(rightAfterDrag);
  });

  /**
   * The gesture paints the two code columns itself, found through `splitColumnLayout` (the lane
   * and the gutters keep their widths), and a new pane width repaints them at the same ratio.
   */
  it("paintSplitWidth resizes the code columns found through splitColumnLayout", () => {
    // Run each frame's paint at once, so what is observed mid-gesture is the
    // imperative paint, not a React commit.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const columns = splitTableColumns(splitColumnLayout(false));
    const leftCode = columns.indexOf("code");
    const lane = columns.indexOf("lane");
    const rightGutter = columns.lastIndexOf("gutter");
    const rightCode = columns.lastIndexOf("code");
    const table = document.querySelector<HTMLTableElement>("table[data-path]")!;
    const cols = (): string[] =>
      [...table.querySelectorAll<HTMLElement>(":scope > colgroup > col")].map(
        (col) => col.style.width,
      );

    fireMeasurement(1000); // 1000 - 2 × 56 - 16 = 872 of code
    expect(cols()[leftCode]).toBe("436px");
    expect(cols()[rightCode]).toBe("436px");

    const handle = screen.getByRole("separator");
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800, pointerId: 1 }));
    const dragged = cols();
    // 300px of pointer moves the boundary 300px: the left code grows from 436 to 736.
    expect(parseFloat(dragged[leftCode]!)).toBeCloseTo(736, 6);
    expect(parseFloat(dragged[rightCode]!)).toBeCloseTo(136, 6);
    expect(dragged[lane], "the lane keeps its width").toBe("16px");
    expect(dragged[rightGutter], "the right gutter keeps its width").toBe("56px");
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    fireMeasurement(800); // the pane narrows: same ratio, new widths
    const narrow = cols();
    // 800 - 2 × 56 - 16 = 672 of code, at the dragged ratio 736 / 872.
    expect(parseFloat(narrow[leftCode]!)).toBeCloseTo((672 * 736) / 872, 6);
    expect(parseFloat(narrow[rightCode]!)).toBeCloseTo((672 * 136) / 872, 6);
  });

  /**
   * The divider follows the pointer's displacement, not its absolute x.
   *
   * Beside the move lane the handle's 7px strip lies wholly LEFT of the boundary it sits on, so a
   * press always lands a few px off the boundary. Taking the absolute x as the boundary made the
   * divider jump to the pointer on the first move: grabbed at 488 with the boundary at 492, a 1px
   * move right put the boundary at 489 — 3px left.
   */
  it("moves the divider by the pointer's displacement wherever the strip is grabbed", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect(); // the table's left edge is at x = 0
    const table = document.querySelector<HTMLTableElement>("table[data-path]")!;
    // The boundary (the lane's left edge): the left gutter and the left code column.
    const leftCode = splitTableColumns(splitColumnLayout(false)).indexOf("code");
    const laneX = (): number =>
      GUTTER_WIDTH +
      parseFloat(
        table.querySelectorAll<HTMLElement>(":scope > colgroup > col")[leftCode]!.style.width,
      );
    fireMeasurement(1000); // the boundary (the lane's left edge) is at 492
    const handle = screen.getByRole("separator");

    let pointer = 1;
    for (const grab of [485, 488, 491]) {
      // Every grab inside the 7px strip [485, 492).
      const before = laneX();
      fireEvent.pointerDown(handle, { clientX: grab, clientY: 10, pointerId: pointer });
      fireEvent(
        document,
        new PointerEvent("pointermove", { clientX: grab, clientY: 60, pointerId: pointer }),
      );
      expect(laneX(), `grabbed at ${grab}: a purely vertical move changes nothing`).toBe(before);
      fireEvent(
        document,
        new PointerEvent("pointermove", { clientX: grab + 1, clientY: 60, pointerId: pointer }),
      );
      // 1px of pointer is 100/872 % of the code width, which is 1px of boundary.
      expect(laneX(), `grabbed at ${grab}: 1px right moves the boundary 1px right`).toBeCloseTo(
        before + 1,
        6,
      );
      fireEvent(document, new PointerEvent("pointerup", { pointerId: pointer }));
      pointer += 1;
    }
    // A press and a vertical move only is a click: React state is untouched.
    const settled = laneX();
    const [, leftBefore] = colWidths();
    fireEvent.pointerDown(handle, { clientX: 480, clientY: 10, pointerId: pointer });
    fireEvent(
      document,
      new PointerEvent("pointermove", { clientX: 480, clientY: 90, pointerId: pointer }),
    );
    fireEvent(document, new PointerEvent("pointerup", { pointerId: pointer }));
    expect(laneX()).toBe(settled);
    expect(colWidths()[1]).toBe(leftBefore);
  });

  /**
   * Dragging the divider must not re-render on every pointer event.
   *
   * It used to call `setSplitRatio` per `pointermove`, so each event committed
   * React state: a fresh `SplitColgroup` plus a walk over every row element in
   * the file. Measured on a 2,000-row diff, that was ~2 `<col>` style writes
   * per pointer event — one React commit each. Only two column widths actually
   * change, so the gesture paints them directly and tells React once, at the
   * end.
   *
   * `requestAnimationFrame` is deliberately NOT run here: that suppresses the
   * imperative paint too, so any `<col>` write observed mid-gesture can only
   * have come from a React commit.
   */
  it("commits split ratio state once per gesture, not once per pointermove", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    fireMeasurement(1000);
    const [, leftBefore] = colWidths();
    expect(leftBefore).toBe("436px");

    const colgroup = document.querySelector(".diff-table > colgroup")!;
    const observer = new MutationObserver(() => {});
    observer.observe(colgroup, { attributes: true, subtree: true, attributeFilter: ["style"] });

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    for (const clientX of [560, 620, 680, 740, 800]) {
      fireEvent(document, new PointerEvent("pointermove", { clientX, pointerId: 1 }));
    }
    // Five pointer events, no frame yet: nothing may have reached React.
    // `takeRecords` drains synchronously — the observer's own callback is a
    // microtask and would not have run inside this test body.
    expect(observer.takeRecords(), "no React commit during the gesture").toHaveLength(0);

    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));
    expect(
      observer.takeRecords().length,
      "the gesture's single commit lands on pointerup",
    ).toBeGreaterThan(0);
    observer.disconnect();

    const [, leftAfter, , rightAfter] = colWidths();
    expect(leftAfter).not.toBe(leftBefore);
    expect(leftAfter).not.toBe(rightAfter);
    expect(leftAfter).not.toContain("calc");
  });

  it("ignores pointermoves from a different pointer than the one that started the drag", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    fireMeasurement(1000);
    const [, leftBefore] = colWidths();

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    // A second finger moving elsewhere must not yank the divider.
    fireEvent(document, new PointerEvent("pointermove", { clientX: 900, pointerId: 2 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    expect(colWidths()[1]).toBe(leftBefore);
  });

  it("observes the block-level wrapper, NOT the table — a px-pinned table can't report its own shrink", () => {
    renderDiffPane(LOPSIDED_DIFF);
    // With `table-layout: fixed`, a table's used width is the LARGER of its
    // `width: 100%` and the sum of its (plain-px, post-measurement) column
    // widths — so once the columns are px, the table can never shrink below
    // them, and an observer planted on the table would simply never fire
    // when the containing panel shrinks (the old "pane overflows under its
    // new split neighbour" bug). The wrapper is an ordinary block element
    // whose width always tracks the panel.
    const observed = FakeResizeObserver.instances.flatMap((instance) => instance.observed);
    expect(observed.length).toBeGreaterThan(0);
    // The pane also runs ONE observer on its own `.diff` scroll container, for
    // width-driven realignment (it replaced a per-section `onAlign` fan-out),
    // and ONE place keeper over its blocks, row chunks included
    // (lib/placeKeeper.ts). Neither is a table-width observer, so neither is
    // what this pins.
    const tableWidthObserved = FakeResizeObserver.instances
      .filter((instance) => !paneObserver(instance) && !placeKeeper(instance))
      .flatMap((instance) => instance.observed);
    expect(tableWidthObserved.length).toBeGreaterThan(0);
    for (const element of tableWidthObserved) {
      expect(element.classList.contains("diff-table-wrap")).toBe(true);
    }
    // The real invariant, across every observer: never the table itself.
    for (const element of observed) {
      expect(element.tagName).not.toBe("TABLE");
    }
  });

  it("recomputes the code columns at the SAME ratio when the panel shrinks", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    fireMeasurement(1000); // codeTotal = 872
    // Drag the divider off-centre so there's a real ratio to preserve.
    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 700, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    const wide = colWidths().map((width) => parseFloat(width));
    const [leftWide, rightWide] = [wide[1]!, wide[3]!];
    const ratioWide = leftWide / (leftWide + rightWide);
    expect(ratioWide).not.toBeCloseTo(0.5, 2); // the drag actually moved it

    // The hosting panel shrinks (e.g. a new split panel opened): the wrapper
    // reports its new width and the columns must (a) fit it exactly — no
    // overflow — and (b) keep the dragged ratio, not the stale px widths.
    fireMeasurement(556); // codeTotal = 428
    const narrow = colWidths().map((width) => parseFloat(width));
    const [leftNarrow, rightNarrow] = [narrow[1]!, narrow[3]!];
    expect(leftNarrow + rightNarrow).toBeCloseTo(428, 3);
    expect(leftNarrow / (leftNarrow + rightNarrow)).toBeCloseTo(ratioWide, 5);

    // And growing back re-derives from the ratio again.
    fireMeasurement(1000);
    const back = colWidths().map((width) => parseFloat(width));
    const [leftBack, rightBack] = [back[1]!, back[3]!];
    expect(leftBack).toBeCloseTo(leftWide, 3);
    expect(rightBack).toBeCloseTo(rightWide, 3);
  });

  it("keeps the plain-px path in nowrap mode too — resizing isn't just masked by nowrap's per-cell scroll", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: false,
    });
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    fireMeasurement(1000);
    const [, leftBefore] = colWidths();

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 900, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    const [, leftAfter] = colWidths();
    expect(leftAfter).not.toContain("calc");
    expect(leftAfter).not.toBe(leftBefore);
  });

  // The 20s ceiling this case already carried was not enough. It renders 6000 lines
  // in jsdom (every file renders in chunks, and jsdom has no IntersectionObserver,
  // so every chunk mounts), and under a loaded machine it passed 20s and failed as
  // a TIMEOUT, never on an assertion. Raised rather than trimmed, because the
  // render size IS the thing under test.
  it("stays on the plain-px path across windowed (chunked) large-diff rendering", () => {
    // Diff churn is well under COLLAPSE_LINES so this file isn't gated; its
    // 6000 rows render as many chunks (see lib/largeDiff.ts).
    const lines = [];
    for (let index = 0; index < 3000; index++) {
      lines.push({ type: "del", oldNumber: index + 1, newNumber: null, text: `old ${index}` });
      lines.push({ type: "add", oldNumber: null, newNumber: index + 1, text: `new ${index}` });
    }
    const hugeDiff = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          displayPath: "src/widget.ts",
          status: "modified",
          binary: false,
          additions: 3000,
          deletions: 3000,
          hunks: [{ header: "", oldStart: 1, newStart: 1, lines }],
        },
      ],
    };
    renderDiffPane(hugeDiff);
    stubTableRect();
    // The colgroup is still the table's first child, ahead of every
    // windowed chunk's own <tbody> — a <colgroup> that landed after even one
    // <tbody> would be dropped by the browser's HTML parser entirely.
    const table = document.querySelector("table.diff-table")!;
    expect(table.children[0]!.tagName).toBe("COLGROUP");
    expect(table.querySelectorAll("tbody").length).toBeGreaterThan(1);

    fireMeasurement(1000);
    const [, leftMeasured] = colWidths();
    expect(leftMeasured).toBe("436px");

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    const [, leftAfterDrag] = colWidths();
    expect(leftAfterDrag).not.toContain("calc");
    expect(leftAfterDrag).not.toBe(leftMeasured);
  }, 90_000);

  it("re-measures its own table fresh once a gated large diff is loaded", () => {
    // Churn above COLLAPSE_LINES gates the file behind "Load diff" — no
    // table (and so no measurement) exists until that button is clicked.
    const gatedDiff = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          displayPath: "src/widget.ts",
          status: "modified",
          binary: false,
          additions: COLLAPSE_LINES + 1,
          deletions: 0,
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "del", oldNumber: 1, newNumber: null, text: "x".repeat(400) },
                { type: "add", oldNumber: null, newNumber: 1, text: "x".repeat(400) },
              ],
            },
          ],
        },
      ],
    };
    const gatedSession = makeSession({
      headFiles: [makeFile("src/widget.ts", { additions: COLLAPSE_LINES + 1, deletions: 0 })],
    });
    renderDiffPane(gatedDiff, emptyReview, emptyNotes, gatedSession);
    expect(document.querySelector("table.diff-table")).toBeNull();
    // No TABLE-width observer yet — the gated file has no table to measure.
    // (The pane's own `.diff` container observer is a separate concern.)
    expect(tableWrapObservers()).toHaveLength(0);

    fireEvent.click(screen.getByText("Load diff"));
    expect(document.querySelector("table.diff-table")).toBeTruthy();
    stubTableRect();
    fireMeasurement(1000);

    const [, leftMeasured] = colWidths();
    expect(leftMeasured).toBe("436px");

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800, pointerId: 1 }));
    fireEvent(document, new PointerEvent("pointerup", { pointerId: 1 }));

    const [, leftAfterDrag] = colWidths();
    expect(leftAfterDrag).not.toContain("calc");
    expect(leftAfterDrag).not.toBe(leftMeasured);
  });
});

describe("DiffPane nowrap line-actions hit-testing", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: false,
    }),
  );

  it("hosts .line-actions in the gutter cell, outside the scrolling .code-body wrapper", async () => {
    // The strip lives in a gutter number cell (positioned overlay), never
    // inside `.code-body` (the thing that actually scrolls) — so no scroll
    // container can clip it, in any view or wrap mode.
    renderDiffPane(LOPSIDED_DIFF);
    const cell = document.querySelector("td.code")!;
    expect(cell.querySelector(".line-actions")).toBeNull();
    const host = document.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const strip = document.querySelector("td.num > [data-action-slot] > .line-actions");
    expect(strip).toBeTruthy();
    expect(strip!.closest(".code-body")).toBeNull();
    // The highlighted text IS inside `.code-body` — that's the part meant to
    // scroll.
    const body = cell.querySelector(".code-body");
    expect(body).toBeTruthy();
    expect(body!.querySelector("span")).toBeTruthy();
  });

  it("keeps the action target when the strip lives in the gutter, both sides", async () => {
    renderDiffPane(LOPSIDED_DIFF);
    // Every strip's buttons target the row's own side/line, not the physical
    // gutter they sit in.
    const host = document.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const strip = document.querySelector<HTMLElement>(".line-actions")!;
    expect(strip.closest("td.num")).toBeTruthy();
    expect(strip.querySelector("button")).toBeTruthy();
  });

  it("does not double-handle a strip press as a bare-number press", async () => {
    // The strip sits inside its host gutter cell now: its mousedown must not
    // bubble into the cell's own range handler (which would collapse a
    // covering selection the strip deliberately preserved).
    renderDiffPane(DIFF_WITH_CONTEXT);
    const delRow = document.querySelector('tr[data-left-key="LEFT:4"]')!;
    const host = delRow.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const strip = document.querySelector(".line-actions")!;
    // Seed a selection covering the FIRST strip's own line (the del row,
    // LEFT:4 in the fixture).
    useUi.setState({
      lineSelection: { path: "src/widget.ts", side: "LEFT", anchor: 4, head: 4 },
    });
    const before = useUi.getState().lineSelection;
    fireEvent.mouseDown(strip, { button: 0 });
    expect(useUi.getState().lineSelection).toEqual(before);
  });

  it("hosts strips in each side's own gutter cell in split view", async () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: true,
    });
    renderDiffPane(LOPSIDED_DIFF);
    const table = document.querySelector("table.diff-table.split")!;
    expect(table).toBeTruthy();
    // del line 1 (LEFT) and add line 1 (RIGHT) each host their strip in
    // their own side's number cell — never in a code cell.
    const leftCell = table.querySelector<HTMLElement>(
      'td.num[data-side="LEFT"][data-action-host]',
    )!;
    const rightCell = table.querySelector<HTMLElement>(
      'td.num[data-side="RIGHT"][data-action-host]',
    )!;
    expect(leftCell).toBeTruthy();
    expect(rightCell).toBeTruthy();

    fireEvent.pointerOver(leftCell);
    await frame();
    const leftHost = table.querySelector(
      'td.num[data-side="LEFT"] > [data-action-slot] > .line-actions',
    );
    expect(leftHost).toBeTruthy();
    expect(leftHost!.closest(".code-body")).toBeNull();
    fireEvent.mouseDown(leftHost!);
    expect(useUi.getState().lineSelection).toMatchObject({ side: "LEFT", anchor: 1 });

    fireEvent.pointerOver(rightCell);
    await frame();
    const rightHost = table.querySelector(
      'td.num[data-side="RIGHT"] > [data-action-slot] > .line-actions',
    );
    expect(rightHost).toBeTruthy();
    expect(rightHost!.closest(".code-body")).toBeNull();
    fireEvent.mouseDown(rightHost!);
    expect(useUi.getState().lineSelection).toMatchObject({ side: "RIGHT", anchor: 1 });
  });

  it("renders .diff-table-wrap around table.diff-table.nowrap for unified block scrolling", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
      wrap: false,
    });
    renderDiffPane(LOPSIDED_DIFF);
    const wrap = document.querySelector(".diff-table-wrap");
    expect(wrap).toBeTruthy();
    const table = wrap!.querySelector("table.diff-table.nowrap");
    expect(table).toBeTruthy();
    expect(table!.classList.contains("split")).toBe(false);
    expect(wrap!.contains(table)).toBe(true);
  });

  it("adds split and nowrap classes in split view with wrap disabled, renders per-side scrollbars, and has no per-line scrollers", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: false,
    });
    renderDiffPane(LOPSIDED_DIFF);
    const table = document.querySelector("table.diff-table")!;
    expect(table.classList.contains("split")).toBe(true);
    expect(table.classList.contains("nowrap")).toBe(true);

    const scrollbars = document.querySelector(".split-scrollbars");
    expect(scrollbars).toBeTruthy();
    expect(document.querySelector("[data-testid='split-scrollbar-left']")).toBeTruthy();
    expect(document.querySelector("[data-testid='split-scrollbar-right']")).toBeTruthy();

    // Verify no per-line scrollbars exist in code-body elements
    const codeBodies = Array.from(table.querySelectorAll<HTMLElement>(".code-body"));
    expect(codeBodies.length).toBeGreaterThan(0);
    for (const body of codeBodies) {
      expect(body.style.overflowX).not.toBe("auto");
    }

    // Verify wheel event forwards horizontal scroll to the appropriate side's
    // scrollbar, and only the scrollbar's onScroll writes the CSS var (the
    // wheel handler moving scrollLeft must not write it, or every tick
    // invalidates the whole table subtree twice).
    const wrap = document.querySelector<HTMLElement>(".diff-table-wrap")!;
    expect(wrap).toBeTruthy();
    const setSpy = vi.spyOn(wrap.style, "setProperty");
    const leftCell = table.querySelector("td.code.left")!;
    fireEvent.wheel(leftCell, { deltaX: 40 });
    const leftBar = document.querySelector<HTMLElement>("[data-testid='split-scrollbar-left']")!;
    expect(leftBar.scrollLeft).toBe(40);
    expect(setSpy).not.toHaveBeenCalled();
    fireEvent.scroll(leftBar);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledWith("--split-scroll-left", "40px");

    const rightCell = table.querySelector("td.code.right")!;
    fireEvent.wheel(rightCell, { deltaX: 75 });
    const rightBar = document.querySelector<HTMLElement>("[data-testid='split-scrollbar-right']")!;
    expect(rightBar.scrollLeft).toBe(75);
    fireEvent.scroll(rightBar);
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(setSpy).toHaveBeenCalledWith("--split-scroll-right", "75px");
    setSpy.mockRestore();
  });

  it("keeps wrap-on mode without the nowrap class on diff-table in split view and omits split scrollbars", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: true,
    });
    renderDiffPane(LOPSIDED_DIFF);
    const table = document.querySelector("table.diff-table")!;
    expect(table.classList.contains("split")).toBe(true);
    expect(table.classList.contains("nowrap")).toBe(false);
    expect(document.querySelector(".split-scrollbars")).toBeNull();
  });
});

describe("DiffPane split view selection isolation", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "split",
      wrap: true,
    }),
  );

  it("isolates selection side to RIGHT on mousedown in a right cell, and LEFT on mousedown in a left cell", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const table = document.querySelector<HTMLTableElement>("table.diff-table.split")!;
    expect(table).toBeTruthy();

    const rightCell = table.querySelector<HTMLElement>('td.code[data-side="RIGHT"]')!;
    const leftCell = table.querySelector<HTMLElement>('td.code[data-side="LEFT"]')!;

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    leftCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("LEFT");
  });

  it("clears selecting side when clicking outside the split table", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const table = document.querySelector<HTMLTableElement>("table.diff-table.split")!;
    const rightCell = table.querySelector<HTMLElement>('td.code[data-side="RIGHT"]')!;

    rightCell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBe("RIGHT");

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(table.dataset.selectingSide).toBeUndefined();
  });
});

const localThread = (): ReviewPayload["threads"][number] =>
  makeThread({
    id: "local:abc",
    line: 8,
    originalLine: 8,
    viewerCanResolve: false,
    viewerCanUnresolve: false,
    comments: [
      makeComment({
        id: "local:abc",
        author: undefined,
        body: "written offline",
        pending: true,
        local: true,
        url: null,
        viewerCanUpdate: true,
        viewerCanDelete: true,
      }),
    ],
  });

describe("DiffPane offline local comments", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("renders a local comment with the pending-sync chip instead of the pending chip", () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [localThread()] }));
    expect(screen.getByText("written offline")).toBeTruthy();
    const chip = document.querySelector("[data-local-chip]")!;
    expect(chip.textContent).toContain("pending sync");
    expect(chip.querySelector("svg[data-cloud-off-icon]")).toBeTruthy();
    // ONE offline story per comment: the plain "pending" chip stays off.
    expect(document.querySelector("[data-pending-chip]")).toBeNull();
  });

  it("names the identity a queued comment another identity owns posts as", () => {
    const thread = localThread();
    thread.comments = [{ ...thread.comments[0]!, ownerLogin: "home" }];
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [thread] }));
    const owner = document.querySelector<HTMLElement>("[data-owner-login]")!;
    expect(owner.textContent).toBe("as @home");
    expect(owner.getAttribute("title")).toBe("@home");
  });

  it("names no owner on the tab's own queued comment", () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [localThread()] }));
    expect(document.querySelector("[data-owner-login]")).toBeNull();
  });

  it("shows a sync-failed chip carrying the replay error", () => {
    const thread = localThread();
    thread.comments = [{ ...thread.comments[0]!, syncError: "GraphQL: kaboom" }];
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [thread] }));
    const chip = document.querySelector<HTMLElement>("[data-sync-error]")!;
    expect(chip.textContent).toContain("sync failed");
    // The chip is a non-interactive span, so its tooltip is hover-only
    // (focus wiring is opt-in for natively focusable triggers) — open it
    // through the hover-intent delay.
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(chip);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toContain("GraphQL: kaboom");
      fireEvent.mouseLeave(chip);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Edit and Delete on a local comment, but no Reply on its thread", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [localThread()] }));
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    // No GitHub node id exists to reply to (or resolve) until the sync lands.
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Copy link" })).toBeNull();
  });

  it("keeps Reply available on a real (synced) thread", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      makeReview({ threads: [makeThread({ line: 8, originalLine: 8 })] }),
    );
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("offers no reactions on a local REPLY (pending: false, but no GitHub node id yet)", () => {
    // A queued reply merges into its real thread as pending: false —
    // the `!pending` reaction gate alone would render reaction buttons whose
    // subjectId is a local outbox id, a guaranteed mutation failure.
    const thread = makeThread({
      line: 8,
      originalLine: 8,
      comments: [
        makeComment({ id: "PRRC_root", body: "synced root" }),
        makeComment({
          id: "local:reply-1",
          author: undefined,
          body: "reply written offline",
          pending: false,
          local: true,
          url: null,
          viewerCanUpdate: true,
          viewerCanDelete: true,
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [thread] }));
    const reply = document.querySelector('[data-comment-card][data-reply="true"]')!;
    expect(reply.textContent).toContain("reply written offline");
    expect(reply.querySelector("[data-local-chip]")).toBeTruthy();
    // The synced root keeps its reactions; the local reply gets none.
    const root = document.querySelector('[data-comment-card]:not([data-reply="true"])')!;
    expect(root.querySelector("[data-reactions]")).toBeTruthy();
    expect(reply.querySelector("[data-reactions]")).toBeNull();
  });
});

/**
 * A run of consecutive RIGHT-side lines, so a range can be dragged or
 * shift-clicked across lines 2–4 in both unified and split view.
 */
const RANGE_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      displayPath: "src/widget.ts",
      status: "modified",
      binary: false,
      additions: 3,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "one" },
            { type: "add", oldNumber: null, newNumber: 2, text: "two" },
            { type: "add", oldNumber: null, newNumber: 3, text: "three" },
            { type: "add", oldNumber: null, newNumber: 4, text: "four" },
            { type: "context", oldNumber: 2, newNumber: 5, text: "five" },
          ],
        },
      ],
    },
  ],
};

/** The gutter cell for one RIGHT-side line. */
const gutterCell = (line: number): HTMLElement =>
  document.querySelector<HTMLElement>(`td.num[data-line-key="RIGHT:${line}"]`)!;

/**
 * That line's hover action strip (the "+"/"L" buttons): hosted by the row's
 * gutter number cell (not the code cell), so split view picks the strip
 * belonging to this line's own side rather than the row's first one. A
 * unified context row has TWO cells keyed RIGHT:newNumber — pick the one
 * that actually hosts the strip.
 */
const actionStrip = async (line: number): Promise<HTMLElement> => {
  const host = document.querySelector<HTMLElement>(
    `td.num[data-action-host][data-action-line="${line}"]`,
  );
  if (!host) throw new Error(`no action strip hosted in gutter for line ${line}`);
  fireEvent.pointerOver(host);
  await frame();
  const strip = host.querySelector<HTMLElement>(":scope > [data-action-slot] > .line-actions");
  if (strip) return strip;
  throw new Error(`no action strip hosted in gutter for line ${line}`);
};

/**
 * What a REAL pointer aimed at that line's gutter NUMBER actually lands on:
 * `.line-actions` overlays its host number cell, so the topmost element over
 * the digits is the hover-revealed "+" button. jsdom does no layout, so the
 * overlap itself can't be asserted geometrically here;
 * what these tests pin is that the gesture works when it STARTS on this
 * element, which is what a browser hands a real press. That is exactly the
 * path the pure-`lineSelection` and store-action tests never touch — they call
 * `beginLineSelection`/`dragLineSelection` directly (or dispatch on `td.num`),
 * so they stayed green while every real mouse gesture did nothing.
 */
const overlappingAction = async (line: number): Promise<HTMLElement> =>
  (await actionStrip(line)).querySelector<HTMLElement>(
    'button[aria-label="Comment on this line"]',
  )!;

/**
 * The highlighted gutter keys, deduplicated: a unified CONTEXT row has two
 * gutter cells that both anchor `RIGHT:newNumber` (see `UnifiedRow`), so one
 * selected context line legitimately shows up twice.
 */
const selectedLines = (): string[] => [
  ...new Set(
    Array.from(document.querySelectorAll("td.num.range-selected")).map((td) =>
      td.getAttribute("data-line-key")!,
    ),
  ),
];

const composerHeading = (): string | null =>
  document.querySelector("tr.composer header span")?.textContent ?? null;

describe.each(["unified", "split"] as const)(
  "multi-line gutter range gesture (%s view)",
  (view) => {
    beforeEach(() =>
      resetUi({
        scope: "head",
        path: "src/widget.ts",
        booted: true,
        hideWhitespace: true,
        view,
        wrap: true,
      }),
    );

    it("drags a range when the press lands on the action strip covering the numbers", async () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(await overlappingAction(2), { button: 0, buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2"]);
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseEnter(gutterCell(4), { buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.mouseUp(gutterCell(4), { button: 0, buttons: 0 });
      // …and the composer opened over that range is a MULTI-line comment.
      expect(composerHeading()).toBe("New comment on lines R2–R4");
    });

    it("shift-clicking the action strip extends the range from the first click", async () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(await overlappingAction(2), { button: 0, buttons: 1 });
      fireEvent.mouseUp(gutterCell(2), { button: 0, buttons: 0 });
      expect(selectedLines()).toEqual(["RIGHT:2"]);
      fireEvent.mouseDown(await overlappingAction(4), { button: 0, buttons: 1, shiftKey: true });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.click(await overlappingAction(4), { shiftKey: true });
      expect(composerHeading()).toBe("New comment on lines R2–R4");
    });

    it("pressing '+' inside a dragged range keeps the range instead of collapsing it", async () => {
      // The whole point of the gesture: drag 2–4, then press the "+" that sits
      // on line 4's number to turn it into a comment. Because that press now
      // also starts gutter gestures, it must NOT restart the selection at 4 —
      // otherwise the range silently becomes a single-line comment.
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1 });
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseEnter(gutterCell(4), { buttons: 1 });
      fireEvent.mouseUp(gutterCell(4), { button: 0, buttons: 0 });
      const plus4 = await overlappingAction(4);
      fireEvent.mouseDown(plus4, { button: 0, buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.mouseUp(plus4, { button: 0, buttons: 0 });
      fireEvent.click(plus4);
      expect(composerHeading()).toBe("New comment on lines R2–R4");
    });

    it("pressing '+' outside the current range starts a fresh single-line selection", async () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1 });
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseUp(gutterCell(3), { button: 0, buttons: 0 });
      fireEvent.mouseDown(await overlappingAction(5), { button: 0, buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:5"]);
      fireEvent.click(await overlappingAction(5));
      expect(composerHeading()).toBe("New comment on line R5");
    });

    it("a plain click on the action strip still opens a single-line composer", async () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(await overlappingAction(3), { button: 0, buttons: 1 });
      fireEvent.mouseUp(await overlappingAction(3), { button: 0, buttons: 0 });
      fireEvent.click(await overlappingAction(3));
      expect(composerHeading()).toBe("New comment on line R3");
    });

    it("still drags a range from the bare line-number cell", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1 });
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseEnter(gutterCell(4), { buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.mouseUp(gutterCell(4), { button: 0, buttons: 0 });
      expect(composerHeading()).toBe("New comment on lines R2–R4");
    });

    it("shift-clicking the bare line-number cell extends the range", async () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(4), { button: 0, buttons: 1 });
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1, shiftKey: true });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.click(await overlappingAction(2));
      expect(composerHeading()).toBe("New comment on lines R2–R4");
    });

    it("opens composer immediately when done dragging, without needing click or 'c'", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1 });
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseEnter(gutterCell(4), { buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      expect(composerHeading()).toBeNull();
      fireEvent.mouseUp(gutterCell(4), { button: 0, buttons: 0 });
      expect(composerHeading()).toBe("New comment on lines R2–R4");
    });

    it("ignores a right-click on the gutter, which is not a range gesture", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 2, buttons: 2 });
      expect(selectedLines()).toEqual([]);
    });

    it("single-jump pointermove directly to distant cell highlights the full range without collapsing to anchor", () => {
      renderDiffPane(RANGE_DIFF);

      const cell2 = gutterCell(2);
      const cell4 = gutterCell(4);

      const origEfp = document.elementFromPoint?.bind(document);
      document.elementFromPoint = (x, y) => {
        if (x === 10 && y === 100) return cell4;
        return null;
      };

      try {
        fireEvent.pointerDown(cell2, { button: 0, buttons: 1, pointerId: 1 });

        // Fast flick: single pointermove directly to line 4
        fireEvent.pointerMove(window, {
          button: 0,
          buttons: 1,
          pointerId: 1,
          clientX: 10,
          clientY: 100,
        });

        // Browser synthesizes mouseEnter on anchor row and anchor cell due to setPointerCapture
        const row2 = cell2.closest("tr");
        if (row2) fireEvent.mouseEnter(row2, { button: 0, buttons: 1 });
        fireEvent.mouseEnter(cell2, { button: 0, buttons: 1 });

        expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);

        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      } finally {
        if (origEfp) {
          document.elementFromPoint = origEfp;
        } else {
          Reflect.deleteProperty(document, "elementFromPoint");
        }
      }
    });

    it("multi-move drag via intermediate cells extends correctly", () => {
      renderDiffPane(RANGE_DIFF);

      const cell2 = gutterCell(2);
      const cell3 = gutterCell(3);
      const cell4 = gutterCell(4);

      const origEfp = document.elementFromPoint?.bind(document);
      let hitEl: Element | null = null;
      document.elementFromPoint = () => hitEl;

      try {
        fireEvent.pointerDown(cell2, { button: 0, buttons: 1, pointerId: 1 });

        hitEl = cell3;
        fireEvent.pointerMove(window, {
          button: 0,
          buttons: 1,
          pointerId: 1,
          clientX: 10,
          clientY: 50,
        });
        expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3"]);

        hitEl = cell4;
        fireEvent.pointerMove(window, {
          button: 0,
          buttons: 1,
          pointerId: 1,
          clientX: 10,
          clientY: 100,
        });
        expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);

        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      } finally {
        if (origEfp) {
          document.elementFromPoint = origEfp;
        } else {
          Reflect.deleteProperty(document, "elementFromPoint");
        }
      }
    });
  },
);

const UNIFIED_DELETIONS_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      displayPath: "src/widget.ts",
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 3,
      hunks: [
        {
          header: "",
          oldStart: 10,
          newStart: 20,
          lines: [
            { type: "context", oldNumber: 10, newNumber: 20, text: "c1" },
            { type: "del", oldNumber: 11, newNumber: null, text: "d1" },
            { type: "del", oldNumber: 12, newNumber: null, text: "d2" },
            { type: "del", oldNumber: 13, newNumber: null, text: "d3" },
            { type: "add", oldNumber: null, newNumber: 21, text: "a1" },
            { type: "add", oldNumber: null, newNumber: 22, text: "a2" },
            { type: "context", oldNumber: 14, newNumber: 23, text: "c2" },
          ],
        },
      ],
    },
  ],
};

const actionStripFor = async (lineKey: string): Promise<HTMLElement> => {
  const [side, line] = lineKey.split(":");
  const host = document.querySelector<HTMLElement>(
    `td.num[data-action-host][data-action-side="${side}"][data-action-line="${line}"]`,
  );
  if (!host) throw new Error(`no action host found for ${lineKey}`);
  fireEvent.pointerOver(host);
  await frame();
  const strip = host.querySelector<HTMLElement>(":scope > [data-action-slot] > .line-actions");
  if (strip) return strip;
  throw new Error(`no action strip found for ${lineKey}`);
};

const overlappingActionFor = async (lineKey: string): Promise<HTMLElement> =>
  (await actionStripFor(lineKey)).querySelector<HTMLElement>(
    'button[aria-label="Comment on this line"]',
  )!;

const gutterCellFor = (lineKey: string, side: "LEFT" | "RIGHT" = "LEFT"): HTMLElement => {
  const cell = document.querySelector<HTMLElement>(
    `td.num[data-line-key="${lineKey}"][data-side="${side}"]`,
  );
  if (cell) return cell;
  return document.querySelector<HTMLElement>(`td.num[data-line-key="${lineKey}"]`)!;
};

describe("multi-line gutter range gesture in unified view with deletions", () => {
  beforeEach(() => {
    cleanupGutterDrag();
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      hideWhitespace: true,
      view: "unified",
      wrap: true,
    });
  });

  it("drags across deleted lines starting on the action strip and opens composer on mouseup", async () => {
    renderDiffPane(UNIFIED_DELETIONS_DIFF);
    fireEvent.mouseDown(await overlappingActionFor("LEFT:11"), { button: 0, buttons: 1 });
    expect(selectedLines()).toEqual(["LEFT:11"]);
    fireEvent.mouseEnter(gutterCellFor("LEFT:12", "RIGHT"), { buttons: 1 });
    fireEvent.mouseEnter(gutterCellFor("LEFT:13", "RIGHT"), { buttons: 1 });
    expect(selectedLines()).toEqual(["LEFT:11", "LEFT:12", "LEFT:13"]);
    expect(composerHeading()).toBeNull();
    fireEvent.mouseUp(gutterCellFor("LEFT:13", "RIGHT"), { button: 0, buttons: 0 });
    expect(composerHeading()).toBe("New comment on lines L11–L13");
  });

  it("drags across deleted lines starting on the line-number gutter cell (Col 1)", () => {
    renderDiffPane(UNIFIED_DELETIONS_DIFF);
    fireEvent.mouseDown(gutterCellFor("LEFT:11", "LEFT"), { button: 0, buttons: 1 });
    fireEvent.mouseEnter(gutterCellFor("LEFT:12", "LEFT"), { buttons: 1 });
    fireEvent.mouseEnter(gutterCellFor("LEFT:13", "LEFT"), { buttons: 1 });
    expect(selectedLines()).toEqual(["LEFT:11", "LEFT:12", "LEFT:13"]);
    fireEvent.mouseUp(gutterCellFor("LEFT:13", "LEFT"), { button: 0, buttons: 0 });
    expect(composerHeading()).toBe("New comment on lines L11–L13");
  });

  it("drags from context line into deleted lines extending on LEFT", () => {
    renderDiffPane(UNIFIED_DELETIONS_DIFF);
    // Dragging UP from del 12 to context 10
    fireEvent.mouseDown(gutterCellFor("LEFT:12", "LEFT"), { button: 0, buttons: 1 });
    fireEvent.mouseEnter(gutterCellFor("LEFT:11", "LEFT"), { buttons: 1 });
    // Context line 10 has oldNumber 10
    const contextCell = document.querySelector<HTMLElement>('tr.context td.num[data-side="LEFT"]')!;
    fireEvent.mouseEnter(contextCell, { buttons: 1 });
    expect(selectedLines()).toEqual(["LEFT:10", "LEFT:11", "LEFT:12"]);
    fireEvent.mouseUp(contextCell, { button: 0, buttons: 0 });
    expect(composerHeading()).toBe("New comment on lines L10–L12");
  });

  it("drags across added lines in Col 1 without dead zones", () => {
    renderDiffPane(UNIFIED_DELETIONS_DIFF);
    const add1Col1 = document.querySelectorAll("tr.add td.num[data-side='LEFT']")[0]!;
    const add2Col1 = document.querySelectorAll("tr.add td.num[data-side='LEFT']")[1]!;
    fireEvent.mouseDown(add1Col1, { button: 0, buttons: 1 });
    fireEvent.mouseEnter(add2Col1, { buttons: 1 });
    expect(selectedLines()).toEqual(["RIGHT:21", "RIGHT:22"]);
    fireEvent.mouseUp(add2Col1, { button: 0, buttons: 0 });
    expect(composerHeading()).toBe("New comment on lines R21–R22");
  });

  it("highlights both gutter columns with range-selected on selected deleted lines", async () => {
    renderDiffPane(UNIFIED_DELETIONS_DIFF);
    fireEvent.mouseDown(await overlappingActionFor("LEFT:11"), { button: 0, buttons: 1 });
    fireEvent.mouseEnter(gutterCellFor("LEFT:12", "RIGHT"), { buttons: 1 });
    const delRows = document.querySelectorAll("tr.del");
    const row1Cells = delRows[0]!.querySelectorAll("td.num");
    const row2Cells = delRows[1]!.querySelectorAll("td.num");
    expect(delRows[0]!.classList.contains("range-selected")).toBe(true);
    expect(delRows[1]!.classList.contains("range-selected")).toBe(true);
    expect(row1Cells[0]!.classList.contains("range-selected")).toBe(true);
    expect(row1Cells[1]!.classList.contains("range-selected")).toBe(true);
    expect(row2Cells[0]!.classList.contains("range-selected")).toBe(true);
    expect(row2Cells[1]!.classList.contains("range-selected")).toBe(true);
  });
});

type FetchSpy = ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>>;

/** Holds the comment (or `route`'s) POST open so a second click lands mid-request. */
const heldPost = (route = "/review/comments"): { spy: FetchSpy; release: () => void } => {
  // Assigned synchronously by the Promise executor below, hence the assertion.
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy: FetchSpy = vi.fn((url: string, init?: RequestInit) => {
    if (url.includes(route)) {
      return held.then(() => ({ ok: true, json: () => Promise.resolve(emptyReview) }));
    }
    const isGet = (init?.method ?? "GET") === "GET";
    const payload = isGet
      ? (queryClient.getQueryData(reviewKey(fixtureRef)) ??
        getSeededReview(fixtureRef) ??
        emptyReview)
      : emptyReview;
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  });
  return { spy, release: () => release() };
};

const commentPosts = (spy: FetchSpy): number =>
  spy.mock.calls.filter(([url]) => url.includes("/review/comments")).length;

/** The composer's review-mode submit: "Start a review" with no pending review yet. */
const startReview = (): HTMLElement => screen.getByRole("button", { name: "Start a review" });

describe("DiffPane composer in-flight guard", () => {
  // `hideWhitespace: true` matches the diff cache key `renderDiffPane` seeds.
  beforeEach(() =>
    resetUi({ scope: "head", path: "src/widget.ts", booted: true, hideWhitespace: true }),
  );
  afterEach(() => vi.unstubAllGlobals());

  const openWithBody = (body: string): void => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("RIGHT", 7));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), { target: { value: body } });
  };

  it("a rapid double-click on the composer's submit posts exactly ONE comment", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    openWithBody("one comment only");
    const submit = startReview();
    fireEvent.click(submit);
    // The second half of the double-click, while the POST is still open.
    fireEvent.click(submit);
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    release();
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    expect(commentPosts(spy)).toBe(1);
  });

  it("clicking BOTH submit modes for one draft still posts exactly one comment", async () => {
    // The two buttons ("Add single comment" / "Start a review") are one draft:
    // the registry key spans both modes, so an impatient click on the other
    // button while the first post is in flight is dropped rather than posting
    // the same body twice under the other mode.
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    openWithBody("just once, please");
    fireEvent.click(startReview());
    fireEvent.click(screen.getByRole("button", { name: "Add single comment" }));
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    // The mode that actually went out is the one the FIRST click chose.
    const postCall = spy.mock.calls.find(([url]) => url.includes("/review/comments"));
    const sentBody = postCall?.[1]?.body;
    expect(typeof sentBody === "string" ? JSON.parse(sentBody) : {}).toMatchObject({
      mode: "review",
    });
    release();
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    expect(commentPosts(spy)).toBe(1);
  });

  it("relabels the clicked button, and disables both, while the comment is in flight", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    openWithBody("pending please");
    fireEvent.click(screen.getByRole("button", { name: "Add single comment" }));
    const posting = await screen.findByRole("button", { name: "Posting…" });
    expect(posting.hasAttribute("disabled")).toBe(true);
    // Only the clicked mode says "Posting…"; the other is merely disabled.
    expect(startReview().hasAttribute("disabled")).toBe(true);
    release();
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
  });

  it("a line comment that lands keeps the composer open once it holds other text, another account's", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    openWithBody("A's note");
    fireEvent.click(startReview());
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    // Another account now acts and writes its own note on the same line.
    const key = lineDraftKey("src/widget.ts", "RIGHT", 7);
    act(() => saveDraft(key, "B's note"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "B's note" },
    });
    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Posting…" })).toBeNull());

    expect(useUi.getState().composer).not.toBeNull();
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Leave a comment…").value).toBe(
      "B's note",
    );
  });

  it("⌘↵ rides the same guard as the button — no second comment", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("RIGHT", 7));
    const textarea = screen.getByPlaceholderText("Leave a comment…");
    fireEvent.change(textarea, { target: { value: "keyboard submit" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(commentPosts(spy)).toBe(1));
    release();
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
  });
});

// Scroll memory is keyed by what the pane is RENDERING (`pr|panel|contentKey`),
// not just by the panel: leaving a commit for another scope and coming back
// restores the place in the file, while genuinely new content (a different
// file, context or view) still starts at the top.
const scroller = (): HTMLElement => document.querySelector<HTMLElement>(".diff")!;

describe("DiffPane scroll memory keyed by content", () => {
  /** Seeds the same file's diff for both the head scope and commit c1oid. */
  const renderBothScopes = (): void => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedSession(client, fixtureRef, makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    for (const scope of ["head", "c1oid"]) {
      client.setQueryData(
        diffKey(fixtureRef, "unbound", scope, "src/widget.ts", 3, true),
        DIFF_WITH_CONTEXT,
      );
      client.setQueryData(
        diffKey(fixtureRef, "unbound", scope, "README.md", 3, true),
        DIFF_WITH_CONTEXT,
      );
      client.setQueryData(
        diffKey(fixtureRef, "unbound", scope, "src/widget.ts", 3, false),
        DIFF_WITH_CONTEXT,
      );
      client.setQueryData(
        diffKey(fixtureRef, "unbound", scope, "README.md", 3, false),
        DIFF_WITH_CONTEXT,
      );
    }
    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });
  };

  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true });
    seedSession(queryClient, fixtureRef, makeSession());
  });

  afterEach(() => queryClient.clear());

  const scrollTo = (top: number): void => {
    scroller().scrollTop = top;
    fireEvent.scroll(scroller(), { target: { scrollTop: top } });
  };

  it("restores the remembered top when the same content comes back", () => {
    renderBothScopes();
    scrollTo(140);

    // Another scope: content the reader hasn't been at, so the top.
    act(() => switchScope("c1oid"));
    expect(scroller().scrollTop).toBe(0);
    scrollTo(60);

    // Back to where they were reading.
    act(() => switchScope("head"));
    expect(scroller().scrollTop).toBe(140);
    act(() => switchScope("c1oid"));
    expect(scroller().scrollTop).toBe(60);
  });

  it("starts a different file at the top, and keeps position when cycling context", () => {
    renderBothScopes();
    scrollTo(140);
    act(() => selectFile("README.md"));
    expect(scroller().scrollTop).toBe(0);
    act(() => selectFile("src/widget.ts"));
    expect(scroller().scrollTop).toBe(140);

    // Same file: cycling context keeps the current lines in view rather than resetting to top.
    act(() => useUi.setState({ context: 12 }));
    expect(scroller().scrollTop).toBe(140);
  });

  it("keeps the focused line in view when cycling diff context", () => {
    renderBothScopes();
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => useUi.setState({ context: 12 }));
    expect(spy).toHaveBeenCalled();
    const target = document.querySelector('[data-right-key="RIGHT:8"]');
    expect(target).toBeTruthy();
    spy.mockRestore();
  });

  it("keeps visible lines in view when cycling diff context without focusLine", () => {
    renderBothScopes();
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => useUi.setState({ context: 12 }));
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("keeps focused line in view when cycling via cycleContext action", () => {
    renderBothScopes();
    act(() => useUi.setState({ focusLine: "RIGHT:7" }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => appActions.cycleContext());
    expect(spy).toHaveBeenCalled();
    expect(useUi.getState().context).toBe(12);
    spy.mockRestore();
  });

  it("preserves exact screen offset of the focused line when layout geometry is available", () => {
    renderBothScopes();
    const scrollerEl = scroller();
    vi.spyOn(scrollerEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));
    Object.defineProperty(scrollerEl, "clientHeight", { value: 500, configurable: true });

    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    const target = document.querySelector<HTMLElement>('[data-right-key="RIGHT:8"]')!;
    expect(target).toBeTruthy();

    let targetTop = 200;
    vi.spyOn(target, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, targetTop, 800, 20),
    );

    fireEvent.scroll(scrollerEl, { target: { scrollTop: 50 } });
    scrollerEl.scrollTop = 50;

    targetTop = 350;

    act(() => useUi.setState({ context: 12 }));

    expect(scrollerEl.scrollTop).toBe(200);
  });

  it("keeps focused line in view and preserves scroll when toggling view mode (unified <-> split)", () => {
    renderBothScopes();
    scrollTo(140);
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => appActions.toggleView());
    expect(useUi.getState().view).toBe("split");
    expect(scroller().scrollTop).toBe(140);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  /**
   * Wrap and whitespace are display preferences exactly like context and view:
   * they keep the same document on screen while moving its content, so they
   * have to hold the reader's place. Both were missing from every part of the
   * cycle — `contentKey`, the pre-commit anchor capture, `isDisplayPrefCycle`,
   * and the effect that opens a correction session — so toggling either simply
   * dropped the reader wherever the new layout landed. Measured on a 900-row
   * split diff before the fix: -3,099px for wrap, -3,086px for whitespace.
   */
  it("preserves scroll and realigns when toggling wrap", () => {
    renderBothScopes();
    scrollTo(140);
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => setWrap(!useUi.getState().wrap));
    // Not reset to 0 and not restored from another slot: `wrap` is part of
    // `contentKey`, so without the display-pref guard the scroll-restore
    // effect would fire on this toggle and hard-reset the position.
    expect(scroller().scrollTop).toBe(140);
    expect(spy, "the toggle opens a correction and realigns").toHaveBeenCalled();
    spy.mockRestore();
  });

  it("preserves scroll and realigns when toggling whitespace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/api/whitespace-mode")) {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          return Promise.resolve(
            new Response(JSON.stringify({ mode: body.mode ?? "shown" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      }),
    );
    renderBothScopes();
    scrollTo(140);
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    await act(async () => {
      await setHideWhitespace(!useUi.getState().hideWhitespace);
    });
    expect(scroller().scrollTop).toBe(140);
    expect(spy, "the toggle opens a correction and realigns").toHaveBeenCalled();
    spy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("preserves position and focusLine when opening a split panel for the same file", () => {
    renderBothScopes();
    scrollTo(140);
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    act(() => appActions.openInSplit("src/widget.ts"));
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
    expect(useUi.getState().panels.panels.length).toBe(2);
  });

  it("preserves focusLine and position when closing an adjacent split panel", () => {
    renderBothScopes();
    scrollTo(140);
    act(() => useUi.setState({ focusLine: "RIGHT:8" }));
    act(() => appActions.openInSplit("src/widget.ts"));
    const panels = useUi.getState().panels;
    expect(panels.panels).toHaveLength(2);
    expect(useUi.getState().focusLine).toBe("RIGHT:8");

    const secondPanelId = panels.panels[1]!.id;
    act(() => closePanelById(secondPanelId));
    expect(useUi.getState().panels.panels).toHaveLength(1);
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
  });

  it("preserves focusLine and position when collapsing the left sidebar", () => {
    renderBothScopes();
    scrollTo(140);
    act(() => useUi.setState({ focusLine: "RIGHT:8", sidebarOpen: true }));
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() => useUi.setState({ sidebarOpen: false }));
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("preserves focusLine and position when collapsing the inspector right sidebar", () => {
    renderBothScopes();
    scrollTo(140);
    act(() =>
      useUi.setState({
        focusLine: "RIGHT:8",
        inspector: { open: true, tab: "convo" },
      }),
    );
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    act(() =>
      useUi.setState({
        inspector: { open: false, tab: "convo" },
      }),
    );
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  const RANGE_FROM = "a".repeat(40);
  const RANGE_TO = "b".repeat(40);
  const RANGE = `${RANGE_FROM}..${RANGE_TO}`;
  const OLD_LEFT = "old-left-sha";
  const NEW_LEFT = "new-left-sha";

  const rangeViewOf = (overrides: Partial<RangeViewPayload> = {}): RangeViewPayload => ({
    from: RANGE_FROM,
    to: RANGE_TO,
    left: OLD_LEFT,
    baseline: "approximate",
    resolution: "fixture-approximate",
    baselineReason: "shallow",
    files: [makeFile("src/widget.ts")],
    churn: emptyChurn,
    stamp: { epoch: 1, revision: 1 },
    identity: "range-identity",
    complete: true,
    mode: "shown",
    ...overrides,
  });

  let activeClient: QueryClient | undefined;

  const stubApi = (routes: Record<string, unknown>): ReturnType<typeof vi.fn> => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      for (const [pattern, resp] of Object.entries(routes)) {
        if (url.includes(pattern)) {
          if (resp instanceof Response) return resp;
          return new Response(JSON.stringify(resp));
        }
      }
      if (url.includes("/session")) {
        const cached = activeClient?.getQueryData<SessionWithRanges>(sessionKey(fixtureRef));
        return new Response(JSON.stringify(cached ?? makeSession()));
      }
      if (url.includes("/marks")) return new Response(JSON.stringify(emptyMarks));
      if (url.includes("/moves")) return new Response(JSON.stringify([]));
      if (url.includes("/annotations")) return new Response(JSON.stringify(emptyAnnotations));
      if (url.includes("/dependencies") || url.includes("/packages"))
        return new Response(JSON.stringify(emptyDependencyChanges));
      return new Response(JSON.stringify({}), { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  const renderRangeScope = (rangeOverrides: Partial<RangeViewPayload> = {}): QueryClient => {
    const client = queryClient;
    client.clear();
    activeClient = client;
    const session: SessionWithRanges = {
      ...makeSession({
        clone: { managed: true, history: "shallow" },
      }),
      ranges: {
        [RANGE]: rangeViewOf(rangeOverrides),
      },
    };
    seedSession(client, fixtureRef, session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(
      diffKey(fixtureRef, "unbound", RANGE, "src/widget.ts", 3, true),
      DIFF_WITH_CONTEXT,
    );
    resetUi({ scope: RANGE, path: "src/widget.ts", hideWhitespace: true, booted: true });
    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });
    return client;
  };

  it("keeps the reader's place when a shallow range view updates in place", async () => {
    vi.useFakeTimers();
    try {
      const client = renderRangeScope({
        baseline: "approximate",
        resolution: "fixture-approximate",
        baselineReason: "shallow",
        left: OLD_LEFT,
      });
      // The refetches the event makes: the new range view, then the scope's
      // diffs, with the same file content (a merged-in base change the
      // provisional view didn't show would be a different fixture; here the
      // content is the same so any movement is the update's own fault).
      stubApi({
        [`/range?from=${RANGE_FROM}&to=${RANGE_TO}`]: rangeViewOf({
          baseline: "replayed",
          resolution: "fixture-replayed",
          left: NEW_LEFT,
        }),
        "/diff?": DIFF_WITH_CONTEXT,
      });
      scrollTo(140);
      act(() => useUi.setState({ focusLine: "RIGHT:8" }));
      const focused = (): Element | null => scroller().querySelector('[data-line-key="RIGHT:8"]');
      const before = focused();
      const beforeTop = before?.getBoundingClientRect().top;

      await act(async () => {
        handleScopeBaselineChanged(JSON.stringify({ ...fixtureRef, scope: RANGE, from: NEW_LEFT }));
        await vi.advanceTimersByTimeAsync(COALESCE_WINDOW_MS);
      });
      // Every frame between the event and the refetch landing: the old
      // content stays mounted, nothing blanks.
      expect(focused()).toBe(before);
      expect(
        client.getQueryData(diffKey(fixtureRef, "unbound", RANGE, "src/widget.ts", 3, true)),
      ).toBeDefined();
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(scroller().scrollTop).toBe(140);
      expect(focused()?.getBoundingClientRect().top).toBe(beforeTop);
      expect(screen.queryByText("Downloading history. This view may update")).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

// #15 of the design spec, §5.2: `ConversationComment`/`TimelineReview`'s
// identical chip moved to `ConversationPane.test.tsx` along with the
// components themselves — see that file's "author chip" tests.
describe("author chip (#15) — ThreadComment", () => {
  it("shows an Author chip on the PR author's own thread comment, not on another's", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const review = makeReview({
      threads: [
        makeFileThread({
          id: "PRRT_mine",
          comments: [makeComment({ id: "PRRC_mine", author: "octocat" })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const block = document.querySelector("[data-file-threads-block]")!;
    expect(block.querySelector("[data-author-chip]")).toBeTruthy();
  });

  it("shows no Author chip on a thread comment from someone other than the PR author", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const review = makeReview({
      threads: [
        makeFileThread({
          id: "PRRT_theirs",
          comments: [makeComment({ id: "PRRC_theirs", author: "alice" })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const block = document.querySelector("[data-file-threads-block]")!;
    expect(block.querySelector("[data-author-chip]")).toBeNull();
  });

  it("matches case-insensitively, since GitHub logins are", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const review = makeReview({
      threads: [
        makeFileThread({
          id: "PRRT_case",
          comments: [makeComment({ id: "PRRC_case", author: "OctoCat" })],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const block = document.querySelector("[data-file-threads-block]")!;
    expect(block.querySelector("[data-author-chip]")).toBeTruthy();
  });

  it("is absent for every comment when the session's pr.author never resolved", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const review = makeReview({
      threads: [
        makeFileThread({
          id: "PRRT_unknown",
          comments: [makeComment({ id: "PRRC_unknown", author: "octocat" })],
        }),
      ],
    });
    const sessionNoAuthor = makeSession({ pr: { ...makeSession().pr, author: undefined } });
    renderDiffPane(DIFF_WITH_CONTEXT, review, emptyNotes, sessionNoAuthor);
    const block = document.querySelector("[data-file-threads-block]")!;
    expect(block.querySelector("[data-author-chip]")).toBeNull();
  });
});

describe("severity label — ThreadComment", () => {
  it("labels a Copilot comment with its severity, and no other comment", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const review = makeReview({
      threads: [
        makeFileThread({
          id: "PRRT_copilot",
          comments: [
            makeComment({ id: "PRRC_copilot", author: "copilot", severity: "high" }),
            makeComment({ id: "PRRC_reply", author: "octocat" }),
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const block = document.querySelector("[data-file-threads-block]")!;
    const labels = [...block.querySelectorAll("[data-comment-severity]")];
    expect(
      labels.map((label) => [label.getAttribute("data-comment-severity"), label.textContent]),
    ).toEqual([["high", "High"]]);
    expect(labels[0]!.closest("[data-comment-card]")?.textContent).toContain("copilot");
  });
});

/** The line composer's textarea, when one is open. */
const composerTextarea = (): HTMLTextAreaElement => {
  const node = screen.getByPlaceholderText("Leave a comment…");
  if (!(node instanceof HTMLTextAreaElement)) throw new Error("expected a textarea");
  return node;
};

// A comment body lives in an uncontrolled textarea, so anything that unmounts
// the composer used to discard it with no warning and no undo — and the jumps
// (inbox, search, note, pending comment) all switch scope, which closes it.
describe("DiffPane composer drafts survive a scope switch", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true, hideWhitespace: true });
    seedSession(queryClient, fixtureRef, makeSession());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  const typeInComposer = (body: string): void => {
    act(() => openComposer("RIGHT", 7));
    const textarea = composerTextarea();
    fireEvent.change(textarea, { target: { value: body } });
    // Clicking anything outside blurs first; that is when the draft is recorded.
    fireEvent.blur(textarea);
  };

  it("keeps the text (and the open composer) across a scope switch and back", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    typeInComposer("an hour of careful prose");

    act(() => switchScope("c1oid"));
    // The composer stays open — its row just isn't rendered where the anchor
    // doesn't exist — and the prose is safe in the store.
    expect(useUi.getState().composer).not.toBeNull();
    expect(Object.values(useUi.getState().drafts)).toEqual(["an hour of careful prose"]);

    act(() => switchScope("head"));
    expect(composerTextarea().value).toBe("an hour of careful prose");
  });

  it("closes an EMPTY composer on a scope switch, as before", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("RIGHT", 7));
    fireEvent.blur(composerTextarea());
    act(() => switchScope("c1oid"));
    expect(useUi.getState().composer).toBeNull();
    expect(useUi.getState().drafts).toEqual({});
  });

  it("Escape discards the draft — an explicit dismissal, unlike a jump", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    typeInComposer("never mind");
    fireEvent.keyDown(composerTextarea(), { key: "Escape" });
    expect(useUi.getState().composer).toBeNull();
    expect(useUi.getState().drafts).toEqual({});
  });

  it("a posted body leaves no draft behind for the next comment on that line", async () => {
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    typeInComposer("ship it");
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    expect(useUi.getState().drafts).toEqual({});

    // Reopening the same anchor starts empty, not with the posted text.
    act(() => openComposer("RIGHT", 7));
    expect(composerTextarea().value).toBe("");
  });

  it("keeps two anchors' drafts apart", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    typeInComposer("about line seven");
    act(() => openComposer("RIGHT", 8));
    const second = composerTextarea();
    fireEvent.change(second, { target: { value: "about line eight" } });
    fireEvent.blur(second);
    expect(Object.values(useUi.getState().drafts).toSorted()).toEqual([
      "about line eight",
      "about line seven",
    ]);
    act(() => openComposer("RIGHT", 7));
    expect(composerTextarea().value).toBe("about line seven");
  });

  it("the textarea is readOnly while posting and editable again after a failure, text intact", async () => {
    let rejectPost: ((error: unknown) => void) | undefined;
    const postPromise = new Promise((_resolve, reject) => {
      rejectPost = reject;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/review/comments")) {
          return postPromise;
        }
        // The lost post's operation, looked up: the server never ran it.
        if (url.includes("/review/ops/")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ status: "refused" }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    renderDiffPane(DIFF_WITH_CONTEXT);
    typeInComposer("my careful comment text");
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));

    // While posting, textarea is readOnly
    await waitFor(() => expect(composerTextarea().readOnly).toBe(true));
    expect(composerTextarea().value).toBe("my careful comment text");

    // Fail the post
    act(() => {
      rejectPost!(new Error("Network disconnect"));
    });

    // After failure, textarea is editable again, and text is intact
    await waitFor(() => expect(composerTextarea().readOnly).toBe(false));
    expect(composerTextarea().value).toBe("my careful comment text");
    expect(document.activeElement).not.toBe(composerTextarea());
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Your comment is still here as a draft",
    );
  });
});

describe("CommentBody mention resolution", () => {
  // Regression coverage for the `resolveMentionUrl` argument
  // `RenderedMarkdown` threads into `markdown()` (see that file's own doc):
  // `claude` is a REAL, distinct human account today, IN ADDITION to being a
  // well-known bot login (verified live) — with this PR's own confirmed
  // data (a `claude` thread comment authored by a real `User`, not a `Bot`)
  // wired through, her mention must link to her own profile, not the bot's
  // `apps/claude` page. Removing the argument from `DiffPane.tsx`'s
  // `RenderedMarkdown` would fall back to the well-known static list alone
  // and wrongly produce `apps/claude` here.
  it("resolves a mention using THIS PR's own participant data, not just the well-known-bots list", () => {
    resetUi();
    renderWithData(<CommentBody source="published" incarnation={null} text="cc @claude" />, {
      review: makeReview({
        threads: [
          makeThread({ comments: [makeComment({ author: "claude", authorIsBot: false })] }),
        ],
      }),
    });
    const mentionLink = document.querySelector("a.mention-link");
    expect(mentionLink?.textContent).toBe("@claude");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/claude");
  });

  it("builds a comment body's mentions and references on the Enterprise origin, and renders them as text with none", () => {
    for (const [origin, hrefs] of [
      [
        "https://ghe.example:8443",
        ["https://ghe.example:8443/octocat", "https://ghe.example:8443/cli/cli/issues/9"],
      ],
      [undefined, []],
    ] as const) {
      resetUi();
      const { container, unmount } = renderWithData(
        <CommentBody source="published" incarnation={null} text="cc @octocat, see cli/cli#9" />,
        { client: clientOnOrigin(origin) },
      );
      expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(
        hrefs,
      );
      expect(container.textContent).toContain("cc @octocat, see cli/cli#9");
      unmount();
    }
  });

  it("on an Enterprise origin, a built-in app links only once the PR's own author confirms it; unconfirmed it is text with no hover trigger", () => {
    const base = makeSession();
    for (const [pr, href] of [
      [base.pr, null],
      [
        {
          ...base.pr,
          author: "copilot",
          authorIsBot: true,
          authorUrl: "https://ghe.example:8443/apps/copilot-swe",
        },
        "https://ghe.example:8443/apps/copilot-swe",
      ],
      // A person named `copilot` opened the PR: a personal link, not the App's page.
      [{ ...base.pr, author: "copilot", authorIsBot: false }, "https://ghe.example:8443/copilot"],
    ] as const) {
      resetUi();
      const { container, unmount } = renderWithData(
        <CommentBody source="published" incarnation={null} text="cc @copilot" />,
        {
          client: clientOnOrigin("https://ghe.example:8443"),
          session: makeSession({ pr }),
        },
      );
      expect(container.textContent).toContain("cc @copilot");
      const anchor = container.querySelector("a");
      expect(anchor?.getAttribute("href") ?? null).toBe(href);
      expect(anchor?.classList.contains("mention-link") ?? false).toBe(href !== null);
      unmount();
    }
  });

  it("resolves a participant a review write just confirmed, even when the follow-up read fails", async () => {
    // Every read fails: the only source of the new participant is the write's own response.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("offline"))),
    );
    try {
      resetUi();
      const client = clientOnOrigin("https://github.com");
      const { container } = renderWithData(
        <CommentBody source="published" incarnation={null} text="cc @ci-bot" />,
        {
          client,
          review: emptyReview,
        },
      );
      const href = () => container.querySelector("a")?.getAttribute("href");
      expect(href()).toBe("https://github.com/ci-bot");
      await act(async () => {
        await runReviewMutation(client, fixtureRef, undefined, () =>
          Promise.resolve({
            ...emptyReview,
            conversation: [
              makeConversationComment({
                author: "ci-bot",
                authorIsBot: true,
                authorUrl: "https://github.com/apps/acme-ci",
              }),
            ],
          }),
        );
      });
      await waitFor(() => expect(href()).toBe("https://github.com/apps/acme-ci"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves mentions without a query observer per rendered comment", () => {
    // Participants are derived once at the app root: a mention resolver adds no session or
    // review observer of its own, however many render.
    expect(observersWith(50)).toBe(observersWith(0));
  });

  it("links a bot participant discovered on THIS pr to its own real GraphQL url, not the plain profile default", () => {
    resetUi();
    renderWithData(<CommentBody source="published" incarnation={null} text="cc @custom-ci-bot" />, {
      review: makeReview({
        conversation: [
          makeConversationComment({
            author: "custom-ci-bot",
            authorIsBot: true,
            authorUrl: "https://github.com/apps/custom-ci-bot",
          }),
        ],
      }),
    });
    const mentionLink = document.querySelector("a.mention-link");
    expect(mentionLink?.textContent).toBe("@custom-ci-bot");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/apps/custom-ci-bot");
  });
});

describe("sticky hunk headers are CSS-only", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("never sets inline transform/position styles on hunk rows (no JS sticky mechanism)", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    await waitFor(() => {
      expect(document.querySelector("tr.hunk-head")).toBeTruthy();
    });
    const pane = document.querySelector(".diff")!;
    fireEvent.scroll(pane, { target: { scrollTop: 300 } });
    for (const hunk of document.querySelectorAll<HTMLElement>("tr.hunk-head")) {
      expect(hunk.style.transform).toBe("");
      expect(hunk.style.position).toBe("");
      expect(hunk.style.zIndex).toBe("");
    }
  });
});

describe("reverted file banner", () => {
  it("renders a banner on top of the file when survivesToHead is false", async () => {
    const baseCommit = makeSession().commits[0]!;
    const session: SessionPayload = {
      ...makeSession(),
      commits: [
        {
          ...baseCommit,
          oid: "commit1",
          files: [
            {
              oldPath: "temp.png",
              path: "temp.png",
              status: "modified",
              additions: 10,
              deletions: 0,
              blob: "blob1",
              reviewed: false,
              generated: false,
              survivesToHead: false,
            },
          ],
        },
      ],
    };
    resetUi({
      scope: "commit1",
      path: "temp.png",
      booted: true,
      view: "unified",
      hideWhitespace: true,
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedSession(client, fixtureRef, session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(movesKey(fixtureRef, "unbound", "commit1", "hidden"), {
      // Detected between the commit's own sides, as the server resolves them.
      base: baseCommit.left,
      head: "commit1",
      moves: [],
      limited: false,
      skippedFiles: 0,
      skippedPaths: [],
    });
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "commit1", "temp.png", 3, true),
      diffAt(client, "commit1", {
        files: [
          {
            oldPath: "temp.png",
            path: "temp.png",
            displayPath: "temp.png",
            status: "modified",
            binary: true,
            hunks: [],
            additions: 0,
            deletions: 0,
          },
        ],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );
    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeTruthy();
      expect(screen.getByText(/This file was reverted or deleted in a later commit/)).toBeTruthy();
    });
  });
});

describe("adding comments on inactive left split panes in multiple split panes", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const renderMultiSplit = (view: "unified" | "split" = "unified") => {
    resetUi({
      pr: fixtureRef,
      scope: "head",
      path: "src/other.ts",
      booted: true,
      hideWhitespace: true,
      view,
      wrap: true,
      panels: {
        panels: [
          { id: "p1", path: "src/widget.ts", dir: null },
          { id: "p2", path: "src/other.ts", dir: null },
        ],
        active: "p2",
      },
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const session = makeSession();
    seedSession(client, fixtureRef, session);
    seedSession(queryClient, fixtureRef, session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), emptyMarks);
    queryClient.setQueryData(testMarksKey("head"), emptyMarks);
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      DIFF_WITH_CONTEXT,
    );
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/other.ts", 3, true),
      DIFF_WITH_CONTEXT,
    );

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    return render(<DiffPane panelId="p1" />, { wrapper });
  };

  it("clicking the comment button (+) on the inactive left pane activates it and opens composer", async () => {
    renderMultiSplit();
    expect(useUi.getState().panels.active).toBe("p2");
    expect(useUi.getState().path).toBe("src/other.ts");

    const commentBtn = (await actionStrip(7)).querySelector<HTMLElement>(
      'button[aria-label="Comment on this line"]',
    )!;
    fireEvent.click(commentBtn);

    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(composerHeading()).toBe("New comment on line R7");
    expect(screen.getByPlaceholderText("Leave a comment…")).toBeTruthy();
  });

  it("submitting a comment started from the left pane posts to that pane's file", async () => {
    renderMultiSplit();
    const fetchSpy = vi
      .fn()
      .mockResolvedValue({ ok: true, json: () => Promise.resolve(emptyReview) });
    vi.stubGlobal("fetch", fetchSpy);

    const commentBtn = (await actionStrip(7)).querySelector<HTMLElement>(
      'button[aria-label="Comment on this line"]',
    )!;
    fireEvent.click(commentBtn);

    const textarea = screen.getByPlaceholderText("Leave a comment…");
    fireEvent.change(textarea, { target: { value: "comment on left pane" } });
    fireEvent.click(screen.getByRole("button", { name: "Add single comment" }));

    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    const sent = jsonCommentBody(fetchSpy.mock.calls[0]?.[1]);
    expect(sent.body).toBe("comment on left pane");
    expect(fetchSpy.mock.calls[0]?.[0]).toContain("/review/comments");
  });

  it("clicking comment button (+) on the LEFT (deletion) side in split view on the inactive left pane opens composer", async () => {
    renderMultiSplit("split");
    expect(useUi.getState().panels.active).toBe("p2");

    const leftDelAction = (await actionStripFor("LEFT:4")).querySelector<HTMLElement>(
      'button[aria-label="Comment on this line"]',
    )!;
    fireEvent.click(leftDelAction);

    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(composerHeading()).toBe("New comment on line L4");
    expect(screen.getByPlaceholderText("Leave a comment…")).toBeTruthy();
  });

  it("clicking a line in the inactive left pane activates it and sets focus", () => {
    renderMultiSplit();
    expect(useUi.getState().panels.active).toBe("p2");

    const targetRow = document.querySelector('tr[data-right-key="RIGHT:7"]')!;
    fireEvent.click(targetRow);

    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:7");
    expect(targetRow.className).toContain("focus");
    // The focused row wears `data-pin` — one of `isPinned`'s DOM sources.
    expect(targetRow.getAttribute("data-pin")).toBe("true");
  });

  it("clicking the left deletion cell in split view on the inactive left pane focuses LEFT and activates panel", () => {
    renderMultiSplit("split");
    expect(useUi.getState().panels.active).toBe("p2");

    const leftDelCell = document.querySelector('td.code[data-side="LEFT"]')!;
    fireEvent.click(leftDelCell);

    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("LEFT:4");
  });

  it("dragging line selection in the inactive left pane activates it and opens multi-line composer on mouseup", () => {
    renderMultiSplit();
    expect(useUi.getState().panels.active).toBe("p2");

    fireEvent.mouseDown(gutterCell(7), { button: 0, buttons: 1 });
    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");

    fireEvent.mouseEnter(gutterCell(8), { buttons: 1 });
    fireEvent.mouseUp(gutterCell(8), { button: 0, buttons: 0 });

    expect(composerHeading()).toBe("New comment on lines R7–R8");
    expect(screen.getByPlaceholderText("Leave a comment…")).toBeTruthy();
  });

  it("clicking the note button (N) on the inactive left pane activates it and opens note form", async () => {
    renderMultiSplit();
    expect(useUi.getState().panels.active).toBe("p2");

    const noteBtn = (await actionStrip(7)).querySelector<HTMLElement>(
      'button[aria-label="Note this line"]',
    )!;
    fireEvent.click(noteBtn);

    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().noteForm).toEqual({
      side: "RIGHT",
      line: 7,
      path: "src/widget.ts",
      content: expect.any(String),
    });
    expect(document.querySelector("[data-note-form]")).toBeTruthy();
  });

  it("when focus is on the right pane, clicking add comment on the left pane opens for the left pane line, not the focused right line", async () => {
    renderMultiSplit();
    // Simulate right pane having focus and selection on line 8 of its file
    useUi.setState({
      panels: {
        panels: [
          { id: "p1", path: "src/widget.ts", dir: null },
          { id: "p2", path: "src/other.ts", dir: null },
        ],
        active: "p2",
      },
      path: "src/other.ts",
      focusLine: "RIGHT:8",
      lineSelection: { path: "src/other.ts", side: "RIGHT", anchor: 8, head: 8 },
    });

    expect(useUi.getState().panels.active).toBe("p2");
    expect(useUi.getState().focusLine).toBe("RIGHT:8");

    // Click comment button on line 7 of the left pane
    const commentBtn = (await actionStrip(7)).querySelector<HTMLElement>(
      'button[aria-label="Comment on this line"]',
    )!;
    fireEvent.click(commentBtn);

    // Left pane is activated, composer is on line 7 of left pane's file (NOT line 8 from right pane)
    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:7");
    expect(composerHeading()).toBe("New comment on line R7");
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 7,
      // The rows it was opened on, recorded on the target.
      revs: {
        left: "base-sha",
        right: "head-sha",
        leftCommit: null,
        leftPath: "src/widget.ts",
      },
    });
  });

  it("when both split panes show the same file, clicking add comment on left pane opens for clicked line, ignoring right pane focus", async () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      booted: true,
      hideWhitespace: true,
      view: "unified",
      wrap: true,
      panels: {
        panels: [
          { id: "p1", path: "src/widget.ts", dir: null },
          { id: "p2", path: "src/widget.ts", dir: null },
        ],
        active: "p2",
      },
      focusLine: "RIGHT:8",
      lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 8, head: 8 },
    });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    seedSession(client, fixtureRef, makeSession());
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      DIFF_WITH_CONTEXT,
    );

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

    render(<DiffPane panelId="p1" />, { wrapper });

    expect(useUi.getState().panels.active).toBe("p2");
    expect(useUi.getState().focusLine).toBe("RIGHT:8");

    // Click comment button on line 7 of left pane
    const commentBtn = (await actionStrip(7)).querySelector<HTMLElement>(
      'button[aria-label="Comment on this line"]',
    )!;
    fireEvent.click(commentBtn);

    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().focusLine).toBe("RIGHT:7");
    expect(composerHeading()).toBe("New comment on line R7");
    expect(useUi.getState().composer).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 7,
      // The rows it was opened on, recorded on the target.
      revs: {
        left: "base-sha",
        right: "head-sha",
        leftCommit: null,
        leftPath: "src/widget.ts",
      },
    });
  });

  it("clicking the mark button on an inactive left pane activates it and marks line reviewed for that file", async () => {
    renderMultiSplit();
    let posted: {
      changes: Array<{ path: string; side: string; start: number; end: number; on: boolean }>;
    } | null = null;
    const fetchSpy = vi.fn().mockImplementation((_url: string, opts: RequestInit) => {
      if (typeof opts?.body === "string") {
        try {
          posted = JSON.parse(opts.body);
        } catch {
          // ignore
        }
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            base: "base-sha",
            head: "head-sha",
            coverage: { "src/widget.ts": { newLines: [8], oldLines: [] } },
            files: [],
            summary: {
              total: 1,
              reviewed: 1,
              remaining: 0,
              size: { total: 2, reviewed: 1 },
              sizeExcludingGenerated: { total: 2, reviewed: 1 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
            },
            views: [],
            transactionId: "t1",
          }),
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    expect(useUi.getState().panels.active).toBe("p2");
    expect(useUi.getState().path).toBe("src/other.ts");

    // Line 8 is an 'add' line in DIFF_WITH_CONTEXT, so it has a mark button
    const row = document.querySelector('tr[data-right-key="RIGHT:8"]')!;
    const host = row.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const markBtn = host.querySelector<HTMLButtonElement>("button.mark-button")!;
    expect(markBtn).toBeTruthy();
    fireEvent.click(markBtn);

    // Left pane is activated and mark posted for src/widget.ts (not src/other.ts)
    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    await waitFor(() => {
      expect(posted?.changes).toContainEqual({
        path: "src/widget.ts",
        side: "RIGHT",
        start: 8,
        end: 8,
        on: true,
      });
    });
  });

  it("clicking the hunk checkbox on an inactive left pane activates it and toggles hunk reviewed for that file", async () => {
    renderMultiSplit();
    let posted: {
      changes: Array<{ path: string; side: string; start: number; end: number; on: boolean }>;
    } | null = null;
    const fetchSpy = vi.fn().mockImplementation((_url: string, opts: RequestInit) => {
      if (typeof opts?.body === "string") {
        try {
          posted = JSON.parse(opts.body);
        } catch {
          // ignore
        }
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            base: "base-sha",
            head: "head-sha",
            coverage: { "src/widget.ts": { newLines: [8], oldLines: [4] } },
            files: [],
            summary: {
              total: 1,
              reviewed: 1,
              remaining: 0,
              size: { total: 2, reviewed: 1 },
              sizeExcludingGenerated: { total: 2, reviewed: 1 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
            },
            views: [],
            transactionId: "t1",
          }),
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    expect(useUi.getState().panels.active).toBe("p2");

    const hunkCheck = document.querySelector<HTMLInputElement>("input.hunk-check")!;
    expect(hunkCheck).toBeTruthy();
    fireEvent.click(hunkCheck);

    // Left pane is activated and hunk marks posted for src/widget.ts
    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");
    await waitFor(() => {
      expect(posted?.changes).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: "src/widget.ts" })]),
      );
    });
  });

  it("dragging the mark button on an inactive left pane activates it and marks range reviewed", async () => {
    renderMultiSplit();
    const fetchSpy = vi.fn().mockImplementation(() => {
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            base: "base-sha",
            head: "head-sha",
            coverage: { "src/widget.ts": { newLines: [8], oldLines: [4] } },
            files: [],
            summary: {
              total: 1,
              reviewed: 1,
              remaining: 0,
              size: { total: 2, reviewed: 1 },
              sizeExcludingGenerated: { total: 2, reviewed: 1 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
            },
            views: [],
            transactionId: "t1",
          }),
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    expect(useUi.getState().panels.active).toBe("p2");

    const row = document.querySelector('tr[data-right-key="RIGHT:8"]')!;
    const host = row.querySelector<HTMLElement>("[data-action-host]")!;
    fireEvent.pointerOver(host);
    await frame();
    const markBtn = host.querySelector<HTMLButtonElement>("button.mark-button")!;
    fireEvent.pointerDown(markBtn, { button: 0, buttons: 1, pointerId: 1 });

    expect(useUi.getState().panels.active).toBe("p1");
    expect(useUi.getState().path).toBe("src/widget.ts");

    fireEvent.pointerUp(window, { button: 0, buttons: 0, pointerId: 1 });
  });
});

/** Clicks the single anchor inside a rendered comment body. Returns false when
 * the handler called `preventDefault` — i.e. when purr claimed the link. */
const clickCommentLink = (): boolean => {
  const link = document.querySelector("a");
  if (!link) throw new Error("no link rendered");
  return fireEvent.click(link, { bubbles: true, button: 0 });
};

// `makeSession()` already carries commit `c1oid` and the file `src/widget.ts`,
// which is exactly the shape a permalink into this PR would cite. An EXACT rev
// match resolves whatever its length; the seven-character minimum in
// `resolveCommentLink` governs abbreviated PREFIX matches only.
const blobPermalink = (path: string, repo = "octo/purr", rev = "c1oid"): string =>
  `see https://github.com/${repo}/blob/${rev}/${path}#L42`;

describe("CommentBody in-purr link navigation", () => {
  it("sends a blob permalink in this PR to the file and line, in-app", () => {
    resetUi();
    renderWithData(
      <CommentBody source="published" incarnation={null} text={blobPermalink("src/widget.ts")} />,
    );
    expect(clickCommentLink()).toBe(false);
    // `focusLine` is a line KEY on the RIGHT (new) side — a permalink cites the
    // file's contents at a revision, not the pre-change text.
    expect(useUi.getState().focusLine).toBe("RIGHT:42");
  });

  it("opens a file the PR didn't change in the file view at that commit and line", async () => {
    resetUi();
    // No diff section to land on, so purr's read-only file view at the cited commit (§5.9).
    renderWithData(
      <CommentBody source="published" incarnation={null} text={blobPermalink("src/absent.ts")} />,
    );
    expect(clickCommentLink()).toBe(false);
    await waitFor(() =>
      expect(useUi.getState().panels.panels).toContainEqual(
        expect.objectContaining({ kind: "blob", path: "src/absent.ts", rev: "c1oid", line: 42 }),
      ),
    );
  });

  it("opens a file at the PR's base in the file view there, even one the PR changes", async () => {
    resetUi();
    renderWithData(
      <CommentBody
        source="published"
        incarnation={null}
        text={blobPermalink("src/widget.ts", "octo/purr", "base-sha")}
      />,
    );
    expect(clickCommentLink()).toBe(false);
    await waitFor(() =>
      expect(useUi.getState().panels.panels).toContainEqual(
        expect.objectContaining({ kind: "blob", path: "src/widget.ts", rev: "base-sha", line: 42 }),
      ),
    );
  });

  it("leaves a modifier click on a file the PR didn't change to the browser", () => {
    resetUi();
    renderWithData(
      <CommentBody source="published" incarnation={null} text={blobPermalink("src/absent.ts")} />,
    );
    const link = document.querySelector("a")!;
    expect(fireEvent.click(link, { bubbles: true, button: 0, metaKey: true })).toBe(true);
    expect(useUi.getState().panels.panels.some((panel) => panel.kind === "blob")).toBe(false);
  });

  it("leaves a link purr cannot service alone, so the browser follows it", () => {
    resetUi();
    // Same shape, but at a commit outside this PR: nothing may be intercepted.
    renderWithData(
      <CommentBody
        source="published"
        incarnation={null}
        text={blobPermalink("src/absent.ts", "octo/purr", "deadbeef0")}
      />,
    );
    expect(clickCommentLink()).toBe(true);
    expect(useUi.getState().focusLine).toBeNull();
  });

  it("marks a link purr will handle, so the behaviour is visible before the click", () => {
    // Without a marker, whether a link navigates in-app or leaves for GitHub is
    // invisible until it is clicked. The class is applied AFTER render rather
    // than baked into the markup: the decision depends on session data, and
    // making `markdown()` depend on that would re-render every comment body
    // whenever commits or files refetch.
    resetUi();
    renderWithData(
      <CommentBody source="published" incarnation={null} text={blobPermalink("src/widget.ts")} />,
    );
    expect(document.querySelector("a")?.classList.contains("in-purr-link")).toBe(true);
  });

  it("does not mark a link it will not handle", () => {
    resetUi();
    renderWithData(
      <CommentBody
        source="published"
        incarnation={null}
        text={blobPermalink("src/absent.ts", "octo/purr", "deadbeef0")}
      />,
    );
    expect(document.querySelector("a")?.classList.contains("in-purr-link")).toBe(false);
  });

  it("leaves a link to another repository alone", () => {
    resetUi();
    renderWithData(
      <CommentBody
        source="published"
        incarnation={null}
        text={blobPermalink("src/widget.ts", "other/repo")}
      />,
    );
    expect(clickCommentLink()).toBe(true);
    expect(useUi.getState().focusLine).toBeNull();
  });
});

describe("CommentBody renders long bodies in full", () => {
  // A long body used to be hidden behind a `<details>` whose `<summary>` was the
  // first 180 characters of RAW markdown. That had three problems at once: the
  // preview was unrendered source, `<summary>` stays visible when a `<details>`
  // is open so the raw preview and the rendered body showed together, and a PR
  // description — which GitHub always renders in full — was collapsed by it.
  const longBody = `${"#".repeat(1)} Heading\n\n${"Some prose about the change. ".repeat(40)}\n\n\`inline\``;

  it("renders markdown immediately, with no collapse to click through", () => {
    resetUi();
    renderWithData(<CommentBody source="published" incarnation={null} text={longBody} />);
    expect(document.querySelector("details")).toBeNull();
    expect(document.querySelector(".comment-body h1")?.textContent).toBe("Heading");
    expect(document.querySelector(".comment-body code")?.textContent).toBe("inline");
  });

  it("does not show raw markdown source alongside the rendered body", () => {
    resetUi();
    renderWithData(<CommentBody source="published" incarnation={null} text={longBody} />);
    expect(document.body.textContent).not.toContain("# Heading");
    expect(document.body.textContent).not.toContain("show all");
  });
});

const hover = (element: Element): void => {
  vi.useFakeTimers();
  fireEvent.mouseEnter(element);
  act(() => {
    vi.advanceTimersByTime(400);
  });
};

describe("ScopeContextBanner", () => {
  beforeEach(() => resetUi());
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the range endpoint tooltip and the replayed tooltip for a replayed range scope", () => {
    const fromSha = "a".repeat(40);
    const toSha = "b".repeat(40);
    const scope = `${fromSha}..${toSha}`;
    resetUi({ scope });
    const session = {
      ...makeSession({
        commits: [
          makeCommit({ oid: fromSha, short: "aaaaaaa" }),
          makeCommit({ oid: toSha, short: "bbbbbbb" }),
        ],
      }),
      ranges: {
        [scope]: {
          ...makeRangeView({ from: fromSha, to: toSha }),
          baseline: "replayed" as const,
          resolution: "fixture-replayed",
        },
      },
    };
    const { container } = renderWithData(<ScopeContextBanner scope={scope} />, { session });

    // Check replayed icon and tooltip
    const icon = container.querySelector('[data-pr-relative="replayed"]');
    expect(icon).not.toBeNull();
    hover(icon!);
    expect(document.body.textContent).toContain(
      "Only this PR's changes. Changes merged in from main are hidden.",
    );

    // Check endpoint tooltip
    const rangeText = screen.getByText(/Showing changes from/);
    hover(rangeText);
    expect(document.body.textContent).toContain("changes from aaaaaaa's parent to bbbbbbb");
  });

  it("shows the approximate note for an approximate range scope", () => {
    const fromSha = "a".repeat(40);
    const toSha = "b".repeat(40);
    const scope = `${fromSha}..${toSha}`;
    resetUi({ scope });
    const session = {
      ...makeSession({
        commits: [
          makeCommit({ oid: fromSha, short: "aaaaaaa" }),
          makeCommit({ oid: toSha, short: "bbbbbbb" }),
        ],
      }),
      ranges: {
        [scope]: {
          ...makeRangeView({ from: fromSha, to: toSha }),
          baseline: "approximate" as const,
          resolution: "fixture-approximate",
          baselineReason: "conflict" as const,
        },
      },
    };
    const { container } = renderWithData(<ScopeContextBanner scope={scope} />, { session });
    expect(container.querySelectorAll('[data-pr-relative="replayed"]').length).toBe(0);
    expect(container.textContent).toContain("may include changes from the base");
  });

  it("renders combined range churn on a range scope", () => {
    const fromSha = "a".repeat(40);
    const toSha = "b".repeat(40);
    const scope = `${fromSha}..${toSha}`;
    resetUi({ scope });
    const session = {
      ...makeSession({
        commits: [
          makeCommit({ oid: fromSha, short: "aaaaaaa" }),
          makeCommit({ oid: toSha, short: "bbbbbbb" }),
        ],
      }),
      ranges: {
        [scope]: {
          ...makeRangeView({ from: fromSha, to: toSha }),
          churn: {
            handwritten: { additions: 5, deletions: 2 },
            generated: { additions: 3, deletions: 1, totalFiles: 1, files: [] },
            suffixes: [],
          },
        },
      },
    };
    renderWithData(<ScopeContextBanner scope={scope} />, { session });
    expect(screen.getByText("+8")).toBeTruthy();
    expect(screen.getByText("−3")).toBeTruthy();
  });

  it("renders a banner with 'Back to All changes' (and no 'Compare with HEAD') when viewing the tip commit directly", () => {
    const headOid = "b".repeat(40);
    resetUi({ scope: headOid });
    const session = makeSession({
      head: headOid,
      commits: [
        makeCommit({ oid: "a".repeat(40), short: "aaaaaaa", subject: "first" }),
        makeCommit({ oid: headOid, short: "bbbbbbb", subject: "tip commit" }),
      ],
    });
    renderWithData(<ScopeContextBanner scope={headOid} />, { session });
    expect(screen.getByText(/Viewing commit/)).toBeTruthy();
    expect(screen.getByText("bbbbbbb")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Compare with HEAD" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to All changes" }));
    expect(useUi.getState().scope).toBe("head");
  });
});

// A line's blame is a popover on its row's B button, and lives exactly as
// long as that row: a blame whose row is not in the pane closes, rather than
// holding the hover strip on a row that is not there.
describe("a line blame lives as long as its row", () => {
  const ADDED_ONLY = {
    // The head scope's revs, as makeSession() names them.
    revs: { left: "base-sha", right: "head-sha" },
    whitespaceOnly: false,
    files: [
      {
        oldPath: null,
        path: "src/widget.ts",
        displayPath: "src/widget.ts",
        oldBlob: null,
        newBlob: "new-blob",
        status: "added",
        binary: false,
        additions: 2,
        deletions: 0,
        hunks: [
          {
            header: "@@ -0,0 +1,2 @@",
            oldStart: 0,
            newStart: 1,
            lines: [
              { type: "add", oldNumber: null, newNumber: 1, text: "one" },
              { type: "add", oldNumber: null, newNumber: 2, text: "two" },
            ],
          },
        ],
      },
    ],
  };

  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );
  afterEach(() => vi.unstubAllGlobals());

  // A diff that only adds (a root commit's) has no LEFT rows: a LEFT target
  // carried over from another scope has no row here, opens nothing, asks for
  // no blame, and does not hold the hover strip.
  it("a LEFT target on a diff that only adds closes on hover, and the row's own actions show", async () => {
    useUi.setState({
      blamePanelOpen: true,
      blameTarget: { path: "src/widget.ts", side: "LEFT", line: 1 },
    });
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        asked.push(input);
        return Promise.reject(new Error("offline"));
      }),
    );
    renderDiffPane(ADDED_ONLY);
    await frame();
    expect(document.querySelector("tr[data-left-key]")).toBeNull();
    const row = document.querySelector('tr[data-right-key="RIGHT:1"]')!;
    fireEvent.pointerOver(row.querySelector<HTMLElement>("[data-action-host]")!);
    await frame();
    expect(useUi.getState().blamePanelOpen).toBe(false);
    // The added line's own actions: one Blame, for its RIGHT side.
    expect(screen.getAllByRole("button", { name: "Blame this line" })).toHaveLength(1);
    expect(document.querySelector("[data-blame-popover]")).toBeNull();
    expect(asked.filter((url) => url.includes("/blame"))).toEqual([]);
  });

  // `j`/`k` switch the file without touching the popover: the blamed row
  // leaves the pane, and the blame closes with it.
  it("an open line blame closes when its row leaves the pane", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline"))),
    );
    renderDiffPane(ADDED_ONLY);
    await frame();
    const row = document.querySelector('tr[data-right-key="RIGHT:1"]')!;
    fireEvent.pointerOver(row.querySelector<HTMLElement>("[data-action-host]")!);
    await frame();
    fireEvent.click(screen.getByRole("button", { name: "Blame this line" }));
    await frame();
    expect(useUi.getState().blamePanelOpen).toBe(true);
    // Another file, whose diff is not loaded: this file's rows leave the pane.
    act(() => {
      useUi.setState({ path: "README.md" });
    });
    await waitFor(() => expect(useUi.getState().blamePanelOpen).toBe(false));
  });

  it("moves context updates its error after a fast failed refetch", async () => {
    const one = "a".repeat(40);
    const two = "b".repeat(40);
    const path = "src/widget.ts";
    const pr = fixtureRef;
    resetUi({ pr, scope: one, path, booted: true, hideWhitespace: false, view: "unified" });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const file = makeFile(path);
    client.setQueryData(
      sessionQuery(pr).queryKey,
      makeSession({
        snapshotId: "A",
        commits: [makeCommit({ oid: one, files: [file] }), makeCommit({ oid: two, files: [file] })],
      }),
    );
    client.setQueryData(reviewKey(pr), emptyReview);
    client.setQueryData(notesKey(pr, "A"), emptyNotes);
    const diff = {
      files: [
        {
          path,
          displayPath: path,
          oldPath: path,
          oldBlob: null,
          newBlob: null,
          status: "modified" as const,
          binary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: [{ type: "add" as const, oldNumber: null, newNumber: 1, text: "x" }],
            },
          ],
        },
      ],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    };
    for (const [scope, message] of [
      [one, "first-error"],
      [two, "second-error"],
    ] as const) {
      client.setQueryData(diffKey(pr, "A", scope, path, 3, false), diff);
      client.setQueryData(marksKey(pr, "A", scope, "shown"), emptyMarks);
      await client
        .fetchQuery({
          ...movesQuery(pr, "A", scope),
          queryFn: async () => {
            throw new Error(message);
          },
          retry: false,
        })
        .catch(() => {});
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const w = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const h = render(createElement(DiffPane), { wrapper: w });
    try {
      await waitFor(() => expect(screen.queryByText(/first-error/)).not.toBeNull());
      await act(async () => {
        await client
          .fetchQuery({
            ...movesQuery(pr, "A", one),
            queryFn: async () => {
              throw new Error("second-error");
            },
            retry: false,
            staleTime: 0,
          })
          .catch(() => {});
      });
      await waitFor(() => expect(screen.queryByText(/second-error/)).not.toBeNull());
    } finally {
      h.unmount();
      cleanup();
      client.clear();
      vi.unstubAllGlobals();
    }
  });
});

describe("DiffPane write rows name the identity", () => {
  beforeEach(() => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    acting.login = "jane";
  });
  afterEach(() => {
    acting.login = null;
    vi.unstubAllGlobals();
  });

  it("the line composer says 'as @jane' once", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("RIGHT", 7));
    expect(screen.getAllByText("as @jane")).toHaveLength(1);
  });

  it("the file composer says 'as @jane' once", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openFileComposer("src/widget.ts"));
    expect(screen.getAllByText("as @jane")).toHaveLength(1);
  });

  it("a thread's reply row and its open reply box each say 'as @jane' once", () => {
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      makeReview({ threads: [makeThread({ line: 8, originalLine: 8 })] }),
    );
    const actions = document.querySelector<HTMLElement>("[data-thread-actions]")!;
    expect(within(actions).getAllByText("as @jane")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const box = document.querySelector<HTMLElement>("[data-reply-box]")!;
    expect(within(box).getAllByText("as @jane")).toHaveLength(1);
  });

  it("no composer or reply row has a caption while signed out", () => {
    acting.login = null;
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      makeReview({ threads: [makeThread({ line: 8, originalLine: 8 })] }),
    );
    act(() => openComposer("RIGHT", 7));
    act(() => openFileComposer("src/widget.ts"));
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(screen.queryByText(/^as @/)).toBeNull();
  });
});
