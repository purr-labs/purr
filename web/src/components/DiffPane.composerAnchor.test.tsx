// F4: the composer posts HEAD line numbers, whatever scope it is opened in.
// GitHub anchors every review comment at the PR head; a row of a commit
// scope's diff is numbered in THAT commit's blob, so posting its number as-is
// recorded the wrong line — and, under content placement, the new thread then
// appeared on a different row than the one clicked. The composer now
// translates through the same blob line map (`resolveCommentAnchor`), and
// anchors content head no longer has at the earlier commit that has it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { LineMapPayload, MarksPayload, ReviewPayload, WhitespaceMode } from "@purr/api-types";
import { MULTI_LINE_AT_COMMIT_REFUSAL, SINGLE_WHILE_PENDING_REFUSAL } from "@purr/api-types";

import { NOT_AT_HEAD_FILE_TOAST, NOT_AT_HEAD_TOAST, SESSION_LOADING_TOAST } from "../actions.ts";
import { diffKey, marksKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  linearCommits,
  makeFile,
  makeRangeView,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
  seedRangeView,
  diffAt,
  testRef,
} from "../test/fixtures.tsx";
import { lineDraftKey, openFileComposer, openTab, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const testMarksKey = (scope: string, ws?: WhitespaceMode) => {
  const mode = ws ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  return marksKey(fixtureRef, "unbound", scope, mode);
};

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
  revs: { left: "base-sha", right: "head-sha" },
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
      fileCount: 1,
      mode: "shown" as const,
      checks: null,
      left: "parent",
      baseline: "exact" as const,
      resolution: "fixture-exact",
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

/** The JSON body of a stubbed request — our own `JSON.stringify` output. */
const parseBody = (init?: RequestInit): Record<string, unknown> => {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  // oxlint-disable-next-line no-unsafe-type-assertion -- test-side parse of our own JSON body
  return JSON.parse(raw) as Record<string, unknown>;
};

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
      if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
        const body = parseBody(init);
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
      if (url.includes("/marks")) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              base: "base-sha",
              head: "head-sha",
              coverage: {},
              mode: "hidden",
              stamp: { epoch: 1, revision: 1 },
              complete: true,
              identity: "",
            }),
        });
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
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(testMarksKey(C1), {
    base: "base-sha",
    head: "head-sha",
    coverage: {},
    mode: "hidden",
    stamp: { epoch: 1, revision: 1 },
    complete: true,
    identity: "",
  });
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", C1, PATH, 3, true),
    diffAt(queryClient, C1, C1_DIFF),
  );
  render(<DiffPane />, { wrapper });
};

const frame = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  });

const commentButtonOnRow = async (rightKey: string): Promise<HTMLElement> => {
  const row = document.querySelector(`tr[data-right-key="${rightKey}"]`);
  const host = row?.querySelector<HTMLElement>("[data-action-host]");
  if (!host) throw new Error(`no action host on ${rightKey}`);
  fireEvent.pointerOver(host);
  await frame();
  const button = host.querySelector<HTMLElement>("button.comment-button");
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
    fireEvent.click(await commentButtonOnRow("RIGHT:5"));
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

  it("anchors a row head no longer has at the commit that has it — the scope's own commit, as a RIGHT line", async () => {
    const posted: Posted[] = [];
    stubFetch(posted);
    renderInCommitScope();
    await screen.findByText("doomed");
    fireEvent.click(await commentButtonOnRow("RIGHT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "on a line head no longer has" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    // Numbered in C1's own blob, where the content is — not refused, not moved.
    expect(posted[0]!.body).toMatchObject({ path: PATH, side: "RIGHT", line: 6, commit: C1 });
    expect(useUi.getState().toast).toBeNull();
  });
});

/* ------------------------------------- deleted rows of a later commit */

const C0 = "c0oid";
const C2_LATER = "c2later";

/** C0 adds "only-at-c0" (line 6); C2 deletes it again. It exists at neither base nor head. */
const deleteSession = makeSession({
  base: "base-sha",
  head: "head-sha",
  commits: linearCommits(
    "base-sha",
    [C0, C2_LATER].map((oid) => ({
      oid,
      short: oid,
      author: "octocat",
      date: "2026-08-30",
      subject: oid,
      body: "",
      files: [makeFile(PATH, { blob: `blob-at-${oid}` })],
      reviewedCount: 0,
      fileCount: 1,
      mode: "shown" as const,
      checks: null,
      left: oid === C0 ? "base-sha" : `${oid}^`,
      baseline: "exact" as const,
      resolution: "fixture-exact",
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    })),
  ),
  headFiles: [makeFile(PATH, { blob: "blob-at-head" })],
});

const diffOf = (
  lines: { type: string; oldNumber: number | null; newNumber: number | null; text: string }[],
) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 0,
      deletions: 1,
      hunks: [{ header: "", oldStart: 5, newStart: 5, lines }],
    },
  ],
});

/** C2's diff (C0..C2): C0's lines 5-7, the middle one deleted. */
const C2_DIFF = diffOf([
  { type: "del", oldNumber: 5, newNumber: null, text: "also-only-at-c0" },
  { type: "del", oldNumber: 6, newNumber: null, text: "only-at-c0" },
  { type: "context", oldNumber: 7, newNumber: 5, text: "kept" },
]);

/** C0's diff (base..C0): the lines added. Its LEFT side is the base. */
const C0_DIFF = diffOf([
  { type: "del", oldNumber: 5, newNumber: null, text: "base-only" },
  { type: "add", oldNumber: null, newNumber: 5, text: "also-only-at-c0" },
]);

/** Base lacks C0's lines 5-6, and C0's parent IS the base: C0^ lines 5.. are base lines. */
const NOTHING_SURVIVES: LineMapPayload = {
  status: "mapped",
  hunks: [{ fromStart: 5, fromCount: 2, toStart: 4, toCount: 0 }],
};

const hiddenMarks: MarksPayload = {
  base: "base-sha",
  head: "head-sha",
  coverage: {},
  mode: "hidden",
  stamp: { epoch: 1, revision: 1 },
  complete: true,
  identity: "",
};

const stubDeleteFetch = (posted: Posted[], pending: ReviewPayload["pending"]): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url.includes("/linemap?")) {
        const from = new URL(url, "http://x").searchParams.get("from");
        // C0^ IS the base: identity for C0's left side, gone for C2's.
        const payload = from === `${C0}^` ? { status: "same", hunks: [] } : NOTHING_SURVIVES;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
      }
      if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
        posted.push({ url, body: parseBody(init) });
      }
      if (url.includes("/marks")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(hiddenMarks) });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeReview({ pending })),
      });
    }),
  );
};

const renderDeleteScope = (
  scope: string,
  diff: unknown,
  pending: ReviewPayload["pending"],
): void => {
  queryClient.setQueryData(sessionKey(fixtureRef), deleteSession);
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ pending }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(testMarksKey(scope), hiddenMarks);
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", scope, PATH, 3, true),
    diffAt(queryClient, scope, diff),
  );
  render(<DiffPane />, { wrapper });
};

const commentButtonOnLeftRow = async (leftKey: string): Promise<HTMLElement> => {
  const row = document.querySelector(`tr[data-left-key="${leftKey}"]`);
  const host = row?.querySelector<HTMLElement>("[data-action-host]");
  if (!host) throw new Error(`no action host on ${leftKey}`);
  fireEvent.pointerOver(host);
  await frame();
  const button = host.querySelector<HTMLElement>("button.comment-button");
  if (!button) throw new Error(`no comment button on ${leftKey}`);
  return button;
};

const PENDING = { id: "PRR_1", body: "" };

describe("composer on content a later commit deletes, head never has", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("a deleted row posts at the commit's PARENT, where it is a RIGHT line of that commit", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    stubDeleteFetch(posted, null);
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "why was this dropped?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]!.body).toMatchObject({
      path: PATH,
      side: "RIGHT",
      line: 6,
      commit: `${C2_LATER}^`,
    });
    expect(useUi.getState().toast).toBeNull();
  });

  it("a range there can't JOIN a started review: both buttons are withheld, with what does work", async () => {
    resetUi({
      scope: C2_LATER,
      path: PATH,
      hideWhitespace: true,
      booted: true,
      view: "unified",
      composer: { path: PATH, side: "LEFT", line: 6, startLine: 5 },
    });
    const posted: Posted[] = [];
    stubDeleteFetch(posted, PENDING);
    renderDeleteScope(C2_LATER, C2_DIFF, PENDING);
    await screen.findByText("only-at-c0");
    // Re-queried each time: a disabled button is re-wrapped (Tooltip's disabled-trigger wrap).
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Add review comment" })).toHaveProperty(
        "disabled",
        true,
      ),
    );
    // A single comment is no way out: GitHub refuses those while a review is pending.
    expect(screen.getByRole("button", { name: "Add single comment" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByText(MULTI_LINE_AT_COMMIT_REFUSAL)).toBeTruthy();
    fireEvent.keyDown(screen.getByPlaceholderText("Leave a comment…"), {
      key: "Enter",
      metaKey: true,
    });
    await act(async () => {});
    expect(posted).toEqual([]);
  });

  it("the same range with no review started yet may start one (GitHub accepts it there)", async () => {
    resetUi({
      scope: C2_LATER,
      path: PATH,
      hideWhitespace: true,
      booted: true,
      view: "unified",
      composer: { path: PATH, side: "LEFT", line: 6, startLine: 5 },
    });
    const posted: Posted[] = [];
    stubDeleteFetch(posted, null);
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "this whole block" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]!.body).toMatchObject({ startLine: 5, line: 6, commit: `${C2_LATER}^` });
    expect(posted[0]!.body.mode).toBe("review");
  });

  it("the first commit's deleted row is a base line — posted at head's LEFT side as before", async () => {
    resetUi({ scope: C0, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    stubDeleteFetch(posted, null);
    renderDeleteScope(C0, C0_DIFF, null);
    // The line's text is split by its intraline mark, so wait on the pane's text.
    await waitFor(() => expect(document.body.textContent).toContain("base-only"));
    fireEvent.click(await commentButtonOnLeftRow("LEFT:5"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "a base line" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]!.body).toMatchObject({ side: "LEFT", line: 5 });
    expect(posted[0]!.body.commit).toBeUndefined();
  });

  it("an anchor that changes underneath the click (session gone) is refused at submit — no POST, an honest toast", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    stubDeleteFetch(posted, null);
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "x" },
    });
    act(() => queryClient.removeQueries({ queryKey: sessionKey(fixtureRef) }));
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toBe(SESSION_LOADING_TOAST));
    expect(posted).toEqual([]);
  });
});

/* ------------------------------------------------- file-level composer */

const C2 = "c2oid";
const OLD = "src/old.ts";
const NEW = "src/new.ts";

const commitView = (oid: string, files: ReturnType<typeof makeFile>[]) => ({
  oid,
  short: oid,
  author: "octocat",
  date: "2026-08-30",
  subject: oid,
  body: "",
  files,
  reviewedCount: 0,
  fileCount: files.length,
  mode: "shown" as const,
  checks: null,
  left: `${oid}^`,
  baseline: "exact" as const,
  resolution: "fixture-exact",
  churn: {
    handwritten: { additions: 0, deletions: 0 },
    generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
    suffixes: [],
  },
});

/** C1 adds src/old.ts and src/gone.ts; C2 renames old→new and deletes gone. Head = C2. */
const renameSession = makeSession({
  base: "base-sha",
  head: "head-sha",
  commits: [
    commitView(C1, [
      makeFile(OLD, { status: "added", blob: "b-old" }),
      makeFile("src/gone.ts", { status: "added", blob: "b-gone" }),
    ]),
    commitView(C2, [
      makeFile(NEW, { status: "renamed", oldPath: OLD, blob: "b-old" }),
      makeFile("src/gone.ts", { status: "removed", blob: "absent" }),
    ]),
  ],
  // At head the PR adds src/new.ts; src/gone.ts is not in base..head at all.
  headFiles: [makeFile(NEW, { status: "added", oldPath: NEW, blob: "b-old" })],
});

const c1DiffFor = (path: string) => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: null,
      path,
      displayPath: path,
      status: "added",
      binary: false,
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: [{ type: "add", oldNumber: null, newNumber: 1, text: "hello" }],
        },
      ],
    },
  ],
});

const stubPostCapture = (posted: Posted[]): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
        posted.push({ url, body: parseBody(init) });
      }
      if (url.includes("/marks")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(hiddenMarks) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
    }),
  );
};

const renderFileInC1 = (path: string): void => {
  queryClient.setQueryData(sessionKey(fixtureRef), renameSession);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(testMarksKey(C1), hiddenMarks);
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", C1, path, 3, true),
    diffAt(queryClient, C1, c1DiffFor(path)),
  );
  render(<DiffPane />, { wrapper });
};

describe("file-level composer posts the HEAD path from a commit scope", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("from the pre-rename scope, a file comment on src/old.ts posts under src/new.ts", async () => {
    resetUi({ scope: C1, path: OLD, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    stubPostCapture(posted);
    renderFileInC1(OLD);
    await screen.findByText("hello");
    act(() => openFileComposer(OLD));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment on the whole file…"), {
      target: { value: "whole-file note from C1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]!.body).toEqual({
      path: NEW,
      subjectType: "FILE",
      body: "whole-file note from C1",
      mode: "review",
    });
    await waitFor(() => expect(useUi.getState().fileComposerPath).toBeNull());
  });

  it("refuses a file that is not in the PR's current diff at all — no POST, toast, draft kept", async () => {
    resetUi({
      scope: C1,
      path: "src/gone.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const posted: Posted[] = [];
    stubPostCapture(posted);
    renderFileInC1("src/gone.ts");
    await screen.findByText("hello");
    act(() => openFileComposer("src/gone.ts"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment on the whole file…"), {
      target: { value: "on a file head no longer has" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toBe(NOT_AT_HEAD_FILE_TOAST));
    expect(posted).toEqual([]);
    expect(useUi.getState().fileComposerPath).toBe("src/gone.ts");
  });
});

/* ------------------------------------------ a post that doesn't go up */

describe("a comment that doesn't post stays a draft, and says why where the text is", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  const WITHDRAWN =
    "GitHub put this comment on a different line than the one you chose, so purr took it back.";

  it("a failed post keeps the text as a draft — closing and reopening the composer brings it back", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/linemap?")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(NOTHING_SURVIVES) });
        }
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: () => Promise.resolve({ error: WITHDRAWN }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "keep me" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(WITHDRAWN);
    expect(alert.textContent).toContain("still here as a draft");
    // Closed and reopened: the text is back.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByPlaceholderText("Leave a comment…")).toBeNull());
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    expect(screen.getByPlaceholderText<HTMLTextAreaElement>("Leave a comment…").value).toBe(
      "keep me",
    );
  });

  it("a post refused at submit (the anchor changed underneath) is kept as a draft, with the reason inline", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    stubDeleteFetch(posted, null);
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "refused but kept" },
    });
    act(() => queryClient.removeQueries({ queryKey: sessionKey(fixtureRef) }));
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    expect((await screen.findByRole("alert")).textContent).toContain(SESSION_LOADING_TOAST);
    expect(useUi.getState().drafts[lineDraftKey(PATH, "LEFT", 6, undefined)]).toBe(
      "refused but kept",
    );
    expect(posted).toEqual([]);
  });

  it("while a review is pending, Add single comment is withheld (GitHub refuses it) — at head too", async () => {
    resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    stubDeleteFetch(posted, PENDING);
    renderDeleteScope("head", C2_DIFF, PENDING);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    expect(screen.getByRole("button", { name: "Add single comment" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("button", { name: "Add review comment" })).toHaveProperty(
      "disabled",
      false,
    );
    expect(SINGLE_WHILE_PENDING_REFUSAL).toMatch(/review is in progress/);
  });

  it("a composer closed WHILE its post is in flight still gets its draft back when the post fails", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    let failPost: (() => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/linemap?")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(NOTHING_SURVIVES) });
        }
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          return new Promise((resolve) => {
            failPost = () =>
              resolve({
                ok: false,
                status: 500,
                json: () => Promise.resolve({ error: "boom" }),
              });
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "survive the unmount" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(failPost).not.toBeNull());
    // The composer goes away mid-post (a scope switch, `j`, …).
    act(() => useUi.setState({ composer: null }));
    await waitFor(() => expect(screen.queryByPlaceholderText("Leave a comment…")).toBeNull());
    await act(async () => failPost!());
    await waitFor(() =>
      expect(useUi.getState().drafts[lineDraftKey(PATH, "LEFT", 6, undefined)]).toBe(
        "survive the unmount",
      ),
    );
  });

  it("a line map that fails to load is a failed post like any other: reason inline, draft kept", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    let maps = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/linemap?")) {
          maps++;
          return Promise.resolve({
            ok: false,
            status: 500,
            json: () => Promise.resolve({ error: "linemap exploded" }),
          });
        }
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          posted.push({ url, body: parseBody(init) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "map failed" },
    });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(maps).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(posted).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6999);
    });
    expect(maps).toBe(3);
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(maps).toBe(4);
    vi.useRealTimers();
    expect((await screen.findByRole("alert")).textContent).toContain("linemap exploded");
    expect(useUi.getState().drafts[lineDraftKey(PATH, "LEFT", 6, undefined)]).toBe("map failed");
    expect(posted).toEqual([]);
  });

  it("a line map that fails with a terminal 422 fails immediately without transient retries: reason inline, draft kept", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    let maps = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/linemap?")) {
          maps++;
          return Promise.resolve({
            ok: false,
            status: 422,
            json: () => Promise.resolve({ error: "linemap unprocessable" }),
          });
        }
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          posted.push({ url, body: parseBody(init) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "map terminal" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    expect((await screen.findByRole("alert")).textContent).toContain("linemap unprocessable");
    expect(maps).toBe(1);
    expect(useUi.getState().drafts[lineDraftKey(PATH, "LEFT", 6, undefined)]).toBe("map terminal");
    expect(posted).toEqual([]);
  });

  it("a post that fails after switching to ANOTHER PR restores the draft into its own PR, not the active one", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    let failPost: (() => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/linemap?")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(NOTHING_SURVIVES) });
        }
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          return new Promise((resolve) => {
            failPost = () =>
              resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: "boom" }) });
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "belongs to PR 7" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(failPost).not.toBeNull());
    const key = lineDraftKey(PATH, "LEFT", 6, undefined);
    const other = testRef(8);
    act(() => openTab(other));
    act(() => useUi.setState({ drafts: { [key]: "PR 8's own draft" } }));
    await act(async () => failPost!());
    // PR 8's draft on the same anchor is untouched…
    await waitFor(() => expect(useUi.getState().stash[fixtureRef.locator]).toBeDefined());
    expect(useUi.getState().drafts[key]).toBe("PR 8's own draft");
    // …and PR 7's comes back in PR 7's stashed tab.
    await waitFor(() =>
      expect(useUi.getState().stash[fixtureRef.locator]?.drafts[key]).toBe("belongs to PR 7"),
    );
  });

  it("nowhere to anchor is said UP FRONT: the reason shows and both buttons are withheld before any click", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    stubDeleteFetch([], null);
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    // No session: nothing can translate the row, so it has no anchor.
    act(() => queryClient.removeQueries({ queryKey: sessionKey(fixtureRef) }));
    await waitFor(() => expect(screen.getByText(NOT_AT_HEAD_TOAST)).toBeTruthy());
    for (const name of ["Start a review", "Add single comment"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
  });

  it("a successful post drops the draft — in ITS OWN PR, even after switching PRs mid-post", async () => {
    resetUi({ scope: C2_LATER, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    let succeed: (() => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/linemap?")) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(NOTHING_SURVIVES) });
        }
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          return new Promise((resolve) => {
            succeed = () =>
              resolve({ ok: true, json: () => Promise.resolve(makeReview({ pending: PENDING })) });
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) });
      }),
    );
    renderDeleteScope(C2_LATER, C2_DIFF, null);
    await screen.findByText("only-at-c0");
    fireEvent.click(await commentButtonOnLeftRow("LEFT:6"));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "going up" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await waitFor(() => expect(succeed).not.toBeNull());
    const key = lineDraftKey(PATH, "LEFT", 6, undefined);
    // Mid-post, the text is still a draft (nothing is confirmed yet)…
    expect(useUi.getState().drafts[key]).toBe("going up");
    act(() => openTab(testRef(8)));
    act(() => useUi.setState({ drafts: { [key]: "PR 8's own draft" } }));
    await act(async () => succeed!());
    // …and once GitHub has it, PR 7's copy is dropped, PR 8's left alone.
    await waitFor(() =>
      expect(useUi.getState().stash[fixtureRef.locator]?.drafts[key]).toBeUndefined(),
    );
    expect(useUi.getState().drafts[key]).toBe("PR 8's own draft");
  });
});

/* ------------------------------------------ a since scope's left rows */

describe("a since scope's left-row composer", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("resolves its anchor as soon as the since view is loaded, before any submit", async () => {
    const SINCE = "since:c1c1c1";
    resetUi({
      pr: fixtureRef,
      scope: SINCE,
      path: PATH,
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        requests.push(url);
        const payload = url.includes("/linemap?")
          ? HEAD_TO_C1
          : url.includes("/marks")
            ? hiddenMarks
            : emptyReview;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
      }),
    );
    queryClient.setQueryData(sessionKey(fixtureRef), { ...session, mode: "hidden" });
    queryClient.setQueryData(testMarksKey(SINCE), hiddenMarks);
    seedRangeView(
      queryClient,
      fixtureRef,
      SINCE,
      makeRangeView({
        from: "c1c1c1",
        to: "head-sha",
        left: "since-left",
        files: [makeFile(PATH, { blob: "blob-at-head" })],
      }),
    );
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", SINCE, PATH, 3, true),
      diffAt(queryClient, SINCE, {
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
        files: [
          {
            oldPath: PATH,
            path: PATH,
            displayPath: PATH,
            status: "modified",
            binary: false,
            additions: 0,
            deletions: 1,
            hunks: [
              {
                header: "",
                oldStart: 4,
                newStart: 4,
                lines: [
                  { type: "context", oldNumber: 4, newNumber: 4, text: "a" },
                  { type: "del", oldNumber: 5, newNumber: null, text: "removed since" },
                ],
              },
            ],
          },
        ],
      }),
    );
    render(<DiffPane />, { wrapper });
    await screen.findByText("removed since");
    const row = document.querySelector('tr[data-left-key="LEFT:5"]');
    const host = row?.querySelector<HTMLElement>("[data-action-host]");
    if (!host) throw new Error("no action host on LEFT:5");
    fireEvent.pointerOver(host);
    await frame();
    const button = host.querySelector<HTMLElement>("button.comment-button");
    if (!button) throw new Error("no comment button on LEFT:5");
    fireEvent.click(button);
    await waitFor(() =>
      expect(requests.some((url) => url.includes("/linemap?") && url.includes("since-left"))).toBe(
        true,
      ),
    );
  });
});

/* ------------------------------ "Show" on a failed post, after a push */

describe('"Show" on a failed line comment reopens it on the rows it was written on', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  /** The first POST fails, later ones land; a line map from a revision that left the PR is refused. */
  const stubFailOnce = (posted: Posted[], linemap: LineMapPayload | "refused"): void => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const answer = (ok: boolean, body: unknown) =>
          Promise.resolve({ ok, status: ok ? 200 : 400, json: () => Promise.resolve(body) });
        if (url.includes("/linemap?")) {
          return linemap === "refused"
            ? answer(false, { error: "rev must be a commit of this pull request" })
            : answer(true, linemap);
        }
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          posted.push({ url, body: parseBody(init) });
          return posted.length === 1 ? answer(false, { error: "boom" }) : answer(true, emptyReview);
        }
        return answer(true, url.includes("/marks") ? hiddenMarks : emptyReview);
      }),
    );
  };

  const seedScope = (view: typeof session, scope: string, diff: unknown): void => {
    queryClient.setQueryData(sessionKey(fixtureRef), view);
    queryClient.setQueryData(testMarksKey(scope), hiddenMarks);
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", scope, PATH, 3, true),
      diffAt(queryClient, scope, diff),
    );
  };

  /** Writes a comment on line 5, whose post fails, and closes the composer. */
  const failOnLineFive = async (
    target: { side: "LEFT" | "RIGHT"; line: number; startLine?: number } = {
      side: "RIGHT",
      line: 5,
    },
    close = true,
  ): Promise<void> => {
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    render(<DiffPane />, { wrapper });
    await screen.findByText("clicked");
    act(() => useUi.setState({ composer: { path: PATH, ...target } }));
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "about clicked" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
    await screen.findByRole("alert");
    if (close) fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  };

  const showAndPost = async (): Promise<void> => {
    await act(async () => useUi.getState().toast?.action?.run());
    const box = await screen.findByPlaceholderText<HTMLTextAreaElement>("Leave a comment…");
    expect(box.value).toBe("about clicked");
    fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
  };

  it.each([
    ["a line", { side: "RIGHT", line: 5 }, { side: "RIGHT", line: 7 }],
    [
      "a range",
      { side: "RIGHT", line: 5, startLine: 4 },
      { side: "RIGHT", line: 7, startLine: 6, startSide: "RIGHT" },
    ],
    ["a deleted side's line", { side: "LEFT", line: 5 }, { side: "LEFT", line: 7 }],
  ] as const)("posts %s at its place after a push, not at its old number", async (_, at, moved) => {
    resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    stubFailOnce(posted, C1_TO_HEAD);
    seedScope(session, "head", C1_DIFF);
    await failOnLineFive(at);
    expect(posted[0]!.body).toMatchObject({ path: PATH, ...at });

    // Two lines land above it, on both sides: line 5 is line 7 now.
    const pushed = makeSession({
      ...session,
      base: "new-base",
      head: "new-head",
      commits: [...session.commits, commitView("head-sha", [makeFile(PATH)])],
    });
    act(() => seedScope(pushed, "head", C1_DIFF));
    await showAndPost();

    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]!.body).toEqual({
      path: PATH,
      ...moved,
      body: "about clicked",
      mode: "review",
    });
  });

  it.each(["reopened by Show", "left open"])(
    "%s, a deleted line stays its own file's after a push that pairs the file with another one",
    async (how) => {
      resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" });
      const posted: Posted[] = [];
      stubFailOnce(posted, C1_TO_HEAD);
      const renamedFrom = (oldPath: string) => ({
        ...C1_DIFF,
        files: C1_DIFF.files.map((file) => ({ ...file, oldPath, status: "renamed" })),
      });
      const viewOf = (oldPath: string, head: string) =>
        makeSession({
          ...session,
          head,
          headFiles: [makeFile(PATH, { oldPath, status: "renamed" })],
        });
      seedScope(viewOf("src/a.ts", "head-sha"), "head", renamedFrom("src/a.ts"));
      await failOnLineFive({ side: "LEFT", line: 5 }, how !== "left open");

      act(() => seedScope(viewOf("src/b.ts", "new-head"), "head", renamedFrom("src/b.ts")));
      if (how === "left open") {
        await waitFor(() => expect(document.body.innerHTML).toContain("src/b.ts"));
        fireEvent.click(screen.getByRole("button", { name: "Start a review" }));
      } else {
        await showAndPost();
      }

      await waitFor(() => expect(posted).toHaveLength(2));
      expect(posted[1]!.body).toMatchObject({ path: PATH, side: "LEFT", line: 7 });
      const asked = vi
        .mocked(fetch)
        .mock.calls.map(([url]) => (typeof url === "string" ? url : ""))
        .filter((url) => url.includes("/linemap?"));
      expect(asked.length).toBeGreaterThan(0);
      for (const url of asked) {
        expect(decodeURIComponent(url)).toContain("src/a.ts");
        expect(decodeURIComponent(url)).toContain("src/b.ts");
      }
    },
  );

  it("whose commit has left the PR is not posted at that number of the head — kept, with the reason", async () => {
    resetUi({ scope: C1, path: PATH, hideWhitespace: true, booted: true, view: "unified" });
    const posted: Posted[] = [];
    // C1 is still in the PR for the first post.
    stubFailOnce(posted, C1_TO_HEAD);
    seedScope(session, C1, C1_DIFF);
    await failOnLineFive();
    expect(posted[0]!.body).toMatchObject({ path: PATH, side: "RIGHT", line: 7 });

    // A force-push drops C1.
    const calls = posted.slice();
    stubFailOnce(calls, "refused");
    const rewritten = makeSession({
      ...session,
      head: "new-head",
      commits: [commitView("new-head", [makeFile(PATH)])],
    });
    act(() => seedScope(rewritten, "head", C1_DIFF));
    await showAndPost();

    await waitFor(() => expect(calls.length > 1 || screen.queryByRole("alert")).toBeTruthy());
    expect(calls.slice(1)).toEqual([]);
    expect(screen.getByRole("alert").textContent).toContain(
      "rev must be a commit of this pull request",
    );
    expect(useUi.getState().scope).toBe("head");
    expect(useUi.getState().drafts[lineDraftKey(PATH, "RIGHT", 5)]).toBe("about clicked");

    // "Show" on this failure too names the rows the line was written on.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => useUi.getState().toast?.action?.run());
    expect(useUi.getState().composer).toMatchObject({ line: 5, revs: { right: C1 } });
  });
});
