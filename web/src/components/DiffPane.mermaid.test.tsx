import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { prApiPath } from "@purr/api-types";
import type { BlobPayload, DiffFile, DiffResponse, SessionPayload } from "@purr/api-types";
import { isMermaidFilename } from "../lib/diff.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { GLOBAL_READ_SCOPE, prReadScope, type ReadScope } from "../lib/prRef.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import { clearMermaidCache } from "../lib/mermaid.ts";
import { PLACEHOLDER_ATTRIBUTE } from "../lib/placeKeeper.ts";
import { diffKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { openBlobPanel, setMermaidMode, toggleMermaidMode, useUi } from "../store.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeFile,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { BlobPane } from "./BlobPane.tsx";
import { DiffPane } from "./DiffPane.tsx";
import { MermaidDiffView } from "./MermaidDiffView.tsx";
import { renderInFrame } from "../lib/mermaidFrame.ts";

// Mermaid renders in its frame, mocked for every test in `test/setup.ts`.
const renderMock = vi.mocked(renderInFrame);

const makeBlobPayload = (path: string, rev: string, lines: string[]): BlobPayload => {
  const content = `${lines.join("\n")}\n`;
  return {
    owner: "octo",
    repo: "purr",
    rev,
    oid: rev,
    path,
    content,
    lines,
    totalLines: lines.length,
    binary: false,
    size: content.length,
  };
};

const stubBlobFetch = (blobs: Record<string, BlobPayload>): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      for (const [needle, payload] of Object.entries(blobs)) {
        if (url.includes(needle)) {
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return new Response(JSON.stringify({ error: `unexpected fetch: ${url}` }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }),
  );
};

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderDiffPane = (
  path: string,
  diff: DiffResponse,
  session: SessionPayload,
  review: typeof emptyReview = emptyReview,
): ReturnType<typeof render> => {
  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), diff);
  return render(<DiffPane />, { wrapper });
};

describe("isMermaidFilename", () => {
  it("recognizes .mmd and .mermaid extensions case-insensitively", () => {
    expect(isMermaidFilename("arch.mmd")).toBe(true);
    expect(isMermaidFilename("docs/FLOW.MMD")).toBe(true);
    expect(isMermaidFilename("diagram.mermaid")).toBe(true);
    expect(isMermaidFilename("diagram.MERMAID?raw=1#top")).toBe(true);
  });

  it("rejects non-mermaid filenames", () => {
    expect(isMermaidFilename("README.md")).toBe(false);
    expect(isMermaidFilename("logo.svg")).toBe(false);
    expect(isMermaidFilename("mermaid.ts")).toBe(false);
    expect(isMermaidFilename("")).toBe(false);
    expect(isMermaidFilename(null)).toBe(false);
    expect(isMermaidFilename(undefined)).toBe(false);
  });
});

describe("mermaidDiffMode store actions", () => {
  beforeEach(() => {
    setMermaidMode("rendered");
  });

  it("updates mermaidDiffMode independently of markdownDiffMode and svgDiffMode", () => {
    expect(useUi.getState().mermaidDiffMode).toBe("rendered");
    setMermaidMode("raw");
    expect(useUi.getState().mermaidDiffMode).toBe("raw");
    expect(useUi.getState().markdownDiffMode).toBe("rendered");
    expect(useUi.getState().svgDiffMode).toBe("rendered");
    toggleMermaidMode();
    expect(useUi.getState().mermaidDiffMode).toBe("rendered");
  });
});

describe("DiffPane standalone .mmd/.mermaid rendering", () => {
  beforeEach(() => {
    queryClient.clear();
    resetAccountRevisionForTests();
    clearMermaidCache();
    renderMock.mockReset();
    setMermaidMode("rendered");
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  // Past the server's size limit a side comes back `tooLarge` with no lines: the view says so
  // and draws nothing, rather than a one-sided diagram.
  it("says a side past the server's size limit is too large to render", async () => {
    const path = "docs/flow.mmd";
    const diff: DiffResponse = {
      revs: { left: "base111", right: "head222" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: path,
          oldBlob: null,
          newBlob: null,
          path,
          displayPath: path,
          status: "modified",
          binary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,1 +1,2 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldNumber: 1, newNumber: 1, text: "graph TD" },
                { type: "add", oldNumber: null, newNumber: 2, text: "  B --> C" },
              ],
            },
          ],
        },
      ],
    };
    const session = makeSession({
      base: "base111",
      head: "head222",
      headFiles: [makeFile(path, { additions: 1, deletions: 0 })],
    });
    resetUi({ booted: true, pr: fixtureRef, path, scope: "head", mermaidDiffMode: "rendered" });
    stubBlobFetch({
      "rev=base111": makeBlobPayload(path, "base111", ["graph TD"]),
      "rev=head222": {
        owner: "octo",
        repo: "purr",
        rev: "head222",
        oid: "head222",
        path,
        tooLarge: true,
        size: 6 * 1024 * 1024,
      },
    });

    renderDiffPane(path, diff, session);

    await waitFor(() => expect(screen.getByText("Too large to render here (6.0 MB)")).toBeTruthy());
    expect(renderMock).not.toHaveBeenCalled();
    // The toggle stays reachable: Raw shows the raw diff.
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(useUi.getState().mermaidDiffMode).toBe("raw");
    await waitFor(() => {
      expect(screen.queryByText("Too large to render here (6.0 MB)")).toBeNull();
      expect(document.body.textContent).toContain("B --> C");
    });
  });

  it("renders a modified .mmd file as 2-up Before/After diagrams and toggles cleanly to Raw", async () => {
    renderMock.mockImplementation(
      async (source: string) =>
        `<svg><text>${source.includes("C") ? "After Graph" : "Before Graph"}</text></svg>`,
    );

    const path = "docs/flow.mmd";
    const diff: DiffResponse = {
      revs: { left: "base111", right: "head222" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: path,
          oldBlob: null,
          newBlob: null,
          path,
          displayPath: path,
          status: "modified",
          binary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,2 +1,3 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldNumber: 1, newNumber: 1, text: "graph TD" },
                { type: "context", oldNumber: 2, newNumber: 2, text: "  A --> B" },
                { type: "add", oldNumber: null, newNumber: 3, text: "  B --> C" },
              ],
            },
          ],
        },
      ],
    };
    const session = makeSession({
      base: "base111",
      head: "head222",
      headFiles: [makeFile(path, { additions: 1, deletions: 0 })],
    });

    resetUi({
      booted: true,
      pr: fixtureRef,
      path,
      scope: "head",
      mermaidDiffMode: "rendered",
    });

    stubBlobFetch({
      "rev=base111": makeBlobPayload(path, "base111", ["graph TD", "  A --> B"]),
      "rev=head222": makeBlobPayload(path, "head222", ["graph TD", "  A --> B", "  B --> C"]),
    });

    const { container } = renderDiffPane(path, diff, session);

    await waitFor(() => {
      const before = container.querySelector(
        '[data-mermaid-diff-side="before"] [data-mermaid-svg]',
      );
      const after = container.querySelector('[data-mermaid-diff-side="after"] [data-mermaid-svg]');
      expect(before?.textContent).toContain("Before Graph");
      expect(after?.textContent).toContain("After Graph");
    });

    // Toggle to Raw shows the normal code diff table.
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(useUi.getState().mermaidDiffMode).toBe("raw");
    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-diff]")).toBeNull();
      expect(container.textContent).toContain("B --> C");
    });

    // Toggle back to Rendered restores 2-up diagrams.
    fireEvent.click(screen.getByRole("radio", { name: "Rendered" }));
    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-diff-2up]")).not.toBeNull();
    });
    // M7: once loaded, the root never carries PLACEHOLDER_ATTRIBUTE.
    expect(
      container.querySelector("[data-mermaid-diff]")?.hasAttribute(PLACEHOLDER_ATTRIBUTE),
    ).toBe(false);
    expect(container.querySelector(`[data-mermaid-diff] > [${PLACEHOLDER_ATTRIBUTE}]`)).toBeNull();
  });

  it("reveals source rows below the diagram when a standalone .mmd file has a placed line thread or Find is open", async () => {
    renderMock.mockResolvedValue("<svg><text>Diagram With Feedback</text></svg>");

    const path = "docs/flow.mmd";
    const diff: DiffResponse = {
      revs: { left: "base111", right: "head222" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: path,
          oldBlob: null,
          newBlob: null,
          path,
          displayPath: path,
          status: "modified",
          binary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,2 +1,3 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldNumber: 1, newNumber: 1, text: "graph TD" },
                { type: "context", oldNumber: 2, newNumber: 2, text: "  A --> B" },
                { type: "add", oldNumber: null, newNumber: 3, text: "  B --> C" },
              ],
            },
          ],
        },
      ],
    };
    const session = makeSession({
      base: "base111",
      head: "head222",
      headFiles: [makeFile(path, { additions: 1, deletions: 0 })],
    });
    const review = {
      ...emptyReview,
      threads: [
        makeThread({
          id: "thread-mmd-1",
          path,
          line: 3,
          originalLine: 3,
          side: "RIGHT",
          comments: [makeComment({ body: "Rename node C to Finish" })],
        }),
      ],
    };

    resetUi({
      booted: true,
      pr: fixtureRef,
      path,
      scope: "head",
      mermaidDiffMode: "rendered",
    });

    stubBlobFetch({
      "rev=base111": makeBlobPayload(path, "base111", ["graph TD", "  A --> B"]),
      "rev=head222": makeBlobPayload(path, "head222", ["graph TD", "  A --> B", "  B --> C"]),
    });

    const { container } = renderDiffPane(path, diff, session, review);

    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-diff-2up]")).not.toBeNull();
      expect(container.textContent).toContain("Rename node C to Finish");
      expect(container.textContent).toContain("B --> C");
    });
    // Persisted mermaidDiffMode stays "rendered".
    expect(useUi.getState().mermaidDiffMode).toBe("rendered");
  });

  const renderFlow = async () => {
    renderMock.mockResolvedValue("<svg><text>Searchable Diagram</text></svg>");

    const path = "docs/flow.mmd";
    const diff: DiffResponse = {
      revs: { left: "base111", right: "head222" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: path,
          oldBlob: null,
          newBlob: null,
          path,
          displayPath: path,
          status: "modified",
          binary: false,
          additions: 1,
          deletions: 0,
          hunks: [
            {
              header: "@@ -1,2 +1,3 @@",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldNumber: 1, newNumber: 1, text: "graph TD" },
                { type: "context", oldNumber: 2, newNumber: 2, text: "  A --> B" },
                { type: "add", oldNumber: null, newNumber: 3, text: "  B --> C" },
              ],
            },
          ],
        },
      ],
    };
    const session = makeSession({
      base: "base111",
      head: "head222",
      headFiles: [makeFile(path, { additions: 1, deletions: 0 })],
    });

    resetUi({
      booted: true,
      pr: fixtureRef,
      path,
      scope: "head",
      mermaidDiffMode: "rendered",
      focusLine: null,
    });
    stubBlobFetch({
      "rev=base111": makeBlobPayload(path, "base111", ["graph TD", "  A --> B"]),
      "rev=head222": makeBlobPayload(path, "head222", ["graph TD", "  A --> B", "  B --> C"]),
    });

    const { container } = renderDiffPane(path, diff, session);
    await waitFor(() => {
      expect(container.querySelector("[data-mermaid-diff-2up]")).not.toBeNull();
    });
    expect(container.querySelector("table[data-path]")).toBeNull();
    return { container, path };
  };

  it("reveals standalone .mmd source rows for Find-only and restorePin without threads or focus (M1/M3)", async () => {
    const { container, path } = await renderFlow();

    // Opening per-panel Find reveals the source rows with zero threads or focus.
    useUi.setState({
      find: { main: { open: true, query: "B --> C", current: null } },
    });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
    });

    // A scroll makes one of them the reader's place, which is no reason to keep them.
    fireEvent.scroll(container.querySelector("[data-diff-root]")!);
    // Closing Find hides the source rows again; a Back/Forward restorePin reveals them.
    useUi.setState({ find: {}, focusLine: null });
    await waitFor(() => {
      expect(container.textContent).not.toContain("B --> C");
    });

    useUi.setState({
      restorePin: {
        prTab: "octo/purr#7",
        token: {},
        id: {},
        panelId: "main",
        path,
        key: "RIGHT:3",
      },
    });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
    });

    // Clearing restorePin after navigation acknowledgment must keep the restored source mounted.
    useUi.setState({ restorePin: null, focusLine: null });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
    });
    expect(useUi.getState().mermaidDiffMode).toBe("rendered");
  });

  it("keeps the source rows of a line that was focused, when another pane takes the focus", async () => {
    const { container } = await renderFlow();
    act(() => useUi.setState({ focusLine: "RIGHT:3" }));
    await waitFor(() => expect(container.textContent).toContain("B --> C"));
    act(() => useUi.setState({ focusLine: null }));
    fireEvent.scroll(container.querySelector("[data-diff-root]")!);
    expect(container.textContent).toContain("B --> C");
  });

  it("renders an added .mermaid file as a single diagram with an Added badge", async () => {
    renderMock.mockResolvedValue("<svg><text>New Diagram</text></svg>");

    const path = "docs/new.mermaid";
    const diff: DiffResponse = {
      revs: { left: "base111", right: "head222" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: null,
          oldBlob: null,
          newBlob: null,
          path,
          displayPath: path,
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
                { type: "add", oldNumber: null, newNumber: 1, text: "graph LR" },
                { type: "add", oldNumber: null, newNumber: 2, text: "  X --> Y" },
              ],
            },
          ],
        },
      ],
    };
    const session = makeSession({
      base: "base111",
      head: "head222",
      headFiles: [makeFile(path, { status: "added", additions: 2, deletions: 0 })],
    });

    resetUi({
      booted: true,
      pr: fixtureRef,
      path,
      scope: "head",
      mermaidDiffMode: "rendered",
    });

    stubBlobFetch({
      "rev=head222": makeBlobPayload(path, "head222", ["graph LR", "  X --> Y"]),
    });

    const { container } = renderDiffPane(path, diff, session);

    await waitFor(() => {
      expect(
        container.querySelector('[data-mermaid-diff-side="after"] [data-mermaid-svg]')?.textContent,
      ).toContain("New Diagram");
    });
    expect(container.querySelector('[data-mermaid-diff-side="before"]')).toBeNull();
    expect(screen.getByText("Added")).toBeTruthy();
  });
});

describe("BlobPane standalone .mmd/.mermaid rendering", () => {
  beforeEach(() => {
    queryClient.clear();
    resetAccountRevisionForTests();
    clearMermaidCache();
    renderMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("renders a .mmd blob as a diagram by default and toggles to raw source lines", async () => {
    renderMock.mockResolvedValue("<svg><text>Blob Diagram</text></svg>");

    const path = "docs/arch.mmd";
    const rev = "abc1234567890000000000000000000000000000";
    resetUi({ pr: fixtureRef });
    const panelId = openBlobPanel(path, rev, null);
    stubBlobFetch({
      [`rev=${rev}`]: makeBlobPayload(path, rev, ["sequenceDiagram", "  A->>B: ping"]),
    });

    const { container } = renderWithData(<BlobPane panelId={panelId} />, {
      session: makeSession({
        repo: fixtureRef.repoPath,
        base: "base-sha",
        head: "head-sha",
      }),
    });

    await waitFor(() => {
      expect(
        container.querySelector("[data-blob-mermaid] [data-mermaid-svg]")?.textContent,
      ).toContain("Blob Diagram");
    });

    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    await waitFor(() => {
      expect(container.querySelector("[data-blob-mermaid]")).toBeNull();
      expect(container.textContent).toContain("A->>B: ping");
    });
  });

  it("opens in Raw mode when BlobPane targets a specific line on a .mmd file", async () => {
    renderMock.mockResolvedValue("<svg><text>Blob Diagram</text></svg>");

    const path = "docs/arch.mmd";
    const rev = "abc1234567890000000000000000000000000000";
    resetUi({ pr: fixtureRef });
    const panelId = openBlobPanel(path, rev, 2);
    stubBlobFetch({
      [`rev=${rev}`]: makeBlobPayload(path, rev, ["sequenceDiagram", "  A->>B: ping"]),
    });

    const { container } = renderWithData(<BlobPane panelId={panelId} />, {
      session: makeSession({
        repo: fixtureRef.repoPath,
        base: "base-sha",
        head: "head-sha",
      }),
    });

    await waitFor(() => {
      expect(container.querySelector("[data-blob-mermaid]")).toBeNull();
      expect(container.textContent).toContain("A->>B: ping");
    });
  });
});

describe("where a mermaid diff reads its two sides", () => {
  const path = "docs/flow.mmd";
  const file: DiffFile = {
    oldPath: path,
    oldBlob: null,
    newBlob: null,
    path,
    displayPath: path,
    status: "modified",
    binary: false,
    additions: 1,
    deletions: 0,
    hunks: [
      {
        header: "@@ -1,2 +1,3 @@",
        oldStart: 1,
        newStart: 1,
        lines: [
          { type: "context", oldNumber: 1, newNumber: 1, text: "graph TD" },
          { type: "context", oldNumber: 2, newNumber: 2, text: "  A --> B" },
          { type: "add", oldNumber: null, newNumber: 3, text: "  B --> C" },
        ],
      },
    ],
  };
  const before = ["graph TD", "  A --> B"];
  const after = ["graph TD", "  A --> B", "  B --> C"];

  /** Answers a blob only at a URL starting with one of `routes`' keys; records every URL asked. */
  const serveBlobsAt = (routes: Record<string, BlobPayload>): string[] => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        asked.push(url);
        const hit = Object.entries(routes).find(([route]) => url.startsWith(route));
        return hit
          ? new Response(JSON.stringify(hit[1]), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          : new Response(JSON.stringify({ error: `unexpected fetch: ${url}` }), {
              status: 404,
              headers: { "content-type": "application/json" },
            });
      }),
    );
    return asked;
  };

  const renderedSides = (container: HTMLElement): number =>
    container.querySelectorAll("[data-mermaid-diff-side] [data-mermaid-svg]").length;

  beforeEach(() => {
    queryClient.clear();
    resetAccountRevisionForTests();
    clearMermaidCache();
    renderMock.mockReset();
    renderMock.mockResolvedValue("<svg><text>Graph</text></svg>");
    setMermaidMode("rendered");
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("reads a PR's diff from that PR's own blob route", async () => {
    const blobRoute = (rev: string): string =>
      `${prApiPath(fixtureRef)}/blob?path=${encodeURIComponent(path)}&rev=${rev}`;
    resetUi({ booted: true, pr: fixtureRef, path, scope: "head", mermaidDiffMode: "rendered" });
    const asked = serveBlobsAt({
      [blobRoute("base111")]: makeBlobPayload(path, "base111", before),
      [blobRoute("head222")]: makeBlobPayload(path, "head222", after),
    });

    const { container } = renderDiffPane(
      path,
      { revs: { left: "base111", right: "head222" }, whitespaceOnly: false, files: [file] },
      makeSession({
        base: "base111",
        head: "head222",
        headFiles: [makeFile(path, { additions: 1, deletions: 0 })],
      }),
    );

    await waitFor(() => expect(renderedSides(container)).toBe(2));
    const blobReads = asked.filter((url) => url.includes("/blob?"));
    expect(blobReads).toHaveLength(2);
    expect(blobReads.every((url) => url.startsWith(`${prApiPath(fixtureRef)}/blob?`))).toBe(true);
  });

  it.each<[string, ReadScope, string]>([
    ["a commit tab of its own", GLOBAL_READ_SCOPE, "/api/hosts/github.com/repos/acme/lib/blob?"],
    [
      "a commit opened from the PR",
      prReadScope(fixtureRef),
      `${prApiPath(fixtureRef)}/repo/acme/lib/blob?`,
    ],
  ])("reads a commit's diff from the commit's own repository, in %s", async (_, scope, route) => {
    const blobRoute = (rev: string): string =>
      `${route}path=${encodeURIComponent(path)}&rev=${rev}`;
    resetUi({ booted: true, pr: fixtureRef });
    const asked = serveBlobsAt({
      [blobRoute("c1")]: { ...makeBlobPayload(path, "c1", before), owner: "acme", repo: "lib" },
      [blobRoute("c2")]: { ...makeBlobPayload(path, "c2", after), owner: "acme", repo: "lib" },
    });

    const { container } = render(
      <ReadScopeProvider scope={scope}>
        <DiffSurfaceContext.Provider
          value={{ kind: "commit", repoPath: "acme/lib", oid: "c2", scope }}
        >
          <MermaidDiffView file={file} revs={{ left: "c1", right: "c2" }} />
        </DiffSurfaceContext.Provider>
      </ReadScopeProvider>,
      { wrapper },
    );

    await waitFor(() => expect(renderedSides(container)).toBe(2));
    const blobReads = asked.filter((url) => url.includes("/blob?"));
    expect(blobReads).toHaveLength(2);
    expect(blobReads.every((url) => url.startsWith(route))).toBe(true);
  });
});
