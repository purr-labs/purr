import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { BlobPayload, DiffResponse, SessionPayload } from "@purr/api-types";
import { buildMarkdownDiff } from "../lib/markdownDiff.ts";
import { clearMermaidCache } from "../lib/mermaid.ts";
import { queryLineElement } from "../lib/panels.ts";
import { diffKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { setMarkdownMode, setView, useUi } from "../store.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { DiffPane } from "./DiffPane.tsx";

const initializeMock = vi.fn();
const renderMock = vi.fn();

vi.mock("mermaid", () => ({
  default: {
    initialize: (...args: unknown[]) => initializeMock(...args),
    render: (...args: unknown[]) => renderMock(...args),
  },
}));

const makeBlobPayload = (path: string, rev: string, text: string): BlobPayload => {
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  return {
    owner: "octo",
    repo: "purr",
    rev,
    oid: rev,
    path,
    content: text,
    lines,
    totalLines: lines.length,
    binary: false,
    size: text.length,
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

const renderMarkdownDiff = (
  path: string,
  baseMd: string,
  headMd: string,
  view: "unified" | "split" = "unified",
  hunks?: DiffResponse["files"][number]["hunks"],
  // `null`: the head side fails to load.
  headBlob?: BlobPayload | null,
): ReturnType<typeof render> => {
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
        deletions: 1,
        hunks: hunks ?? [
          {
            header: "@@ -1,1 +1,1 @@",
            oldStart: 1,
            newStart: 1,
            lines: [
              { type: "del", oldNumber: 1, newNumber: null, text: "# Doc" },
              { type: "add", oldNumber: null, newNumber: 1, text: "# Doc" },
            ],
          },
        ],
      },
    ],
  };
  const session: SessionPayload = makeSession({
    base: "base111",
    head: "head222",
    headFiles: [makeFile(path, { additions: 1, deletions: 1 })],
  });

  resetUi({
    booted: true,
    pr: fixtureRef,
    path,
    scope: "head",
    view,
    markdownDiffMode: "rendered",
  });
  setView(view);
  setMarkdownMode("rendered");

  queryClient.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, false), diff);

  stubBlobFetch({
    "rev=base111": makeBlobPayload(path, "base111", baseMd),
    ...(headBlob === null
      ? {}
      : { "rev=head222": headBlob ?? makeBlobPayload(path, "head222", headMd) }),
  });

  return render(<DiffPane />, { wrapper });
};

describe("MarkdownDiffView past the server's size limit", () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  // A side that comes back `tooLarge` has no lines to render: the view says so instead.
  it("says a side past the server's size limit is too large to render", async () => {
    renderMarkdownDiff("docs/README.md", "# Doc\n", "", "unified", undefined, {
      owner: "octo",
      repo: "purr",
      rev: "head222",
      oid: "head222",
      path: "docs/README.md",
      tooLarge: true,
      size: 6 * 1024 * 1024,
    });

    await waitFor(() => expect(screen.getByText("Too large to render here (6.0 MB)")).toBeTruthy());
    expect(screen.queryByText("Doc")).toBeNull();
  });

  // The rendered/raw mode is global, so the too-large notice keeps the toggle: a reader in
  // rendered mode can still switch this file to its raw diff.
  it("keeps the Rendered/Raw toggle on a too-large side, and Raw shows the raw diff", async () => {
    const { container } = renderMarkdownDiff(
      "docs/README.md",
      "# Doc\n",
      "",
      "unified",
      undefined,
      {
        owner: "octo",
        repo: "purr",
        rev: "head222",
        oid: "head222",
        path: "docs/README.md",
        tooLarge: true,
        size: 6 * 1024 * 1024,
      },
    );

    await waitFor(() => expect(screen.getByText("Too large to render here (6.0 MB)")).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(useUi.getState().markdownDiffMode).toBe("raw");
    await waitFor(() => {
      expect(screen.queryByText("Too large to render here (6.0 MB)")).toBeNull();
      expect(container.querySelector("[data-md-rendered]")).toBeNull();
      expect(container.textContent).toContain("# Doc");
    });
  });
});

describe("MarkdownDiffView when a side fails to load", () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("keeps the Rendered/Raw toggle beside the load error, and Raw shows the raw diff", async () => {
    const { container } = renderMarkdownDiff(
      "docs/README.md",
      "# Doc\n",
      "",
      "unified",
      undefined,
      null,
    );

    await waitFor(() => expect(screen.getByText(/Couldn't load markdown file/)).toBeTruthy(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(useUi.getState().markdownDiffMode).toBe("raw");
    await waitFor(() => {
      expect(screen.queryByText(/Couldn't load markdown file/)).toBeNull();
      expect(container.textContent).toContain("# Doc");
    });
  });
});

describe("buildMarkdownDiff mermaid fence metadata", () => {
  it("marks mermaid fences with isMermaid/leftIsMermaid while leaving other fences untouched", () => {
    const baseMd = "# Arch\n\n```mermaid\ngraph TD\n  A --> B\n```\n\n```ts\nconst x = 1;\n```\n";
    const headMd =
      "# Arch\n\n```mermaid\ngraph TD\n  A --> B\n  B --> C\n```\n\n```ts\nconst x = 2;\n```\n";
    const model = buildMarkdownDiff({
      baseText: baseMd,
      headText: headMd,
      file: {
        oldPath: "README.md",
        oldBlob: null,
        newBlob: null,
        path: "README.md",
        displayPath: "README.md",
        status: "modified",
        binary: false,
        additions: 2,
        deletions: 1,
        hunks: [],
      },
    });

    const mermaidLines = model.lines.filter((l) => l.fenceMeta?.isMermaid);
    const tsLines = model.lines.filter((l) => l.fenceMeta?.language === "typescript");
    expect(mermaidLines.length).toBeGreaterThan(0);
    expect(mermaidLines.some((l) => l.fenceMeta?.leftIsMermaid)).toBe(true);
    expect(tsLines.length).toBeGreaterThan(0);
    expect(tsLines.every((l) => !l.fenceMeta?.isMermaid)).toBe(true);
  });
});

describe("MarkdownDiffView inline Mermaid diagrams", () => {
  beforeEach(() => {
    queryClient.clear();
    clearMermaidCache();
    initializeMock.mockReset();
    renderMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("renders an edited mermaid fence as 2-up Before/After in Unified mode and toggles inline source rows", async () => {
    renderMock.mockImplementation(async (_id: string, source: string) => ({
      svg: `<svg><text>${source.includes("C") ? "After Flow" : "Before Flow"}</text></svg>`,
    }));

    const baseMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n```\n";
    const headMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n  B --> C\n```\n";

    const { container } = renderMarkdownDiff("docs/arch.md", baseMd, headMd, "unified");

    await waitFor(() => {
      const before = container.querySelector('[data-md-mermaid-side="before"] [data-mermaid-svg]');
      const after = container.querySelector('[data-md-mermaid-side="after"] [data-mermaid-svg]');
      expect(before?.textContent).toContain("Before Flow");
      expect(after?.textContent).toContain("After Flow");
    });

    // Source rows are collapsed by default behind the rendered diagram.
    expect(container.querySelector("code.hl-fence")).toBeNull();

    // Clicking "Show source" reveals the fence's source diff rows underneath.
    fireEvent.click(screen.getByRole("button", { name: "Show source" }));
    await waitFor(() => {
      expect(container.querySelector("code.hl-fence")).not.toBeNull();
      expect(container.textContent).toContain("B --> C");
    });

    // Clicking "Hide source" collapses them back.
    fireEvent.click(screen.getByRole("button", { name: "Hide source" }));
    await waitFor(() => {
      expect(container.querySelector("code.hl-fence")).toBeNull();
    });
  });

  it("renders Before on LEFT and After on RIGHT for edited mermaid fences in Split mode", async () => {
    renderMock.mockImplementation(async (_id: string, source: string) => ({
      svg: `<svg><text>${source.includes("C") ? "Split After" : "Split Before"}</text></svg>`,
    }));

    const baseMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n```\n";
    const headMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n  B --> C\n```\n";

    const { container } = renderMarkdownDiff("docs/arch.md", baseMd, headMd, "split");

    await waitFor(() => {
      const leftCell = container.querySelector(
        'td[data-side="LEFT"] [data-md-mermaid-side="before"] [data-mermaid-svg]',
      );
      const rightCell = container.querySelector(
        'td[data-side="RIGHT"] [data-md-mermaid-side="after"] [data-mermaid-svg]',
      );
      expect(leftCell?.textContent).toContain("Split Before");
      expect(rightCell?.textContent).toContain("Split After");
    });
  });

  it("renders an added mermaid fence with an Added diagram badge", async () => {
    renderMock.mockResolvedValue({
      svg: "<svg><text>Brand New Diagram</text></svg>",
    });

    const baseMd = "# Guide\n\nIntro paragraph.\n";
    const headMd = "# Guide\n\nIntro paragraph.\n\n```mermaid\ngraph LR\n  Start --> Finish\n```\n";

    const { container } = renderMarkdownDiff("docs/guide.md", baseMd, headMd, "unified", [
      {
        header: "@@ -3,1 +3,6 @@",
        oldStart: 3,
        newStart: 3,
        lines: [
          { type: "context", oldNumber: 3, newNumber: 3, text: "Intro paragraph." },
          { type: "add", oldNumber: null, newNumber: 4, text: "" },
          { type: "add", oldNumber: null, newNumber: 5, text: "```mermaid" },
          { type: "add", oldNumber: null, newNumber: 6, text: "graph LR" },
          { type: "add", oldNumber: null, newNumber: 7, text: "  Start --> Finish" },
          { type: "add", oldNumber: null, newNumber: 8, text: "```" },
        ],
      },
    ]);

    await waitFor(() => {
      expect(
        container.querySelector('[data-md-mermaid-preview="added"] [data-mermaid-svg]')
          ?.textContent,
      ).toContain("Brand New Diagram");
    });
    expect(screen.getByText("Added diagram")).toBeTruthy();
  });

  it("preserves surrounding list items and sibling fences when a Mermaid fence is nested inside a list (M4)", async () => {
    renderMock.mockImplementation(async (_id: string, source: string) => ({
      svg: `<svg><text>${source.includes("C") ? "Second Chart" : "First Chart"}</text></svg>`,
    }));

    const md = [
      "- Introduction",
      "",
      "  ```mermaid",
      "  graph TD",
      "    A --> B",
      "  ```",
      "",
      "  ```mermaid",
      "  graph TD",
      "    C --> D",
      "  ```",
      "",
      "- Conclusion",
      "",
    ].join("\n");

    const { container } = renderMarkdownDiff("docs/list.md", md, md, "unified");

    await waitFor(() => {
      const svgs = [...container.querySelectorAll("[data-mermaid-svg]")].map(
        (el) => el.textContent,
      );
      expect(svgs).toEqual(["First Chart", "Second Chart"]);
    });
    expect(container.textContent).toContain("Introduction");
    expect(container.textContent).toContain("Conclusion");
  });

  it("keeps source code visible when a fence changes between mermaid and typescript (M5)", async () => {
    renderMock.mockResolvedValue({
      svg: "<svg><text>Old Diagram</text></svg>",
    });

    const baseMd = "# Change\n\n```mermaid\ngraph TD\n  A --> B\n```\n";
    const headMd = "# Change\n\n```ts\nexport const answer = 42;\n```\n";

    const { container } = renderMarkdownDiff("docs/mixed.md", baseMd, headMd, "split", [
      {
        header: "@@ -3,4 +3,3 @@",
        oldStart: 3,
        newStart: 3,
        lines: [
          { type: "del", oldNumber: 3, newNumber: null, text: "```mermaid" },
          { type: "del", oldNumber: 4, newNumber: null, text: "graph TD" },
          { type: "del", oldNumber: 5, newNumber: null, text: "  A --> B" },
          { type: "del", oldNumber: 6, newNumber: null, text: "```" },
          { type: "add", oldNumber: null, newNumber: 3, text: "```ts" },
          { type: "add", oldNumber: null, newNumber: 4, text: "export const answer = 42;" },
          { type: "add", oldNumber: null, newNumber: 5, text: "```" },
        ],
      },
    ]);

    await waitFor(() => {
      expect(container.textContent).toContain("export const answer = 42;");
    });
  });

  it("collapses a large Mermaid diagram BEFORE chunking so it occupies one chunk instead of many empty chunks (M6)", async () => {
    renderMock.mockResolvedValue({
      svg: "<svg><text>Large Diagram</text></svg>",
    });

    const edges = Array.from({ length: 140 }, (_, i) => `  N${i} --> N${i + 1}`);
    const baseMd = `# Big\n\n\`\`\`mermaid\ngraph TD\n${edges.join("\n")}\n\`\`\`\n`;
    const headMd = `# Big\n\n\`\`\`mermaid\ngraph TD\n${edges.join("\n")}\n  N140 --> N141\n\`\`\`\n`;

    const { container } = renderMarkdownDiff("docs/big.md", baseMd, headMd, "unified", [
      {
        header: "@@ -143,2 +143,3 @@",
        oldStart: 143,
        newStart: 143,
        lines: [
          { type: "context", oldNumber: 143, newNumber: 143, text: "  N139 --> N140" },
          { type: "add", oldNumber: null, newNumber: 144, text: "  N140 --> N141" },
          { type: "context", oldNumber: 144, newNumber: 145, text: "```" },
        ],
      },
    ]);

    await waitFor(() => {
      expect(container.querySelectorAll("[data-mermaid-svg]").length).toBe(2);
    });
    // Collapsed 140-line diagram should fit inside a single tbody chunk, not 3+ chunks.
    expect(container.querySelectorAll("table[data-md-rendered] > tbody").length).toBe(1);

    // Expanding the 140-line diagram must produce strictly monotonic chunk maxima
    // so `queryLineElement` can binary-search the closing-fence line (M2).
    fireEvent.click(screen.getByRole("button", { name: "Show source" }));
    await waitFor(() => {
      expect(container.querySelectorAll("table[data-md-rendered] > tbody").length).toBeGreaterThan(
        1,
      );
    });
    const maxes = [...container.querySelectorAll("table[data-md-rendered] > tbody")].map((tb) =>
      Number(tb.getAttribute("data-right-max")),
    );
    for (let i = 1; i < maxes.length; i++) {
      expect(maxes[i]!).toBeGreaterThan(maxes[i - 1]!);
    }
    const closingRow = queryLineElement(container, "RIGHT:145");
    expect(closingRow).not.toBeNull();
  });

  it("expands inline Mermaid source for per-panel Find and restorePin and suppresses Hide source while forced (M1/M3/m2)", async () => {
    renderMock.mockResolvedValue({
      svg: "<svg><text>Diagram</text></svg>",
    });

    const baseMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n```\n";
    const headMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n  B --> C\n```\n";

    const { container } = renderMarkdownDiff("docs/arch.md", baseMd, headMd, "unified");

    await waitFor(() => {
      expect(container.querySelectorAll("[data-mermaid-svg]").length).toBe(2);
    });
    expect(container.textContent).not.toContain("B --> C");

    // Per-panel Find opens source rows and suppresses the misleading Hide source button.
    useUi.setState({
      find: { main: { open: true, query: "B --> C", current: null } },
    });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
    });
    expect(screen.queryByRole("button", { name: "Hide source" })).toBeNull();

    // Closing Find collapses back; restorePin with focusLine: null re-expands only the matching fence.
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
        path: "docs/arch.md",
        key: "RIGHT:6",
      },
    });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
    });
    expect(screen.queryByRole("button", { name: "Hide source" })).toBeNull();

    // After navigation acknowledges and clears restorePin, the restored source row
    // remains mounted and the user can manually collapse it with "Hide source".
    useUi.setState({ restorePin: null, focusLine: null });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
      expect(screen.getByRole("button", { name: "Hide source" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Hide source" }));
    await waitFor(() => {
      expect(container.textContent).not.toContain("B --> C");
    });
  });

  it("retains restored Mermaid source after restorePin clears in Split view and allows manual collapse", async () => {
    renderMock.mockResolvedValue({
      svg: "<svg><text>Split Restored</text></svg>",
    });

    const baseMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n```\n";
    const headMd = "# Architecture\n\n```mermaid\ngraph TD\n  A --> B\n  B --> C\n```\n";

    const { container } = renderMarkdownDiff("docs/arch.md", baseMd, headMd, "split");

    await waitFor(() => {
      expect(container.querySelectorAll("[data-mermaid-svg]").length).toBe(2);
    });
    expect(container.textContent).not.toContain("B --> C");

    useUi.setState({
      restorePin: {
        prTab: "octo/purr#7",
        token: {},
        id: {},
        panelId: "main",
        path: "docs/arch.md",
        key: "RIGHT:6",
      },
    });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
    });

    // Clearing restorePin preserves the restored row and exposes "Hide source".
    useUi.setState({ restorePin: null, focusLine: null });
    await waitFor(() => {
      expect(container.textContent).toContain("B --> C");
      expect(screen.getByRole("button", { name: "Hide source" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Hide source" }));
    await waitFor(() => {
      expect(container.textContent).not.toContain("B --> C");
    });
  });
});
