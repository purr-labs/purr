import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type {
  BlobPayload,
  DiffFile,
  DiffLine,
  DiffResponse,
  MarksPayload,
  NotesPayload,
  ReviewPayload,
  SessionPayload,
} from "@purr/api-types";
import { queryProblem } from "@purr/search-query";
import { jumpToSearchResult, toggleCurrentHunkReviewed, toggleLineMark } from "../actions.ts";
import { findController } from "../lib/findController.ts";
import { matchExists, readFindSources } from "../lib/findSources.ts";
import {
  captureContextAnchors,
  cleanPanelMemory,
  queryLineElement,
  panelAnchors,
  scrollMemory,
  stickyTopEdge,
  unopened,
} from "../lib/panels.ts";
import { reviewModel } from "../lib/reviewModels.ts";
import { fileData } from "../navReady.ts";
import { resetNav } from "../navTransaction.ts";
import { navigateUnreviewed } from "../reviewNavigation.ts";
import { prBlobQuery } from "../queries/blob.ts";
import {
  highlightSnippetQuery,
  type CachedHighlightSnippet,
} from "../queries/highlightSnippets.ts";
import { diffKey, marksKey } from "../queries.ts";
import { actingKey, adoptActing, installPrScope } from "../queries/acting.ts";
import { authKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { openSplitPanel, setOccurrence, setView, useUi } from "../store.ts";
import { useTheme } from "../theme.ts";
import {
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeAuth,
  makeFile,
  makeMarks,
  makeNote,
  makeNotes,
  makeReview,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
  stubReviewFetch,
} from "../test/fixtures.tsx";
import { DiffPane, openComposer } from "./DiffPane.tsx";
import { FindBar } from "./FindBar.tsx";
import { createTableScrollStore } from "./MarkdownDiffView.tsx";

const MD_PATH = "docs/deploying.md";
const SNAPSHOT = "unbound";

const BASE_MD = [
  "# Deploying Purr",
  "",
  "Follow this checklist before promoting a build.",
  "",
  "## Environments",
  "",
  "| Environment | URL | Rollout |",
  "| --- | --- | --- |",
  "| staging | https://staging.purr.dev | auto |",
  "| production | https://app.purr.dev | manual |",
  "",
  "## Checklist",
  "",
  "- Verify CI passes on main",
  "- Tell #releases in Slack",
  "",
  "```ts",
  "const env = 'staging';",
  "```",
  "",
  "## Contacts",
  "",
  "Reach out to the on-call engineer if rollout stalls.",
  "",
].join("\n");

const HEAD_MD = [
  "# Deploying Purr",
  "",
  "Follow this checklist before promoting a release build.",
  "",
  "## Environments",
  "",
  "| Environment | URL | Rollout |",
  "| --- | --- | --- |",
  "| staging | https://staging.purr.dev | auto |",
  "| canary | https://canary.purr.dev | 10% |",
  "| production | https://app.purr.dev | manual |",
  "",
  "## Checklist",
  "",
  "- Verify CI passes on main",
  "- Post the release notes in #releases",
  "",
  "```ts",
  "const env = 'production';",
  "```",
  "",
  "## Contacts",
  "",
  "Reach out to the on-call engineer if rollout stalls.",
  "",
].join("\n");

const makeBlobPayload = (text: string, path = MD_PATH, rev = "head-sha"): BlobPayload => {
  const lines = text.replace(/\n$/, "").split("\n");
  return {
    owner: "octo",
    repo: "purr",
    rev,
    oid: `blob-${rev}`,
    path,
    content: text,
    lines,
    totalLines: lines.length,
    binary: false,
    size: text.length,
  };
};

const makeMdDiffFile = (overrides: Partial<DiffFile> = {}): DiffFile => ({
  oldPath: MD_PATH,
  path: MD_PATH,
  oldBlob: "blob-base",
  newBlob: "blob-head",
  status: "modified",
  binary: false,
  displayPath: MD_PATH,
  additions: 4,
  deletions: 3,
  hunks: [
    {
      header: "@@ -1,20 +1,21 @@",
      oldStart: 1,
      newStart: 1,
      lines: [
        { type: "context", oldNumber: 1, newNumber: 1, text: "# Deploying Purr" },
        { type: "context", oldNumber: 2, newNumber: 2, text: "" },
        {
          type: "del",
          oldNumber: 3,
          newNumber: null,
          text: "Follow this checklist before promoting a build.",
        },
        {
          type: "add",
          oldNumber: null,
          newNumber: 3,
          text: "Follow this checklist before promoting a release build.",
        },
        { type: "context", oldNumber: 4, newNumber: 4, text: "" },
        { type: "context", oldNumber: 5, newNumber: 5, text: "## Environments" },
        { type: "context", oldNumber: 6, newNumber: 6, text: "" },
        { type: "context", oldNumber: 7, newNumber: 7, text: "| Environment | URL | Rollout |" },
        { type: "context", oldNumber: 8, newNumber: 8, text: "| --- | --- | --- |" },
        {
          type: "context",
          oldNumber: 9,
          newNumber: 9,
          text: "| staging | https://staging.purr.dev | auto |",
        },
        {
          type: "add",
          oldNumber: null,
          newNumber: 10,
          text: "| canary | https://canary.purr.dev | 10% |",
        },
        {
          type: "context",
          oldNumber: 10,
          newNumber: 11,
          text: "| production | https://app.purr.dev | manual |",
        },
        { type: "context", oldNumber: 11, newNumber: 12, text: "" },
        { type: "context", oldNumber: 12, newNumber: 13, text: "## Checklist" },
        { type: "context", oldNumber: 13, newNumber: 14, text: "" },
        { type: "context", oldNumber: 14, newNumber: 15, text: "- Verify CI passes on main" },
        { type: "del", oldNumber: 15, newNumber: null, text: "- Tell #releases in Slack" },
        {
          type: "add",
          oldNumber: null,
          newNumber: 16,
          text: "- Post the release notes in #releases",
        },
        { type: "context", oldNumber: 16, newNumber: 17, text: "" },
        { type: "context", oldNumber: 17, newNumber: 18, text: "```ts" },
        { type: "del", oldNumber: 18, newNumber: null, text: "const env = 'staging';" },
        { type: "add", oldNumber: null, newNumber: 19, text: "const env = 'production';" },
        { type: "context", oldNumber: 19, newNumber: 20, text: "```" },
      ],
    },
  ],
  ...overrides,
});

const seedMdBlobs = (baseText = BASE_MD, headText = HEAD_MD, oldPath = MD_PATH, path = MD_PATH) => {
  queryClient.setQueryData(
    prBlobQuery(fixtureRef, SNAPSHOT, oldPath, "base-sha").queryKey,
    makeBlobPayload(baseText),
  );
  queryClient.setQueryData(
    prBlobQuery(fixtureRef, SNAPSHOT, path, "head-sha").queryKey,
    makeBlobPayload(headText),
  );
};

const defaultMdMarks = makeMarks({}, { base: "base-sha", head: "head-sha" });

const renderMdPane = (opts?: {
  file?: DiffFile | null;
  diffResponse?: DiffResponse;
  session?: SessionPayload;
  review?: ReviewPayload;
  notes?: NotesPayload;
  marks?: MarksPayload;
  context?: number;
  hideWhitespace?: boolean;
}) => {
  const session =
    opts?.session ??
    makeSession({
      base: "base-sha",
      head: "head-sha",
      headFiles: [makeFile(MD_PATH, { additions: 4, deletions: 3 })],
    });
  const context = opts?.context ?? useUi.getState().context;
  const hideWhitespace = opts?.hideWhitespace ?? useUi.getState().hideWhitespace;
  const diffResponse: DiffResponse = opts?.diffResponse ?? {
    revs: { left: "base-sha", right: "head-sha" },
    files: opts?.file === null ? [] : [opts?.file ?? makeMdDiffFile()],
    whitespaceOnly: false,
  };
  queryClient.setQueryData(
    diffKey(fixtureRef, SNAPSHOT, "head", MD_PATH, context, hideWhitespace),
    diffResponse,
  );
  return renderWithData(<DiffPane />, {
    client: queryClient,
    session,
    review: opts?.review ?? emptyReview,
    notes: opts?.notes ?? emptyNotes,
    marks: opts?.marks ?? defaultMdMarks,
  });
};

describe("DiffPane rendered markdown view (Part 2)", () => {
  beforeEach(() => {
    queryClient.clear();
    scrollMemory.clear();
    resetNav();
    resetUi({
      scope: "head",
      path: MD_PATH,
      booted: true,
      panels: { active: "main", panels: [{ id: "main", path: MD_PATH, dir: null }] },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("always waits for full blobs and renders pure-rename or whitespace-hidden markdown files from blobs (Review Focus #3)", async () => {
    const file = makeMdDiffFile();
    // 1. Cold blob cache: even at FULL_CONTEXT (100000), must show loading state with data-place-placeholder
    //    and never render partial hunks as the whole file.
    useUi.setState({ context: 100000 });
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => {}));

    try {
      const { container } = renderMdPane({ file, context: 100000 });

      expect(container.querySelector("[data-place-placeholder]")).not.toBeNull();
      expect(container.querySelector(".md-diff-table")).toBeNull();

      // Resolve blobs in cache -> full rendered markdown table mounts
      act(() => {
        seedMdBlobs();
      });

      await waitFor(() => {
        expect(container.querySelector(".md-diff-table")).not.toBeNull();
      });
      expect(container.textContent).toContain("Contacts");
      expect(container.textContent).toContain("Reach out to the on-call engineer");
    } finally {
      globalThis.fetch = origFetch;
    }

    cleanup();
    queryClient.clear();
    resetUi({ scope: "head", path: MD_PATH, booted: true });

    // 2. Pure rename (status: "renamed", hunks: []) renders full markdown from blobs
    const renamedFile = makeMdDiffFile({
      status: "renamed",
      oldPath: "docs/old-deploying.md",
      path: MD_PATH,
      hunks: [],
      additions: 0,
      deletions: 0,
    });
    const renameSession = makeSession({
      base: "base-sha",
      head: "head-sha",
      headFiles: [
        makeFile(MD_PATH, {
          status: "renamed",
          oldPath: "docs/old-deploying.md",
          additions: 0,
          deletions: 0,
        }),
      ],
    });
    seedMdBlobs(HEAD_MD, HEAD_MD, "docs/old-deploying.md", MD_PATH);
    const { container: renameContainer } = renderMdPane({
      file: renamedFile,
      session: renameSession,
    });
    expect(renameContainer.querySelector(".md-diff-table")).not.toBeNull();
    expect(renameContainer.textContent).toContain("Deploying Purr");

    cleanup();
    queryClient.clear();
    resetUi({ scope: "head", path: MD_PATH, hideWhitespace: true, booted: true });

    // 3. Whitespace-hidden empty diff (files: [], whitespaceOnly: true) renders full markdown from blobs
    seedMdBlobs(HEAD_MD, HEAD_MD, MD_PATH, MD_PATH);
    const wsDiff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      files: [],
      whitespaceOnly: true,
    };
    const { container: wsContainer } = renderMdPane({
      diffResponse: wsDiff,
      hideWhitespace: true,
    });
    expect(wsContainer.querySelector(".md-diff-table")).not.toBeNull();
    expect(wsContainer.textContent).toContain("Deploying Purr");
  });

  it("renders a .md file in Rendered mode by default with the Rendered | Raw switch, and applies Raw globally across markdown files without affecting SVG mode", () => {
    const OTHER_MD_PATH = "docs/architecture.md";
    seedMdBlobs();
    seedMdBlobs(BASE_MD, HEAD_MD, OTHER_MD_PATH, OTHER_MD_PATH);

    const session = makeSession({
      base: "base-sha",
      head: "head-sha",
      headFiles: [
        makeFile(MD_PATH, { additions: 4, deletions: 3 }),
        makeFile(OTHER_MD_PATH, { additions: 4, deletions: 3 }),
      ],
    });
    const otherFile = makeMdDiffFile({
      oldPath: OTHER_MD_PATH,
      path: OTHER_MD_PATH,
      displayPath: OTHER_MD_PATH,
    });
    queryClient.setQueryData(diffKey(fixtureRef, SNAPSHOT, "head", OTHER_MD_PATH, 3, false), {
      revs: { left: "base-sha", right: "head-sha" },
      files: [otherFile],
      whitespaceOnly: false,
    } satisfies DiffResponse);

    const { container } = renderMdPane({ session });

    expect(container.querySelector(".md-diff-table")).not.toBeNull();
    const rawRadio = screen.getByRole("radio", { name: "Raw" });
    const renderedRadio = screen.getByRole("radio", { name: "Rendered" });
    expect(renderedRadio.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(rawRadio);
    expect(useUi.getState().markdownDiffMode).toBe("raw");
    expect(useUi.getState().svgDiffMode).toBe("rendered");
    expect(container.querySelector(".md-diff-table")).toBeNull();
    expect(container.querySelector("table.diff-table")).not.toBeNull();

    // Navigating to the next .md file keeps Raw mode globally
    act(() => {
      useUi.setState({
        path: OTHER_MD_PATH,
        panels: { active: "main", panels: [{ id: "main", path: OTHER_MD_PATH, dir: null }] },
      });
    });
    expect(container.querySelector(".md-diff-table")).toBeNull();
    expect(container.querySelector("table.diff-table")).not.toBeNull();
  });

  it("places existing threads (including threads on unchanged lines outside the 3-line raw hunk context) and notes beneath their containing rendered row", () => {
    seedMdBlobs();

    // Thread on RIGHT:10 ("canary" table row) and live thread on unchanged RIGHT:24 ("Contacts" paragraph, outside the hunk!)
    const canaryThread = makeThread({
      id: "t-canary",
      path: MD_PATH,
      side: "RIGHT",
      line: 10,
      originalLine: 10,
      comments: [makeComment({ id: "c-1", body: "Check canary rollout percentage" })],
    });
    const contactsThread = makeThread({
      id: "t-contacts",
      path: MD_PATH,
      side: "RIGHT",
      line: 24,
      originalLine: 24,
      comments: [makeComment({ id: "c-2", body: "Add pagerduty link to contacts" })],
    });
    const outdatedThread = makeThread({
      id: "t-outdated",
      path: MD_PATH,
      side: "RIGHT",
      line: null,
      originalLine: 5,
      isOutdated: true,
      comments: [makeComment({ id: "c-3", body: "Old outdated note" })],
    });
    const note = makeNote({
      id: "note-1",
      blobSha: `blob-${MD_PATH}`,
      side: "RIGHT",
      line: 10,
      name: "canary-note",
    });

    const reviewPayload = makeReview({
      threads: [canaryThread, contactsThread, outdatedThread],
    });
    const fetchSpy = stubReviewFetch(() => reviewPayload);
    const { container } = renderMdPane({
      review: reviewPayload,
      notes: makeNotes([note]),
    });

    // No GET .../lines expansion request should be fired because the full file is already present
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("/lines?"))).toBe(false);

    const canaryRow = container.querySelector('tr.md-row[data-right-key="RIGHT:10"]');
    expect(canaryRow).not.toBeNull();
    expect(canaryRow?.nextElementSibling?.classList.contains("comment-row")).toBe(true);
    expect(canaryRow?.nextElementSibling?.textContent).toContain("Check canary rollout percentage");
    expect(canaryRow?.textContent).toContain("canary-note");

    const contactsRow = container.querySelector('tr.md-row[data-right-key="RIGHT:24"]');
    expect(contactsRow).not.toBeNull();
    expect(contactsRow?.nextElementSibling?.textContent).toContain(
      "Add pagerduty link to contacts",
    );

    const unplacedDetails = container.querySelector("details[data-unplaced-threads]");
    expect(unplacedDetails?.textContent).toContain("Old outdated note");
  });

  it("publishes rendered ReviewModel hooks from DiffTableWithMarks so an edited row's comment posts LEFT->RIGHT and its ✓ marks both sides", async () => {
    seedMdBlobs();

    const postedBodies: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
        if (typeof init.body === "string") postedBodies.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({
            threads: [],
            conversationComments: [],
            reviews: [],
            pendingReview: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/marks/batch") && init?.method === "POST") {
        if (typeof init.body === "string") postedBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify(emptyMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    try {
      renderMdPane();

      // Open composer on the edited list item (LEFT 15 -> RIGHT 16)
      act(() => {
        openComposer("RIGHT", 16, MD_PATH);
      });

      expect(screen.getByText("New comment on lines L15–R16")).toBeTruthy();

      const textarea = screen.getByPlaceholderText("Leave a comment…");
      fireEvent.change(textarea, { target: { value: "Great wording improvement" } });
      const singleBtn = screen.getByRole("button", { name: /Add single comment/i });
      fireEvent.click(singleBtn);

      await waitFor(() => {
        expect(postedBodies.length).toBeGreaterThanOrEqual(1);
      });
      expect(postedBodies[0]).toMatchObject({
        path: MD_PATH,
        side: "RIGHT",
        line: 16,
        startLine: 15,
        startSide: "LEFT",
        body: "Great wording improvement",
      });

      // Toggle review mark on the edited list item (RIGHT 16) -> marks both LEFT 15 and RIGHT 16
      postedBodies.length = 0;
      await act(async () => {
        await toggleLineMark(MD_PATH, "RIGHT", 16);
      });

      expect(postedBodies).toHaveLength(1);
      expect(postedBodies[0]).toMatchObject({
        changes: expect.arrayContaining([
          { path: MD_PATH, side: "LEFT", start: 15, end: 15, on: true },
          { path: MD_PATH, side: "RIGHT", start: 16, end: 16, on: true },
        ]),
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("maps git's real hunks onto rendered lines: 1 header (26 left) on docs/deploying.md, 2 headers on far-apart hunks, mid-table widening, list merging, and exact total count", () => {
    // 1. docs/deploying.md fixture from /tmp/md-mock/docs.mjs: 1 raw hunk (18 additions + 8 deletions = 26) -> 1 rendered header ("26 left")
    const mockBase = [
      "# Deploying",
      "",
      "This guide covers how a release goes from a merged PR to production.",
      "",
      "## Before you start",
      "",
      "- You need write access to the `deploy` repo.",
      "- Make sure CI is green on `main`.",
      "- Tell #releases you are starting.",
      "",
      "## Environments",
      "",
      "| Environment | URL | Who can deploy |",
      "| --- | --- | --- |",
      "| staging | staging.example.com | anyone |",
      "| production | example.com | release managers |",
      "",
      "## Running a deploy",
      "",
      "Run the deploy script from the repo root:",
      "",
      "```bash",
      "./scripts/deploy.sh production",
      "```",
      "",
      "The script builds the image, pushes it and restarts every node at once.",
      "",
      "## Rolling back",
      "",
      "If something breaks, run the deploy script again with the previous tag.",
      "",
      "## Contacts",
      "",
      "Ask in #releases if anything is unclear.",
      "",
    ].join("\n");
    const mockHead = [
      "# Deploying",
      "",
      "This guide covers how a release goes from a merged PR to production.",
      "",
      "## Before you start",
      "",
      "- You need write access to the `deploy` repo.",
      "- Make sure CI is green on `main`.",
      "  - Flaky jobs count as red; rerun them first.",
      "- Post the release notes in #releases before you start.",
      "",
      "## Environments",
      "",
      "| Environment | URL | Who can deploy | Rollout |",
      "| --- | --- | --- | --- |",
      "| staging | staging.example.com | anyone | all at once |",
      "| canary | canary.example.com | release managers | 5% of traffic |",
      "| production | example.com | release managers | staged |",
      "",
      "## Running a deploy",
      "",
      "Run the deploy script from the repo root:",
      "",
      "```bash",
      "./scripts/deploy.sh production --staged",
      "# watch the canary dashboard before continuing",
      "./scripts/deploy.sh production --promote",
      "```",
      "",
      "The script builds the image, pushes it and restarts nodes in waves of 10%.",
      "",
      "### Rollout waves",
      "",
      "1. Canary takes 5% of traffic for 15 minutes.",
      "2. Production rolls out in waves of 10%.",
      "3. Each wave waits for health checks before the next.",
      "",
      "## Rolling back",
      "",
      "If something breaks, run `./scripts/deploy.sh rollback`. It stops the current wave and restores the previous tag.",
      "",
      "## Contacts",
      "",
      "Ask in #releases if anything is unclear.",
      "",
    ].join("\n");

    const oneHunkFile = makeMdDiffFile({
      additions: 18,
      deletions: 8,
      hunks: [
        {
          header: "@@ -7,28 +7,38 @@",
          oldStart: 7,
          newStart: 7,
          lines: [
            { type: "context", oldNumber: 7, newNumber: 7, text: "- You need write access" },
            { type: "context", oldNumber: 8, newNumber: 8, text: "- Make sure CI is green" },
            { type: "del", oldNumber: 9, newNumber: null, text: "- Tell #releases" },
            { type: "add", oldNumber: null, newNumber: 9, text: "  - Flaky jobs count" },
            { type: "add", oldNumber: null, newNumber: 10, text: "- Post the release notes" },
            { type: "del", oldNumber: 13, newNumber: null, text: "| Environment | URL | Who |" },
            { type: "del", oldNumber: 14, newNumber: null, text: "| --- | --- | --- |" },
            { type: "del", oldNumber: 15, newNumber: null, text: "| staging |" },
            { type: "del", oldNumber: 16, newNumber: null, text: "| production |" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 14,
              text: "| Environment | URL | Who | Rollout |",
            },
            { type: "add", oldNumber: null, newNumber: 15, text: "| --- | --- | --- | --- |" },
            { type: "add", oldNumber: null, newNumber: 16, text: "| staging |" },
            { type: "add", oldNumber: null, newNumber: 17, text: "| canary |" },
            { type: "add", oldNumber: null, newNumber: 18, text: "| production |" },
            { type: "del", oldNumber: 23, newNumber: null, text: "./scripts/deploy.sh production" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 25,
              text: "./scripts/deploy.sh production --staged",
            },
            { type: "add", oldNumber: null, newNumber: 26, text: "# watch the canary" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 27,
              text: "./scripts/deploy.sh production --promote",
            },
            { type: "del", oldNumber: 26, newNumber: null, text: "The script builds..." },
            { type: "add", oldNumber: null, newNumber: 30, text: "The script builds..." },
            { type: "add", oldNumber: null, newNumber: 31, text: "" },
            { type: "add", oldNumber: null, newNumber: 32, text: "### Rollout waves" },
            { type: "add", oldNumber: null, newNumber: 33, text: "" },
            { type: "add", oldNumber: null, newNumber: 34, text: "1. Canary" },
            { type: "add", oldNumber: null, newNumber: 35, text: "2. Production" },
            { type: "add", oldNumber: null, newNumber: 36, text: "3. Each wave" },
            { type: "del", oldNumber: 30, newNumber: null, text: "If something breaks..." },
            { type: "add", oldNumber: null, newNumber: 40, text: "If something breaks..." },
          ],
        },
        // Synthetic thread-context hunk must NOT create a header in Rendered
        {
          header: "@@ -1,2 +1,2 @@",
          oldStart: 1,
          newStart: 1,
          synthetic: true,
          expanded: true,
          lines: [{ type: "context", oldNumber: 1, newNumber: 1, text: "# Deploying" }],
        },
      ],
    });
    seedMdBlobs(mockBase, mockHead);
    const { container } = renderMdPane({ file: oneHunkFile });

    const headers1 = [...container.querySelectorAll<HTMLElement>("tr.hunk-head")];
    expect(headers1).toHaveLength(1);
    expect(headers1[0]?.querySelector(".hunk-progress")?.textContent?.trim()).toBe("26 left");
    // Unchanged rows (# Deploying, This guide..., ## Before you start) sit BEFORE the single hunk header
    const rowsBeforeHeader = [];
    let prev = headers1[0]?.previousElementSibling ?? null;
    while (prev) {
      if (prev.classList.contains("md-row")) rowsBeforeHeader.push(prev);
      prev = prev.previousElementSibling;
    }
    expect(rowsBeforeHeader).toHaveLength(3);

    cleanup();

    // 2. Two far-apart single-line changes -> 2 headers matching Raw's 2 hunks
    const twoHunkBase =
      "# Title\n\nFirst old para.\n\nMiddle 1.\n\nMiddle 2.\n\nMiddle 3.\n\nSecond old para.\n";
    const twoHunkHead =
      "# Title\n\nFirst new para.\n\nMiddle 1.\n\nMiddle 2.\n\nMiddle 3.\n\nSecond new para.\n";
    const twoHunkFile = makeMdDiffFile({
      additions: 2,
      deletions: 2,
      hunks: [
        {
          header: "@@ -3,1 +3,1 @@",
          oldStart: 3,
          newStart: 3,
          lines: [
            { type: "del", oldNumber: 3, newNumber: null, text: "First old para." },
            { type: "add", oldNumber: null, newNumber: 3, text: "First new para." },
          ],
        },
        {
          header: "@@ -11,1 +11,1 @@",
          oldStart: 11,
          newStart: 11,
          lines: [
            { type: "del", oldNumber: 11, newNumber: null, text: "Second old para." },
            { type: "add", oldNumber: null, newNumber: 11, text: "Second new para." },
          ],
        },
      ],
    });
    seedMdBlobs(twoHunkBase, twoHunkHead);
    const { container: twoContainer } = renderMdPane({ file: twoHunkFile });
    const headers2 = [...twoContainer.querySelectorAll<HTMLElement>("tr.hunk-head")];
    expect(headers2).toHaveLength(2);
    expect(headers2.map((h) => h.querySelector(".hunk-progress")?.textContent?.trim())).toEqual([
      "2 left",
      "2 left",
    ]);

    cleanup();

    // 3. Hunk starting mid-table widens to the whole table, and two hunks touching one list merge into one summed header
    const tableAndListBase = [
      "| A | B |",
      "| --- | --- |",
      "| r1 | 1 |",
      "| r2 | 2 |",
      "| r3 | 3 |",
      "| r4 | old-4 |",
      "",
      "- item 1 old",
      "- item 2",
      "- item 3",
      "- item 4",
      "- item 5",
      "- item 6",
      "- item 7",
      "- item 8 old",
      "",
    ].join("\n");
    const tableAndListHead = [
      "| A | B |",
      "| --- | --- |",
      "| r1 | 1 |",
      "| r2 | 2 |",
      "| r3 | 3 |",
      "| r4 | new-4 |",
      "",
      "- item 1 new",
      "- item 2",
      "- item 3",
      "- item 4",
      "- item 5",
      "- item 6",
      "- item 7",
      "- item 8 new",
      "- item 9 added",
      "",
    ].join("\n");
    const tableAndListFile = makeMdDiffFile({
      additions: 4,
      deletions: 3,
      hunks: [
        // Starts mid-table at row 4 (line 6) -> widens to table header at line 1
        {
          header: "@@ -6,1 +6,1 @@",
          oldStart: 6,
          newStart: 6,
          lines: [
            { type: "del", oldNumber: 6, newNumber: null, text: "| r4 | old-4 |" },
            { type: "add", oldNumber: null, newNumber: 6, text: "| r4 | new-4 |" },
          ],
        },
        // First hunk in list (line 8: 2 changes)
        {
          header: "@@ -8,1 +8,1 @@",
          oldStart: 8,
          newStart: 8,
          lines: [
            { type: "del", oldNumber: 8, newNumber: null, text: "- item 1 old" },
            { type: "add", oldNumber: null, newNumber: 8, text: "- item 1 new" },
          ],
        },
        // Second hunk in the SAME list (line 15: 3 changes) -> merges with first list hunk into 5 left
        {
          header: "@@ -15,1 +15,2 @@",
          oldStart: 15,
          newStart: 15,
          lines: [
            { type: "del", oldNumber: 15, newNumber: null, text: "- item 8 old" },
            { type: "add", oldNumber: null, newNumber: 15, text: "- item 8 new" },
            { type: "add", oldNumber: null, newNumber: 16, text: "- item 9 added" },
          ],
        },
      ],
    });
    seedMdBlobs(tableAndListBase, tableAndListHead);
    const { container: tlContainer } = renderMdPane({ file: tableAndListFile });
    const tlHeaders = [...tlContainer.querySelectorAll<HTMLElement>("tr.hunk-head")];
    expect(tlHeaders).toHaveLength(2);
    // First header sits immediately before the table's first row (widened from line 6 to line 1)
    expect(tlHeaders[0]?.nextElementSibling?.getAttribute("data-table-first")).toBe("true");
    expect(tlHeaders[0]?.querySelector(".hunk-progress")?.textContent?.trim()).toBe("2 left");
    // Second header merges both list hunks (2 + 3 = 5 left) and sits before the list's first item
    expect(tlHeaders[1]?.nextElementSibling?.classList.contains("md-kind-list")).toBe(true);
    expect(tlHeaders[1]?.querySelector(".hunk-progress")?.textContent?.trim()).toBe("5 left");
    // Sum of header counts (2 + 5 = 7) == file total (additions 4 + deletions 3 = 7)
  });

  it("highlights code fence lines via highlightSnippetQuery across RowChunk boundaries and retains intraline marks after remount", () => {
    const codeLines = Array.from({ length: 60 }, (_, idx) =>
      idx === 0 ? "const env = 'production';" : `const item${idx} = ${idx};`,
    );
    const baseCodeLines = Array.from({ length: 60 }, (_, idx) =>
      idx === 0 ? "const env = 'staging';" : `const item${idx} = ${idx};`,
    );
    const baseFenceMd = `\`\`\`ts\n${baseCodeLines.join("\n")}\n\`\`\`\n`;
    const headFenceMd = `\`\`\`ts\n${codeLines.join("\n")}\n\`\`\`\n`;

    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,3 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "```ts" },
            { type: "del", oldNumber: 2, newNumber: null, text: "const env = 'staging';" },
            { type: "add", oldNumber: null, newNumber: 2, text: "const env = 'production';" },
          ],
        },
      ],
    });
    seedMdBlobs(baseFenceMd, headFenceMd);

    const snippetTarget = { kind: "pr" as const, pr: fixtureRef };
    const baseSnippet: CachedHighlightSnippet = {
      status: "ok",
      lines: baseCodeLines.map((l) =>
        l.replace(/^const\b/, '<span class="hl-keyword">const</span>'),
      ),
    };
    const headSnippet: CachedHighlightSnippet = {
      status: "ok",
      lines: codeLines.map((l) => l.replace(/^const\b/, '<span class="hl-keyword">const</span>')),
    };
    queryClient.setQueryData(
      highlightSnippetQuery(snippetTarget, "typescript", `${baseCodeLines.join("\n")}\n`, true)
        .queryKey,
      baseSnippet,
    );
    queryClient.setQueryData(
      highlightSnippetQuery(snippetTarget, "typescript", `${codeLines.join("\n")}\n`, true)
        .queryKey,
      headSnippet,
    );

    const { container } = renderMdPane({ file });

    const firstFenceRow = container.querySelector('tr.md-kind-fence[data-right-range="1-2"]');
    expect(firstFenceRow?.innerHTML).toContain('<span class="hl-keyword">const</span>');
    expect(firstFenceRow?.innerHTML).toContain("md-intraline-del");
    expect(firstFenceRow?.innerHTML).toContain("md-intraline-add");

    // 60th line is in the second 50-row RowChunk and also highlighted
    const lastFenceRow = container.querySelector('tr.md-kind-fence[data-right-range="61-62"]');
    expect(lastFenceRow?.innerHTML).toContain('<span class="hl-keyword">const</span>');
  });

  it("scrolls to the target heading scoped to the current file section when clicking an in-page #slug link", () => {
    const mdWithLink = `${HEAD_MD}\nSee [Environments](#environments) above.\n`;
    seedMdBlobs(BASE_MD, mdWithLink);

    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const { container } = renderMdPane();

    const link = container.querySelector('a[href="#environments"]');
    expect(link).not.toBeNull();
    fireEvent.click(link!);

    expect(scrollSpy).toHaveBeenCalled();
    const rawInstance: unknown = scrollSpy.mock.instances[0];
    const scrolledEl = rawInstance instanceof HTMLElement ? rawInstance : null;
    expect(
      scrolledEl?.querySelector("#user-content-environments") ??
        (scrolledEl?.id === "user-content-environments" ? scrolledEl : null),
    ).not.toBeNull();
  });

  it("n / p / g navigation steps once per changed rendered line or block, not once per raw source line", async () => {
    const basePara = "# Title\n\nUnchanged intro.\n\nOld final line.\n";
    const headPara = [
      "# Title",
      "",
      "Unchanged intro.",
      "",
      "Added paragraph line one",
      "added paragraph line two",
      "added paragraph line three",
      "added paragraph line four.",
      "",
      "New final line.",
      "",
    ].join("\n");

    const file = makeMdDiffFile({
      additions: 5,
      deletions: 1,
      hunks: [
        {
          header: "@@ -3,3 +3,8 @@",
          oldStart: 3,
          newStart: 3,
          lines: [
            { type: "context", oldNumber: 3, newNumber: 3, text: "Unchanged intro." },
            { type: "context", oldNumber: 4, newNumber: 4, text: "" },
            { type: "add", oldNumber: null, newNumber: 5, text: "Added paragraph line one" },
            { type: "add", oldNumber: null, newNumber: 6, text: "added paragraph line two" },
            { type: "add", oldNumber: null, newNumber: 7, text: "added paragraph line three" },
            { type: "add", oldNumber: null, newNumber: 8, text: "added paragraph line four." },
            { type: "context", oldNumber: null, newNumber: 9, text: "" },
            { type: "del", oldNumber: 5, newNumber: null, text: "Old final line." },
            { type: "add", oldNumber: null, newNumber: 10, text: "New final line." },
          ],
        },
      ],
    });
    seedMdBlobs(basePara, headPara);

    const postedMarks: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/marks/batch") && init?.method === "POST") {
        if (typeof init.body === "string") postedMarks.push(JSON.parse(init.body));
        return new Response(JSON.stringify(defaultMdMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/marks")) {
        return new Response(JSON.stringify(defaultMdMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    try {
      renderMdPane({ file });

      // First n lands on the 4-line added paragraph's primary line (RIGHT:5)
      await act(async () => {
        await navigateUnreviewed(1);
      });
      expect(useUi.getState().flashLine).toBe("RIGHT:5");

      // Second n skips lines 6..8 of the same paragraph and lands on RIGHT:10!
      await act(async () => {
        await navigateUnreviewed(1);
      });
      expect(useUi.getState().flashLine).toBe("RIGHT:10");

      // Pressing g on the focused line marks its real hunk reviewed (both RIGHT 5..10 and LEFT 5)
      useUi.setState({ focusLine: "RIGHT:5" });
      await act(async () => {
        await toggleCurrentHunkReviewed();
      });
      expect(postedMarks).toHaveLength(1);
      expect(postedMarks[0]).toMatchObject({
        changes: [
          { path: MD_PATH, side: "RIGHT", start: 5, end: 10, on: true },
          { path: MD_PATH, side: "LEFT", start: 5, end: 5, on: true },
        ],
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("⌘F searches rendered text, validates matchExists, lands on the rendered row, and updates when switching to Raw", async () => {
    const baseText = "# Heading\n";
    const headText = "# Heading\n\n**bold text** in paragraph.\n";
    const file = makeMdDiffFile({
      additions: 2,
      deletions: 0,
      hunks: [
        {
          header: "@@ -1,1 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "# Heading" },
            { type: "add", oldNumber: null, newNumber: 2, text: "" },
            { type: "add", oldNumber: null, newNumber: 3, text: "**bold text** in paragraph." },
          ],
        },
      ],
    });
    seedMdBlobs(baseText, headText);

    const { container } = renderMdPane({ file });
    const ctrl = findController("main");

    act(() => {
      ctrl.open("bold text");
    });

    await waitFor(() => {
      const findState = useUi.getState().find["main"];
      expect(findState?.current).not.toBeNull();
    });
    // In Rendered mode, "bold text" starts at offset 0 (no "**" syntax characters)
    expect(useUi.getState().find["main"]?.current?.start).toBe(0);
    expect(container.querySelector("mark.find-current")?.textContent).toBe("bold text");

    // Switching to Raw mode updates the match start to 2 ("**bold text**")
    const rawRadio = screen.getByRole("radio", { name: "Raw" });
    fireEvent.click(rawRadio);

    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current?.start).toBe(2);
    });
  });

  it("jumping from a Search pane source hit on an interior paragraph line (RIGHT:9) scrolls to and flashes the rendered row covering 7-10", async () => {
    const lines = [
      "# Doc",
      "",
      "Intro",
      "",
      "## Section",
      "",
      "Paragraph line seven",
      "paragraph line eight",
      "paragraph line nine with search hit",
      "paragraph line ten.",
    ];
    const docText = `${lines.join("\n")}\n`;
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -7,4 +7,4 @@",
          oldStart: 7,
          newStart: 7,
          lines: [
            { type: "context", oldNumber: 7, newNumber: 7, text: "Paragraph line seven" },
            { type: "context", oldNumber: 8, newNumber: 8, text: "paragraph line eight" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 9,
              text: "paragraph line nine with search hit",
            },
            { type: "context", oldNumber: 10, newNumber: 10, text: "paragraph line ten." },
          ],
        },
      ],
    });
    seedMdBlobs(docText, docText);

    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const { container } = renderMdPane({ file });

    const paraRow = container.querySelector<HTMLElement>('tr.md-row[data-right-range="7-10"]');
    expect(paraRow).not.toBeNull();

    act(() => {
      jumpToSearchResult(
        {
          path: MD_PATH,
          line: 9,
          side: "RIGHT",
          kind: "add",
          text: "paragraph line nine with search hit",
          matchStart: 0,
          matchEnd: 9,
        },
        {
          scope: "head",
          revs: { left: "base-sha", right: "head-sha" },
        },
      );
    });

    await waitFor(() => {
      expect(paraRow?.classList.contains("note-flash")).toBe(true);
    });
    expect(scrollSpy).toHaveBeenCalled();
  });

  it("switching Raw to Rendered and back on an interior paragraph line (RIGHT:9) keeps 0px drift with nonzero row geometry (Review Focus #5)", () => {
    const lines = [
      "# Doc",
      "",
      "Intro",
      "",
      "## Section",
      "",
      "Paragraph line seven",
      "paragraph line eight",
      "paragraph line nine",
      "paragraph line ten.",
    ];
    const docText = `${lines.join("\n")}\n`;
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,10 +1,10 @@",
          oldStart: 1,
          newStart: 1,
          lines: lines.map((text, idx) => ({
            type: idx === 8 ? ("add" as const) : ("context" as const),
            oldNumber: idx === 8 ? null : idx + 1,
            newNumber: idx + 1,
            text,
          })),
        },
      ],
    });
    seedMdBlobs(docText, docText);

    // Start in Raw mode with focus on interior paragraph line RIGHT:9
    useUi.setState({ markdownDiffMode: "raw", focusLine: "RIGHT:9" });

    let paneEl: HTMLElement | null = null;
    // Mock nonzero row geometry (28px per row) relative to scrollTop
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement): DOMRect {
        if (this.classList.contains("diff")) {
          return new DOMRect(0, 0, 800, 600);
        }
        if (this.tagName === "TR" || this.tagName === "TD") {
          const tr = this.tagName === "TR" ? this : this.closest("tr");
          const allRows = [...(this.closest("table")?.querySelectorAll<HTMLElement>("tr") ?? [])];
          const idx = tr ? Math.max(0, allRows.indexOf(tr)) : 0;
          const scrollTop = paneEl?.scrollTop ?? 0;
          const top = idx * 28 - scrollTop + 200;
          return new DOMRect(0, top, 800, 28);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      const { container } = renderMdPane({ file });
      paneEl = container.querySelector<HTMLElement>(".diff")!;
      paneEl.scrollTop = 200;
      fireEvent.scroll(paneEl);

      const rawRow = queryLineElement(paneEl, "RIGHT:9", null);
      expect(rawRow).not.toBeNull();
      const beforeOffsetTop =
        rawRow!.getBoundingClientRect().top - paneEl.getBoundingClientRect().top;

      // Toggle Raw -> Rendered
      const renderedRadio = screen.getByRole("radio", { name: "Rendered" });
      fireEvent.click(renderedRadio);

      const renderedRow = queryLineElement(paneEl, "RIGHT:9", null);
      expect(renderedRow).not.toBeNull();
      expect(renderedRow?.getAttribute("data-right-range")).toBe("7-10");
      const renderedOffsetTop =
        renderedRow!.getBoundingClientRect().top - paneEl.getBoundingClientRect().top;
      expect(renderedOffsetTop - beforeOffsetTop).toBe(0);

      // Re-capture after settling and toggle Rendered -> Raw
      fireEvent.scroll(paneEl);
      const rawRadio = screen.getByRole("radio", { name: "Raw" });
      fireEvent.click(rawRadio);

      const rawRowAgain = queryLineElement(paneEl, "RIGHT:9", null);
      expect(rawRowAgain).not.toBeNull();
      const afterOffsetTop =
        rawRowAgain!.getBoundingClientRect().top - paneEl.getBoundingClientRect().top;
      expect(afterOffsetTop - beforeOffsetTop).toBe(0);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it.each(["unified", "split"] as const)(
    "shows a note form that awaits its rows only once they read its text (%s)",
    async (view) => {
      seedMdBlobs();
      renderMdPane();
      act(() => setView(view));
      const form = (): HTMLElement | null => document.querySelector("[data-note-form]");
      const ask = (content: string): void =>
        act(() =>
          useUi.setState({
            noteForm: { path: MD_PATH, side: "RIGHT", line: 3, content, awaitsRows: true },
          }),
        );
      await waitFor(() => expect(document.querySelector("[data-md-rendered]")).not.toBeNull());
      ask("blob-earlier");
      expect(form()).toBeNull();
      ask("blob-head");
      expect(form()).not.toBeNull();
    },
  );

  it.each([
    ["shows", "blob-head", true],
    ["gives up", "blob-earlier", false],
  ])(
    "%s a form awaiting a file whose only changes are hidden whitespace, by what it reads",
    async (_name, content, shows) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise<Response>(() => {})),
      );
      useUi.setState({
        hideWhitespace: true,
        noteForm: { path: MD_PATH, side: "RIGHT", line: 3, content, awaitsRows: true },
      });
      renderMdPane({
        hideWhitespace: true,
        session: makeSession({
          base: "base-sha",
          head: "head-sha",
          headFiles: [makeFile(MD_PATH, { blob: "blob-head" })],
        }),
        diffResponse: {
          revs: { left: "base-sha", right: "head-sha" },
          files: [],
          whitespaceOnly: true,
        },
      });
      // Its rows wait for the blobs.
      await act(async () => {});
      expect(document.querySelector("[data-md-rendered]")).toBeNull();
      expect(useUi.getState().noteForm !== null).toBe(shows);
      expect(useUi.getState().toast !== null).toBe(!shows);
      act(() => seedMdBlobs(HEAD_MD, HEAD_MD));
      await waitFor(() => expect(document.querySelector("[data-md-rendered]")).not.toBeNull());
      expect(document.querySelector("[data-note-form]") !== null).toBe(shows);
    },
  );

  describe("where a file opens", () => {
    const ROW_PX = 28;
    const PANE_PX = 600;
    /** 80 paragraphs, two source lines each; `changed` is the one the diff edits. */
    const longDoc = (changed: number, word: string): string =>
      `${Array.from({ length: 80 }, (_, i) => `Paragraph ${i + 1}${i + 1 === changed ? ` ${word}` : ""}.`).join("\n\n")}\n`;
    const seedChangeAt = (changed: number): DiffFile => {
      seedMdBlobs(longDoc(changed, "old"), longDoc(changed, "new"));
      const line = changed * 2 - 1;
      return makeMdDiffFile({
        hunks: [
          {
            header: `@@ -${line},1 +${line},1 @@`,
            oldStart: line,
            newStart: line,
            lines: [
              {
                type: "del",
                oldNumber: line,
                newNumber: null,
                text: `Paragraph ${changed} old.`,
              },
              {
                type: "add",
                oldNumber: null,
                newNumber: line,
                text: `Paragraph ${changed} new.`,
              },
            ],
          },
        ],
      });
    };
    let revealed: { text: string | null; block: unknown }[] = [];
    beforeEach(() => {
      revealed = [];
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ): DOMRect {
        if (this.hasAttribute("data-diff-root")) return new DOMRect(0, 0, 800, PANE_PX);
        const row = this.closest("tr");
        if (!row) return new DOMRect(0, 0, 0, 0);
        const top = [...row.closest("table")!.querySelectorAll("tr")].indexOf(row) * ROW_PX;
        return new DOMRect(0, top, 800, ROW_PX);
      });
      vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
        this: HTMLElement,
        options,
      ): void {
        revealed.push({
          text: this.textContent,
          block: typeof options === "object" ? options.block : options,
        });
      });
    });

    it("opens on the first change when it is below the fold", () => {
      renderMdPane({ file: seedChangeAt(60) });
      expect(revealed).toHaveLength(1);
      expect(revealed[0]?.text).toContain("Paragraph 60");
      expect(revealed[0]?.block).toBe("start");
    });

    it("stays at the top when the first change already shows there", () => {
      renderMdPane({ file: seedChangeAt(4) });
      expect(revealed).toEqual([]);
    });

    it("waits for the document's text, and gives way to a reader who scrolls first", async () => {
      const file = seedChangeAt(60);
      const head = prBlobQuery(fixtureRef, SNAPSHOT, MD_PATH, "head-sha").queryKey;
      const blob = queryClient.getQueryData<BlobPayload>(head)!;
      vi.stubGlobal(
        "fetch",
        vi.fn<() => Promise<Response>>(() => new Promise(() => {})),
      );
      try {
        for (const gesture of [false, true]) {
          revealed = [];
          queryClient.removeQueries({ queryKey: head });
          scrollMemory.clear();
          const { container } = renderMdPane({ file });
          if (gesture) fireEvent.wheel(container.querySelector("[data-diff-root]")!);
          act(() => {
            queryClient.setQueryData(head, blob);
          });
          await waitFor(() => expect(screen.getByText(/Paragraph 60/)).toBeDefined());
          await act(() => new Promise((done) => setTimeout(done, 60)));
          expect(revealed).toHaveLength(gesture ? 0 : 1);
          cleanup();
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("opens a collapsed file on its first change once Load diff is pressed", () => {
      const { container } = renderMdPane({
        file: seedChangeAt(60),
        session: makeSession({
          base: "base-sha",
          head: "head-sha",
          headFiles: [makeFile(MD_PATH, { additions: 1, deletions: 1, generated: true })],
        }),
      });
      expect(revealed).toEqual([]);
      const load = screen.getByText("Load diff");
      expect(container.querySelector("[data-diff-root]")!.contains(load)).toBe(true);
      // A mouse press reaches the pane before its click does.
      fireEvent.pointerDown(load);
      fireEvent.click(load);
      expect(revealed).toHaveLength(1);
      expect(revealed[0]?.text).toContain("Paragraph 60");
    });

    it("returns to the remembered place, the top included, not to the first change", () => {
      const file = seedChangeAt(60);
      for (const place of [140, 0]) {
        scrollMemory.clear();
        const first = renderMdPane({ file });
        const pane = first.container.querySelector("[data-diff-root]")!;
        for (const top of [200, place]) {
          pane.scrollTop = top;
          fireEvent.scroll(pane);
        }
        cleanup();
        revealed = [];
        const again = renderMdPane({ file });
        expect(again.container.querySelector("[data-diff-root]")!.scrollTop).toBe(place);
        expect(revealed).toEqual([]);
        cleanup();
      }
    });

    it("shows the change itself when its hunk is too tall to show both, as with full context", () => {
      const file = seedChangeAt(78);
      const [del, add] = file.hunks[0]!.lines;
      const text = (i: number): string => (i % 2 ? `Paragraph ${(i + 1) / 2}.` : "");
      const context = (from: number, to: number): DiffLine[] =>
        Array.from({ length: to - from + 1 }, (_, i) => ({
          type: "context",
          oldNumber: from + i,
          newNumber: from + i,
          text: text(from + i),
        }));
      const lines = [...context(1, 154), del!, add!, ...context(156, 159)];
      const whole = {
        ...file,
        hunks: [{ header: "@@ -1,159 +1,159 @@", oldStart: 1, newStart: 1, lines }],
      };
      renderMdPane({ file: whole });
      expect(revealed).toHaveLength(1);
      expect(revealed[0]?.text).toContain("Paragraph 78");
    });

    it("counts the room the sticky headers take when it decides whether the hunk fits", () => {
      // Its chunk's rows down to paragraph 70 are 560px: they fit the pane, but not under 64px
      // of headers.
      const real = window.getComputedStyle.bind(window);
      vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) =>
        Object.assign(real(el, pseudo), el.closest("tr") ? { scrollMarginTop: "64px" } : {}),
      );
      const file = seedChangeAt(70);
      const [del, add] = file.hunks[0]!.lines;
      const lines = Array.from({ length: 159 }, (_, i): DiffLine[] =>
        i + 1 === 139
          ? [del!, add!]
          : [
              {
                type: "context",
                oldNumber: i + 1,
                newNumber: i + 1,
                text: i % 2 ? "" : `Paragraph ${i / 2 + 1}.`,
              },
            ],
      ).flat();
      const hunks = [{ header: "@@ -1,159 +1,159 @@", oldStart: 1, newStart: 1, lines }];
      renderMdPane({ file: { ...file, hunks } });
      expect(revealed).toHaveLength(1);
      expect(revealed[0]?.text).toContain("Paragraph 70");
    });

    it("stays at the top for a jump there, however late the text or the diff arrives", async () => {
      neverFetch();
      for (const late of ["text", "diff"] as const) {
        queryClient.clear();
        scrollMemory.clear();
        revealed = [];
        const file = seedChangeAt(60);
        const { context, hideWhitespace } = useUi.getState();
        const key =
          late === "text"
            ? prBlobQuery(fixtureRef, SNAPSHOT, MD_PATH, "head-sha").queryKey
            : diffKey(fixtureRef, SNAPSHOT, "head", MD_PATH, context, hideWhitespace);
        const response: DiffResponse = {
          revs: { left: "base-sha", right: "head-sha" },
          files: [file],
          whitespaceOnly: false,
        };
        const data = late === "text" ? queryClient.getQueryData(key) : response;
        if (late === "text") {
          queryClient.setQueryData(
            diffKey(fixtureRef, SNAPSHOT, "head", MD_PATH, context, hideWhitespace),
            response,
          );
        }
        queryClient.removeQueries({ queryKey: key });
        renderWithData(<DiffPane />, {
          client: queryClient,
          session: makeSession({
            base: "base-sha",
            head: "head-sha",
            headFiles: [makeFile(MD_PATH, { additions: 4, deletions: 3 })],
          }),
          marks: defaultMdMarks,
        });
        act(() =>
          useUi.setState({
            revealRequest: {
              prTab: fixtureRef.locator,
              panelId: "main",
              path: MD_PATH,
              scroll: "file-start",
              token: {},
              id: {},
            },
          }),
        );
        act(() => useUi.setState({ revealRequest: null }));
        act(() => {
          queryClient.setQueryData(key, data);
        });
        await screen.findByText(/Paragraph 60/);
        expect(revealed, late).toEqual([]);
        cleanup();
      }
    });

    it("opens on the change in a pane split off while the text loaded", async () => {
      neverFetch();
      const { arrive } = renderLoading(seedChangeAt(60));
      const id = openSplitPanel(MD_PATH);
      cleanup();
      renderWithData(<DiffPane panelId={id} />, {
        client: queryClient,
        session: makeSession({
          base: "base-sha",
          head: "head-sha",
          headFiles: [makeFile(MD_PATH, { additions: 4, deletions: 3 })],
        }),
        marks: defaultMdMarks,
      });
      await arrive();
      expect(revealed).toHaveLength(1);
    });

    it("keeps nothing of a file left loading once its PR is closed", () => {
      neverFetch();
      renderLoading(seedChangeAt(60));
      const kept = (): string[] => [...unopened].filter((k) => k.startsWith(fixtureRef.locator));
      expect(kept()).not.toEqual([]);
      cleanPanelMemory(fixtureRef.locator);
      expect(kept()).toEqual([]);
    });

    /** Renders with the head's text still loading; `arrive` delivers it. */
    const renderLoading = (
      file: DiffFile,
    ): { pane: () => Element; arrive: () => Promise<void> } => {
      const head = prBlobQuery(fixtureRef, SNAPSHOT, MD_PATH, "head-sha").queryKey;
      const blob = queryClient.getQueryData<BlobPayload>(head)!;
      queryClient.removeQueries({ queryKey: head });
      const { container } = renderMdPane({ file });
      return {
        pane: () => container.querySelector("[data-diff-root]")!,
        arrive: async () => {
          act(() => {
            queryClient.setQueryData(head, blob);
          });
          await screen.findByText(/Paragraph 60/);
        },
      };
    };
    const neverFetch = (): void => {
      vi.stubGlobal(
        "fetch",
        vi.fn<() => Promise<Response>>(() => new Promise(() => {})),
      );
    };
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it("still opens on the change when its text takes longer than any landing waits", async () => {
      neverFetch();
      const { arrive } = renderLoading(seedChangeAt(60));
      const later = performance.now() + 60_000;
      vi.spyOn(performance, "now").mockReturnValue(later);
      await act(() => new Promise((done) => setTimeout(done, 60)));
      await arrive();
      expect(revealed).toHaveLength(1);
    });

    it("opens on the change after leaving while the text loaded, unless the reader had scrolled", async () => {
      neverFetch();
      for (const scrolled of [false, true]) {
        scrollMemory.clear();
        revealed = [];
        const file = seedChangeAt(60);
        const first = renderLoading(file);
        if (scrolled) fireEvent.wheel(first.pane());
        cleanup();
        seedChangeAt(60);
        renderMdPane({ file });
        expect(revealed).toHaveLength(scrolled ? 0 : 1);
        cleanup();
      }
    });

    it("opens on the change when the same pane comes back to a file it left loading", async () => {
      neverFetch();
      const elsewhere = seedChangeAt(1);
      const file = seedChangeAt(60);
      const head = prBlobQuery(fixtureRef, SNAPSHOT, MD_PATH, "head-sha").queryKey;
      const blob = queryClient.getQueryData<BlobPayload>(head)!;
      const { context, hideWhitespace } = useUi.getState();
      const other = "src/other.ts";
      queryClient.setQueryData<DiffResponse>(
        diffKey(fixtureRef, SNAPSHOT, "head", other, context, hideWhitespace),
        {
          revs: { left: "base-sha", right: "head-sha" },
          files: [{ ...elsewhere, path: other, oldPath: other, displayPath: other }],
          whitespaceOnly: false,
        },
      );
      queryClient.removeQueries({ queryKey: head });
      // Chunks mount as they near the pane, as in a browser: here, only those asked for by line.
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
      );
      const { container } = renderMdPane({ file });
      const pane = container.querySelector("[data-diff-root]")!;
      const show = (path: string): void =>
        act(() =>
          useUi.setState({
            path,
            panels: { active: "main", panels: [{ id: "main", path, dir: null }] },
          }),
        );
      // As a browser does, showing the row moves the pane.
      vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {
        pane.scrollTop = 900;
      });
      show(other);
      await waitFor(() => expect(container.querySelector("table[data-md-rendered]")).toBeNull());
      act(() => {
        queryClient.setQueryData(head, blob);
      });
      // The pane is scrolled in the other file, and remembers the line it is at.
      pane.scrollTop = 300;
      fireEvent.scroll(pane);
      await waitFor(() =>
        expect(panelAnchors.get(`${fixtureRef.locator}|main`)?.anchors[0]?.key).toMatch(/:1$/),
      );
      show(MD_PATH);
      await waitFor(() =>
        expect(container.querySelector("table[data-md-rendered]")).not.toBeNull(),
      );
      await waitFor(() => expect(pane.scrollTop).toBe(900));
    });

    it("gives way to a scroll made before the diff itself arrived", async () => {
      neverFetch();
      for (const scrolled of [false, true]) {
        scrollMemory.clear();
        queryClient.clear();
        revealed = [];
        const file = seedChangeAt(60);
        const { context, hideWhitespace } = useUi.getState();
        const key = diffKey(fixtureRef, SNAPSHOT, "head", MD_PATH, context, hideWhitespace);
        const { container } = renderWithData(<DiffPane />, {
          client: queryClient,
          session: makeSession({
            base: "base-sha",
            head: "head-sha",
            headFiles: [makeFile(MD_PATH, { additions: 4, deletions: 3 })],
          }),
          marks: defaultMdMarks,
        });
        expect(container.querySelector("table")).toBeNull();
        if (scrolled) fireEvent.wheel(container.querySelector("[data-diff-root]")!);
        act(() => {
          queryClient.setQueryData<DiffResponse>(key, {
            revs: { left: "base-sha", right: "head-sha" },
            files: [file],
            whitespaceOnly: false,
          });
        });
        await screen.findByText(/Paragraph 60/);
        expect(revealed).toHaveLength(scrolled ? 0 : 1);
        cleanup();
      }
    });

    it("waits for the new scope's own diff, not the last one it shows meanwhile", async () => {
      neverFetch();
      const at60 = seedChangeAt(60);
      renderMdPane({ file: seedChangeAt(4) });
      expect(revealed).toEqual([]);
      act(() => useUi.setState({ scope: "base..head" }));
      await act(() => new Promise((done) => setTimeout(done, 60)));
      expect(revealed).toEqual([]);
      act(() => {
        seedChangeAt(60);
        queryClient.setQueryData(
          diffKey(
            fixtureRef,
            SNAPSHOT,
            "base..head",
            MD_PATH,
            useUi.getState().context,
            useUi.getState().hideWhitespace,
          ),
          { revs: { left: "base-sha", right: "head-sha" }, files: [at60], whitespaceOnly: false },
        );
      });
      await waitFor(() => expect(revealed).toHaveLength(1));
      expect(revealed[0]?.text).toContain("Paragraph 60");
    });

    it("leaves a focused line's own landing alone", () => {
      useUi.setState({ focusLine: "RIGHT:141" });
      renderMdPane({ file: seedChangeAt(60) });
      expect(revealed.map((r) => r.block)).toEqual(["center"]);
      expect(revealed[0]?.text).toContain("Paragraph 71");
    });
  });

  it("pressing g (toggleCurrentHunkReviewed) when focused on an interior source line (RIGHT:9) of a multi-line paragraph marks its owning block reviewed (Finding #4)", async () => {
    const baseLines = [
      "# Doc",
      "",
      "Intro",
      "",
      "## Section",
      "",
      "Paragraph line seven",
      "old paragraph line eight",
      "paragraph line nine",
      "paragraph line ten.",
    ];
    const headLines = [
      "# Doc",
      "",
      "Intro",
      "",
      "## Section",
      "",
      "Paragraph line seven",
      "new paragraph line eight",
      "paragraph line nine",
      "paragraph line ten.",
    ];
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -7,4 +7,4 @@",
          oldStart: 7,
          newStart: 7,
          lines: [
            { type: "context", oldNumber: 7, newNumber: 7, text: "Paragraph line seven" },
            { type: "del", oldNumber: 8, newNumber: null, text: "old paragraph line eight" },
            { type: "add", oldNumber: null, newNumber: 8, text: "new paragraph line eight" },
            { type: "context", oldNumber: 9, newNumber: 9, text: "paragraph line nine" },
            { type: "context", oldNumber: 10, newNumber: 10, text: "paragraph line ten." },
          ],
        },
      ],
    });
    seedMdBlobs(`${baseLines.join("\n")}\n`, `${headLines.join("\n")}\n`);

    const postedMarks: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/marks/batch") && init?.method === "POST") {
        if (typeof init.body === "string") postedMarks.push(JSON.parse(init.body));
        return new Response(JSON.stringify(emptyMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/marks")) {
        return new Response(JSON.stringify(emptyMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    try {
      renderMdPane({ file });

      // Focus an unchanged interior line (RIGHT:9) of the 7..10 paragraph whose only diff change is on line 8
      useUi.setState({ focusLine: "RIGHT:9" });
      await act(async () => {
        await toggleCurrentHunkReviewed();
      });

      expect(postedMarks).toHaveLength(1);
      expect(postedMarks[0]).toMatchObject({
        changes: expect.arrayContaining([
          { path: MD_PATH, side: "LEFT", start: 8, end: 8, on: true },
          { path: MD_PATH, side: "RIGHT", start: 8, end: 8, on: true },
        ]),
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("places a review thread anchored on an unchanged blank separator line (RIGHT:2) visibly on exactly one rendered row (Finding #5)", () => {
    seedMdBlobs();

    const blankLineThread = makeThread({
      id: "t-blank-sep",
      path: MD_PATH,
      side: "RIGHT",
      line: 2,
      originalLine: 2,
      comments: [makeComment({ id: "c-blank-sep", body: "Comment on blank separator line 2" })],
    });
    const reviewPayload = makeReview({
      threads: [blankLineThread],
    });
    stubReviewFetch(() => reviewPayload);
    const { container } = renderMdPane({ review: reviewPayload });

    const commentRows = [...container.querySelectorAll("tr.comment-row")].filter((row) =>
      row.textContent?.includes("Comment on blank separator line 2"),
    );
    expect(commentRows).toHaveLength(1);
  });

  it("applies ⌘F find marks and selection occurrence marks inside markdown table cells (Finding #6)", async () => {
    seedMdBlobs();
    const { container } = renderMdPane();
    const ctrl = findController("main");

    act(() => {
      ctrl.open("canary");
      setOccurrence({
        term: "staging",
        wholeWord: true,
        slotKey: "1:staging",
        at: {
          kind: "diff",
          pane: "main",
          path: MD_PATH,
          side: "RIGHT",
          line: 8,
          textLength: 7,
          anchorOffset: 0,
          focusOffset: 7,
        },
      });
    });

    await waitFor(() => {
      expect(container.querySelector(".md-table mark.find-current")?.textContent).toBe("canary");
    });
    expect(container.querySelector(".md-table mark.occurrence")?.textContent).toBe("staging");
  });

  it("mounts an unmounted distant RowChunk and scrolls to the target heading when clicking an in-page #slug link (Finding #7)", () => {
    const sections = Array.from(
      { length: 120 },
      (_, idx) => `## Section ${idx + 1}\n\nParagraph body for section ${idx + 1}.`,
    );
    const docText = `# Top\n\nJump to [Section 110](#section-110).\n\n${sections.join("\n\n")}\n`;
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "# Old Top" },
            { type: "add", oldNumber: null, newNumber: 1, text: "# Top" },
          ],
        },
      ],
    });
    seedMdBlobs(docText, docText);

    const origIO = globalThis.IntersectionObserver;
    class NoopIntersectionObserver implements IntersectionObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "";
      readonly scrollMargin = "";
      readonly thresholds: readonly number[] = [];
    }
    globalThis.IntersectionObserver = NoopIntersectionObserver;
    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

    try {
      const { container } = renderMdPane({ file });

      // Before clicking, #user-content-section-110 is in an unmounted RowChunk (beyond chunkSeedPx)
      expect(container.querySelector("#user-content-section-110")).toBeNull();

      const link = container.querySelector('a[href="#section-110"]');
      expect(link).not.toBeNull();
      fireEvent.click(link!);

      // After clicking, the chunk containing Section 110 is mounted and scrolled into view
      expect(container.querySelector("#user-content-section-110")).not.toBeNull();
      expect(scrollSpy).toHaveBeenCalled();
    } finally {
      globalThis.IntersectionObserver = origIO;
    }
  });

  it("resolves interior line range lookups in queryLineElement via O(log N) binary search without linear DOM scans (Finding #8)", () => {
    const paras = Array.from(
      { length: 200 },
      (_, idx) => `Paragraph ${idx + 1} line one\nParagraph ${idx + 1} line two`,
    );
    const docText = `${paras.join("\n\n")}\n`;
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [{ type: "context", oldNumber: 1, newNumber: 1, text: "Paragraph 1 line one" }],
        },
      ],
    });
    seedMdBlobs(docText, docText);

    const { container } = renderMdPane({ file });
    const paneEl = container.querySelector<HTMLElement>(".diff")!;

    let domOps = 0;
    const attrSpy = vi.spyOn(Element.prototype, "getAttribute").mockImplementation(function (
      this: Element,
      name: string,
    ): string | null {
      domOps++;
      return this.attributes.getNamedItem(name)?.value ?? null;
    });
    const hasAttrSpy = vi.spyOn(Element.prototype, "hasAttribute").mockImplementation(function (
      this: Element,
      name: string,
    ): boolean {
      domOps++;
      return this.attributes.getNamedItem(name) !== null;
    });
    const classContainsSpy = vi
      .spyOn(DOMTokenList.prototype, "contains")
      .mockImplementation(function (this: DOMTokenList, token: string): boolean {
        domOps++;
        return ` ${this.value} `.includes(` ${token} `);
      });

    try {
      // Line 198 is the second line of Paragraph 66 (start=196, end=198), so its primary key is RIGHT:196
      // and RIGHT:197 is an interior line resolved via data-right-range
      domOps = 0;
      const targetRow = queryLineElement(paneEl, "RIGHT:197", null);
      expect(targetRow).not.toBeNull();
      expect(targetRow?.getAttribute("data-right-key")).toBe("RIGHT:196");
      // Binary search over chunks + 50 rows performs < 30 total DOM checks (a linear scan would perform >= 66)
      expect(domOps).toBeLessThan(30);

      // 1. 5,000 LEFT-only placeholders before a RIGHT target (Round 4 Finding #1):
      const rootDiv = document.createElement("div");
      const otherSection = document.createElement("section");
      otherSection.setAttribute("data-section-path", "docs/other.md");
      otherSection.innerHTML =
        '<table data-md-rendered=""><tbody data-right-range="5-10" data-right-max="10" data-left-max="0"><tr class="md-row" data-right-key="RIGHT:5" data-right-range="5-10"><td>wrong</td></tr></tbody></table>';
      const targetSection = document.createElement("section");
      targetSection.setAttribute("data-section-path", "docs/target.md");
      const leftOnlyPlaceholders = Array.from(
        { length: 5000 },
        (_, idx) =>
          `<tbody class="row-chunk-placeholder" data-left-range="${idx * 2 + 1}-${idx * 2 + 2}" data-left-max="${idx * 2 + 2}" data-right-max="4"><tr data-place-placeholder=""><td></td></tr></tbody>`,
      ).join("");
      targetSection.innerHTML = `<table data-md-rendered=""><tbody class="row-chunk-placeholder" data-right-range="1-4" data-right-max="4" data-left-max="0"><tr data-place-placeholder=""><td></td></tr></tbody>${leftOnlyPlaceholders}<tbody data-right-range="5-10" data-right-max="10" data-left-max="10000"><tr class="md-row" data-right-key="RIGHT:5" data-right-range="5-10"><td>correct-right</td></tr></tbody></table>`;
      rootDiv.append(otherSection, targetSection);

      domOps = 0;
      const foundRight = queryLineElement(rootDiv, "RIGHT:9", "docs/target.md");
      expect(foundRight?.textContent).toBe("correct-right");
      expect(domOps).toBeLessThan(40);

      // 2. 5,000 RIGHT-only placeholders before a LEFT target (Round 4 Finding #1):
      const leftTargetSection = document.createElement("section");
      leftTargetSection.setAttribute("data-section-path", "docs/left-target.md");
      const rightOnlyPlaceholders = Array.from(
        { length: 5000 },
        (_, idx) =>
          `<tbody class="row-chunk-placeholder" data-right-range="${idx * 2 + 1}-${idx * 2 + 2}" data-right-max="${idx * 2 + 2}" data-left-max="4"><tr data-place-placeholder=""><td></td></tr></tbody>`,
      ).join("");
      leftTargetSection.innerHTML = `<table data-md-rendered=""><tbody class="row-chunk-placeholder" data-left-range="1-4" data-left-max="4" data-right-max="0"><tr data-place-placeholder=""><td></td></tr></tbody>${rightOnlyPlaceholders}<tbody data-left-range="5-10" data-left-max="10" data-right-max="10000"><tr class="md-row" data-left-key="LEFT:5" data-left-range="5-10"><td>correct-left</td></tr></tbody></table>`;
      rootDiv.append(leftTargetSection);

      domOps = 0;
      const foundLeft = queryLineElement(rootDiv, "LEFT:9", "docs/left-target.md");
      expect(foundLeft?.textContent).toBe("correct-left");
      expect(domOps).toBeLessThan(40);
    } finally {
      attrSpy.mockRestore();
      hasAttrSpy.mockRestore();
      classContainsSpy.mockRestore();
    }
  });

  it("subscribes to useTheme changes for <picture> media sources and uses active host + segment encoding for relative links (Notes #1 & #2)", () => {
    const mdText = [
      "<picture>",
      '  <source media="(prefers-color-scheme: dark)" srcset="./dark-diagram.png">',
      '  <source media="(prefers-color-scheme: light)" srcset="./light-diagram.png">',
      '  <img src="./fallback.png" alt="diagram">',
      "</picture>",
      "",
      'See <a href="./my guide/a%2523.md#install">Setup Guide</a>.',
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [{ type: "context", oldNumber: 1, newNumber: 1, text: "<picture>" }],
        },
      ],
    });
    seedMdBlobs(mdText, mdText);

    const gheSession = makeSession({
      pr: {
        ...makeSession().pr,
        url: "https://ghe.corp.example/octo/smoke/pull/42",
      },
      headFiles: [makeFile(MD_PATH, { additions: 1, deletions: 1 })],
    });

    act(() => {
      useTheme.setState({ effective: "dark" });
    });

    const { container } = renderMdPane({ file, session: gheSession });

    const imgDark = container.querySelector("picture img");
    expect(imgDark?.getAttribute("src")).toContain("dark-diagram.png");

    // Toggle theme to light -> MarkdownDiffView re-renders and selects light-diagram.png
    act(() => {
      useTheme.setState({ effective: "light" });
    });
    const imgLight = container.querySelector("picture img");
    expect(imgLight?.getAttribute("src")).toContain("light-diagram.png");

    // Relative link uses active GHE host from session.pr.url and encodes decoded path segments once
    const guideLink = container.querySelector('a[href*="/blob/"]');
    expect(guideLink?.getAttribute("href")).toBe(
      "https://ghe.corp.example/octo/smoke/blob/head-sha/docs/my%20guide/a%2523.md#install",
    );
  });

  it("with no PR URL, builds relative file links on the web origin, and leaves them without an href while it is unknown", () => {
    const mdText = 'See <a href="./setup.md#install">Setup Guide</a> and [top](#top).\n';
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [{ type: "context", oldNumber: 1, newNumber: 1, text: mdText.trimEnd() }],
        },
      ],
    });
    const noUrl = makeSession({
      pr: { ...makeSession().pr, url: "" },
      headFiles: [makeFile(MD_PATH, { additions: 1, deletions: 1 })],
    });
    for (const [origin, href] of [
      [
        "https://ghe.example:8443",
        "https://ghe.example:8443/octo/purr/blob/head-sha/docs/setup.md#install",
      ],
      [undefined, null],
    ] as const) {
      queryClient.clear();
      seedMdBlobs(mdText, mdText);
      if (origin !== undefined)
        queryClient.setQueryData(authKey(), makeAuth({ webOrigin: origin }));
      const { container, unmount } = renderMdPane({ file, session: noUrl });
      const links = [...container.querySelectorAll<HTMLAnchorElement>("a")].filter(
        (a) => a.textContent === "Setup Guide",
      );
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) expect(link.getAttribute("href")).toBe(href);
      expect(container.querySelector('a[href="#top"]')).not.toBeNull();
      unmount();
    }
  });

  it("uses .comment-body typography, inline list marker+text with nested bullets, @@-free block headers, and shared table colgroups with a single last-row scroller", () => {
    seedMdBlobs(
      BASE_MD,
      HEAD_MD.replace(
        "- Verify CI passes on main",
        "- Verify CI passes on main\n  - Smoke-test staging",
      ),
    );
    const { container } = renderMdPane();

    // 1. Rendered prose rows reuse .comment-body typography class
    const contentDivs = container.querySelectorAll(".md-line-content.comment-body");
    expect(contentDivs.length).toBeGreaterThan(0);

    // 2. List items have marker + .md-list-item in the same .md-line-content, and nested depth=1 uses '◦'
    const listRows = [...container.querySelectorAll<HTMLElement>("tr.md-kind-list")];
    expect(listRows.length).toBeGreaterThanOrEqual(3);
    for (const row of listRows) {
      const content = row.querySelector<HTMLElement>(".md-line-content.comment-body");
      expect(content?.querySelector(".md-list-marker")).not.toBeNull();
      expect(content?.querySelector(".md-list-item")).not.toBeNull();
    }
    const nestedRow = listRows.find((r) => r.textContent?.includes("Smoke-test staging"));
    // Depth 1: an open circle (the browser's `circle` bullet), not depth 0's filled disc.
    const nestedMarker = nestedRow?.querySelector(".md-list-marker svg.lucide-circle");
    expect(nestedMarker).toBeTruthy();
    expect(nestedMarker?.getAttribute("fill")).toBe("none");
    expect(nestedRow?.querySelector<HTMLElement>(".md-line-content")?.style.paddingLeft).toBe(
      "20px",
    );

    // 3. Rendered block headers show only the checkbox + "N left" button — no raw @@ or block-N text
    const hunkHeads = [...container.querySelectorAll("tr.hunk-head")];
    expect(hunkHeads.length).toBeGreaterThan(0);
    for (const hh of hunkHeads) {
      expect(hh.querySelector("input.hunk-check")).not.toBeNull();
      expect(hh.textContent).not.toContain("@@");
      expect(hh.textContent).not.toContain("block-");
    }

    // 4. Table rows share identical colgroup widths and only the last row has data-table-last="true"
    const tableRows = [...container.querySelectorAll<HTMLElement>("tr.md-kind-table")];
    expect(tableRows).toHaveLength(4);
    expect(tableRows[0]?.getAttribute("data-table-first")).toBe("true");
    expect(tableRows[tableRows.length - 1]?.getAttribute("data-table-last")).toBe("true");
    const colSigs = tableRows.map((tr) =>
      [...tr.querySelectorAll("colgroup col")].map((c) => c.getAttribute("style")).join("|"),
    );
    expect(colSigs[0]).toBeTruthy();
    expect(new Set(colSigs).size).toBe(1);
    const lastScrollers = container.querySelectorAll('.md-table-scroll[data-table-last="true"]');
    expect(lastScrollers).toHaveLength(1);

    // 5. Every .md-table-scroll wrapper (including non-last rows) has computed overflow-x: auto and tabIndex=0 (Round 6 Finding #2)
    const allScrollers = [...container.querySelectorAll<HTMLElement>(".md-table-scroll")];
    expect(allScrollers).toHaveLength(4);
    for (const scroller of allScrollers) {
      expect(window.getComputedStyle(scroller).overflowX).toBe("auto");
      expect(scroller.tabIndex).toBe(0);
    }

    // 6. Raw diff hunk headers ending in "block-3" still display their full header text (Round 6 Minor)
    const rawFile = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -7,1 +7,2 @@ section block-3",
          oldStart: 7,
          newStart: 7,
          lines: [
            { type: "del", oldNumber: 7, newNumber: null, text: "old" },
            { type: "add", oldNumber: null, newNumber: 7, text: "new" },
          ],
        },
      ],
    });
    act(() => {
      useUi.setState({ markdownDiffMode: "raw" });
    });
    cleanup();
    const { container: rawContainer } = renderMdPane({ file: rawFile });
    const rawHunkHead = rawContainer.querySelector("tr.hunk-head");
    expect(rawHunkHead?.textContent).toContain("@@ -7 +7 @@");
    expect(rawHunkHead?.textContent).toContain("block-3");
  });

  it("synchronizes table horizontal scroll in linear O(N) work under async peer scroll events and initializes newly mounted chunks to the group offset (Round 6 Findings #1 & #3)", () => {
    // 1. 100 wrappers firing async peer scroll events perform 99 peer writes (not 9,900)
    const store = createTableScrollStore();
    const group = "UNIFIED:md-table-0";
    const wrappers = Array.from({ length: 100 }, () => {
      const el = document.createElement("div");
      el.dataset.tableGroup = group;
      store.register(group, el);
      return el;
    });

    wrappers[0]!.scrollLeft = 140;
    store.onScroll(wrappers[0]!);
    expect(store.peerWrites).toBe(99);

    // Simulate asynchronous browser scroll events arriving from all 99 updated peers
    for (let i = 1; i < wrappers.length; i++) {
      store.onScroll(wrappers[i]!);
    }
    expect(store.handlerCalls).toBe(100);
    // Early return on offsets.get(group) === left prevents quadratic re-broadcasting
    expect(store.peerWrites).toBe(99);

    // 2. Newly mounted row in a distant RowChunk receives the group's stored scrollLeft on mount (Round 6 Finding #3)
    const tableBodyRows = Array.from(
      { length: 75 },
      (_, idx) => `| service-${idx + 1} | https://s${idx + 1}.purr.dev | canary-${idx + 1} |`,
    );
    const largeTableMd = [
      "| Service | URL | Stage |",
      "| --- | --- | --- |",
      ...tableBodyRows,
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -3,1 +3,1 @@",
          oldStart: 3,
          newStart: 3,
          lines: [
            { type: "del", oldNumber: 3, newNumber: null, text: "| old | url | stage |" },
            { type: "add", oldNumber: null, newNumber: 3, text: tableBodyRows[0]! },
          ],
        },
      ],
    });
    seedMdBlobs(largeTableMd, largeTableMd);

    const origIO = globalThis.IntersectionObserver;
    class NoopIntersectionObserver implements IntersectionObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "";
      readonly scrollMargin = "";
      readonly thresholds: readonly number[] = [];
    }
    globalThis.IntersectionObserver = NoopIntersectionObserver;

    try {
      const { container } = renderMdPane({ file });

      // Initially only the first 50-row chunk is mounted; row 70 (source line 72) is unmounted
      expect(container.querySelector('tr.md-row[data-right-key="RIGHT:72"]')).toBeNull();

      const firstScroller = container.querySelector<HTMLElement>(".md-table-scroll")!;
      firstScroller.scrollLeft = 135;
      fireEvent.scroll(firstScroller);

      // Mount the second chunk by focusing line RIGHT:72
      act(() => {
        useUi.setState({ focusLine: "RIGHT:72" });
      });

      const newlyMountedRow = container.querySelector<HTMLElement>(
        'tr.md-row[data-right-key="RIGHT:72"]',
      );
      expect(newlyMountedRow).not.toBeNull();
      const newlyMountedScroller =
        newlyMountedRow?.querySelector<HTMLElement>(".md-table-scroll") ?? null;
      expect(newlyMountedScroller?.scrollLeft).toBe(135);
    } finally {
      globalThis.IntersectionObserver = origIO;
    }
  });

  it("accounts for the full sticky stack (file header + .rendered-raw-toolbar + sticky hunk header) and CSS custom properties in single-file and Folder views (Round 8 Finding #3)", () => {
    seedMdBlobs();
    let paneEl: HTMLElement | null = null;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement): DOMRect {
        if (this.classList.contains("diff")) {
          return new DOMRect(0, 0, 800, 600);
        }
        if (this.hasAttribute("data-rendered-raw-toolbar")) {
          // Sticky toolbar pinned at y=0..36
          return new DOMRect(0, 0, 800, 36);
        }
        if (this.classList.contains("hunk-head")) {
          // Sticky hunk header pinned directly under toolbar at y=36..66 (height 30)
          return new DOMRect(0, 36, 800, 30);
        }
        if (this.tagName === "TR") {
          const key = this.getAttribute("data-right-key");
          if (key === "RIGHT:1") {
            // Covered by the sticky hunk header (y=40..60 is inside 36..66!)
            return new DOMRect(0, 40, 800, 20);
          }
          if (key === "RIGHT:3") {
            // First row visible below the full sticky stack (y=68..88 > 66)
            return new DOMRect(0, 68, 800, 20);
          }
          return new DOMRect(0, 120, 800, 20);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      const { container } = renderMdPane();
      paneEl = container.querySelector<HTMLElement>(".diff")!;

      expect(stickyTopEdge(paneEl, paneEl.getBoundingClientRect())).toBe(66);
      const captured = captureContextAnchors(paneEl, "RIGHT:1", null);
      // RIGHT:1 (y=40..60) is covered by the sticky hunk header (y=36..66), so focusedInView is false
      // and anchors[0] is RIGHT:3 (y=68..88)
      expect(captured.focusedInView).toBe(false);
      expect(captured.anchors[0]?.key).toBe("RIGHT:3");
    } finally {
      rectSpy.mockRestore();
    }

    // Folder view (.file-section with data-section-path) + non-default CSS custom property metrics
    try {
      document.documentElement.style.setProperty("--file-section-head-h", "40px");
      document.documentElement.style.setProperty("--rendered-raw-toolbar-h", "38px");
      document.documentElement.style.setProperty("--hunk-head-h", "32px");

      const folderContainer = document.createElement("div");
      folderContainer.className = "diff";
      vi.spyOn(folderContainer, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 800, 600),
      );
      const section = document.createElement("section");
      section.className = "file-section";
      section.setAttribute("data-section-path", MD_PATH);
      const toolbar = document.createElement("div");
      toolbar.setAttribute("data-rendered-raw-toolbar", "");
      vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 40, 800, 38));
      const table = document.createElement("table");
      const tbody = document.createElement("tbody");
      const hunkTr = document.createElement("tr");
      hunkTr.className = "hunk-head";
      vi.spyOn(hunkTr, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 78, 800, 32));
      const coveredTr = document.createElement("tr");
      coveredTr.setAttribute("data-right-key", "RIGHT:9");
      coveredTr.setAttribute("data-line-key", "RIGHT:9");
      // y=85..105 is below the toolbar (78) but covered by the sticky hunk header (78..110)!
      vi.spyOn(coveredTr, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 85, 800, 20));
      const visibleTr = document.createElement("tr");
      visibleTr.setAttribute("data-right-key", "RIGHT:12");
      visibleTr.setAttribute("data-line-key", "RIGHT:12");
      vi.spyOn(visibleTr, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 112, 800, 20));
      tbody.append(hunkTr, coveredTr, visibleTr);
      table.appendChild(tbody);
      section.append(toolbar, table);
      vi.spyOn(section, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));
      folderContainer.appendChild(section);

      expect(stickyTopEdge(section, new DOMRect(0, 0, 800, 600))).toBe(110);
      const folderCaptured = captureContextAnchors(folderContainer, "RIGHT:9", MD_PATH);
      expect(folderCaptured.focusedInView).toBe(false);
      expect(folderCaptured.anchors[0]?.key).toBe("RIGHT:12");
    } finally {
      document.documentElement.style.removeProperty("--file-section-head-h");
      document.documentElement.style.removeProperty("--rendered-raw-toolbar-h");
      document.documentElement.style.removeProperty("--hunk-head-h");
    }

    // 3. Class-driven CSS custom property shrink (no inline style change on documentElement)
    //    and O(1) getBoundingClientRect reads across 50 hunk headers (Round 9 Findings #1 & #2)
    const styleEl = document.createElement("style");
    styleEl.textContent = `
      :root { --rendered-raw-toolbar-h: 36px; --hunk-head-h: 28px; }
      :root.compact-sticky { --rendered-raw-toolbar-h: 20px; --hunk-head-h: 16px; }
    `;
    document.head.appendChild(styleEl);

    let rectReads = 0;
    let isCompact = false;
    const multiHunkSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement): DOMRect {
        rectReads += 1;
        if (this.hasAttribute("data-rendered-raw-toolbar")) {
          return isCompact ? new DOMRect(0, 0, 800, 20) : new DOMRect(0, 0, 800, 36);
        }
        if (this.classList.contains("hunk-head")) {
          return isCompact ? new DOMRect(0, 20, 800, 16) : new DOMRect(0, 36, 800, 28);
        }
        return new DOMRect(0, 100, 800, 20);
      });

    try {
      const multiPane = document.createElement("div");
      const toolbar = document.createElement("div");
      toolbar.setAttribute("data-rendered-raw-toolbar", "");
      const table = document.createElement("table");
      const tbody = document.createElement("tbody");
      let targetRowEl: HTMLElement | null = null;
      for (let h = 0; h < 50; h++) {
        const hTr = document.createElement("tr");
        hTr.className = "hunk-head";
        hTr.setAttribute("data-hunk-head", String(h));
        const rTr = document.createElement("tr");
        rTr.className = "md-row";
        rTr.setAttribute("data-hunk-id", String(h));
        if (h === 25) targetRowEl = rTr;
        tbody.append(hTr, rTr);
      }
      table.appendChild(tbody);
      multiPane.append(toolbar, table);

      rectReads = 0;
      expect(stickyTopEdge(multiPane, new DOMRect(0, 0, 800, 600), targetRowEl)).toBe(64);
      // Constant O(1) rect reads (1 toolbar + 1 hunk-head = 2), even with 50 hunk headers
      expect(rectReads).toBe(2);

      // Add root class without touching documentElement.style: must return 36 (20 + 16), not stale 64
      document.documentElement.classList.add("compact-sticky");
      isCompact = true;
      rectReads = 0;
      expect(stickyTopEdge(multiPane, new DOMRect(0, 0, 800, 600), targetRowEl)).toBe(36);
      expect(rectReads).toBe(2);
    } finally {
      document.documentElement.classList.remove("compact-sticky");
      styleEl.remove();
      multiHunkSpy.mockRestore();
    }
  });

  it("renders syntax highlighting and list indentation on fenced code blocks nested inside list items", () => {
    const baseMd = [
      "- Update interface:",
      "  ```ts",
      '  export type Mode = "comment";',
      "  ```",
      "",
    ].join("\n");
    const headMd = [
      "- Update interface:",
      "  ```ts",
      '  export type Mode = "comment" | "file";',
      "  ```",
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -2,3 +2,3 @@",
          oldStart: 2,
          newStart: 2,
          lines: [
            { type: "context", oldNumber: 2, newNumber: 2, text: "  ```ts" },
            {
              type: "del",
              oldNumber: 3,
              newNumber: null,
              text: '  export type Mode = "comment";',
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 3,
              text: '  export type Mode = "comment" | "file";',
            },
            { type: "context", oldNumber: 4, newNumber: 4, text: "  ```" },
          ],
        },
      ],
    });
    seedMdBlobs(baseMd, headMd);

    const snippetTarget = { kind: "pr" as const, pr: fixtureRef };
    const baseSnippet: CachedHighlightSnippet = {
      status: "ok",
      lines: [
        '<span class="hl-keyword">export</span> <span class="hl-keyword">type</span> Mode = <span class="hl-string">"comment"</span>;',
      ],
    };
    const headSnippet: CachedHighlightSnippet = {
      status: "ok",
      lines: [
        '<span class="hl-keyword">export</span> <span class="hl-keyword">type</span> Mode = <span class="hl-string">"comment"</span> | <span class="hl-string">"file"</span>;',
      ],
    };
    queryClient.setQueryData(
      highlightSnippetQuery(snippetTarget, "typescript", 'export type Mode = "comment";\n', true)
        .queryKey,
      baseSnippet,
    );
    queryClient.setQueryData(
      highlightSnippetQuery(
        snippetTarget,
        "typescript",
        'export type Mode = "comment" | "file";\n',
        true,
      ).queryKey,
      headSnippet,
    );

    const { container } = renderMdPane({ file });
    const fenceRow = container.querySelector<HTMLElement>(
      "tr.md-row.md-kind-list.md-kind-fence[data-fence-first='true']",
    );
    expect(fenceRow).not.toBeNull();
    expect(fenceRow?.querySelector(".hl-keyword")?.textContent).toBe("export");
    const addedText = [...(fenceRow?.querySelectorAll(".md-intraline-add") ?? [])]
      .map((el) => el.textContent)
      .join("");
    expect(addedText).toContain('"file"');
    const lineContent = fenceRow?.querySelector<HTMLElement>(".md-line-content");
    expect(lineContent?.style.paddingLeft).toBe("20px");

    cleanup();

    // In a fully added file, list/blockquote-nested fence and table rows carry the exact same
    // add classes, gutter/prose-cell backgrounds, and reviewed ✓ cue as top-level fence rows
    const here = dirname(fileURLToPath(import.meta.url));
    const diffCss = readFileSync(resolve(here, "../styles/diff-canvas.css"), "utf8");
    const baseRowTints = diffCss.slice(
      diffCss.indexOf("tr.add td.code"),
      diffCss.indexOf("tr.add:where"),
    );
    const mdDiffCss = diffCss.slice(
      diffCss.indexOf(
        "/* ------------------------------------------------ rendered markdown diff */",
      ),
    );
    const styleEl = document.createElement("style");
    styleEl.textContent = `${baseRowTints}\n${mdDiffCss}`
      .replaceAll("var(--add-bg)", "rgb(230, 255, 236)")
      .replaceAll("var(--add-gutter)", "rgb(204, 255, 216)");
    document.head.appendChild(styleEl);

    try {
      const addedHead = [
        "```ts",
        "const topFence = 1;",
        "```",
        "",
        "- Bullet item:",
        "  ```ts",
        "  const listFence = 2;",
        "  ```",
        "  | Col | Val |",
        "  | --- | --- |",
        "  | a | 1 |",
        "",
        "> Quoted item:",
        "> ```ts",
        "> const quoteFence = 3;",
        "> ```",
        "",
      ].join("\n");
      const addedLines = addedHead.replace(/\n$/, "").split("\n");
      const addedFile = makeMdDiffFile({
        status: "added",
        oldPath: null,
        oldBlob: null,
        additions: addedLines.length,
        deletions: 0,
        hunks: [
          {
            header: `@@ -0,0 +1,${addedLines.length} @@`,
            oldStart: 0,
            newStart: 1,
            lines: addedLines.map((text, idx) => ({
              type: "add" as const,
              oldNumber: null,
              newNumber: idx + 1,
              text,
            })),
          },
        ],
      });
      seedMdBlobs("", addedHead);

      const { container: addedContainer } = renderMdPane({ file: addedFile });
      const topFenceRow = addedContainer.querySelector<HTMLElement>(
        "tr.md-row.md-kind-fence:not(.md-kind-list):not(.md-kind-blockquote)",
      )!;
      const listFenceRow = addedContainer.querySelector<HTMLElement>(
        "tr.md-row.md-kind-list.md-kind-fence",
      )!;
      const listTableRow = addedContainer.querySelector<HTMLElement>(
        "tr.md-row.md-kind-list.md-kind-table",
      )!;
      const quoteFenceRow = addedContainer.querySelector<HTMLElement>(
        "tr.md-row.md-kind-blockquote.md-kind-fence",
      )!;

      for (const row of [topFenceRow, listFenceRow, listTableRow, quoteFenceRow]) {
        expect(row).not.toBeNull();
        expect(row.classList.contains("add")).toBe(true);
        const numCell = row.querySelector<HTMLElement>("td.num")!;
        const proseCell = row.querySelector<HTMLElement>("td.md-prose-cell")!;
        expect(numCell.classList.contains("add")).toBe(true);
        expect(window.getComputedStyle(numCell).backgroundColor).toBe("rgb(204, 255, 216)");
        expect(window.getComputedStyle(proseCell).backgroundColor).toBe("rgb(230, 255, 236)");
      }

      cleanup();

      // Marking the added file reviewed sets data-reviewed="true" on tr and td.num (✓ cue)
      const reviewedMarks = makeMarks(
        {
          [MD_PATH]: {
            newLines: Array.from({ length: addedLines.length }, (_, i) => i + 1),
            oldLines: [],
            newOwners: [],
            oldOwners: [],
          },
        },
        { base: "base-sha", head: "head-sha" },
      );
      const { container: reviewedContainer } = renderMdPane({
        file: addedFile,
        marks: reviewedMarks,
      });
      const reviewedListFenceRow = reviewedContainer.querySelector<HTMLElement>(
        "tr.md-row.md-kind-list.md-kind-fence",
      )!;
      expect(reviewedListFenceRow.getAttribute("data-reviewed")).toBe("true");
      expect(reviewedListFenceRow.querySelector("td.num")?.getAttribute("data-reviewed")).toBe(
        "true",
      );
    } finally {
      styleEl.remove();
    }
  });

  it("renders block-only list items (fence or table starting on the bullet/number line) without phantom lead rows and supports unique navigation, thread placement, focus, comments, and marks on the first row", async () => {
    const baseMd = [
      "- ```ts",
      "  let x = 1;",
      "  let y = 2;",
      "  ```",
      "1. | Key | Val |",
      "   | --- | --- |",
      "   | a | old |",
      "",
    ].join("\n");
    const headMd = [
      "- ```ts",
      "  let x = 10;",
      "  let y = 20;",
      "  ```",
      "1. | Key | Val |",
      "   | --- | --- |",
      "   | a | new |",
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      additions: 3,
      deletions: 3,
      hunks: [
        {
          header: "@@ -1,7 +1,7 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "- ```ts" },
            { type: "del", oldNumber: 2, newNumber: null, text: "  let x = 1;" },
            { type: "add", oldNumber: null, newNumber: 2, text: "  let x = 10;" },
            { type: "del", oldNumber: 3, newNumber: null, text: "  let y = 2;" },
            { type: "add", oldNumber: null, newNumber: 3, text: "  let y = 20;" },
            { type: "context", oldNumber: 4, newNumber: 4, text: "  ```" },
            { type: "context", oldNumber: 5, newNumber: 5, text: "1. | Key | Val |" },
            { type: "context", oldNumber: 6, newNumber: 6, text: "   | --- | --- |" },
            { type: "del", oldNumber: 7, newNumber: null, text: "   | a | old |" },
            { type: "add", oldNumber: null, newNumber: 7, text: "   | a | new |" },
          ],
        },
      ],
    });
    seedMdBlobs(baseMd, headMd);

    const review = makeReview({
      threads: [
        makeThread({
          id: "thread-line-1",
          path: MD_PATH,
          line: 1,
          side: "RIGHT",
          comments: [makeComment({ id: "c-1", body: "Comment on opening fence line 1" })],
        }),
      ],
    });

    const { container } = renderMdPane({ file, review });

    // Exactly 4 rendered rows: 2 fence lines + 2 table rows (no phantom empty bullet row)
    const rows = [...container.querySelectorAll<HTMLElement>("tr.md-row")];
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.getAttribute("data-right-key"))).toEqual([
      "RIGHT:1",
      "RIGHT:3",
      "RIGHT:5",
      "RIGHT:7",
    ]);

    // First fence row has the bullet marker • and code text "let x = 10;"
    expect(rows[0]?.querySelector(".md-list-marker svg.lucide-circle")?.getAttribute("fill")).toBe(
      "currentColor",
    );
    expect(rows[0]?.textContent).toContain("let x =");
    // Second fence row has no bullet marker
    expect(rows[1]?.querySelector(".md-list-marker")).toBeNull();
    // First table row has numbered marker "1."
    expect(rows[2]?.querySelector(".md-list-marker")?.textContent).toBe("1.");
    expect(rows[3]?.querySelector(".md-list-marker")).toBeNull();

    // Exact line lookup for both RIGHT:1 and RIGHT:2 resolves to the first fence code row
    expect(queryLineElement(container, "RIGHT:1", null)).toBe(rows[0]);
    expect(queryLineElement(container, "RIGHT:2", null)).toBe(rows[0]);

    // Thread on RIGHT:1 is placed directly beneath the first fence row
    expect(rows[0]?.nextElementSibling?.textContent).toContain("Comment on opening fence line 1");

    // Clicking first fence row focuses RIGHT:1; opening composer targets cross-side L2->R2
    fireEvent.click(rows[0]!);
    expect(useUi.getState().focusLine).toBe("RIGHT:1");
    act(() => {
      openComposer("RIGHT", 1, MD_PATH);
    });
    expect(useUi.getState().composer).toMatchObject({
      path: MD_PATH,
      side: "RIGHT",
      line: 2,
      startSide: "LEFT",
      startLine: 2,
      rightStartLine: 2,
    });

    // Unreviewed navigation steps uniquely through RIGHT:1 -> RIGHT:3 -> RIGHT:7
    useUi.setState({ focusLine: null, flashLine: null, composer: null });
    await act(async () => {
      await navigateUnreviewed(1);
    });
    expect(useUi.getState().flashLine).toBe("RIGHT:1");
    await act(async () => {
      await navigateUnreviewed(1);
    });
    expect(useUi.getState().flashLine).toBe("RIGHT:3");
    await act(async () => {
      await navigateUnreviewed(1);
    });
    expect(useUi.getState().flashLine).toBe("RIGHT:7");

    // Marking the first fence row marks its changed lines (LEFT:2 and RIGHT:2)
    const postedMarks: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/marks/batch") && init?.method === "POST") {
        if (typeof init.body === "string") postedMarks.push(JSON.parse(init.body));
        return new Response(JSON.stringify(defaultMdMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });
    try {
      await act(async () => {
        await toggleLineMark(MD_PATH, "RIGHT", 1);
      });
      expect(postedMarks).toHaveLength(1);
      expect(postedMarks[0]).toMatchObject({
        changes: expect.arrayContaining([
          { path: MD_PATH, side: "LEFT", start: 2, end: 2, on: true },
          { path: MD_PATH, side: "RIGHT", start: 2, end: 2, on: true },
        ]),
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("projects indexed table-row find spans onto cells without re-running the query per cell", async () => {
    const baseTableMd = [
      "| Environment | URL | Rollout |",
      "| --- | --- | --- |",
      "| staging | https://staging.purr.dev | auto |",
      "| production | https://app.purr.dev | manual |",
      "",
    ].join("\n");
    const headTableMd = [
      "| Environment | URL | Rollout |",
      "| --- | --- | --- |",
      "| staging | https://staging.purr.dev | auto |",
      "| canary | https://canary.purr.dev | 10% |",
      "| production | https://app.purr.dev | manual |",
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 0,
      hunks: [
        {
          header: "@@ -1,4 +1,5 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            {
              type: "context",
              oldNumber: 1,
              newNumber: 1,
              text: "| Environment | URL | Rollout |",
            },
            { type: "context", oldNumber: 2, newNumber: 2, text: "| --- | --- | --- |" },
            {
              type: "context",
              oldNumber: 3,
              newNumber: 3,
              text: "| staging | https://staging.purr.dev | auto |",
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 4,
              text: "| canary | https://canary.purr.dev | 10% |",
            },
            {
              type: "context",
              oldNumber: 4,
              newNumber: 5,
              text: "| production | https://app.purr.dev | manual |",
            },
          ],
        },
      ],
    });
    seedMdBlobs(baseTableMd, headTableMd);
    const { container } = renderMdPane({ file });
    const ctrl = findController("main");

    // 1. /^Environment|^URL/: row text is "Environment\nURL\nRollout", so ^ matches only "Environment" (1 indexed match)
    act(() => {
      ctrl.open("/^Environment|^URL/");
    });

    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current).not.toBeNull();
    });

    const snap1 = ctrl.getSnapshot();
    expect(snap1.index.matches).toEqual([
      {
        section: MD_PATH,
        side: "RIGHT",
        line: 1,
        start: 0,
        end: 11,
        row: expect.any(Number),
      },
    ]);
    expect(
      matchExists(
        readFindSources("main"),
        { section: MD_PATH, side: "RIGHT", line: 1, start: 0 },
        "/^Environment|^URL/",
      ),
    ).toBe(true);
    expect(
      matchExists(
        readFindSources("main"),
        { section: MD_PATH, side: "RIGHT", line: 1, start: 12 },
        "/^Environment|^URL/",
      ),
    ).toBe(false);

    const headerRow = container.querySelector<HTMLElement>('tr.md-row[data-right-key="RIGHT:1"]')!;
    expect(headerRow).not.toBeNull();
    const headerCells = [...headerRow.querySelectorAll<HTMLElement>("th")];
    expect(headerCells).toHaveLength(3);

    const findMatches1 = [...container.querySelectorAll("mark.find-match")];
    expect(findMatches1).toHaveLength(snap1.index.matches.length);
    expect(headerCells[0]?.querySelector("mark.find-current")?.textContent).toBe("Environment");
    expect(headerCells[1]?.querySelector("mark.find-match")).toBeNull();
    expect(headerCells[2]?.querySelector("mark.find-match")).toBeNull();

    // 2. /URL$|Rollout$/: $ matches only at the end of the row ("Rollout" in cell 2), never "URL" in cell 1
    act(() => {
      ctrl.open("/URL$|Rollout$/");
    });

    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current?.start).toBe(16);
    });

    const snap2 = ctrl.getSnapshot();
    expect(snap2.index.matches).toHaveLength(1);
    expect(snap2.index.matches[0]).toMatchObject({
      section: MD_PATH,
      side: "RIGHT",
      line: 1,
      start: 16,
      end: 23,
    });
    const findMatches2 = [...container.querySelectorAll("mark.find-match")];
    expect(findMatches2).toHaveLength(snap2.index.matches.length);
    expect(headerCells[0]?.querySelector("mark.find-match")).toBeNull();
    expect(headerCells[1]?.querySelector("mark.find-match")).toBeNull();
    expect(headerCells[2]?.querySelector("mark.find-current")?.textContent).toBe("Rollout");

    // 3. /URL(?=\s+Rollout)/: lookahead across cell boundary matches "URL" at row offset 12 in cell 1
    act(() => {
      ctrl.open(String.raw`/URL(?=\s+Rollout)/`);
    });

    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current?.start).toBe(12);
    });

    const snap3 = ctrl.getSnapshot();
    expect(snap3.index.matches).toHaveLength(1);
    const findMatches3 = [...container.querySelectorAll("mark.find-match")];
    expect(findMatches3).toHaveLength(snap3.index.matches.length);
    expect(headerCells[0]?.querySelector("mark.find-match")).toBeNull();
    expect(headerCells[1]?.querySelector("mark.find-current")?.textContent).toBe("URL");
    expect(headerCells[2]?.querySelector("mark.find-match")).toBeNull();

    // 4. Plain query "purr.dev": 3 matches across the 3 body rows, highlight count == indexed count
    act(() => {
      ctrl.open("purr.dev");
    });

    await waitFor(() => {
      expect(ctrl.getSnapshot().index.matches).toHaveLength(3);
    });

    const snap4 = ctrl.getSnapshot();
    const findMatches4 = [...container.querySelectorAll("mark.find-match")];
    expect(findMatches4).toHaveLength(snap4.index.matches.length);
  });

  it("applies the shared queryProblem validity contract across index, paint, matchExists, and FindBar on rendered multiline paragraphs", async () => {
    const baseText = "**foo**\nbar\n";
    const headText = "**foo**\nbar\n";
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,2 +1,2 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "**old**" },
            { type: "add", oldNumber: null, newNumber: 1, text: "**foo**" },
            { type: "context", oldNumber: 2, newNumber: 2, text: "bar" },
          ],
        },
      ],
    });
    seedMdBlobs(baseText, headText);

    const { container } = renderMdPane({ file });
    renderWithData(<FindBar panelId="main" />, { client: queryClient });
    const ctrl = findController("main");

    const lineBreakQuery = String.raw`/foo\nbar/`;
    expect(queryProblem(lineBreakQuery)).toEqual({ kind: "line-break" });

    act(() => {
      ctrl.open(lineBreakQuery);
    });

    const snapProblem = ctrl.getSnapshot();
    expect(snapProblem.index.matches).toEqual([]);
    expect(snapProblem.current).toBeNull();
    expect(
      matchExists(
        readFindSources("main"),
        { section: MD_PATH, side: "RIGHT", line: 1, start: 0 },
        lineBreakQuery,
      ),
    ).toBe(false);
    expect(container.querySelector("mark.find-match")).toBeNull();
    expect(container.querySelector("mark.find-current")).toBeNull();
    const findBar = screen.getByRole("search");
    expect(findBar.querySelector('[role="status"]')?.textContent).toBe("Can't match \\n");

    act(() => {
      ctrl.next();
    });
    expect(ctrl.getSnapshot().current).toBeNull();

    // A query with no queryProblem (/foo\s+bar/) indexes, validates, navigates, and paints
    const validQuery = String.raw`/foo\s+bar/`;
    expect(queryProblem(validQuery)).toBeNull();

    act(() => {
      ctrl.open(validQuery);
    });

    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current).not.toBeNull();
    });

    const snapValid = ctrl.getSnapshot();
    expect(snapValid.index.matches).toHaveLength(1);
    expect(snapValid.current).toMatchObject({
      section: MD_PATH,
      side: "RIGHT",
      line: 1,
      start: 0,
      end: 7,
    });
    expect(
      matchExists(
        readFindSources("main"),
        { section: MD_PATH, side: "RIGHT", line: 1, start: 0 },
        validQuery,
      ),
    ).toBe(true);
    expect(findBar.querySelector('[role="status"]')?.textContent).toBe("1 of 1");
    expect(
      [...container.querySelectorAll("mark.find-current")].map((el) => el.textContent).join(""),
    ).toBe("foo\nbar");
  });

  it("renders fenced code blocks as one continuous card on td.md-prose-cell with no per-line vertical scrollbars, no separator borders between consecutive rows, and stable hover metrics", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const conversationCss = readFileSync(resolve(here, "../styles/prose.css"), "utf8");
    const commentBodyPreCss = conversationCss.slice(
      conversationCss.indexOf(".comment-body pre {"),
      conversationCss.indexOf(".comment-body :not(pre)"),
    );
    const diffCss = readFileSync(resolve(here, "../styles/diff-canvas.css"), "utf8");
    const focusCss = diffCss.slice(
      diffCss.indexOf("tr.focus td.code"),
      diffCss.indexOf("mark.intraline"),
    );
    const mdDiffCss = diffCss.slice(
      diffCss.indexOf(
        "/* ------------------------------------------------ rendered markdown diff */",
      ),
    );
    const styleEl = document.createElement("style");
    styleEl.textContent = `${commentBodyPreCss}\n${focusCss}\n${mdDiffCss}`
      .replaceAll("var(--bg-sunken)", "rgb(246, 248, 250)")
      .replaceAll("var(--add-bg)", "rgb(230, 255, 236)")
      .replaceAll("var(--border-muted)", "#d0d7de")
      .replaceAll("var(--accent)", "#0969da")
      .replaceAll("var(--r-md)", "6px")
      .replaceAll("var(--space-2)", "8px")
      .replaceAll("var(--space-5)", "16px");
    document.head.appendChild(styleEl);

    try {
      const fenceMd = [
        "```ts",
        "import { createSessionFixture } from '../../fixtures/session/createSessionFixture';",
        "",
        "const session = await Session.open({ loadDefaults: false });",
        "```",
        "",
      ].join("\n");
      const file = makeMdDiffFile({
        additions: 1,
        deletions: 1,
        hunks: [
          {
            header: "@@ -1,5 +1,5 @@",
            oldStart: 1,
            newStart: 1,
            lines: [
              { type: "context", oldNumber: 1, newNumber: 1, text: "```ts" },
              {
                type: "context",
                oldNumber: 2,
                newNumber: 2,
                text: "import { createSessionFixture } from '../../fixtures/session/createSessionFixture';",
              },
              { type: "context", oldNumber: 3, newNumber: 3, text: "" },
              {
                type: "del",
                oldNumber: 4,
                newNumber: null,
                text: "const session = await Session.open({ loadDefaults: true });",
              },
              {
                type: "add",
                oldNumber: null,
                newNumber: 4,
                text: "const session = await Session.open({ loadDefaults: false });",
              },
              { type: "context", oldNumber: 5, newNumber: 5, text: "```" },
            ],
          },
        ],
      });
      seedMdBlobs(fenceMd, fenceMd);
      useUi.setState({ focusLine: "RIGHT:3" });

      const { container } = renderMdPane({ file });
      const fenceRows = [...container.querySelectorAll<HTMLElement>("tr.md-row.md-kind-fence")];
      expect(fenceRows).toHaveLength(3);

      const [firstRow, middleBlankRow, lastRow] = fenceRows;
      expect(firstRow?.getAttribute("data-fence-first")).toBe("true");
      expect(middleBlankRow?.getAttribute("data-fence-first")).toBeNull();
      expect(middleBlankRow?.getAttribute("data-fence-last")).toBeNull();
      expect(lastRow?.getAttribute("data-fence-last")).toBe("true");

      // 1. Card edges live on td.md-prose-cell: top border + top radius only on first row,
      //    bottom border + bottom radius only on last row, no separator borders between rows,
      //    and card background on td.md-prose-cell (including blank line 3).
      const firstCell = firstRow!.querySelector<HTMLElement>("td.md-prose-cell")!;
      const middleCell = middleBlankRow!.querySelector<HTMLElement>("td.md-prose-cell")!;
      const lastCell = lastRow!.querySelector<HTMLElement>("td.md-prose-cell")!;

      const firstCellStyle = window.getComputedStyle(firstCell);
      expect(firstCellStyle.borderTopStyle).toBe("solid");
      expect(firstCellStyle.borderBottomStyle).toBe("none");
      expect(firstCellStyle.borderLeftStyle).toBe("solid");
      expect(firstCellStyle.borderRightStyle).toBe("solid");
      expect(firstCellStyle.borderTopLeftRadius).toBe("6px");
      expect(firstCellStyle.borderTopRightRadius).toBe("6px");
      expect(firstCellStyle.backgroundColor).toBe("rgb(246, 248, 250)");

      const middleCellStyle = window.getComputedStyle(middleCell);
      expect(middleCellStyle.borderTopStyle).toBe("none");
      expect(middleCellStyle.borderBottomStyle).toBe("none");
      expect(middleCellStyle.borderLeftStyle).toBe("solid");
      expect(middleCellStyle.borderRightStyle).toBe("solid");
      expect(middleCellStyle.backgroundColor).toBe("rgb(246, 248, 250)");
      // Focused row outline sits directly on td.md-prose-cell (the card slice itself)
      expect(middleBlankRow!.classList.contains("focus")).toBe(true);
      expect(middleCellStyle.getPropertyValue("outline")).toBe("2px solid #0969da");

      const lastCellStyle = window.getComputedStyle(lastCell);
      expect(lastCellStyle.borderTopStyle).toBe("none");
      expect(lastCellStyle.borderBottomStyle).toBe("solid");
      expect(lastCellStyle.borderLeftStyle).toBe("solid");
      expect(lastCellStyle.borderRightStyle).toBe("solid");
      expect(lastCellStyle.borderBottomLeftRadius).toBe("6px");
      expect(lastCellStyle.borderBottomRightRadius).toBe("6px");
      expect(lastCellStyle.backgroundColor).toBe("rgb(246, 248, 250)");

      // 2. Inner <pre> / <code> has no vertical overflow/scroll styles, no card border/background behind the row,
      //    and hovering does not alter computed overflow-y, white-space, or height.
      for (const row of fenceRows) {
        const pre = row.querySelector<HTMLElement>("pre")!;
        const code = row.querySelector<HTMLElement>("code")!;
        const beforePre = window.getComputedStyle(pre);
        expect(beforePre.overflowY).toBe("visible");
        expect(beforePre.overflowX).toBe("visible");
        expect(beforePre.whiteSpace).toBe("pre-wrap");
        expect(beforePre.lineHeight).toBe("20px");
        expect(beforePre.minHeight).toBe("20px");
        expect(beforePre.borderTopStyle).toBe("none");
        expect(beforePre.borderBottomStyle).toBe("none");
        expect(beforePre.borderLeftStyle).toBe("none");
        expect(beforePre.borderRightStyle).toBe("none");
        expect(window.getComputedStyle(code).minHeight).toBe("20px");

        const heightBefore = beforePre.height;
        fireEvent.mouseEnter(row);
        fireEvent.mouseOver(pre);
        const afterPre = window.getComputedStyle(pre);
        expect(afterPre.overflowY).toBe("visible");
        expect(afterPre.whiteSpace).toBe("pre-wrap");
        expect(afterPre.height).toBe(heightBefore);
      }
    } finally {
      styleEl.remove();
    }
  });
});

describe("DiffPane rendered markdown: held images", () => {
  const HELD = "https://tracker.example/p.gif";
  let uninstall = (): void => {};
  beforeEach(() => {
    queryClient.clear();
    resetNav();
    resetUi({
      scope: "head",
      path: MD_PATH,
      booted: true,
      panels: { active: "main", panels: [{ id: "main", path: MD_PATH, dir: null }] },
    });
    uninstall = installPrScope();
    queryClient.setQueryData(
      actingKey(fixtureRef),
      adoptActing(
        fixtureRef,
        {
          identityKey: "u",
          login: "u",
          revision: "r",
          notice: null,
          choices: [],
          scopes: { repo: { key: "o/r", label: "o/r" }, owner: { key: "o", label: "o" } },
        },
        "i1",
      ),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!path.endsWith("/asset-urls")) {
          return Promise.resolve(new Response("{}", { status: 404 }));
        }
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          urls: string[];
        };
        const text = JSON.stringify({
          urls: body.urls.map((url) =>
            new URL(url).hostname === "tracker.example"
              ? { kind: "held", host: "tracker.example" }
              : { kind: "blocked" },
          ),
        });
        return Promise.resolve(
          new Response(text, { status: 200, headers: { "content-type": "application/json" } }),
        );
      }),
    );
  });
  afterEach(() => {
    uninstall();
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** The file with a paragraph holding the held image appended to both sides. */
  const seedWithImage = (): void => {
    const withImage = (text: string): string => `${text}\nLogo ![t](${HELD}) here\n`;
    seedMdBlobs(withImage(BASE_MD), withImage(HEAD_MD));
  };
  const notices = (): Element[] => [...document.querySelectorAll("[data-held-image-notice]")];

  it("shows 'Image from tracker.example' with Load in place of a held image", async () => {
    seedWithImage();
    renderMdPane();
    expect(await screen.findByText("Image from tracker.example")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load" })).toBeTruthy();
  });

  it("keeps the notice when Find marks the image's row", async () => {
    seedWithImage();
    renderMdPane();
    await screen.findByText("Image from tracker.example");
    act(() => {
      findController("main").open("here");
    });
    await waitFor(() => expect(document.querySelector("mark")).not.toBeNull());
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]?.isConnected).toBe(true);
    act(() => {
      findController("main").close();
    });
    await waitFor(() => expect(document.querySelector("mark")).toBeNull());
    expect(notices()).toHaveLength(1);
  });

  it.each(["unified", "split"] as const)(
    "keeps a table's notice when Find changes only the query's case (%s)",
    async (view) => {
      const withTable = (text: string): string =>
        `${text}\n| Name | Mark |\n| --- | --- |\n| Logo | ![t](${HELD}) |\n`;
      seedMdBlobs(withTable(BASE_MD), withTable(HEAD_MD));
      act(() => setView(view));
      renderMdPane();
      await screen.findAllByText("Image from tracker.example");
      const loads = (): number =>
        screen.queryAllByRole("button", { name: "Load" }).filter((b) => b.isConnected).length;
      const before = loads();
      expect(before).toBeGreaterThan(0);
      act(() => {
        findController("main").open("logo");
      });
      await waitFor(() => expect(document.querySelector("td mark")).not.toBeNull());
      act(() => {
        findController("main").open("Logo");
      });
      await waitFor(() => expect(document.querySelector("td mark")).not.toBeNull());
      await waitFor(() => expect(notices().filter((n) => n.isConnected)).toHaveLength(before));
      expect(loads()).toBe(before);
    },
  );

  it("leaves a review thread's image to the thread: one notice for each image", async () => {
    seedWithImage();
    const thread = makeThread({
      id: "t-img",
      path: MD_PATH,
      side: "RIGHT",
      line: 10,
      originalLine: 10,
      comments: [makeComment({ id: "c-img", body: `See ![c](${HELD})` })],
    });
    renderMdPane({ review: makeReview({ threads: [thread] }) });
    await waitFor(() => expect(notices()).toHaveLength(2));
    // A layout switch rebuilds the rows with the thread already mounted.
    act(() => setView("split"));
    await waitFor(() => expect(document.querySelector("th[data-side='LEFT']")).not.toBeNull());
    act(() => setView("unified"));
    await waitFor(() => expect(document.querySelector("th[data-side='LEFT']")).toBeNull());
    await waitFor(() => expect(notices()).toHaveLength(2));
    // One notice right after each held image, never two.
    for (const img of document.querySelectorAll("img[data-purr-image-key]")) {
      expect(img.nextElementSibling?.querySelectorAll("[data-held-image-notice]")).toHaveLength(1);
    }
  });
});

describe("DiffPane split rendered markdown view (Part 3)", () => {
  beforeEach(() => {
    queryClient.clear();
    resetNav();
    resetUi({
      scope: "head",
      path: MD_PATH,
      view: "split",
      booted: true,
      panels: { active: "main", panels: [{ id: "main", path: MD_PATH, dir: null }] },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders two aligned columns (BEFORE / AFTER) in Split view with gap cells opposite added table rows and blocks", () => {
    seedMdBlobs();
    const canaryThread = makeThread({
      id: "t-canary-split",
      path: MD_PATH,
      side: "RIGHT",
      line: 10,
      originalLine: 10,
      comments: [makeComment({ id: "c-canary-split", body: "Canary row comment in split" })],
    });
    const reviewPayload = makeReview({ threads: [canaryThread] });
    stubReviewFetch(() => reviewPayload);

    const { container } = renderMdPane({ review: reviewPayload });

    const splitTable = container.querySelector("table.diff-table.md-diff-table.split");
    expect(splitTable).not.toBeNull();
    expect(splitTable?.querySelector('th[data-side="LEFT"]')?.textContent).toContain("BEFORE");
    expect(splitTable?.querySelector('th[data-side="RIGHT"]')?.textContent).toContain("AFTER");

    // Added "canary" table row (RIGHT:10) has an empty gap cell on LEFT and green add cell on RIGHT
    const canaryRow = container.querySelector('tr.md-row[data-right-key="RIGHT:10"]');
    expect(canaryRow).not.toBeNull();
    expect(canaryRow?.getAttribute("data-left-key")).toBeNull();
    const leftGapCell = canaryRow?.querySelector('td.code.empty.md-table-gap[data-side="LEFT"]');
    expect(leftGapCell).not.toBeNull();
    const rightCanaryCell = canaryRow?.querySelector('td.code.add[data-side="RIGHT"]');
    expect(rightCanaryCell).not.toBeNull();
    expect(rightCanaryCell?.textContent).toContain("canary");

    // Production row (LEFT:10, RIGHT:11) realigns on the very next table row
    const prodRow = container.querySelector(
      'tr.md-row[data-left-key="LEFT:10"][data-right-key="RIGHT:11"]',
    );
    expect(prodRow).not.toBeNull();

    // Thread on RIGHT:10 sits in the RIGHT half of SplitCommentRow immediately beneath canaryRow
    const commentRow = canaryRow?.nextElementSibling;
    expect(commentRow?.classList.contains("comment-row-split")).toBe(true);
    expect(
      commentRow
        ?.querySelector('td[data-comment-side="LEFT"]')
        ?.classList.contains("comment-half-empty"),
    ).toBe(true);
    expect(commentRow?.querySelector('td[data-comment-side="RIGHT"]')?.textContent).toContain(
      "Canary row comment in split",
    );

    // Edited paragraph row (LEFT:3, RIGHT:3) shows del on LEFT and ins on RIGHT
    const editedParaRow = container.querySelector(
      'tr.md-row[data-left-key="LEFT:3"][data-right-key="RIGHT:3"]',
    );
    expect(editedParaRow).not.toBeNull();
    const leftParaHtml = editedParaRow?.querySelector('td.code[data-side="LEFT"]')?.innerHTML ?? "";
    const rightParaHtml =
      editedParaRow?.querySelector('td.code[data-side="RIGHT"]')?.innerHTML ?? "";
    expect(leftParaHtml).not.toContain("release");
    expect(rightParaHtml).toContain('<ins class="md-intraline-add">release</ins>');
  });

  it("scrolls wide tables horizontally per table within their column without scrolling the page and syncs rows of the same table", () => {
    seedMdBlobs();
    const { container } = renderMdPane();

    const rightWrappers = [
      ...container.querySelectorAll<HTMLElement>('.md-table-scroll[data-table-group^="RIGHT:"]'),
    ];
    const leftWrappers = [
      ...container.querySelectorAll<HTMLElement>('.md-table-scroll[data-table-group^="LEFT:"]'),
    ];
    expect(rightWrappers.length).toBeGreaterThanOrEqual(3);
    expect(leftWrappers.length).toBeGreaterThanOrEqual(3);

    // Scroll first row's wrapper in the RIGHT column -> all RIGHT rows of that table sync imperatively, LEFT stays at 0
    rightWrappers[0]!.scrollLeft = 140;
    fireEvent.scroll(rightWrappers[0]!);

    for (const w of rightWrappers) {
      expect(w.scrollLeft).toBe(140);
    }
    for (const w of leftWrappers) {
      expect(w.scrollLeft).toBe(0);
    }
  });

  it("comments, marks, finds, and scrolls in-page #slug links independently on LEFT and RIGHT columns in Split view", async () => {
    const baseWithLink = `${BASE_MD}\nSee [Environments](#environments) above.\n`;
    const headWithLink = `${HEAD_MD}\nSee [Environments](#environments) above.\n`;
    seedMdBlobs(baseWithLink, headWithLink);

    const postedBodies: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/marks/batch") && init?.method === "POST") {
        if (typeof init.body === "string") postedBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify(emptyMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

    try {
      const { container } = renderMdPane();

      // 1. Open composer on LEFT:15 -> opens in LEFT half with "New comment on line L15"
      act(() => {
        openComposer("LEFT", 15, MD_PATH);
      });
      expect(screen.getByText("New comment on line L15")).toBeTruthy();
      expect(
        container.querySelector('tr.comment-row-split td[data-comment-side="LEFT"] textarea'),
      ).not.toBeNull();
      expect(
        container.querySelector('tr.comment-row-split td[data-comment-side="RIGHT"] textarea'),
      ).toBeNull();

      // 2. Open composer on RIGHT:16 -> opens in RIGHT half with "New comment on line R16"
      act(() => {
        openComposer("RIGHT", 16, MD_PATH);
      });
      expect(screen.getByText("New comment on line R16")).toBeTruthy();
      expect(
        container.querySelector('tr.comment-row-split td[data-comment-side="RIGHT"] textarea'),
      ).not.toBeNull();

      // 3. Toggle review mark on LEFT:15 -> marks ONLY LEFT:15 (not RIGHT:16)
      postedBodies.length = 0;
      await act(async () => {
        await toggleLineMark(MD_PATH, "LEFT", 15);
      });
      expect(postedBodies).toHaveLength(1);
      expect(postedBodies[0]).toMatchObject({
        changes: [{ path: MD_PATH, side: "LEFT", start: 15, end: 15, on: true }],
      });

      // 4. Toggle review mark on RIGHT:16 -> marks ONLY RIGHT:16 (not LEFT:15)
      postedBodies.length = 0;
      await act(async () => {
        await toggleLineMark(MD_PATH, "RIGHT", 16);
      });
      expect(postedBodies).toHaveLength(1);
      expect(postedBodies[0]).toMatchObject({
        changes: [{ path: MD_PATH, side: "RIGHT", start: 16, end: 16, on: true }],
      });

      // 5. Clicking #environments in the RIGHT column reveals the RIGHT column's #user-content-environments heading
      scrollSpy.mockClear();
      const rightLink = container.querySelector('td[data-side="RIGHT"] a[href="#environments"]');
      expect(rightLink).not.toBeNull();
      fireEvent.click(rightLink!);
      expect(scrollSpy).toHaveBeenCalled();
      const rawRightInstance: unknown = scrollSpy.mock.instances[0];
      const rightScrolled = rawRightInstance instanceof HTMLElement ? rawRightInstance : null;
      expect(rightScrolled?.closest("td[data-side]")?.getAttribute("data-side")).toBe("RIGHT");

      // 6. Clicking #environments in the LEFT column reveals the LEFT column's #user-content-environments heading
      scrollSpy.mockClear();
      const leftLink = container.querySelector('td[data-side="LEFT"] a[href="#environments"]');
      expect(leftLink).not.toBeNull();
      fireEvent.click(leftLink!);
      expect(scrollSpy).toHaveBeenCalled();
      const rawLeftInstance: unknown = scrollSpy.mock.instances[0];
      const leftScrolled = rawLeftInstance instanceof HTMLElement ? rawLeftInstance : null;
      expect(leftScrolled?.closest("td[data-side]")?.getAttribute("data-side")).toBe("LEFT");

      // 7. ⌘F in Split view finds text on LEFT ("Tell") and on RIGHT ("canary")
      const ctrl = findController("main");
      act(() => {
        ctrl.open("Tell");
      });
      await waitFor(() => {
        expect(container.querySelector('td[data-side="LEFT"] mark.find-current')?.textContent).toBe(
          "Tell",
        );
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("keeps 0px drift when switching Unified <-> Split on an interior paragraph line (RIGHT:9)", () => {
    const lines = [
      "# Doc",
      "",
      "Intro",
      "",
      "## Section",
      "",
      "Paragraph line seven",
      "paragraph line eight",
      "paragraph line nine",
      "paragraph line ten.",
    ];
    const baseText = `${lines.join("\n").replace("paragraph line nine", "old paragraph line nine")}\n`;
    const headText = `${lines.join("\n")}\n`;
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,10 +1,10 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "# Doc" },
            { type: "context", oldNumber: 2, newNumber: 2, text: "" },
            { type: "context", oldNumber: 3, newNumber: 3, text: "Intro" },
            { type: "context", oldNumber: 4, newNumber: 4, text: "" },
            { type: "context", oldNumber: 5, newNumber: 5, text: "## Section" },
            { type: "context", oldNumber: 6, newNumber: 6, text: "" },
            { type: "context", oldNumber: 7, newNumber: 7, text: "Paragraph line seven" },
            { type: "context", oldNumber: 8, newNumber: 8, text: "paragraph line eight" },
            { type: "del", oldNumber: 9, newNumber: null, text: "old paragraph line nine" },
            { type: "add", oldNumber: null, newNumber: 9, text: "paragraph line nine" },
            { type: "context", oldNumber: 10, newNumber: 10, text: "paragraph line ten." },
          ],
        },
      ],
    });
    seedMdBlobs(baseText, headText);

    useUi.setState({ view: "unified", focusLine: "RIGHT:9" });

    let paneEl: HTMLElement | null = null;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement): DOMRect {
        if (this.classList.contains("diff")) {
          return new DOMRect(0, 0, 800, 600);
        }
        if (this.tagName === "TR" || this.tagName === "TD") {
          const tr = this.tagName === "TR" ? this : this.closest("tr");
          const allRows = [...(this.closest("table")?.querySelectorAll<HTMLElement>("tr") ?? [])];
          const idx = tr ? Math.max(0, allRows.indexOf(tr)) : 0;
          const scrollTop = paneEl?.scrollTop ?? 0;
          const top = idx * 32 - scrollTop + 200;
          return new DOMRect(0, top, 800, 32);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      const { container } = renderMdPane({ file });
      paneEl = container.querySelector<HTMLElement>(".diff")!;
      paneEl.scrollTop = 200;
      fireEvent.scroll(paneEl);

      const unifiedRow = queryLineElement(paneEl, "RIGHT:9", null);
      expect(unifiedRow).not.toBeNull();
      const beforeOffsetTop =
        unifiedRow!.getBoundingClientRect().top - paneEl.getBoundingClientRect().top;

      // Switch Unified -> Split
      act(() => {
        setView("split");
      });

      expect(container.querySelector("table.diff-table.md-diff-table.split")).not.toBeNull();
      const splitRow = queryLineElement(paneEl, "RIGHT:9", null);
      expect(splitRow).not.toBeNull();
      expect(splitRow?.getAttribute("data-right-range")).toBe("7-10");
      const splitOffsetTop =
        splitRow!.getBoundingClientRect().top - paneEl.getBoundingClientRect().top;
      expect(splitOffsetTop - beforeOffsetTop).toBe(0);

      // Re-capture and switch Split -> Unified
      fireEvent.scroll(paneEl);
      act(() => {
        setView("unified");
      });

      const unifiedRowAgain = queryLineElement(paneEl, "RIGHT:9", null);
      expect(unifiedRowAgain).not.toBeNull();
      const afterOffsetTop =
        unifiedRowAgain!.getBoundingClientRect().top - paneEl.getBoundingClientRect().top;
      expect(afterOffsetTop - beforeOffsetTop).toBe(0);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("navigates to remaining unreviewed LEFT side in Split view after RIGHT side is reviewed, including via navReady cached-blob path, and completes the LEFT mark (Major #1)", async () => {
    const baseText = "Old edited paragraph.\n";
    const headText = "New edited paragraph.\n";
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "Old edited paragraph." },
            { type: "add", oldNumber: null, newNumber: 1, text: "New edited paragraph." },
          ],
        },
      ],
    });
    seedMdBlobs(baseText, headText);

    // RIGHT:1 is already reviewed; LEFT:1 is still unreviewed
    const marksRightReviewed = makeMarks(
      {
        [MD_PATH]: {
          oldLines: [],
          newLines: [1],
        },
      },
      { base: "base-sha", head: "head-sha" },
    );

    const postedMarks: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/marks/batch") && init?.method === "POST") {
        if (typeof init.body === "string") postedMarks.push(JSON.parse(init.body));
        return new Response(JSON.stringify(marksRightReviewed), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/marks")) {
        return new Response(JSON.stringify(marksRightReviewed), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    try {
      const session = makeSession({
        snapshotId: SNAPSHOT,
        base: "base-sha",
        head: "head-sha",
        headFiles: [makeFile(MD_PATH, { additions: 1, deletions: 1 })],
      });
      renderMdPane({ file, session, marks: marksRightReviewed });

      // 1. Pressing n in Split view lands on LEFT:1 (not RIGHT:1)
      await act(async () => {
        await navigateUnreviewed(1);
      });
      expect(useUi.getState().flashLine).toBe("LEFT:1");

      // 2. Marking the landed target (LEFT:1) writes the LEFT deletion
      await act(async () => {
        await toggleLineMark(MD_PATH, "LEFT", 1);
      });
      expect(postedMarks).toHaveLength(1);
      expect(postedMarks[0]).toMatchObject({
        changes: [{ path: MD_PATH, side: "LEFT", start: 1, end: 1, on: true }],
      });

      // 3. Also verify navReady's cached-blob fallback path when no published ReviewModel is present
      cleanup();
      expect(reviewModel("main", MD_PATH)).toBeUndefined();
      queryClient.setQueryData(marksKey(fixtureRef, SNAPSHOT, "head"), {
        ...marksRightReviewed,
      });
      const fallbackData = fileData(
        {
          pr: fixtureRef,
          scope: "head",
          context: useUi.getState().context,
          hideWhitespace: false,
          view: "split",
        },
        makeFile(MD_PATH, { additions: 1, deletions: 1 }),
      );
      expect(fallbackData).toEqual({
        state: "ready",
        rows: ["LEFT:1", "RIGHT:1"],
        targets: ["LEFT:1"],
        whitespaceOnly: false,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("applies focus, flash, and data-pin on paired Split rows for both LEFT and RIGHT clicks, Search landings, and interior source-line aliases (Major #2)", async () => {
    const baseLines = [
      "# Doc",
      "",
      "## Section",
      "",
      "Paragraph line five",
      "old paragraph line six",
      "paragraph line seven",
      "paragraph line eight.",
    ];
    const headLines = [
      "# Doc",
      "",
      "## Section",
      "",
      "Paragraph line five",
      "new paragraph line six",
      "paragraph line seven",
      "paragraph line eight.",
    ];
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -5,4 +5,4 @@",
          oldStart: 5,
          newStart: 5,
          lines: [
            { type: "context", oldNumber: 5, newNumber: 5, text: "Paragraph line five" },
            { type: "del", oldNumber: 6, newNumber: null, text: "old paragraph line six" },
            { type: "add", oldNumber: null, newNumber: 6, text: "new paragraph line six" },
            { type: "context", oldNumber: 7, newNumber: 7, text: "paragraph line seven" },
            { type: "context", oldNumber: 8, newNumber: 8, text: "paragraph line eight." },
          ],
        },
      ],
    });
    seedMdBlobs(`${baseLines.join("\n")}\n`, `${headLines.join("\n")}\n`);

    const { container } = renderMdPane({ file });
    const pairedRow = container.querySelector<HTMLElement>(
      'tr.md-row[data-left-range="5-8"][data-right-range="5-8"]',
    );
    expect(pairedRow).not.toBeNull();

    // 1. Click RIGHT code cell -> focuses RIGHT:5 and sets .focus + data-pin="true" on pairedRow
    const rightCell = pairedRow!.querySelector<HTMLElement>('td.code[data-side="RIGHT"]')!;
    fireEvent.click(rightCell);
    expect(useUi.getState().focusLine).toBe("RIGHT:5");
    expect(pairedRow!.classList.contains("focus")).toBe(true);
    expect(pairedRow!.getAttribute("data-pin")).toBe("true");

    // 2. Click LEFT code cell -> focuses LEFT:5 and sets .focus + data-pin="true" on pairedRow
    const leftCell = pairedRow!.querySelector<HTMLElement>('td.code[data-side="LEFT"]')!;
    fireEvent.click(leftCell);
    expect(useUi.getState().focusLine).toBe("LEFT:5");
    expect(pairedRow!.classList.contains("focus")).toBe(true);
    expect(pairedRow!.getAttribute("data-pin")).toBe("true");

    // 3. Interior source-line focus aliases on RIGHT (RIGHT:7) and LEFT (LEFT:7) both set .focus + data-pin
    act(() => {
      useUi.setState({ focusLine: "RIGHT:7" });
    });
    expect(pairedRow!.classList.contains("focus")).toBe(true);
    expect(pairedRow!.getAttribute("data-pin")).toBe("true");

    act(() => {
      useUi.setState({ focusLine: "LEFT:7" });
    });
    expect(pairedRow!.classList.contains("focus")).toBe(true);
    expect(pairedRow!.getAttribute("data-pin")).toBe("true");

    // 4. Search landing on interior RIGHT:7 and LEFT:7 sets .note-flash + data-pin
    act(() => {
      useUi.setState({ focusLine: null });
      jumpToSearchResult(
        {
          path: MD_PATH,
          line: 7,
          side: "RIGHT",
          kind: "context",
          text: "paragraph line seven",
          matchStart: 0,
          matchEnd: 9,
        },
        { scope: "head", revs: { left: "base-sha", right: "head-sha" } },
      );
    });
    await waitFor(() => {
      expect(pairedRow!.classList.contains("note-flash")).toBe(true);
    });
    expect(pairedRow!.getAttribute("data-pin")).toBe("true");

    act(() => {
      useUi.setState({ focusLine: null, flashLine: "LEFT:7" });
    });
    expect(pairedRow!.classList.contains("note-flash")).toBe(true);
    expect(pairedRow!.getAttribute("data-pin")).toBe("true");
  });

  it("resolves Split #slug links via side-specific heading maps when the same slug belongs to different rows across revisions and the destination chunk is unmounted (Major #3)", () => {
    const filler = Array.from(
      { length: 110 },
      (_, idx) => `### Filler ${idx + 1}\n\nBody paragraph ${idx + 1}.`,
    ).join("\n\n");
    // Base has "## Alpha" at line 5, and "## Beta" at the distant end (line 449, in unmounted chunk)
    const baseText = `# Top\n\nJump to [Beta](#beta) or [Gamma](#gamma).\n\n## Alpha\n\n${filler}\n\n## Beta\n`;
    // Head has "## Beta" at line 5 (paired with Base's "## Alpha"!), and "## Gamma" at the distant end
    const headText = `# Top\n\nJump to [Beta](#beta) or [Gamma](#gamma).\n\n## Beta\n\n${filler}\n\n## Gamma\n`;
    const distantLine = baseText.replace(/\n$/, "").split("\n").length;

    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -5,1 +5,1 @@",
          oldStart: 5,
          newStart: 5,
          lines: [
            { type: "del", oldNumber: 5, newNumber: null, text: "## Alpha" },
            { type: "add", oldNumber: null, newNumber: 5, text: "## Beta" },
          ],
        },
      ],
    });
    seedMdBlobs(baseText, headText);

    const origIO = globalThis.IntersectionObserver;
    class NoopIntersectionObserver implements IntersectionObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "";
      readonly scrollMargin = "";
      readonly thresholds: readonly number[] = [];
    }
    globalThis.IntersectionObserver = NoopIntersectionObserver;
    const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

    try {
      const { container } = renderMdPane({ file });

      // Before clicking: RIGHT's #user-content-beta at line 5 IS mounted, but LEFT's #user-content-beta at distantLine is NOT mounted!
      expect(container.querySelector('td[data-side="RIGHT"] #user-content-beta')).not.toBeNull();
      expect(container.querySelector('td[data-side="LEFT"] #user-content-beta')).toBeNull();

      // Clicking #beta in the LEFT column must target LEFT:distantLine (NOT LEFT:5 or RIGHT:5!), mount the distant chunk, and scroll LEFT's #user-content-beta
      const leftBetaLink = container.querySelector('td[data-side="LEFT"] a[href="#beta"]');
      expect(leftBetaLink).not.toBeNull();
      fireEvent.click(leftBetaLink!);

      expect(useUi.getState().focusLine).toBe(`LEFT:${distantLine}`);
      const leftBetaHeading = container.querySelector('td[data-side="LEFT"] #user-content-beta');
      expect(leftBetaHeading).not.toBeNull();
      const rawScrolled: unknown = scrollSpy.mock.instances.at(-1);
      const scrolledEl = rawScrolled instanceof HTMLElement ? rawScrolled : null;
      expect(scrolledEl).toBe(leftBetaHeading);

      // Clicking #gamma in the LEFT column (absent from LEFT document, present only in RIGHT document at distantLine) falls back to RIGHT:distantLine
      scrollSpy.mockClear();
      const leftGammaLink = container.querySelector('td[data-side="LEFT"] a[href="#gamma"]');
      expect(leftGammaLink).not.toBeNull();
      fireEvent.click(leftGammaLink!);

      expect(useUi.getState().focusLine).toBe(`RIGHT:${distantLine}`);
      const rightGammaHeading = container.querySelector(
        'td[data-side="RIGHT"] #user-content-gamma',
      );
      expect(rightGammaHeading).not.toBeNull();
      const rawGammaScrolled: unknown = scrollSpy.mock.instances.at(-1);
      expect(rawGammaScrolled).toBe(rightGammaHeading);
    } finally {
      globalThis.IntersectionObserver = origIO;
    }
  });

  it("renders consistent per-side colgroups on unpaired table rows when a column is added/removed alongside a row deletion/insertion (Major #4)", () => {
    const baseText = [
      "| Service | Region |",
      "| --- | --- |",
      "| api | us-east-1-production |",
      "| legacy | eu-west-1-production |",
      "",
    ].join("\n");
    const headText = [
      "| Service | Region | Primary Rollout Policy & Health Check Strategy |",
      "| --- | --- | --- |",
      "| api | us-east-1-production | staged canary 5% for 15 minutes then 10% waves |",
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,4 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "| Service | Region |" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 1,
              text: "| Service | Region | Primary Rollout Policy & Health Check Strategy |",
            },
            { type: "del", oldNumber: 2, newNumber: null, text: "| --- | --- |" },
            { type: "add", oldNumber: null, newNumber: 2, text: "| --- | --- | --- |" },
            { type: "del", oldNumber: 3, newNumber: null, text: "| api | us-east-1-production |" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 3,
              text: "| api | us-east-1-production | staged canary 5% for 15 minutes then 10% waves |",
            },
            {
              type: "del",
              oldNumber: 4,
              newNumber: null,
              text: "| legacy | eu-west-1-production |",
            },
          ],
        },
      ],
    });
    seedMdBlobs(baseText, headText);

    const { container } = renderMdPane({ file });

    const leftTables = [
      ...container.querySelectorAll<HTMLTableElement>('td[data-side="LEFT"] table.md-table'),
    ];
    const rightTables = [
      ...container.querySelectorAll<HTMLTableElement>('td[data-side="RIGHT"] table.md-table'),
    ];
    expect(leftTables).toHaveLength(3);
    expect(rightTables).toHaveLength(2);

    // Every LEFT table (including the unpaired removed "legacy" row) has 2 <col> elements and no forced minWidth
    for (const lt of leftTables) {
      expect(lt.querySelectorAll("colgroup col")).toHaveLength(2);
      expect(lt.style.minWidth).toBe("");
    }
    // Every RIGHT table has 3 <col> elements and identical positive minWidth
    for (const rt of rightTables) {
      expect(rt.querySelectorAll("colgroup col")).toHaveLength(3);
      expect(Number.parseInt(rt.style.minWidth, 10)).toBeGreaterThan(400);
    }
  });

  it("preserves horizontal scroll offset imperatively per side/table when a subsequent RowChunk mounts (Major #5)", async () => {
    const tableRows = Array.from(
      { length: 75 },
      (_, idx) => `| service-${idx + 1} | https://service-${idx + 1}.example.com | auto |`,
    );
    const docText = [
      "| Service | Endpoint | Rollout |",
      "| --- | --- | --- |",
      ...tableRows,
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -1,1 +1,1 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            {
              type: "context",
              oldNumber: 1,
              newNumber: 1,
              text: "| Service | Endpoint | Rollout |",
            },
          ],
        },
      ],
    });
    seedMdBlobs(docText, docText);

    const origIO = globalThis.IntersectionObserver;
    class ControllableIntersectionObserver implements IntersectionObserver {
      cb: IntersectionObserverCallback;
      elements = new Set<Element>();
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
        observers.push(this);
      }
      observe(el: Element): void {
        this.elements.add(el);
      }
      unobserve(el: Element): void {
        this.elements.delete(el);
      }
      disconnect(): void {
        this.elements.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "";
      readonly scrollMargin = "";
      readonly thresholds: readonly number[] = [];
    }
    const observers: ControllableIntersectionObserver[] = [];
    globalThis.IntersectionObserver = ControllableIntersectionObserver;

    try {
      const { container } = renderMdPane({ file });

      // Initially only the first 50-row RowChunk is mounted; the second RowChunk (rows 51..76) is a placeholder
      expect(container.querySelectorAll("tbody.row-chunk-placeholder")).toHaveLength(1);
      const initialRightWrappers = [
        ...container.querySelectorAll<HTMLElement>('.md-table-scroll[data-table-group^="RIGHT:"]'),
      ];
      expect(initialRightWrappers).toHaveLength(50);

      // Scroll the RIGHT table in chunk 0 to scrollLeft = 165
      initialRightWrappers[0]!.scrollLeft = 165;
      fireEvent.scroll(initialRightWrappers[0]!);
      expect(initialRightWrappers[49]!.scrollLeft).toBe(165);

      // Now mount the second RowChunk via IntersectionObserver intersecting
      act(() => {
        for (const obs of observers) {
          const entries: IntersectionObserverEntry[] = [...obs.elements].map((target) => ({
            isIntersecting: true,
            target,
            boundingClientRect: new DOMRect(),
            intersectionRatio: 1,
            intersectionRect: new DOMRect(),
            rootBounds: null,
            time: 0,
          }));
          if (entries.length > 0) {
            obs.cb(entries, obs);
          }
        }
      });

      await waitFor(() => {
        expect(container.querySelectorAll("tbody.row-chunk-placeholder")).toHaveLength(0);
      });

      const allRightWrappers = [
        ...container.querySelectorAll<HTMLElement>('.md-table-scroll[data-table-group^="RIGHT:"]'),
      ];
      const allLeftWrappers = [
        ...container.querySelectorAll<HTMLElement>('.md-table-scroll[data-table-group^="LEFT:"]'),
      ];
      expect(allRightWrappers).toHaveLength(76);
      expect(allLeftWrappers).toHaveLength(76);

      // Newly mounted rows 50..75 in the second chunk automatically initialized to scrollLeft = 165 on RIGHT, and 0 on LEFT!
      for (const w of allRightWrappers.slice(50)) {
        expect(w.scrollLeft).toBe(165);
      }
      for (const w of allLeftWrappers) {
        expect(w.scrollLeft).toBe(0);
      }
    } finally {
      globalThis.IntersectionObserver = origIO;
    }
  });

  it("stamps cumulative per-side chunk maxima in Split view so interior line lookups succeed before and after LEFT-only and RIGHT-only chunk gaps (Round 2 Major #1)", () => {
    const leadPara = [
      "Lead paragraph line one",
      "lead paragraph line two",
      "lead paragraph line three.",
    ].join("\n");
    const sharedHeadings = Array.from({ length: 49 }, (_, idx) => `## Shared ${idx + 1}`).join(
      "\n\n",
    );
    const sideOnlyItems = Array.from(
      { length: 60 },
      (_, idx) => `- side-only item ${idx + 1}`,
    ).join("\n");
    const tailPara = [
      "Tail paragraph line one",
      "tail paragraph line two",
      "tail paragraph line three.",
    ].join("\n");

    const withItemsDoc = `${leadPara}\n\n${sharedHeadings}\n\n${sideOnlyItems}\n\n${tailPara}\n`;
    const withoutItemsDoc = `${leadPara}\n\n${sharedHeadings}\n\n${tailPara}\n`;

    // 1. LEFT-only middle chunk between populated RIGHT chunks
    const leftGapFile = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -103,60 +103,0 @@",
          oldStart: 103,
          newStart: 103,
          lines: Array.from({ length: 60 }, (_, idx) => ({
            type: "del" as const,
            oldNumber: 103 + idx,
            newNumber: null,
            text: `- side-only item ${idx + 1}`,
          })),
        },
      ],
    });
    seedMdBlobs(withItemsDoc, withoutItemsDoc);

    const { container } = renderMdPane({ file: leftGapFile });
    const paneEl = container.querySelector<HTMLElement>(".diff")!;
    const tbodies = [
      ...container.querySelectorAll<HTMLTableSectionElement>("table.md-diff-table.split > tbody"),
    ];
    expect(tbodies.length).toBeGreaterThanOrEqual(3);

    // Interior RIGHT line before the LEFT-only chunk (RIGHT:2 inside 1..3) and after the LEFT-only chunk (RIGHT:104 inside 103..105)
    const rightBeforeGap = queryLineElement(paneEl, "RIGHT:2", null);
    expect(rightBeforeGap).not.toBeNull();
    expect(rightBeforeGap?.getAttribute("data-right-key")).toBe("RIGHT:1");

    const rightAfterGap = queryLineElement(paneEl, "RIGHT:104", null);
    expect(rightAfterGap).not.toBeNull();
    expect(rightAfterGap?.getAttribute("data-right-key")).toBe("RIGHT:103");

    // Chunk 1 contains only removed LEFT rows, so its data-right-max must carry forward Chunk 0's max (not reset to 0)
    const chunk0RightMax = Number(tbodies[0]?.getAttribute("data-right-max"));
    const chunk1RightMax = Number(tbodies[1]?.getAttribute("data-right-max"));
    expect(chunk0RightMax).toBeGreaterThan(0);
    expect(chunk1RightMax).toBe(chunk0RightMax);

    cleanup();
    queryClient.clear();
    resetUi({
      scope: "head",
      path: MD_PATH,
      view: "split",
      booted: true,
      panels: { active: "main", panels: [{ id: "main", path: MD_PATH, dir: null }] },
    });

    // 2. RIGHT-only middle chunk between populated LEFT chunks
    const rightGapFile = makeMdDiffFile({
      hunks: [
        {
          header: "@@ -103,0 +103,60 @@",
          oldStart: 103,
          newStart: 103,
          lines: Array.from({ length: 60 }, (_, idx) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: 103 + idx,
            text: `- side-only item ${idx + 1}`,
          })),
        },
      ],
    });
    seedMdBlobs(withoutItemsDoc, withItemsDoc);

    const { container: rightGapContainer } = renderMdPane({ file: rightGapFile });
    const rightGapPaneEl = rightGapContainer.querySelector<HTMLElement>(".diff")!;
    const rightGapTbodies = [
      ...rightGapContainer.querySelectorAll<HTMLTableSectionElement>(
        "table.md-diff-table.split > tbody",
      ),
    ];
    expect(rightGapTbodies.length).toBeGreaterThanOrEqual(3);

    // Interior LEFT line before the RIGHT-only chunk (LEFT:2 inside 1..3) and after the RIGHT-only chunk (LEFT:104 inside 103..105)
    const leftBeforeGap = queryLineElement(rightGapPaneEl, "LEFT:2", null);
    expect(leftBeforeGap).not.toBeNull();
    expect(leftBeforeGap?.getAttribute("data-left-key")).toBe("LEFT:1");

    const leftAfterGap = queryLineElement(rightGapPaneEl, "LEFT:104", null);
    expect(leftAfterGap).not.toBeNull();
    expect(leftAfterGap?.getAttribute("data-left-key")).toBe("LEFT:103");

    // Chunk 1 contains only added RIGHT rows, so its data-left-max must carry forward Chunk 0's max (not reset to 0)
    const chunk0LeftMax = Number(rightGapTbodies[0]?.getAttribute("data-left-max"));
    const chunk1LeftMax = Number(rightGapTbodies[1]?.getAttribute("data-left-max"));
    expect(chunk0LeftMax).toBeGreaterThan(0);
    expect(chunk1LeftMax).toBe(chunk0LeftMax);
  });

  it("renders real git hunk headers spanning both Split columns with counts identical to Raw split (26 left on docs/deploying.md) and places every changed line per side under one header", () => {
    const mockBase = [
      "# Deploying",
      "",
      "This guide covers how a release goes from a merged PR to production.",
      "",
      "## Before you start",
      "",
      "- You need write access to the `deploy` repo.",
      "- Make sure CI is green on `main`.",
      "- Tell #releases you are starting.",
      "",
      "## Environments",
      "",
      "| Environment | URL | Who can deploy |",
      "| --- | --- | --- |",
      "| staging | staging.example.com | anyone |",
      "| production | example.com | release managers |",
      "",
      "## Running a deploy",
      "",
      "Run the deploy script from the repo root:",
      "",
      "```bash",
      "./scripts/deploy.sh production",
      "```",
      "",
      "The script builds the image, pushes it and restarts every node at once.",
      "",
      "## Rolling back",
      "",
      "If something breaks, run the deploy script again with the previous tag.",
      "",
      "## Contacts",
      "",
      "Ask in #releases if anything is unclear.",
      "",
    ].join("\n");
    const mockHead = [
      "# Deploying",
      "",
      "This guide covers how a release goes from a merged PR to production.",
      "",
      "## Before you start",
      "",
      "- You need write access to the `deploy` repo.",
      "- Make sure CI is green on `main`.",
      "  - Flaky jobs count as red; rerun them first.",
      "- Post the release notes in #releases before you start.",
      "",
      "## Environments",
      "",
      "| Environment | URL | Who can deploy | Rollout |",
      "| --- | --- | --- | --- |",
      "| staging | staging.example.com | anyone | all at once |",
      "| canary | canary.example.com | release managers | 5% of traffic |",
      "| production | example.com | release managers | staged |",
      "",
      "## Running a deploy",
      "",
      "Run the deploy script from the repo root:",
      "",
      "```bash",
      "./scripts/deploy.sh production --staged",
      "# watch the canary dashboard before continuing",
      "./scripts/deploy.sh production --promote",
      "```",
      "",
      "The script builds the image, pushes it and restarts nodes in waves of 10%.",
      "",
      "### Rollout waves",
      "",
      "1. Canary takes 5% of traffic for 15 minutes.",
      "2. Production rolls out in waves of 10%.",
      "3. Each wave waits for health checks before the next.",
      "",
      "## Rolling back",
      "",
      "If something breaks, run `./scripts/deploy.sh rollback`. It stops the current wave and restores the previous tag.",
      "",
      "## Contacts",
      "",
      "Ask in #releases if anything is unclear.",
      "",
    ].join("\n");

    const deployingFile = makeMdDiffFile({
      additions: 18,
      deletions: 8,
      hunks: [
        {
          header: "@@ -7,28 +7,38 @@",
          oldStart: 7,
          newStart: 7,
          lines: [
            { type: "context", oldNumber: 7, newNumber: 7, text: "- You need write access" },
            { type: "context", oldNumber: 8, newNumber: 8, text: "- Make sure CI is green" },
            { type: "del", oldNumber: 9, newNumber: null, text: "- Tell #releases" },
            { type: "add", oldNumber: null, newNumber: 9, text: "  - Flaky jobs count" },
            { type: "add", oldNumber: null, newNumber: 10, text: "- Post the release notes" },
            { type: "del", oldNumber: 13, newNumber: null, text: "| Environment | URL | Who |" },
            { type: "del", oldNumber: 14, newNumber: null, text: "| --- | --- | --- |" },
            { type: "del", oldNumber: 15, newNumber: null, text: "| staging |" },
            { type: "del", oldNumber: 16, newNumber: null, text: "| production |" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 14,
              text: "| Environment | URL | Who | Rollout |",
            },
            { type: "add", oldNumber: null, newNumber: 15, text: "| --- | --- | --- | --- |" },
            { type: "add", oldNumber: null, newNumber: 16, text: "| staging |" },
            { type: "add", oldNumber: null, newNumber: 17, text: "| canary |" },
            { type: "add", oldNumber: null, newNumber: 18, text: "| production |" },
            { type: "del", oldNumber: 23, newNumber: null, text: "./scripts/deploy.sh production" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 25,
              text: "./scripts/deploy.sh production --staged",
            },
            { type: "add", oldNumber: null, newNumber: 26, text: "# watch the canary" },
            {
              type: "add",
              oldNumber: null,
              newNumber: 27,
              text: "./scripts/deploy.sh production --promote",
            },
            { type: "del", oldNumber: 26, newNumber: null, text: "The script builds..." },
            { type: "add", oldNumber: null, newNumber: 30, text: "The script builds..." },
            { type: "add", oldNumber: null, newNumber: 31, text: "" },
            { type: "add", oldNumber: null, newNumber: 32, text: "### Rollout waves" },
            { type: "add", oldNumber: null, newNumber: 33, text: "" },
            { type: "add", oldNumber: null, newNumber: 34, text: "1. Canary" },
            { type: "add", oldNumber: null, newNumber: 35, text: "2. Production" },
            { type: "add", oldNumber: null, newNumber: 36, text: "3. Each wave" },
            { type: "del", oldNumber: 30, newNumber: null, text: "If something breaks..." },
            { type: "add", oldNumber: null, newNumber: 40, text: "If something breaks..." },
          ],
        },
      ],
    });
    seedMdBlobs(mockBase, mockHead);

    const { container } = renderMdPane({ file: deployingFile });
    const splitHeaders = [...container.querySelectorAll<HTMLElement>("tr.hunk-head")];
    expect(splitHeaders).toHaveLength(1);
    expect(splitHeaders[0]?.querySelector("td")?.getAttribute("colspan")).toBe("4");
    const splitLabels = splitHeaders.map((h) =>
      h.querySelector(".hunk-progress")?.textContent?.trim(),
    );
    expect(splitLabels).toEqual(["26 left"]);

    // Every changed line on LEFT (del) and RIGHT (add) sits under the hunk header in Split DOM order
    const allBodyRows = [
      ...container.querySelectorAll<HTMLElement>("table.md-diff-table.split > tbody > tr"),
    ];
    const headerRowIndex = allBodyRows.indexOf(splitHeaders[0]!);
    expect(headerRowIndex).toBe(3); // after # Deploying, This guide..., ## Before you start

    const changedLeftLines = [9, 13, 14, 15, 16, 23, 26, 30];
    for (const ln of changedLeftLines) {
      const row = queryLineElement(container, `LEFT:${ln}`, null);
      expect(row).not.toBeNull();
      expect(allBodyRows.indexOf(row!)).toBeGreaterThan(headerRowIndex);
    }
    const changedRightLines = [
      9, 10, 14, 15, 16, 17, 18, 25, 26, 27, 30, 31, 32, 33, 34, 35, 36, 40,
    ];
    for (const rn of changedRightLines) {
      const row = queryLineElement(container, `RIGHT:${rn}`, null);
      expect(row).not.toBeNull();
      expect(allBodyRows.indexOf(row!)).toBeGreaterThan(headerRowIndex);
    }

    // Switch to Raw Split and verify identical header count and "N left" labels
    const rawRadio = screen.getByRole("radio", { name: "Raw" });
    fireEvent.click(rawRadio);
    const rawSplitHeaders = [...container.querySelectorAll<HTMLElement>("tr.hunk-head")];
    const rawSplitLabels = rawSplitHeaders.map((h) =>
      h.querySelector(".hunk-progress")?.textContent?.trim(),
    );
    expect(rawSplitLabels).toEqual(splitLabels);
  });

  it("publishes merged splitHunks when two real hunks align on one Split row so g and the header checkbox mark the same 6 lines (Round 9 Finding #2)", async () => {
    const base = [
      "```ts",
      "oldCall();",
      "```",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "Shared footer.",
      "",
    ].join("\n");
    const head = [
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "```ts",
      "newCall();",
      "```",
      "Shared footer.",
      "",
    ].join("\n");
    const collisionFile = makeMdDiffFile({
      additions: 3,
      deletions: 3,
      hunks: [
        {
          header: "@@ -1,6 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "```ts" },
            { type: "del", oldNumber: 2, newNumber: null, text: "oldCall();" },
            { type: "del", oldNumber: 3, newNumber: null, text: "```" },
            { type: "context", oldNumber: 4, newNumber: 1, text: "" },
            { type: "context", oldNumber: 5, newNumber: 2, text: "" },
            { type: "context", oldNumber: 6, newNumber: 3, text: "" },
          ],
        },
        {
          header: "@@ -8,4 +5,7 @@",
          oldStart: 8,
          newStart: 5,
          lines: [
            { type: "context", oldNumber: 8, newNumber: 5, text: "" },
            { type: "context", oldNumber: 9, newNumber: 6, text: "" },
            { type: "context", oldNumber: 10, newNumber: 7, text: "" },
            { type: "add", oldNumber: null, newNumber: 8, text: "```ts" },
            { type: "add", oldNumber: null, newNumber: 9, text: "newCall();" },
            { type: "add", oldNumber: null, newNumber: 10, text: "```" },
            { type: "context", oldNumber: 11, newNumber: 11, text: "Shared footer." },
          ],
        },
      ],
    });
    seedMdBlobs(base, head);

    const postedMarks: {
      changes: { path: string; side: string; start: number; end: number; on: boolean }[];
    }[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/marks/batch") && init?.method === "POST") {
        if (typeof init.body === "string") postedMarks.push(JSON.parse(init.body));
        return new Response(JSON.stringify(emptyMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/marks")) {
        return new Response(JSON.stringify(emptyMarks), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200 });
    });

    try {
      const { container } = renderMdPane({ file: collisionFile });
      const splitHeaders = [...container.querySelectorAll<HTMLElement>("tr.hunk-head")];
      expect(splitHeaders).toHaveLength(1);
      expect(splitHeaders[0]?.querySelector(".hunk-progress")?.textContent?.trim()).toBe("6 left");

      // 1. Focus LEFT:1 and press `g` (`toggleCurrentHunkReviewed`): must mark all 6 lines (both LEFT 1-3 and RIGHT 8-10)
      useUi.setState({ focusLine: "LEFT:1" });
      await act(async () => {
        await toggleCurrentHunkReviewed();
      });
      expect(postedMarks).toHaveLength(1);
      expect(postedMarks[0]?.changes).toEqual([
        { path: MD_PATH, side: "RIGHT", start: 8, end: 10, on: true },
        { path: MD_PATH, side: "LEFT", start: 1, end: 3, on: true },
      ]);

      // 2. Focus RIGHT:8 and press `g` (`toggleCurrentHunkReviewed`): must also mark all 6 lines
      useUi.setState({ focusLine: "RIGHT:8" });
      await act(async () => {
        await toggleCurrentHunkReviewed();
      });
      expect(postedMarks).toHaveLength(2);
      expect(postedMarks[1]?.changes).toEqual([
        { path: MD_PATH, side: "RIGHT", start: 8, end: 10, on: true },
        { path: MD_PATH, side: "LEFT", start: 1, end: 3, on: true },
      ]);

      // 3. Click the visible header checkbox: must mark the exact same 6 lines
      const checkbox = splitHeaders[0]?.querySelector<HTMLInputElement>("input[type='checkbox']");
      expect(checkbox).not.toBeNull();
      await act(async () => {
        fireEvent.click(checkbox!);
      });
      expect(postedMarks).toHaveLength(3);
      expect(postedMarks[2]?.changes).toEqual(postedMarks[0]?.changes);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders a list-nested ts fence line by line across Split columns with syntax highlighting and list indentation", () => {
    const baseMd = [
      "- Update interface:",
      "  ```ts",
      '  export type Mode = "comment";',
      "  ```",
      "",
    ].join("\n");
    const headMd = [
      "- Update interface:",
      "  ```ts",
      '  export type Mode = "comment" | "file";',
      "  ```",
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -2,3 +2,3 @@",
          oldStart: 2,
          newStart: 2,
          lines: [
            { type: "context", oldNumber: 2, newNumber: 2, text: "  ```ts" },
            {
              type: "del",
              oldNumber: 3,
              newNumber: null,
              text: '  export type Mode = "comment";',
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 3,
              text: '  export type Mode = "comment" | "file";',
            },
            { type: "context", oldNumber: 4, newNumber: 4, text: "  ```" },
          ],
        },
      ],
    });
    seedMdBlobs(baseMd, headMd);

    const snippetTarget = { kind: "pr" as const, pr: fixtureRef };
    const baseSnippet: CachedHighlightSnippet = {
      status: "ok",
      lines: [
        '<span class="hl-keyword">export</span> <span class="hl-keyword">type</span> Mode = <span class="hl-string">"comment"</span>;',
      ],
    };
    const headSnippet: CachedHighlightSnippet = {
      status: "ok",
      lines: [
        '<span class="hl-keyword">export</span> <span class="hl-keyword">type</span> Mode = <span class="hl-string">"comment"</span> | <span class="hl-string">"file"</span>;',
      ],
    };
    queryClient.setQueryData(
      highlightSnippetQuery(snippetTarget, "typescript", 'export type Mode = "comment";\n', true)
        .queryKey,
      baseSnippet,
    );
    queryClient.setQueryData(
      highlightSnippetQuery(
        snippetTarget,
        "typescript",
        'export type Mode = "comment" | "file";\n',
        true,
      ).queryKey,
      headSnippet,
    );

    const { container } = renderMdPane({ file });
    const fenceRow = container.querySelector<HTMLElement>(
      "table.md-diff-table.split tr.md-row.md-kind-list.md-kind-fence[data-fence-first='true']",
    );
    expect(fenceRow).not.toBeNull();
    const leftCell = fenceRow?.querySelector<HTMLElement>("td.md-prose-cell.left");
    const rightCell = fenceRow?.querySelector<HTMLElement>("td.md-prose-cell.right");
    expect(leftCell?.querySelector(".hl-keyword")?.textContent).toBe("export");
    expect(rightCell?.querySelector(".hl-keyword")?.textContent).toBe("export");
    const addedText = [...(rightCell?.querySelectorAll(".md-intraline-add") ?? [])]
      .map((el) => el.textContent)
      .join("");
    expect(addedText).toContain('"file"');
    expect(leftCell?.querySelector<HTMLElement>(".md-line-content")?.style.paddingLeft).toBe(
      "20px",
    );
    expect(rightCell?.querySelector<HTMLElement>(".md-line-content")?.style.paddingLeft).toBe(
      "20px",
    );
  });

  it("projects indexed table-row find spans onto Split table cells per side without re-running the query per cell", async () => {
    const baseTableMd = [
      "| Environment | URL | Rollout |",
      "| --- | --- | --- |",
      "| staging | https://staging.purr.dev | auto |",
      "",
    ].join("\n");
    const headTableMd = [
      "| Environment | URL | Rollout |",
      "| --- | --- | --- |",
      "| staging | https://staging.purr.dev | manual |",
      "",
    ].join("\n");
    const file = makeMdDiffFile({
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,3 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            {
              type: "context",
              oldNumber: 1,
              newNumber: 1,
              text: "| Environment | URL | Rollout |",
            },
            { type: "context", oldNumber: 2, newNumber: 2, text: "| --- | --- | --- |" },
            {
              type: "del",
              oldNumber: 3,
              newNumber: null,
              text: "| staging | https://staging.purr.dev | auto |",
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 3,
              text: "| staging | https://staging.purr.dev | manual |",
            },
          ],
        },
      ],
    });
    seedMdBlobs(baseTableMd, headTableMd);
    const { container } = renderMdPane({ file });
    const ctrl = findController("main");

    // 1. /^Environment|^URL/: row text on each side is "Environment\nURL\nRollout", so ^ matches only "Environment" on LEFT and RIGHT (2 matches total)
    act(() => {
      ctrl.open("/^Environment|^URL/");
    });
    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current).not.toBeNull();
    });
    const snap1 = ctrl.getSnapshot();
    expect(snap1.index.matches).toHaveLength(2);
    const headerRow = container.querySelector<HTMLElement>(
      'table.md-diff-table.split tr.md-row[data-right-key="RIGHT:1"]',
    )!;
    const leftThs = [...headerRow.querySelectorAll<HTMLElement>("td.left th")];
    const rightThs = [...headerRow.querySelectorAll<HTMLElement>("td.right th")];
    expect(leftThs[0]?.querySelector("mark.find-match")?.textContent).toBe("Environment");
    expect(leftThs[1]?.querySelector("mark.find-match")).toBeNull();
    expect(rightThs[0]?.querySelector("mark.find-match")?.textContent).toBe("Environment");
    expect(rightThs[1]?.querySelector("mark.find-match")).toBeNull();
    expect(container.querySelectorAll("mark.find-match")).toHaveLength(snap1.index.matches.length);

    // 2. /URL$|Rollout$/: $ matches only at the end of the row ("Rollout" in cell 2), never "URL" in cell 1
    act(() => {
      ctrl.open("/URL$|Rollout$/");
    });
    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current?.start).toBe(16);
    });
    const snap2 = ctrl.getSnapshot();
    expect(snap2.index.matches).toHaveLength(2);
    expect(leftThs[1]?.querySelector("mark.find-match")).toBeNull();
    expect(leftThs[2]?.querySelector("mark.find-match")?.textContent).toBe("Rollout");
    expect(rightThs[1]?.querySelector("mark.find-match")).toBeNull();
    expect(rightThs[2]?.querySelector("mark.find-match")?.textContent).toBe("Rollout");
    expect(container.querySelectorAll("mark.find-match")).toHaveLength(snap2.index.matches.length);

    // 3. /URL(?=\s+Rollout)/: lookahead across cell boundary matches "URL" in cell 1 on both columns
    act(() => {
      ctrl.open(String.raw`/URL(?=\s+Rollout)/`);
    });
    await waitFor(() => {
      expect(useUi.getState().find["main"]?.current?.start).toBe(12);
    });
    const snap3 = ctrl.getSnapshot();
    expect(snap3.index.matches).toHaveLength(2);
    expect(leftThs[0]?.querySelector("mark.find-match")).toBeNull();
    expect(leftThs[1]?.querySelector("mark.find-match")?.textContent).toBe("URL");
    expect(leftThs[2]?.querySelector("mark.find-match")).toBeNull();
    expect(rightThs[0]?.querySelector("mark.find-match")).toBeNull();
    expect(rightThs[1]?.querySelector("mark.find-match")?.textContent).toBe("URL");
    expect(rightThs[2]?.querySelector("mark.find-match")).toBeNull();
    expect(container.querySelectorAll("mark.find-match")).toHaveLength(snap3.index.matches.length);
  });

  it("styles Split fence cells as per-column cards with first/last edges, no inner pre borders or scrollbars, and leaves opposite gap cells unstyled", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const conversationCss = readFileSync(resolve(here, "../styles/prose.css"), "utf8");
    const commentBodyPreCss = conversationCss.slice(
      conversationCss.indexOf(".comment-body pre {"),
      conversationCss.indexOf(".comment-body :not(pre)"),
    );
    const diffCss = readFileSync(resolve(here, "../styles/diff-canvas.css"), "utf8");
    const baseRowTints = diffCss.slice(
      diffCss.indexOf("tr.add td.code"),
      diffCss.indexOf("tr.add:where"),
    );
    const focusCss = diffCss.slice(
      diffCss.indexOf("tr.focus td.code"),
      diffCss.indexOf("mark.intraline"),
    );
    const mdDiffCss = diffCss.slice(
      diffCss.indexOf(
        "/* ------------------------------------------------ rendered markdown diff */",
      ),
    );
    const styleEl = document.createElement("style");
    styleEl.textContent = `${commentBodyPreCss}\n${baseRowTints}\n${focusCss}\n${mdDiffCss}`
      .replaceAll("var(--bg-sunken)", "rgb(246, 248, 250)")
      .replaceAll("var(--add-bg)", "rgb(230, 255, 236)")
      .replaceAll("var(--del-bg)", "rgb(255, 235, 233)")
      .replaceAll("var(--border-muted)", "#d0d7de")
      .replaceAll("var(--accent)", "#0969da")
      .replaceAll("var(--r-md)", "6px")
      .replaceAll("var(--space-2)", "8px")
      .replaceAll("var(--space-5)", "16px");
    document.head.appendChild(styleEl);

    try {
      // Unequal-height fence: LEFT has 1 line (first & last on row 0, empty gap on row 1..2);
      // RIGHT has 3 lines (first on row 0, middle on row 1, last on row 2)
      const baseFence = ["```ts", "const a = 1;", "```", ""].join("\n");
      const headFence = ["```ts", "const a = 1;", "const b = 2;", "const c = 3;", "```", ""].join(
        "\n",
      );
      const file = makeMdDiffFile({
        additions: 2,
        deletions: 0,
        hunks: [
          {
            header: "@@ -1,3 +1,5 @@",
            oldStart: 1,
            newStart: 1,
            lines: [
              { type: "context", oldNumber: 1, newNumber: 1, text: "```ts" },
              { type: "context", oldNumber: 2, newNumber: 2, text: "const a = 1;" },
              { type: "add", oldNumber: null, newNumber: 3, text: "const b = 2;" },
              { type: "add", oldNumber: null, newNumber: 4, text: "const c = 3;" },
              { type: "context", oldNumber: 3, newNumber: 5, text: "```" },
            ],
          },
        ],
      });
      seedMdBlobs(baseFence, headFence);
      useUi.setState({ focusLine: "RIGHT:3" });

      const { container } = renderMdPane({ file });
      const fenceRows = [
        ...container.querySelectorAll<HTMLElement>(
          "table.md-diff-table.split tr.md-row.md-kind-fence",
        ),
      ];
      expect(fenceRows).toHaveLength(3);

      const [row0, row1, row2] = fenceRows;
      const row0Left = row0!.querySelector<HTMLElement>("td.md-prose-cell.left")!;
      const row0Right = row0!.querySelector<HTMLElement>("td.md-prose-cell.right")!;
      const row1LeftGap = row1!.querySelector<HTMLElement>("td.md-prose-cell.left")!;
      const row1Right = row1!.querySelector<HTMLElement>("td.md-prose-cell.right")!;
      const row2LeftGap = row2!.querySelector<HTMLElement>("td.md-prose-cell.left")!;
      const row2Right = row2!.querySelector<HTMLElement>("td.md-prose-cell.right")!;

      // Row 0 LEFT is a 1-line fence: both top and bottom borders/radii on td.md-prose-cell.left
      const r0LStyle = window.getComputedStyle(row0Left);
      expect(r0LStyle.borderTopStyle).toBe("solid");
      expect(r0LStyle.borderBottomStyle).toBe("solid");
      expect(r0LStyle.borderLeftStyle).toBe("solid");
      expect(r0LStyle.borderRightStyle).toBe("solid");
      expect(r0LStyle.borderTopLeftRadius).toBe("6px");
      expect(r0LStyle.borderBottomLeftRadius).toBe("6px");
      expect(r0LStyle.backgroundColor).toBe("rgb(246, 248, 250)");

      // Row 0 RIGHT is line 1 of 3: top border/radius only, no bottom separator border
      const r0RStyle = window.getComputedStyle(row0Right);
      expect(r0RStyle.borderTopStyle).toBe("solid");
      expect(r0RStyle.borderBottomStyle).toBe("none");
      expect(r0RStyle.borderLeftStyle).toBe("solid");
      expect(r0RStyle.borderRightStyle).toBe("solid");
      expect(r0RStyle.borderTopLeftRadius).toBe("6px");

      // Row 1 RIGHT is line 2 of 3 (added): left/right borders only, no top/bottom separator borders
      const r1RStyle = window.getComputedStyle(row1Right);
      expect(r1RStyle.borderTopStyle).toBe("none");
      expect(r1RStyle.borderBottomStyle).toBe("none");
      expect(r1RStyle.borderLeftStyle).toBe("solid");
      expect(r1RStyle.borderRightStyle).toBe("solid");
      expect(r1RStyle.backgroundColor).toBe("rgb(230, 255, 236)");

      // Row 2 RIGHT is line 3 of 3 (added): bottom border/radius only, no top separator border
      const r2RStyle = window.getComputedStyle(row2Right);
      expect(r2RStyle.borderTopStyle).toBe("none");
      expect(r2RStyle.borderBottomStyle).toBe("solid");
      expect(r2RStyle.borderLeftStyle).toBe("solid");
      expect(r2RStyle.borderRightStyle).toBe("solid");
      expect(r2RStyle.borderBottomLeftRadius).toBe("6px");

      // Gap cells on LEFT in rows 1 and 2 must have NO card background and NO card borders
      for (const gapCell of [row1LeftGap, row2LeftGap]) {
        expect(gapCell.classList.contains("empty")).toBe(true);
        const gapStyle = window.getComputedStyle(gapCell);
        expect(gapStyle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
        expect(gapStyle.borderTopStyle).toBe("none");
        expect(gapStyle.borderBottomStyle).toBe("none");
        expect(gapStyle.borderLeftStyle).toBe("none");
        expect(gapStyle.borderRightStyle).toBe("none");
      }

      // Inner <pre> elements have overflow visible and no borders
      for (const pre of container.querySelectorAll<HTMLElement>("tr.md-kind-fence pre")) {
        const preStyle = window.getComputedStyle(pre);
        expect(preStyle.overflowX).toBe("visible");
        expect(preStyle.overflowY).toBe("visible");
        expect(preStyle.borderTopStyle).toBe("none");
        expect(preStyle.borderBottomStyle).toBe("none");
        expect(preStyle.borderLeftStyle).toBe("none");
        expect(preStyle.borderRightStyle).toBe("none");
      }
    } finally {
      styleEl.remove();
    }
  });
});
