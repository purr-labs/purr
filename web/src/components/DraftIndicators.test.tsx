import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { expandAncestors, moveFile, selectFile, undoLastReview } from "../actions.ts";
import { goBack, goForward } from "../reviewNavigation.ts";
import { flushUiState, readPr, resetUiState } from "../lib/uiState.ts";
import { queryClient } from "../queryClient.ts";
import { runLineComment } from "../lib/commandPalette.ts";
import { diffKey, marksKey, movesKey, notesKey, reviewKey } from "../queries.ts";
import { lineMapKey } from "../queries/keys.ts";
import {
  conversationDraftKey,
  editDraftKey,
  fileDraftKey,
  lineDraftKey,
  openNoteForm,
  replyDraftKey,
  useUi,
} from "../store.ts";
import {
  diffAt,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeCommit,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { DiffPane, openComposer } from "./DiffPane.tsx";
import { FileList } from "./FilePane.tsx";
import { InboxPanel } from "./InboxPanel.tsx";
import { ReviewBar } from "./ReviewBar.tsx";
import { Toolbar } from "./Toolbar.tsx";

const acting = vi.hoisted(() => ({ login: null as string | null }));
vi.mock("../queries/auth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/auth.ts")>()),
  useActingLogin: () => acting.login,
}));

const makeDiffPayload = (filePath: string) =>
  diffAt(queryClient, "head", {
    files: [
      {
        oldPath: filePath,
        path: filePath,
        displayPath: filePath,
        binary: false,
        hunks: [
          {
            header: "@@ -6,3 +6,3 @@",
            oldStart: 6,
            oldLines: 3,
            newStart: 6,
            newLines: 3,
            lines: [
              { type: "context" as const, oldNumber: 6, newNumber: 6, text: "const x = 1;" },
              { type: "add" as const, oldNumber: null, newNumber: 7, text: "const y = 2;" },
              { type: "add" as const, oldNumber: null, newNumber: 8, text: "const z = 3;" },
            ],
          },
        ],
      },
    ],
  });

const seedPrWorkspace = () => {
  const session = makeSession({
    headFiles: [
      makeFile("src/widget.ts", { reviewed: false }),
      makeFile("README.md", { reviewed: true }),
    ],
  });
  seedSession(queryClient, fixtureRef, session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), {
    ...emptyMarks,
    base: "base-sha",
    head: "head-sha",
  });
  queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), { moves: [] });
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false),
    makeDiffPayload("src/widget.ts"),
  );
  queryClient.setQueryData(
    diffKey(fixtureRef, "unbound", "head", "README.md", 3, false),
    makeDiffPayload("README.md"),
  );
  return session;
};

describe("Draft comment indicators, recovery, submit gate, and persistence", () => {
  beforeEach(() => {
    queryClient.clear();
    resetUiState();
    resetUi({ scope: "head", path: "src/widget.ts", view: "unified" });
  });

  afterEach(() => {
    queryClient.clear();
    vi.restoreAllMocks();
  });

  it("shows an inline Draft banner and range highlight after switching files and coming back, and reopens the full multi-line composer on click", async () => {
    seedPrWorkspace();
    // User had a multi-line range composer open on lines 7–8, typed a draft, switched to README.md, and came back.
    const rangeKey = lineDraftKey("src/widget.ts", "RIGHT", 8, 7);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 8, startLine: 7 },
      drafts: { [rangeKey]: "Wait, does this handle empty input?" },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    // Switch away to README.md (closing the open composer) and return to src/widget.ts
    act(() => selectFile("README.md"));
    expect(useUi.getState().composer).toBeNull();
    act(() => selectFile("src/widget.ts"));
    expect(useUi.getState().composer).toBeNull();

    // Both lines 7 and 8 carry the draft-range indicator, and a Draft banner sits at line 8
    expect(document.querySelector('tr[data-right-key="RIGHT:7"].draft-range')).toBeTruthy();
    expect(document.querySelector('tr[data-right-key="RIGHT:8"].draft-range')).toBeTruthy();
    const resumeBtn = screen.getByRole("button", {
      name: /Continue draft on lines R7–R8: Wait, does this handle empty input\?/,
    });
    expect(resumeBtn).toBeTruthy();

    // Clicking the banner restores the multi-line composer with the saved prose
    fireEvent.click(resumeBtn);
    await waitFor(() => {
      expect(useUi.getState().composer).toMatchObject({
        path: "src/widget.ts",
        side: "RIGHT",
        line: 8,
        startLine: 7,
      });
    });
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea");
    expect(textarea?.value).toBe("Wait, does this handle empty input?");
    // While the composer is open, the collapsed banner hides so it is not duplicated
    expect(
      screen.queryByRole("button", {
        name: /Continue draft on lines R7–R8/,
      }),
    ).toBeNull();
  });

  it("renders inline line draft banners in Split view as well", () => {
    seedPrWorkspace();
    const key = lineDraftKey("src/widget.ts", "RIGHT", 8);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      view: "split",
      composer: null,
      drafts: { [key]: "split view draft note" },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    expect(document.querySelector("td.code.right.draft-range")).toBeTruthy();
    const splitBanner = document.querySelector(
      'tr.comment-row-split td[data-comment-side="RIGHT"] [data-draft-banner]',
    );
    expect(splitBanner?.textContent).toContain("split view draft note");
  });

  it("shows whole-file drafts and thread reply drafts inline, including on collapsed threads", () => {
    seedPrWorkspace();
    const thread = makeThread({
      id: "T_collapsed",
      path: "src/widget.ts",
      side: "RIGHT",
      line: 8,
      isResolved: true,
      comments: [makeComment({ id: "C_root", body: "Please check this" })],
    });
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [thread] }));

    resetUi({
      scope: "head",
      path: "src/widget.ts",
      commentsMode: "collapsed",
      drafts: {
        [fileDraftKey("src/widget.ts")]: "Overall file architecture thought",
        [replyDraftKey("T_collapsed")]: "Good catch, fixing now",
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    // Whole-file draft banner appears in FileThreadsBlock and reopens FileComposer on click
    const fileDraftBtn = screen.getByRole("button", {
      name: /Continue file draft on src\/widget\.ts: Overall file architecture thought/,
    });
    expect(fileDraftBtn).toBeTruthy();

    // Collapsed resolved thread carries a "Draft reply" chip
    const collapsedSummary = document.querySelector(
      '[data-thread-id="T_collapsed"] [data-thread-summary]',
    );
    expect(collapsedSummary?.textContent).toContain("Draft reply");

    // Expanding the thread reveals the reply draft banner, and clicking it opens ReplyBox
    fireEvent.click(collapsedSummary!);
    const replyDraftBtn = screen.getByRole("button", {
      name: /Continue reply draft: Good catch, fixing now/,
    });
    fireEvent.click(replyDraftBtn);
    expect(useUi.getState().replyTo).toBe("T_collapsed");
  });

  it("badges files with unsent drafts in FileList (even when Hide reviewed is active) and jumps to the draft on click", () => {
    seedPrWorkspace();
    const draftKey = lineDraftKey("README.md", "RIGHT", 7);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideReviewed: true,
      drafts: { [draftKey]: "README typo on line 7" },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <FileList />
      </QueryClientProvider>,
    );

    // README.md is reviewed, yet stays visible under Hide reviewed because it holds an unsent draft
    const marker = screen.getByRole("button", {
      name: "1 unsent draft (line R7) — click to jump",
    });
    expect(marker).toBeTruthy();

    fireEvent.click(marker);
    expect(useUi.getState().path).toBe("README.md");
    expect(useUi.getState().composer).toMatchObject({
      path: "README.md",
      side: "RIGHT",
      line: 7,
      draftKey,
    });
  });

  it("shows draft count on Toolbar Review button, lists unsent drafts in ReviewBar, disables Submit until accounted for, and supports Discard + Undo", async () => {
    const session = seedPrWorkspace();
    const lineKey = lineDraftKey("src/widget.ts", "RIGHT", 8);
    const convoKey = conversationDraftKey();
    resetUi({
      drawerOpen: true,
      scope: "head",
      path: "README.md",
      drafts: {
        [lineKey]: "Unposted inline comment",
        [convoKey]: "Unposted conversation comment",
      },
    });

    const review = makeReview({
      pending: { id: "PRR_1", body: "Summary" },
    });

    renderWithData(
      <>
        <Toolbar />
        <ReviewBar />
      </>,
      {
        session: { ...session, pr: { ...session.pr, author: "octocat" } },
        review,
      },
    );

    // Toolbar Review button shows 2 unsent drafts pill
    const draftPill = document.querySelector("[data-draft-pill]");
    expect(draftPill?.textContent).toBe("2");

    // ReviewBar lists both unsent drafts and disables all three submit buttons
    expect(screen.getByRole("region", { name: "Unsent drafts" })).toBeTruthy();
    expect(screen.getByText("src/widget.ts:8")).toBeTruthy();
    expect(screen.getByText("Conversation")).toBeTruthy();

    for (const label of ["Approve", "Comment", "Request changes"]) {
      expect(screen.getByRole("button", { name: label }).hasAttribute("disabled")).toBe(true);
    }

    // Discard first draft -> 1 draft remains -> submit still disabled; Undo (u) restores it!
    fireEvent.click(screen.getByRole("button", { name: "Discard draft on Conversation" }));
    expect(useUi.getState().drafts[convoKey]).toBeUndefined();
    expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(true);

    // Universal Undo restores the discarded draft
    await act(async () => {
      await undoLastReview();
    });
    expect(useUi.getState().drafts[convoKey]).toBe("Unposted conversation comment");

    // Discard both drafts -> Submit buttons become enabled immediately!
    fireEvent.click(screen.getByRole("button", { name: "Discard draft on Conversation" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard draft on src/widget.ts:8" }));
    expect(useUi.getState().drafts).toEqual({});
    expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Comment" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Request changes" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("persists drafts per PR through uiState and flushes active composer textareas on flushUiState", async () => {
    seedPrWorkspace();
    const key = lineDraftKey("src/widget.ts", "RIGHT", 8);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 8 },
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    expect(textarea).toBeTruthy();
    textarea.value = "Typed right before page reload without blurring";

    // Simulate pagehide flush while the textarea is still mounted & unblurred
    await act(async () => {
      await flushUiState(true);
    });

    expect(useUi.getState().drafts[key]).toBe("Typed right before page reload without blurring");
    expect(readPr(fixtureRef.locator).drafts).toEqual({
      [key]: "Typed right before page reload without blurring",
    });

    unmount();

    // Simulate fresh boot reading persisted PrUiState
    const saved = readPr(fixtureRef.locator);
    resetUiState({
      prs: {
        [fixtureRef.locator]: saved,
      },
    });
    expect(readPr(fixtureRef.locator).drafts?.[key]).toBe(
      "Typed right before page reload without blurring",
    );
  });

  it("discards line draft when clicking Cancel button on Composer without leaving a DraftCard", () => {
    seedPrWorkspace();
    const key = lineDraftKey("src/widget.ts", "RIGHT", 8);
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 8 },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    textarea.value = "Scratch thought to cancel";
    fireEvent.blur(textarea);
    expect(useUi.getState().drafts[key]).toBe("Scratch thought to cancel");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useUi.getState().composer).toBeNull();
    expect(useUi.getState().drafts[key]).toBeUndefined();
    expect(document.querySelector("[data-draft-banner]")).toBeNull();
  });

  it("does not create a phantom edit draft when blurring CommentEditor with unchanged baseline text", () => {
    seedPrWorkspace();
    const thread = makeThread({
      id: "T_edit",
      path: "src/widget.ts",
      side: "RIGHT",
      line: 8,
      comments: [makeComment({ id: "C_edit", body: "Original text", viewerCanUpdate: true })],
    });
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [thread] }));
    resetUi({ scope: "head", path: "src/widget.ts" });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea")!;
    expect(textarea.value).toBe("Original text");
    // Blur without modifying anything -> must NOT record a draft
    fireEvent.blur(textarea);
    expect(useUi.getState().drafts[editDraftKey("C_edit")]).toBeUndefined();
  });

  it("does not resurrect an edit draft when cancelling in ReviewBar while DiffPane also has the editor mounted", () => {
    seedPrWorkspace();
    const thread = makeThread({
      id: "T_shared",
      path: "src/widget.ts",
      side: "RIGHT",
      line: 8,
      comments: [
        makeComment({
          id: "C_shared",
          body: "Original pending",
          pending: true,
          viewerCanUpdate: true,
        }),
      ],
    });
    const review = makeReview({
      pending: { id: "PRR_1", body: "" },
      threads: [thread],
    });
    queryClient.setQueryData(reviewKey(fixtureRef), review);

    const editKey = editDraftKey("C_shared");
    resetUi({
      drawerOpen: true,
      scope: "head",
      path: "src/widget.ts",
      drafts: { [editKey]: "Revised pending text" },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
        <ReviewBar />
      </QueryClientProvider>,
    );

    // Both DiffPane and ReviewBar mount CommentEditor; click Cancel inside ReviewBar's dialog
    const dialog = screen.getByRole("dialog", { name: "Review" });
    const cancelInDrawer = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent === "Cancel",
    )!;
    fireEvent.click(cancelInDrawer);

    expect(useUi.getState().drafts[editKey]).toBeUndefined();
  });

  it("never injects another file's open composer into Single-File View after a scope switch, and keeps draft-pinned files reachable via expandAncestors and j/k under Hide reviewed", () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/widget.ts", { reviewed: false }),
        makeFile("docs/README.md", { reviewed: true }),
      ],
    });
    seedSession(queryClient, fixtureRef, session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), emptyMarks);
    queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), { moves: [] });
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "docs/README.md", 3, false),
      makeDiffPayload("docs/README.md"),
    );

    // Composer belongs to src/widget.ts, while active Single-File View is showing docs/README.md
    const readmeDraft = lineDraftKey("docs/README.md", "RIGHT", 7);
    resetUi({
      scope: "head",
      path: "docs/README.md",
      dir: null,
      hideReviewed: true,
      treeView: true,
      collapsedDirs: new Set(["docs"]),
      composer: { path: "src/widget.ts", side: "RIGHT", line: 8 },
      drafts: {
        [lineDraftKey("src/widget.ts", "RIGHT", 8)]: "widget draft",
        [readmeDraft]: "readme draft",
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    // src/widget.ts's open composer MUST NOT render inside docs/README.md!
    expect(document.querySelector(".comment-row.composer textarea")).toBeNull();

    // expandAncestors expands collapsed 'docs' even when Hide reviewed is true because docs/README.md holds a draft
    act(() => expandAncestors("docs/README.md"));
    expect(useUi.getState().collapsedDirs.has("docs")).toBe(false);

    // j/k (moveFile) traverses docs/README.md (sorted before src/ in tree mode) even though it is reviewed
    act(() => selectFile("src/widget.ts"));
    act(() => moveFile(-1));
    expect(useUi.getState().path).toBe("docs/README.md");
  });

  it("reopening a saved draft reverts unsaved edits and collapses to DraftCard on Cancel/Escape, while Delete draft removes it with Undo", async () => {
    seedPrWorkspace();
    const key = lineDraftKey("src/widget.ts", "RIGHT", 8);
    const fileKey = fileDraftKey("src/widget.ts");
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      drafts: {
        [key]: "Saved line draft",
        [fileKey]: "Saved file draft",
      },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );

    // 1. Reopen the saved line draft via its inline DraftCard
    fireEvent.click(screen.getByRole("button", { name: /Continue draft on line R8/i }));
    const lineTextarea = document.querySelector<HTMLTextAreaElement>(
      ".comment-row.composer textarea",
    )!;
    expect(lineTextarea.value).toBe("Saved line draft");

    // Header exposes an explicit Delete draft button
    expect(screen.getByRole("button", { name: "Delete draft" })).toBeTruthy();

    // Edit text AND blur (simulating mouse click onto Cancel), then click Cancel -> reverts to "Saved line draft" and collapses!
    lineTextarea.value = "Saved line draft + accidental edit";
    fireEvent.blur(lineTextarea);
    expect(useUi.getState().drafts[key]).toBe("Saved line draft + accidental edit");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useUi.getState().composer).toBeNull();
    expect(useUi.getState().drafts[key]).toBe("Saved line draft");
    expect(screen.getByRole("button", { name: /Continue draft on line R8/i })).toBeTruthy();

    // Reopen again and press Escape -> also preserves "Saved line draft" and collapses!
    fireEvent.click(screen.getByRole("button", { name: /Continue draft on line R8/i }));
    const reopenedTextarea = document.querySelector<HTMLTextAreaElement>(
      ".comment-row.composer textarea",
    )!;
    reopenedTextarea.value = "Another edit";
    fireEvent.keyDown(reopenedTextarea, { key: "Escape" });
    expect(useUi.getState().composer).toBeNull();
    expect(useUi.getState().drafts[key]).toBe("Saved line draft");

    // Reopen and click explicit Delete draft button -> deletes draft and offers Undo!
    fireEvent.click(screen.getByRole("button", { name: /Continue draft on line R8/i }));
    fireEvent.click(screen.getByRole("button", { name: "Delete draft" }));
    expect(useUi.getState().composer).toBeNull();
    expect(useUi.getState().drafts[key]).toBeUndefined();

    await act(async () => {
      await undoLastReview();
    });
    expect(useUi.getState().drafts[key]).toBe("Saved line draft");

    // 2. Whole-file saved draft also preserves on Cancel and deletes via Delete draft
    act(() => useUi.setState({ composer: null }));
    fireEvent.click(
      screen.getByRole("button", { name: /Continue file draft on src\/widget\.ts/i }),
    );
    const fileTextarea = document.querySelector<HTMLTextAreaElement>(
      "[data-file-comment-composer] textarea",
    )!;
    expect(fileTextarea.value).toBe("Saved file draft");
    fileTextarea.value = "Edited file draft";
    fireEvent.blur(fileTextarea);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useUi.getState().fileComposerPath).toBeNull();
    expect(useUi.getState().drafts[fileKey]).toBe("Saved file draft");

    fireEvent.click(
      screen.getByRole("button", { name: /Continue file draft on src\/widget\.ts/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete draft" }));
    expect(useUi.getState().drafts[fileKey]).toBeUndefined();
  });

  it("pins the reading place when adding a draft comment so pressing g (goBack) after navigating away returns to the draft", async () => {
    seedPrWorkspace();
    queryClient.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "README.md", 3, false),
      makeDiffPayload("README.md"),
    );
    resetUi({
      booted: true,
      markdownDiffMode: "raw",
      scope: "head",
      path: "src/widget.ts",
      focusLine: "RIGHT:8",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 8 },
    });

    const activePanel = useUi.getState().panels.active;
    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane panelId={activePanel} />
      </QueryClientProvider>,
    );

    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    textarea.value = "Remember to check error boundary here";

    // Navigate away to README.md WITHOUT even blurring first (flushActiveDrafts runs before selectFile)
    act(() => selectFile("README.md"));
    expect(useUi.getState().path).toBe("README.md");
    expect(useUi.getState().drafts[lineDraftKey("src/widget.ts", "RIGHT", 8)]).toBe(
      "Remember to check error boundary here",
    );

    // Pressing `g` (goBack) returns directly to src/widget.ts at RIGHT:8!
    const back = goBack();
    await waitFor(() => {
      expect(useUi.getState().path).toBe("src/widget.ts");
      expect(useUi.getState().focusLine).toBe("RIGHT:8");
      expect(useUi.getState().restoreIntent).toBeNull();
    });
    await back;

    // Pressing `Shift+G` (goForward) returns to README.md!
    const forward = goForward();
    await waitFor(() => {
      expect(useUi.getState().path).toBe("README.md");
      expect(useUi.getState().revealRequest).toBeNull();
    });
    await forward;
  });

  it("places caret at the end on reopen, copies draft markdown via quick actions, and edits/posts drafts directly from InboxPanel and ReviewBar", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const postedBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
          const rawBody = typeof init.body === "string" ? init.body : "{}";
          const parsed: unknown = JSON.parse(rawBody);
          const bodyVal =
            typeof parsed === "object" &&
            parsed !== null &&
            "body" in parsed &&
            typeof parsed.body === "string"
              ? parsed.body
              : "";
          postedBodies.push(bodyVal);
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                makeReview({
                  pending: { id: "PRR_1", body: "Summary" },
                }),
              ),
          });
        }
        if (url.includes("/review")) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                makeReview({
                  pending: { id: "PRR_1", body: "Summary" },
                }),
              ),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(makeDiffPayload("src/widget.ts")),
        });
      }),
    );

    const session = seedPrWorkspace();
    const inboxKey = lineDraftKey("src/widget.ts", "RIGHT", 7);
    const drawerKey = lineDraftKey("src/widget.ts", "RIGHT", 8);
    resetUi({
      inboxOpen: true,
      drawerOpen: true,
      scope: "head",
      path: "src/widget.ts",
      drafts: {
        [inboxKey]: "Draft visible in Inbox",
        [drawerKey]: "Draft in ReviewBar",
      },
    });

    const review = makeReview({
      pending: { id: "PRR_1", body: "Summary" },
    });

    renderWithData(
      <>
        <InboxPanel />
        <ReviewBar />
      </>,
      {
        session: { ...session, pr: { ...session.pr, author: "octocat" } },
        review,
      },
    );

    // 1. Copy quick action on Inbox draft copies its markdown
    fireEvent.click(screen.getAllByRole("button", { name: "Copy draft on src/widget.ts:7" })[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Draft visible in Inbox"));

    // 2. Click the draft inside InboxPanel -> opens inline editor with caret at the END of the text!
    const inboxPanel = document.querySelector<HTMLElement>("[data-inbox-panel]")!;
    const inboxDraftHead = [
      ...inboxPanel.querySelectorAll<HTMLButtonElement>("[data-inbox-item-head]"),
    ].find((btn) => btn.textContent?.includes("src/widget.ts:7"))!;
    fireEvent.click(inboxDraftHead);

    const inboxTextarea = inboxPanel.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(inboxTextarea.value).toBe("Draft visible in Inbox");
    expect(inboxTextarea.selectionStart).toBe("Draft visible in Inbox".length);
    expect(inboxTextarea.selectionEnd).toBe("Draft visible in Inbox".length);

    // Edit and post directly from InboxPanel without leaving Inbox!
    inboxTextarea.value = "Posted straight from Inbox";
    fireEvent.blur(inboxTextarea);
    fireEvent.click(within(inboxPanel).getByRole("button", { name: "Add review comment" }));
    await waitFor(() => expect(useUi.getState().drafts[inboxKey]).toBeUndefined());
    expect(postedBodies).toContain("Posted straight from Inbox");

    // 3. Open ReviewBar ("Submit review") and edit + post the second draft directly from ReviewBar!
    act(() => useUi.setState({ drawerOpen: true }));
    fireEvent.click(screen.getByRole("button", { name: "Edit draft on src/widget.ts:8" }));
    const dialog = screen.getByRole("dialog", { name: "Review" });
    const drawerTextarea = dialog.querySelector<HTMLTextAreaElement>(
      '[data-comment-card][data-draft="true"] textarea',
    )!;
    expect(drawerTextarea.value).toBe("Draft in ReviewBar");
    expect(drawerTextarea.selectionStart).toBe("Draft in ReviewBar".length);
    expect(drawerTextarea.selectionEnd).toBe("Draft in ReviewBar".length);

    drawerTextarea.value = "Posted straight from ReviewBar";
    fireEvent.blur(drawerTextarea);
    fireEvent.click(within(dialog).getByRole("button", { name: "Add review comment" }));
    await waitFor(() => expect(useUi.getState().drafts[drawerKey]).toBeUndefined());
    expect(postedBodies).toContain("Posted straight from ReviewBar");

    // Both drafts are now posted -> Approve / Submit review is immediately unlocked!
    expect(
      screen.getByRole("button", { name: "Approve" }).getAttribute("aria-disabled"),
    ).toBeNull();
  });

  it("syncs sibling mounted composers across surfaces without polluting visits, and resets inboxFilter='drafts' when the last draft is cleared", async () => {
    seedPrWorkspace();
    queryClient.setQueryData(
      reviewKey(fixtureRef),
      makeReview({ pending: { id: "PRR_1", body: "" } }),
    );
    const key = lineDraftKey("src/widget.ts", "RIGHT", 8);
    resetUi({
      booted: true,
      inboxOpen: true,
      inboxFilter: "drafts",
      drawerOpen: true,
      scope: "head",
      path: "src/widget.ts",
      composer: { path: "src/widget.ts", side: "RIGHT", line: 8, draftKey: key },
      drafts: { [key]: "Initial mounted text" },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
        <InboxPanel />
        <ReviewBar />
      </QueryClientProvider>,
    );

    const diffTextarea = document.querySelector<HTMLTextAreaElement>(
      ".comment-row.composer textarea",
    )!;
    expect(diffTextarea.value).toBe("Initial mounted text");

    // Edit the same draft inside ReviewBar while DiffPane's Composer stays mounted
    fireEvent.click(screen.getByRole("button", { name: "Edit draft on src/widget.ts:8" }));
    const dialog = screen.getByRole("dialog", { name: "Review" });
    const drawerTextarea = dialog.querySelector<HTMLTextAreaElement>(
      '[data-comment-card][data-draft="true"] textarea',
    )!;
    drawerTextarea.value = "Updated inside ReviewBar";
    fireEvent.blur(drawerTextarea);

    // Sibling DiffPane textarea immediately reflects the update and visits was NOT polluted!
    expect(diffTextarea.value).toBe("Updated inside ReviewBar");
    expect(useUi.getState().visits.stack).toHaveLength(0);

    // Deleting the last draft while inboxFilter === "drafts" resets inboxFilter to "unresolved"
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete draft" }));
    await waitFor(() => expect(useUi.getState().inboxFilter).toBe("unresolved"));
  });
});

const openAllEditors = (dialog: HTMLElement): void => {
  for (const button of within(dialog).getAllByRole("button", { name: /^Edit draft on/ })) {
    fireEvent.click(button);
  }
};

describe("draft surface editors in the review bar name the identity", () => {
  afterEach(() => {
    acting.login = null;
  });

  const openDraftEditors = (): HTMLElement => {
    const session = seedPrWorkspace();
    const thread = makeThread({
      id: "T_surface",
      path: "src/widget.ts",
      line: 8,
      comments: [
        makeComment({ id: "C_surface", body: "Original", pending: true, viewerCanUpdate: true }),
      ],
    });
    resetUi({
      drawerOpen: true,
      scope: "head",
      path: "src/widget.ts",
      drafts: {
        [conversationDraftKey()]: "A conversation draft",
        [replyDraftKey("T_surface")]: "A reply draft",
        [editDraftKey("C_surface")]: "An edit draft",
      },
    });
    renderWithData(<ReviewBar />, {
      session: { ...session, pr: { ...session.pr, author: "octocat" } },
      review: makeReview({ pending: { id: "PRR_1", body: "" }, threads: [thread] }),
    });
    return screen.getByRole("dialog", { name: "Review" });
  };

  it("captions the reply and conversation editors, and not the edit editor", () => {
    acting.login = "jane";
    const dialog = openDraftEditors();
    openAllEditors(dialog);
    // Each editor's own action row: the reply and conversation drafts create
    // content and are captioned; the edit draft changes existing content.
    const rowOf = (name: string): HTMLElement => {
      const button = within(dialog)
        .getAllByRole("button", { name })
        .find((candidate) => within(candidate.parentElement!).queryByText("Cancel"));
      return button!.parentElement!;
    };
    expect(within(rowOf("Reply")).getAllByText("as @jane")).toHaveLength(1);
    expect(within(rowOf("Comment")).getAllByText("as @jane")).toHaveLength(1);
    expect(within(rowOf("Save")).queryByText(/^as @/)).toBeNull();
  });

  it("has no caption on any editor while signed out", () => {
    const dialog = openDraftEditors();
    openAllEditors(dialog);
    expect(within(dialog).queryByText(/^as @/)).toBeNull();
  });
});

describe("text typed on one revision of a file and opened on another", () => {
  beforeEach(() => {
    queryClient.clear();
    resetUiState();
    resetUi({ scope: "head", path: "src/widget.ts", view: "unified" });
  });
  afterEach(() => queryClient.clear());

  describe("a row whose drafts come from two revisions", () => {
    const path = "src/widget.ts";
    const headMeta = {
      scope: "head",
      oldPath: path,
      revs: { left: "base-sha", right: "head-sha", leftCommit: null },
    };
    const commitMeta = {
      scope: "c1oid",
      oldPath: path,
      revs: { left: "parentoid", right: "c1oid", leftCommit: null },
    };
    const box = (): HTMLTextAreaElement =>
      document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    /** The commit's diff, on screen; head's line 7 is its line 8. */
    const renderCommit = (state: Parameters<typeof resetUi>[0]): void => {
      seedPrWorkspace();
      seedSession(
        queryClient,
        fixtureRef,
        makeSession({
          headFiles: [makeFile(path, { blob: "blob-head" })],
          commits: [makeCommit({ oid: "c1oid", files: [makeFile(path, { blob: "blob-c1" })] })],
        }),
      );
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", "c1oid", path, 3, false), {
        ...makeDiffPayload(path),
        revs: { left: "parentoid", right: "c1oid" },
      });
      queryClient.setQueryData(
        lineMapKey(fixtureRef, "unbound", { rev: "head-sha", path }, { rev: "c1oid", path }),
        { status: "mapped", hunks: [{ fromStart: 1, fromCount: 0, toStart: 2, toCount: 1 }] },
      );
      resetUi({ scope: "c1oid", path, ...state });
      render(
        <QueryClientProvider client={queryClient}>
          <DiffPane />
        </QueryClientProvider>,
      );
    };

    it.each([
      [
        "its card",
        () => void fireEvent.click(screen.getByRole("button", { name: /Continue draft on/ })),
      ],
      ["the comment shortcut", () => runLineComment()],
    ])("keeps a draft of another line anchored where it was, opened from %s", (_name, open) => {
      const key = lineDraftKey(path, "RIGHT", 7);
      renderCommit({
        focusLine: "RIGHT:8",
        drafts: { [key]: "Why two?" },
        draftMeta: { [key]: headMeta },
      });
      act(open);
      expect(useUi.getState().composer).toMatchObject({ line: 8, draftKey: key });
      expect(box().value).toBe("Why two?");
      act(() => box().focus());
      fireEvent.blur(box());
      expect(useUi.getState().draftMeta).toEqual({ [key]: headMeta });
      act(() => box().focus());
      box().value = "Why two, not three?";
      fireEvent.blur(box());
      expect(useUi.getState().drafts).toEqual({ [key]: "Why two, not three?" });
      expect(useUi.getState().draftMeta).toEqual({ [key]: headMeta });
    });

    it("opens the row's own draft before one placed there from another revision", () => {
      const moved = lineDraftKey(path, "RIGHT", 7);
      const own = lineDraftKey(path, "RIGHT", 8);
      renderCommit({
        focusLine: "RIGHT:8",
        drafts: { [moved]: "On head's line 7", [own]: "On this line 8" },
        draftMeta: { [moved]: headMeta, [own]: commitMeta },
      });
      act(() => runLineComment());
      expect(box().value).toBe("On this line 8");
    });

    it("opens the row's own draft, not another revision's of the same number", () => {
      const other = lineDraftKey(path, "RIGHT", 8);
      const own = `line|${path}|RIGHT:08`;
      renderCommit({
        focusLine: "RIGHT:8",
        drafts: { [other]: "On head's line 8", [own]: "On this line 8" },
        draftMeta: { [other]: headMeta, [own]: commitMeta },
      });
      act(() => runLineComment());
      expect(box().value).toBe("On this line 8");
      act(() => useUi.setState({ composer: null }));
      act(() => openComposer("RIGHT", 8, path));
      expect(box().value).toBe("On this line 8");
    });
  });

  it("keeps an open note form's text when its file's blob changes, for the row it was typed on", async () => {
    seedPrWorkspace();
    const show = (newBlob: string): void => {
      const diff = makeDiffPayload("src/widget.ts");
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false), {
        ...diff,
        files: diff.files.map((file) => ({
          ...file,
          newBlob,
          hunks: file.hunks.map((hunk) => ({
            ...hunk,
            lines: hunk.lines.map((line) => ({ ...line, text: `${line.text} // ${newBlob}` })),
          })),
        })),
      });
    };
    show("blob-1");
    render(
      <QueryClientProvider client={queryClient}>
        <DiffPane />
      </QueryClientProvider>,
    );
    const name = (): HTMLInputElement => screen.getByPlaceholderText("Name (required)");
    act(() => openNoteForm("RIGHT", 8));
    fireEvent.change(name(), { target: { value: "half typed" } });
    act(() => show("blob-2"));
    await waitFor(() =>
      expect(document.querySelector(".diff-table")!.textContent).toContain("blob-2"),
    );
    expect(name().value).toBe("half typed");
    fireEvent.change(name(), { target: { value: "half typed, and more" } });
    expect(name().value).toBe("half typed, and more");

    // Kept for the row it was typed on: the same line of the new blob opens empty.
    act(() => useUi.setState({ noteForm: null }));
    act(() => openNoteForm("RIGHT", 8));
    expect(name().value).toBe("");
    act(() => useUi.setState({ noteForm: null }));
    act(() => show("blob-1"));
    await waitFor(() =>
      expect(document.querySelector(".diff-table")!.textContent).toContain("blob-1"),
    );
    act(() => openNoteForm("RIGHT", 8));
    expect(name().value).toBe("half typed, and more");
  });

  describe("Add note", () => {
    const path = "src/widget.ts";
    /** Line 8 as it reads at `head`; `blob` null when the diff doesn't name one. */
    const show = (blob: string | null, head: string): void => {
      const diff = makeDiffPayload(path);
      queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), {
        ...diff,
        revs: { left: "base-sha", right: head },
        files: diff.files.map((file) => ({
          ...file,
          ...(blob === null ? {} : { newBlob: blob }),
          hunks: file.hunks.map((hunk) => ({
            ...hunk,
            lines: hunk.lines.map((line) => ({ ...line, text: `${line.text} // ${blob} ${head}` })),
          })),
        })),
      });
    };
    const seedHead = (blob: string, head: string): void =>
      void seedSession(
        queryClient,
        fixtureRef,
        makeSession({ head, headFiles: [makeFile(path, { blob })] }),
      );
    const swapped = (text: string): Promise<void> =>
      waitFor(() =>
        expect(document.querySelector(".diff-table")!.textContent).toContain(`// ${text}`),
      );
    const name = (): HTMLInputElement => screen.getByPlaceholderText("Name (required)");
    const add = (): HTMLButtonElement => screen.getByRole("button", { name: "Add note" });
    const typeNote = (blob: string | null): void => {
      seedPrWorkspace();
      seedHead("blob-1", "head-sha");
      show(blob, "head-sha");
      render(
        <QueryClientProvider client={queryClient}>
          <DiffPane />
        </QueryClientProvider>,
      );
      act(() => openNoteForm("RIGHT", 8));
      fireEvent.change(name(), { target: { value: "half typed" } });
    };
    let posts: unknown[];
    let answered: Promise<void>;

    beforeEach(() => {
      posts = [];
      answered = Promise.resolve();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (!url.includes("/notes") || typeof init?.body !== "string") {
            return new Response("{}", { status: 404 });
          }
          posts.push(JSON.parse(init.body));
          await answered;
          return new Response(JSON.stringify(emptyNotes), {
            headers: { "content-type": "application/json" },
          });
        }),
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    const saved = { blobSha: "blob-1", line: 8, side: "RIGHT", name: "half typed" };

    it.each([
      ["its blob is unchanged", "blob-1", "blob-1", "head-sha"],
      ["its file has another blob since", "blob-1", "blob-2", "head-2"],
      ["its blob is unknown and its revision unchanged", null, null, "head-sha"],
    ])("saves on the content the form was opened on when %s", async (_name, opened, now, head) => {
      typeNote(opened);
      if (now !== opened) {
        act(() => {
          seedHead("blob-2", head);
          show(now, head);
        });
        await swapped(`${now} ${head}`);
      }
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(add());
      await waitFor(() => expect(useUi.getState().noteForm).toBeNull());
      expect(posts).toEqual([saved]);
      expect(useUi.getState().unfinishedNotes).toEqual({});
      const elsewhere = opened !== null && now !== opened;
      expect(useUi.getState().toast?.message ?? "").toBe(
        elsewhere
          ? "Note saved on the version of the file you opened it on, not the one shown now. It's in Notes."
          : "",
      );
    });

    describe("while the request runs", () => {
      const body = (): HTMLInputElement => screen.getByPlaceholderText("Note (optional)");
      /** Sends the note on line 8, does `meanwhile`, then lets the answer land. */
      const send = async (meanwhile: () => void): Promise<void> => {
        let answer = (): void => {};
        answered = new Promise((resolve) => (answer = resolve));
        typeNote("blob-1");
        fireEvent.click(add());
        await waitFor(() => expect(posts).toEqual([saved]));
        act(meanwhile);
        await act(async () => {
          answer();
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      };

      it("leaves the form of another line open", async () => {
        await send(() => openNoteForm("RIGHT", 7));
        expect(useUi.getState().noteForm).toMatchObject({ line: 7 });
        expect(name().value).toBe("");
        expect(useUi.getState().unfinishedNotes).toEqual({});
      });

      it("stays open with what was typed after it was sent", async () => {
        await send(() => void fireEvent.change(body(), { target: { value: "and why" } }));
        expect(useUi.getState().noteForm).toMatchObject({ line: 8 });
        expect([name().value, body().value]).toEqual(["half typed", "and why"]);
      });

      it("closes also when it was closed and opened again on the same text", async () => {
        await send(() => {
          useUi.setState({ noteForm: null });
          openNoteForm("RIGHT", 8);
        });
        expect(useUi.getState().noteForm).toBeNull();
      });
    });

    it("asks for a name when only details are given, and closes with neither", async () => {
      typeNote("blob-1");
      const body = screen.getByPlaceholderText<HTMLInputElement>("Note (optional)");
      fireEvent.change(name(), { target: { value: " " } });
      fireEvent.change(body, { target: { value: "why two?" } });
      fireEvent.click(add());
      expect(screen.getByRole("alert").textContent).toBe("Give the note a name to add it.");
      expect(document.activeElement).toBe(name());
      expect(body.value).toBe("why two?");
      fireEvent.change(name(), { target: { value: "half typed" } });
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(add());
      await waitFor(() => expect(posts).toEqual([{ ...saved, note: "why two?" }]));
      await waitFor(() => expect(useUi.getState().noteForm).toBeNull());

      act(() => openNoteForm("RIGHT", 8));
      fireEvent.keyDown(name(), { key: "Enter" });
      expect(useUi.getState().noteForm).toBeNull();
      expect(posts).toHaveLength(1);
    });

    it.each([
      ["the rows are at another revision", true],
      ["only the session is, its rows not refetched yet", false],
    ])("saves nothing when the blob was unknown and %s", async (_name, rowsToo) => {
      typeNote(null);
      act(() => {
        seedHead("blob-2", "head-2");
        if (rowsToo) show("blob-2", "head-2");
      });
      if (rowsToo) await swapped("blob-2 head-2");
      const alert = await screen.findByRole("alert");
      // Only the commit is known to have changed.
      expect(alert.textContent).toContain("The diff moved to another commit");
      expect(alert.textContent).not.toMatch(/file changed/i);
      expect(add().disabled).toBe(true);
      await act(async () => void fireEvent.keyDown(name(), { key: "Enter" }));
      expect(posts).toEqual([]);
      expect(name().value).toBe("half typed");
    });
  });
});
