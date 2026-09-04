import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  type RenderResult,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { ReviewPayload, SessionPayload } from "@purr/api-types";

import type { LabelsPayload } from "@purr/api-types";

import { commentKey, fileCommentKey } from "../lib/inflight.ts";
import { labelsKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import * as appActions from "../actions.ts";
import {
  emptyLabels,
  emptyReview,
  fixtureRef,
  makeComment,
  makeConversationComment,
  makeFileThread,
  makeLabel,
  makeLabels,
  makeReview,
  makeFile,
  makeSession,
  makeThread,
  makeTimelineCommitsPushed,
  makeTimelineForcePush,
  makeTimelineReview,
  resetUi,
} from "../test/fixtures.tsx";
import { openFileComposer, openLabelForm, useUi } from "../store.ts";
import { DiffPane, openComposer } from "./DiffPane.tsx";

/** `queries.ts`'s `prKey` isn't exported; the diff query key mirrors it directly. */
const prKey = "octo/purr#7";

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

type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

const renderDiffPane = (
  diffData: unknown,
  review: ReviewPayload = emptyReview,
  labels: LabelsPayload = emptyLabels,
  session: SessionPayload = makeSession(),
  /** The ACTIVE panel's path (must match `resetUi({ path })`) — defaults to
   * every existing caller's fixture path. */
  path = "src/widget.ts",
): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(labelsKey(fixtureRef), labels);
  client.setQueryData(["diff", prKey, "head", path, 3, true], diffData);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<DiffPane />, { wrapper });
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
    const block = document.querySelector(".file-threads-block");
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
    const block = document.querySelector(".file-threads-block");
    expect(block?.textContent).toContain("New comment on this file");
  });

  it("shows no block at all when there's neither a thread nor an open composer", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    expect(document.querySelector(".file-threads-block")).toBeNull();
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
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const [, init] = fetchSpy.mock.calls[0]!;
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
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const [, init] = fetchSpy.mock.calls[0]!;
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
    expect(commentPosts(spy)).toBe(1);
    release();
    await waitFor(() => expect(useUi.getState().fileComposerPath).toBeNull());
    expect(commentPosts(spy)).toBe(1);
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
    expect(commentPosts(spy)).toBe(1);
    const posting = await screen.findByRole("button", { name: "Posting…" });
    expect(posting.hasAttribute("disabled")).toBe(true);
    const sentBody = spy.mock.calls[0]?.[1]?.body;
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
    const other = { owner: "octo", repo: "purr", number: 8 };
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
    expect(useUi.getState().composer).toEqual({ side: "RIGHT", line: 7 });
    expect(screen.getByText("New comment on line 7")).toBeTruthy();
  });

  it("never leaves a LEFT composer on a del row unrenderable", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("LEFT", 4));
    expect(screen.getByText("New comment on line 4")).toBeTruthy();
  });
});

/** A renamed file: old.ts -> new.ts, with a del (pre-image) and add (post-image) line. */
const DIFF_RENAMED = {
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

  it("clicking a RIGHT-side line's Blame button opens the panel with that line's target", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const buttons = screen.getAllByRole("button", { name: "Blame this line" });
    // The add row (RIGHT:8) is the last rendered line-actions group.
    fireEvent.click(buttons[buttons.length - 1]!);
    expect(useUi.getState().blamePanelOpen).toBe(true);
    expect(useUi.getState().blameTarget).toEqual({
      path: "src/widget.ts",
      side: "RIGHT",
      line: 8,
    });
  });

  it("clicking a LEFT-side (del) line's Blame button targets that side/line", () => {
    renderDiffPane(DIFF_WITH_CONTEXT);
    const buttons = screen.getAllByRole("button", { name: "Blame this line" });
    // The del row (LEFT:4) is the first rendered line-actions group.
    fireEvent.click(buttons[0]!);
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
  it("on a renamed file, a LEFT blame targets the OLD path and a RIGHT blame targets the NEW path", () => {
    resetUi({ scope: "head", path: "new.ts", hideWhitespace: true, booted: true, view: "unified" });
    renderDiffPane(DIFF_RENAMED, emptyReview, emptyLabels, makeSession(), "new.ts");
    const buttons = screen.getAllByRole("button", { name: "Blame this line" });
    // del (LEFT:1) renders before add (RIGHT:1) in this unified fixture.
    fireEvent.click(buttons[0]!);
    expect(useUi.getState().blameTarget).toEqual({ path: "old.ts", side: "LEFT", line: 1 });
    fireEvent.click(buttons[1]!);
    expect(useUi.getState().blameTarget).toEqual({ path: "new.ts", side: "RIGHT", line: 1 });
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

  // `renameLabel` used to be void, and this popover closed on Save
  // unconditionally — a failed PATCH silently discarded a typed name/note.
  it("a failed rename keeps the popover open with the typed name/note intact", async () => {
    const fetchSpy = stubFailingFetch();
    renderDiffPane(
      DIFF_WITH_CONTEXT,
      emptyReview,
      makeLabels([
        makeLabel({ id: "label-1", name: "needs-tests", note: "", side: "RIGHT", line: 8 }),
      ]),
    );
    fireEvent.click(screen.getByText(/needs-tests/));
    const nameInput = screen.getByPlaceholderText<HTMLInputElement>("Name");
    const noteInput = screen.getByPlaceholderText<HTMLInputElement>("Note (optional)");
    fireEvent.change(nameInput, { target: { value: "actually done" } });
    fireEvent.change(noteInput, { target: { value: "fixed in the last commit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast).toMatch(/Rename failed/i));
    // Still open, with the typed edits intact — not discarded.
    expect(document.querySelector(".label-popover")).toBeTruthy();
    expect(nameInput.value).toBe("actually done");
    expect(noteInput.value).toBe("fixed in the last commit");
  });
});

/** A fetch stub answering any review mutation with an empty review payload. */
const stubReviewFetch = (): ReturnType<typeof vi.fn> => {
  const fetchSpy = vi.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) }),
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
    // own query-client singleton, same as `createLabel` above.
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // Spies (e.g. on uploadAttachment) must not leak into later tests in
    // this file — a left-installed mock changes behaviour for everything after.
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("offers Edit and Delete on a PUBLISHED review comment the viewer may update", () => {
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
    expect(screen.getByText("Edit")).toBeTruthy();
    expect(screen.getByText("Delete")).toBeTruthy();
  });

  it("offers neither on a comment the viewer may not touch", () => {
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
    expect(screen.queryByText("Edit")).toBeNull();
    expect(screen.queryByText("Delete")).toBeNull();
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
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-card textarea");
    expect(textarea?.value).toBe("a comment");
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
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-card textarea")!;
    fireEvent.change(textarea, { target: { value: "a paragraph of careful feedback" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast).toMatch(/Edit failed/i));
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
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-card textarea")!;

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
    expect(fetchSpy).not.toHaveBeenCalled();

    pending.resolve("https://x.test/a.png");
    await waitFor(() => {
      expect(textarea.value).toContain("![s.png](https://x.test/a.png)");
    });
    // Save is usable again, and what it sends carries the URL, not the placeholder.
    const ready = screen.getByRole("button", { name: "Save" });
    expect(ready.hasAttribute("disabled")).toBe(false);
    fireEvent.click(ready);
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const sent = String(fetchSpy.mock.calls[0]?.[1]?.body);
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
    expect(fetchSpy).not.toHaveBeenCalled();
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
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-card textarea")!;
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
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-card textarea")!;
    fireEvent.change(textarea, { target: { value: "abandoned edit" } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.getByText("a comment")).toBeTruthy(); // back to the read view, unsaved
    expect(fetchSpy).not.toHaveBeenCalled();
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
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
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
    fireEvent.click(screen.getByText("Copy link"));
    expect(writeText).toHaveBeenCalledWith("https://github.com/octo/purr/pull/7#discussion_r1");
    await waitFor(() => expect(useUi.getState().toast).toBe("Link copied"));
  });

  it("copies a conversation comment's GitHub URL too", async () => {
    const { writeText } = stubClipboard();
    resetUi({ scope: "overview", booted: true, view: "unified" });
    const review = makeReview({
      conversation: [
        makeConversationComment({
          url: "https://github.com/octo/purr/pull/7#issuecomment-10",
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("Copy link"));
    expect(writeText).toHaveBeenCalledWith("https://github.com/octo/purr/pull/7#issuecomment-10");
    await waitFor(() => expect(useUi.getState().toast).toBe("Link copied"));
  });

  it("offers no Copy link or permalink for a pending (unsubmitted) review comment", () => {
    // GitHub returns a non-null `url` even for a PENDING review comment, but
    // it resolves for no one until the review is submitted — so both the
    // Copy-link action and the timestamp's permalink are withheld while
    // pending, matching github.com's own behavior.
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
    expect(screen.queryByText("Copy link")).toBeNull();
    expect(screen.getByText(/ago$/).closest("a")).toBeNull();
  });

  it("guards against an unavailable clipboard (insecure context) instead of throwing", async () => {
    // jsdom has no `navigator.clipboard` by default — the same shape an
    // insecure (non-HTTPS, non-localhost) context has in a real browser.
    // No stub here on purpose: this exercises the guard, not a mock.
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
    expect(() => fireEvent.click(screen.getByText("Copy link"))).not.toThrow();
    await waitFor(() => expect(useUi.getState().toast).toBe("Could not copy link"));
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
    expect(chip.className).toContain("outdated-chip");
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
    // Single comment stays offered — GitHub keeps the two independent even
    // with a pending review open.
    expect(screen.getByRole("button", { name: "Add single comment" })).toBeTruthy();
  });

  it("clicking 'Add single comment' posts mode: single, regardless of any pending review", async () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ pending: { id: "PRR_1", body: "" } }));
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
    const fetchSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    fireEvent.change(screen.getByPlaceholderText("Leave a comment…"), {
      target: { value: "slow note" },
    });
    const button = screen.getByRole("button", { name: "Start a review" });
    fireEvent.click(button);
    fireEvent.click(button); // an impatient double-click
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    resolveFetch({ ok: true, json: () => Promise.resolve(emptyReview) });
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
  });
});

describe("DiffPane conversation comment editing", () => {
  beforeEach(() => {
    resetUi({ scope: "overview", path: null, booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("offers Edit/Delete iff the viewer's permissions allow them", () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({ id: "IC_yes", viewerCanUpdate: true, viewerCanDelete: false }),
        makeConversationComment({ id: "IC_no", body: "not yours" }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getAllByText("Edit")).toHaveLength(1);
    expect(screen.queryByText("Delete")).toBeNull();
  });

  it("saving an edited conversation comment PATCHes review/conversation", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      conversation: [makeConversationComment({ id: "IC_mine", viewerCanUpdate: true })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("Edit"));
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-card textarea");
    expect(textarea?.value).toBe("a conversation comment");
    fireEvent.change(textarea!, { target: { value: "amended" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/conversation"),
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ id: "IC_mine", body: "amended" }),
        }),
      ),
    );
  });

  // Same class of bug as `ThreadComment`'s: `updateConversationComment` used
  // to be void, and the editor closed unconditionally on Save.
  it("a failed PATCH keeps the conversation comment's editor open with the edit intact", async () => {
    const fetchSpy = stubFailingFetch();
    const review = makeReview({
      conversation: [makeConversationComment({ id: "IC_mine", viewerCanUpdate: true })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("Edit"));
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-card textarea")!;
    fireEvent.change(textarea, { target: { value: "a longer, reconsidered reply" } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast).toMatch(/Edit failed/i));
    expect(screen.getByText("Save")).toBeTruthy();
    expect(textarea.value).toBe("a longer, reconsidered reply");
  });

  it("deleting a conversation comment sends DELETE review/conversation after confirming", async () => {
    const fetchSpy = stubReviewFetch();
    const review = makeReview({
      conversation: [makeConversationComment({ id: "IC_gone", viewerCanDelete: true })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("Delete"));
    fireEvent.click(screen.getByText("Delete?"));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/review/conversation"),
        expect.objectContaining({
          method: "DELETE",
          body: JSON.stringify({ id: "IC_gone" }),
        }),
      ),
    );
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
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(useUi.getState().drawerOpen).toBe(false);
  });
});

const conversationTextarea = (): HTMLTextAreaElement => {
  const node = screen.getByPlaceholderText("Leave a comment on the conversation…");
  if (!(node instanceof HTMLTextAreaElement)) throw new Error("expected a textarea");
  return node;
};

describe("DiffPane conversation reply composer", () => {
  beforeEach(() => {
    resetUi({ scope: "overview", path: null, booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  // SHOULD-FIX 2: `send()` used to clear the textarea synchronously
  // regardless of outcome, while `addConversationComment` only toasts on
  // failure (it never rejects, never signals failure to its caller) — an
  // hour of careful prose was gone the moment the POST failed.
  it("a failed post keeps the typed text, exactly like the sibling ReplyBox", async () => {
    const fetchSpy = stubFailingFetch();
    const review = makeReview({ conversation: [] });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "an hour of careful prose" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(useUi.getState().toast).toMatch(/Comment failed/i));
    expect(textarea.value).toBe("an hour of careful prose");
  });

  // The failure mode the boolean return value exists to prevent: the composer
  // used to infer success from `review.conversation.length` growing across the
  // await. A response is a WHOLE review snapshot, so ANY overlapping write can
  // grow that array for an unrelated reason (a second comment arriving in a
  // concurrent mutation's payload, a refresh, an outbox replay) — and the
  // inference would then read a FAILED post as success and wipe the draft.
  it("keeps the draft on failure even when something else grew the conversation", async () => {
    const review = makeReview({ conversation: [] });
    const fetchSpy = vi.fn(() => {
      // Stand in for a concurrent write landing while this POST is in flight.
      queryClient.setQueryData(
        reviewKey(fixtureRef),
        makeReview({ conversation: [makeConversationComment({ id: "IC_elsewhere" })] }),
      );
      return Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "kaboom" }) });
    });
    vi.stubGlobal("fetch", fetchSpy);
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "an hour of careful prose" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(useUi.getState().toast).toMatch(/Comment failed/i));
    // The cache DID grow — the old length comparison would have cleared here.
    expect(
      queryClient.getQueryData<ReturnType<typeof makeReview>>(reviewKey(fixtureRef))?.conversation,
    ).toHaveLength(1);
    expect(textarea.value).toBe("an hour of careful prose");
  });

  it("a successful post clears the textarea", async () => {
    const review = makeReview({ conversation: [] });
    const posted = makeReview({
      conversation: [makeConversationComment({ id: "IC_new", body: "ship it" })],
    });
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(posted) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "ship it" } });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await waitFor(() => expect(textarea.value).toBe(""));
  });

  it("⌘↵ posts the conversation comment and does not also open the review bar", async () => {
    const review = makeReview({ conversation: [] });
    const posted = makeReview({
      conversation: [makeConversationComment({ id: "IC_new", body: "via keyboard" })],
    });
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(posted) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    fireEvent.change(textarea, { target: { value: "via keyboard" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    expect(useUi.getState().drawerOpen).toBe(false);
  });

  it("Escape blurs the textarea instead of falling through to the global keymap", () => {
    const review = makeReview({ conversation: [] });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    const textarea = conversationTextarea();
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(document.activeElement).not.toBe(textarea);
    // The global keymap's own Escape (App.tsx) would otherwise also reset
    // an unrelated panel — this box has no such state, but the drawer is the
    // one observable stand-in every other composer's test checks too.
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
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("one click only arms the button — nothing is deleted yet", () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByText("Delete"));
    expect(screen.getByText("Delete?")).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("confirming the armed button deletes", async () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByText("Delete"));
    fireEvent.click(screen.getByText("Delete?"));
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

  it("Escape disarms the confirmation without deleting", () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByText("Delete"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Delete?")).toBeNull();
    expect(screen.getByText("Delete")).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Cancel disarms the confirmation without deleting", () => {
    const fetchSpy = stubReviewFetch();
    renderDiffPane(DIFF_WITH_CONTEXT, deletableReview());
    fireEvent.click(screen.getByText("Delete"));
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.queryByText("Delete?")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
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

const HIGHLIGHT_DIFF = {
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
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
        !child.classList.contains("label-chips") &&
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

describe("DiffPane split view highlighting parity", () => {
  const renderInView = (view: "unified" | "split"): void => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true, view });
    renderDiffPane(HIGHLIGHT_DIFF);
  };

  it("emits token-identical highlight HTML in split and unified views for the same line", () => {
    // The invariant behind the reported bug: same text + same language must
    // produce the same hljs token spans whichever view renders it.
    renderInView("unified");
    const unified = highlightedByText();
    cleanup();
    renderInView("split");
    const split = highlightedByText();
    for (const line of HIGHLIGHT_LINES) {
      expect(split.get(line.text), line.text).toBe(unified.get(line.text));
      // Highlighting really happened — imports/JSX/templates all tokenize.
      expect(unified.get(line.text), line.text).toContain("hljs-");
    }
  });
});

const cellsOf = (row: Element): Element[] => [...row.querySelectorAll("td")];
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
    renderDiffPane(HIGHLIGHT_DIFF);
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
    renderDiffPane(oneSided);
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
    renderDiffPane(HIGHLIGHT_DIFF);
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

const colWidths = (): string[] =>
  [...document.querySelectorAll<HTMLElement>(".diff-table > colgroup > col")].map(
    (col) => col.style.width,
  );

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
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800 }));
    fireEvent(document, new PointerEvent("pointerup", {}));

    const [, leftCodeAfter, , rightCodeAfter] = colWidths();
    expect(leftCodeAfter).not.toBe(leftCodeBefore);
    expect(leftCodeAfter).not.toBe(rightCodeAfter);
  });

  it("double-clicking the handle resets to 50/50", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    const handle = document.querySelector(".split-resize-handle")!;

    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 900 }));
    fireEvent(document, new PointerEvent("pointerup", {}));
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

    const threadRow = document.querySelector("tr.comment-row:not(.composer)");
    expect(threadRow).toBeTruthy();
    const threadCell = threadRow!.querySelector("td")!;
    expect(threadCell.matches(".thread")).toBe(false);
    expect(Array.from(threadCell.children).length).toBeGreaterThan(0);
    expect(Array.from(threadCell.children).every((child) => child.matches(".thread"))).toBe(true);

    const composerRow = document.querySelector("tr.comment-row.composer");
    expect(composerRow).toBeTruthy();
    const composerCell = composerRow!.querySelector("td")!;
    expect(composerCell.matches(".comment-card")).toBe(false);
    expect(Array.from(composerCell.children).some((child) => child.matches(".comment-card"))).toBe(
      true,
    );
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
    // codeTotal = 1000 - 2*56 = 888, split 50/50.
    expect(leftMeasured).toBe("444px");
    expect(rightMeasured).toBe("444px");

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800 }));
    fireEvent(document, new PointerEvent("pointerup", {}));

    const [, leftAfterDrag, , rightAfterDrag] = colWidths();
    expect(leftAfterDrag).not.toContain("calc");
    expect(leftAfterDrag).not.toBe(leftMeasured);
    expect(leftAfterDrag).not.toBe(rightAfterDrag);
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
    for (const element of observed) {
      expect(element.classList.contains("diff-table-wrap")).toBe(true);
      expect(element.tagName).not.toBe("TABLE");
    }
  });

  it("recomputes the code columns at the SAME ratio when the panel shrinks", () => {
    renderDiffPane(LOPSIDED_DIFF);
    stubTableRect();
    fireMeasurement(1000); // codeTotal = 888
    // Drag the divider off-centre so there's a real ratio to preserve.
    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 700 }));
    fireEvent(document, new PointerEvent("pointerup", {}));

    const wide = colWidths().map((width) => parseFloat(width));
    const [leftWide, rightWide] = [wide[1]!, wide[3]!];
    const ratioWide = leftWide / (leftWide + rightWide);
    expect(ratioWide).not.toBeCloseTo(0.5, 2); // the drag actually moved it

    // The hosting panel shrinks (e.g. a new split panel opened): the wrapper
    // reports its new width and the columns must (a) fit it exactly — no
    // overflow — and (b) keep the dragged ratio, not the stale px widths.
    fireMeasurement(556); // codeTotal = 444
    const narrow = colWidths().map((width) => parseFloat(width));
    const [leftNarrow, rightNarrow] = [narrow[1]!, narrow[3]!];
    expect(leftNarrow + rightNarrow).toBeCloseTo(444, 3);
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
    fireEvent(document, new PointerEvent("pointermove", { clientX: 900 }));
    fireEvent(document, new PointerEvent("pointerup", {}));

    const [, leftAfter] = colWidths();
    expect(leftAfter).not.toContain("calc");
    expect(leftAfter).not.toBe(leftBefore);
  });

  it("stays on the plain-px path across windowed (chunked) large-diff rendering", () => {
    // Diff churn is well under COLLAPSE_LINES so this file isn't gated —
    // only the rendered-line count (well over PLAIN_RENDER_LINES) triggers
    // plain/windowed rendering (see lib/largeDiff.ts).
    const lines = [];
    for (let index = 0; index < 3000; index++) {
      lines.push({ type: "del", oldNumber: index + 1, newNumber: null, text: `old ${index}` });
      lines.push({ type: "add", oldNumber: null, newNumber: index + 1, text: `new ${index}` });
    }
    const hugeDiff = {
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
    expect(leftMeasured).toBe("444px");

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800 }));
    fireEvent(document, new PointerEvent("pointerup", {}));

    const [, leftAfterDrag] = colWidths();
    expect(leftAfterDrag).not.toContain("calc");
    expect(leftAfterDrag).not.toBe(leftMeasured);
  }, 20000);

  it("re-measures its own table fresh once a gated large diff is loaded", () => {
    // Churn above COLLAPSE_LINES gates the file behind "Load diff" — no
    // table (and so no measurement) exists until that button is clicked.
    const gatedDiff = {
      whitespaceOnly: false,
      files: [
        {
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          displayPath: "src/widget.ts",
          status: "modified",
          binary: false,
          additions: 500,
          deletions: 0,
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: [{ type: "add", oldNumber: null, newNumber: 1, text: "x".repeat(400) }],
            },
          ],
        },
      ],
    };
    const gatedSession = makeSession({
      headFiles: [makeFile("src/widget.ts", { additions: 500, deletions: 0 })],
    });
    renderDiffPane(gatedDiff, emptyReview, emptyLabels, gatedSession);
    expect(document.querySelector("table.diff-table")).toBeNull();
    expect(FakeResizeObserver.instances).toHaveLength(0);

    fireEvent.click(screen.getByText("Load diff"));
    expect(document.querySelector("table.diff-table")).toBeTruthy();
    stubTableRect();
    fireMeasurement(1000);

    const [, leftMeasured] = colWidths();
    expect(leftMeasured).toBe("444px");

    const handle = document.querySelector(".split-resize-handle")!;
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
    fireEvent(document, new PointerEvent("pointermove", { clientX: 800 }));
    fireEvent(document, new PointerEvent("pointerup", {}));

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

  it("keeps .line-actions a direct child of the cell, outside the scrolling .code-body wrapper", () => {
    // The reported bug: `overflow-x: auto` directly on `td.code` turns the
    // CELL into the scrollport, clipping the absolutely-positioned (and
    // negatively-offset) `.line-actions` button — it becomes permanently
    // unreachable in nowrap. `.line-actions` must stay a sibling of
    // `.code-body` (the thing that actually scrolls), not nested inside it.
    renderDiffPane(LOPSIDED_DIFF);
    const cell = document.querySelector("td.code")!;
    const actions = cell.querySelector(".line-actions");
    expect(actions).toBeTruthy();
    expect(actions!.parentElement).toBe(cell);
    expect(actions!.closest(".code-body")).toBeNull();
    // The highlighted text IS inside `.code-body` — that's the part meant to
    // scroll.
    const body = cell.querySelector(".code-body");
    expect(body).toBeTruthy();
    expect(body!.querySelector("span")).toBeTruthy();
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
    const chip = document.querySelector(".local-chip")!;
    expect(chip.textContent).toContain("pending sync");
    expect(chip.querySelector("svg.cloud-off-icon")).toBeTruthy();
    // ONE offline story per comment: the plain "pending" chip stays off.
    expect(document.querySelector(".pending-chip")).toBeNull();
  });

  it("shows a sync-failed chip carrying the replay error", () => {
    const thread = localThread();
    thread.comments = [{ ...thread.comments[0]!, syncError: "GraphQL: kaboom" }];
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [thread] }));
    const chip = document.querySelector<HTMLElement>(".sync-error-chip")!;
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

  it("offers Edit and Delete on a local comment, but no Reply on its thread", () => {
    renderDiffPane(DIFF_WITH_CONTEXT, makeReview({ threads: [localThread()] }));
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
    // No GitHub node id exists to reply to (or resolve) until the sync lands.
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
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
    const reply = document.querySelector(".comment-card.reply")!;
    expect(reply.textContent).toContain("reply written offline");
    expect(reply.querySelector(".local-chip")).toBeTruthy();
    // The synced root keeps its reactions; the local reply gets none.
    const root = document.querySelector(".comment-card:not(.reply)")!;
    expect(root.querySelector(".reactions")).toBeTruthy();
    expect(reply.querySelector(".reactions")).toBeNull();
  });
});

/**
 * A run of consecutive RIGHT-side lines, so a range can be dragged or
 * shift-clicked across lines 2–4 in both unified and split view.
 */
const RANGE_DIFF = {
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
 * That line's hover action strip (the "+"/"L" buttons): the one in the code
 * cell that FOLLOWS its gutter cell, so split view picks the strip belonging to
 * this line's own side rather than the row's first (left-hand) one.
 */
const actionStrip = (line: number): HTMLElement => {
  let cell: Element | null = gutterCell(line);
  while (cell && !cell.matches("td.code")) cell = cell.nextElementSibling;
  return cell!.querySelector<HTMLElement>(".line-actions")!;
};

/**
 * What a REAL pointer aimed at that line's gutter NUMBER actually lands on:
 * `.line-actions` is absolutely positioned out of the code cell and translated
 * back over the line numbers, so the topmost element over the digits is the
 * hover-revealed "+" button — which lives in a different `<td>` than the
 * gutter cell, so a press there never reached the cell's own handlers. jsdom
 * does no layout, so the overlap itself can't be asserted geometrically here;
 * what these tests pin is that the gesture works when it STARTS on this
 * element, which is what a browser hands a real press. That is exactly the
 * path the pure-`lineSelection` and store-action tests never touch — they call
 * `beginLineSelection`/`dragLineSelection` directly (or dispatch on `td.num`),
 * so they stayed green while every real mouse gesture did nothing.
 */
const overlappingAction = (line: number): HTMLElement =>
  actionStrip(line).querySelector<HTMLElement>('button[aria-label="Comment on this line"]')!;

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

    it("drags a range when the press lands on the action strip covering the numbers", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(overlappingAction(2), { button: 0, buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2"]);
      fireEvent.mouseEnter(actionStrip(3), { buttons: 1 });
      fireEvent.mouseEnter(actionStrip(4), { buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.mouseUp(overlappingAction(4), { button: 0, buttons: 0 });
      // …and the composer opened over that range is a MULTI-line comment.
      fireEvent.click(overlappingAction(4));
      expect(composerHeading()).toBe("New comment on lines 2–4");
    });

    it("shift-clicking the action strip extends the range from the first click", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(overlappingAction(2), { button: 0, buttons: 1 });
      fireEvent.mouseUp(overlappingAction(2), { button: 0, buttons: 0 });
      expect(selectedLines()).toEqual(["RIGHT:2"]);
      fireEvent.mouseDown(overlappingAction(4), { button: 0, buttons: 1, shiftKey: true });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.click(overlappingAction(4), { shiftKey: true });
      expect(composerHeading()).toBe("New comment on lines 2–4");
    });

    it("pressing '+' inside a dragged range keeps the range instead of collapsing it", () => {
      // The whole point of the gesture: drag 2–4, then press the "+" that sits
      // on line 4's number to turn it into a comment. Because that press now
      // also starts gutter gestures, it must NOT restart the selection at 4 —
      // otherwise the range silently becomes a single-line comment.
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1 });
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseEnter(gutterCell(4), { buttons: 1 });
      fireEvent.mouseDown(overlappingAction(4), { button: 0, buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.mouseUp(overlappingAction(4), { button: 0, buttons: 0 });
      fireEvent.click(overlappingAction(4));
      expect(composerHeading()).toBe("New comment on lines 2–4");
    });

    it("pressing '+' outside the current range starts a fresh single-line selection", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1 });
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseDown(overlappingAction(5), { button: 0, buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:5"]);
      fireEvent.click(overlappingAction(5));
      expect(composerHeading()).toBe("New comment on line 5");
    });

    it("a plain click on the action strip still opens a single-line composer", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(overlappingAction(3), { button: 0, buttons: 1 });
      fireEvent.mouseUp(overlappingAction(3), { button: 0, buttons: 0 });
      fireEvent.click(overlappingAction(3));
      expect(composerHeading()).toBe("New comment on line 3");
    });

    it("still drags a range from the bare line-number cell", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1 });
      fireEvent.mouseEnter(gutterCell(3), { buttons: 1 });
      fireEvent.mouseEnter(gutterCell(4), { buttons: 1 });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.click(overlappingAction(4));
      expect(composerHeading()).toBe("New comment on lines 2–4");
    });

    it("shift-clicking the bare line-number cell extends the range", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(4), { button: 0, buttons: 1 });
      fireEvent.mouseDown(gutterCell(2), { button: 0, buttons: 1, shiftKey: true });
      expect(selectedLines()).toEqual(["RIGHT:2", "RIGHT:3", "RIGHT:4"]);
      fireEvent.click(overlappingAction(2));
      expect(composerHeading()).toBe("New comment on lines 2–4");
    });

    it("ignores a right-click on the gutter, which is not a range gesture", () => {
      renderDiffPane(RANGE_DIFF);
      fireEvent.mouseDown(gutterCell(2), { button: 2, buttons: 2 });
      expect(selectedLines()).toEqual([]);
    });
  },
);
describe("DiffPane timeline events", () => {
  beforeEach(() => {
    resetUi({ scope: "overview", path: null, booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("interleaves timeline events with conversation comments in chronological order", () => {
    const review = makeReview({
      conversation: [
        makeConversationComment({
          id: "IC_early",
          body: "first comment",
          createdAt: "2026-08-30T00:00:00Z",
        }),
        makeConversationComment({
          id: "IC_late",
          body: "last comment",
          createdAt: "2026-08-30T04:00:00Z",
        }),
      ],
      timeline: [makeTimelineReview({ id: "PRR_mid", at: "2026-08-30T02:00:00Z", body: "" })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    const rows = document.querySelectorAll(".overview .comment-card, .overview .timeline-event");
    const order = Array.from(rows).map((row) =>
      row.classList.contains("timeline-event") ? "event" : "comment",
    );
    expect(order).toEqual(["comment", "event", "comment"]);
  });

  it("renders a review-with-body through CommentBody, with its state chip and a GitHub link", () => {
    const review = makeReview({
      timeline: [
        makeTimelineReview({
          state: "CHANGES_REQUESTED",
          body: "please rename this variable",
          commentCount: 2,
          url: "https://github.com/octo/purr/pull/7#pullrequestreview-9",
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText("Changes requested")).toBeTruthy();
    expect(screen.getByText("please rename this variable")).toBeTruthy();
    const detail = document.querySelector(".timeline-event-detail")!;
    expect(detail.textContent).toContain("2 inline comments");
    const link = screen.getByRole("link", { name: "view on GitHub" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/octo/purr/pull/7#pullrequestreview-9",
    );
  });

  it("renders a review dismissal with its message", () => {
    const review = makeReview({
      timeline: [
        {
          type: "review_dismissed",
          id: "RDE_1",
          at: "2026-08-30T05:00:00Z",
          actor: "maintainer1",
          dismissalMessage: "superseded by a newer review",
        },
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText("maintainer1")).toBeTruthy();
    expect(screen.getByText("dismissed a review")).toBeTruthy();
    expect(screen.getByText("superseded by a newer review")).toBeTruthy();
  });

  it("names the before/after short SHAs of a force-push", () => {
    const review = makeReview({ timeline: [makeTimelineForcePush()] });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText("beforeo")).toBeTruthy();
    expect(screen.getByText("afteroi")).toBeTruthy();
    const compareLink = screen.getByRole("link", { name: "compare" });
    expect(compareLink.getAttribute("href")).toBe(
      "https://github.com/octo/purr/pull/7/files/beforeoid1234..afteroid1234",
    );
  });

  it("collapses a commit-push run to a count, expandable to the list", () => {
    const review = makeReview({
      timeline: [
        makeTimelineCommitsPushed({
          commits: [
            {
              oid: "aaa1111",
              short: "aaa1111",
              messageHeadline: "first commit",
              author: "octocat",
              committedDate: "2026-08-30T02:00:00Z",
            },
            {
              oid: "bbb2222",
              short: "bbb2222",
              messageHeadline: "second commit",
              author: "octocat",
              committedDate: "2026-08-30T02:01:00Z",
            },
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText("pushed 2 commits")).toBeTruthy();
    expect(screen.queryByText("first commit")).toBeNull();
    fireEvent.click(screen.getByText("show"));
    expect(screen.getByText("first commit")).toBeTruthy();
    expect(screen.getByText("second commit")).toBeTruthy();
    fireEvent.click(screen.getByText("hide"));
    expect(screen.queryByText("first commit")).toBeNull();
  });

  it("clicking a commit row selects that commit's scope in purr", () => {
    const review = makeReview({
      timeline: [
        makeTimelineCommitsPushed({
          commits: [
            {
              // A commit the PR still has — `makeSession`'s own commit list.
              oid: "c1oid",
              short: "c1oid00",
              messageHeadline: "clickable commit",
              author: "octocat",
              committedDate: "2026-08-30T02:00:00Z",
            },
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("show"));
    fireEvent.click(screen.getByText("clickable commit"));
    expect(useUi.getState().scope).toBe("c1oid");
  });

  // GitHub keeps timeline commit nodes for commits a later force-push removed.
  // Selecting one would set a scope with no rail row, no files and a "commit
  // undefined" header, so those rows link out instead of pretending to scope.
  it("a commit the PR no longer has links out to GitHub instead of setting a scope", () => {
    const review = makeReview({
      timeline: [
        makeTimelineCommitsPushed({
          commits: [
            {
              oid: "ccc3333",
              short: "ccc3333",
              messageHeadline: "force-pushed away",
              author: "octocat",
              committedDate: "2026-08-30T02:00:00Z",
            },
          ],
        }),
      ],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    fireEvent.click(screen.getByText("show"));
    const row = screen.getByText("force-pushed away").closest("a");
    expect(row).not.toBeNull();
    expect(row?.getAttribute("href")).toBe("https://github.com/octo/purr/commit/ccc3333");
    expect(row?.getAttribute("title")).toMatch(/force-pushed away/);
    fireEvent.click(row!);
    // Still the scope it started on — no blank pane.
    expect(useUi.getState().scope).not.toBe("ccc3333");
  });

  it("renders the timeline from a cached (offline) payload just like a fresh one", () => {
    const review = makeReview({
      offline: true,
      timeline: [makeTimelineReview({ state: "APPROVED", body: "" })],
    });
    renderDiffPane(DIFF_WITH_CONTEXT, review);
    expect(screen.getByText("Approved")).toBeTruthy();
    expect(screen.getByText("reviewer1")).toBeTruthy();
  });
});

type FetchSpy = ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>>;

/** Holds the comment POST open so a second click lands mid-request. */
const heldPost = (): { spy: FetchSpy; release: () => void } => {
  // Assigned synchronously by the Promise executor below, hence the assertion.
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy: FetchSpy = vi.fn((url: string) =>
    url.includes("/review/comments")
      ? held.then(() => ({ ok: true, json: () => Promise.resolve(emptyReview) }))
      : Promise.resolve({ ok: true, json: () => Promise.resolve(emptyReview) }),
  );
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
    expect(commentPosts(spy)).toBe(1);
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
    expect(commentPosts(spy)).toBe(1);
    // The mode that actually went out is the one the FIRST click chose.
    const sentBody = spy.mock.calls[0]?.[1]?.body;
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

  it("⌘↵ rides the same guard as the button — no second comment", async () => {
    const { spy, release } = heldPost();
    vi.stubGlobal("fetch", spy);
    renderDiffPane(DIFF_WITH_CONTEXT);
    act(() => openComposer("RIGHT", 7));
    const textarea = screen.getByPlaceholderText("Leave a comment…");
    fireEvent.change(textarea, { target: { value: "keyboard submit" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(commentPosts(spy)).toBe(1);
    release();
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
  });
});
