// End-to-end wiring for ```suggestion blocks: a thread comment's block renders
// as a mini diff whose REMOVED side is the anchored range's current text (read
// from the diff already on screen), the composer's "Suggest a change" prefills
// that same text, and a body with no suggestion keeps its old render path.
// Parser semantics live in `../lib/suggestions.test.ts`; the table itself in
// `SuggestionDiff.test.tsx`.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, type RenderResult } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { HighlightPayload, HighlightSnippetsBody, ReviewPayload } from "@purr/api-types";

import { diffKey, highlightKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { DiffPane, openComposer } from "./DiffPane.tsx";

/** RIGHT 7 is a context line, RIGHT 8 an added line — a two-line range to suggest over. */
const DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: "src/widget.ts",
      oldBlob: "base-blob",
      path: "src/widget.ts",
      newBlob: "head-blob",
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
            { type: "context", oldNumber: 5, newNumber: 7, text: "  const a = 1;" },
            { type: "add", oldNumber: null, newNumber: 8, text: "  const b = 2;" },
          ],
        },
      ],
    },
  ],
};

/**
 * The same file with TWO hunks and a gap between them (new-lines 7–8, then
 * 60–61): a gutter selection may span both, and a suggestion for 8..60 would
 * silently propose replacing the 51 lines nobody showed. See `rangeText`'s
 * `complete`.
 */
const GAPPY_DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      ...DIFF.files[0]!,
      hunks: [
        DIFF.files[0]!.hunks[0]!,
        {
          header: "",
          oldStart: 57,
          newStart: 60,
          lines: [
            { type: "context", oldNumber: 57, newNumber: 60, text: "  far();" },
            { type: "add", oldNumber: null, newNumber: 61, text: "  away();" },
          ],
        },
      ],
    },
  ],
};

const renderPane = (
  review: ReviewPayload = emptyReview,
  diff: unknown = DIFF,
  highlights?: { base?: HighlightPayload; head?: HighlightPayload },
): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
  if (highlights?.base) {
    client.setQueryData(
      highlightKey(fixtureRef, highlights.base.blob, "base-sha", "src/widget.ts"),
      highlights.base,
    );
  }
  if (highlights?.head) {
    client.setQueryData(
      highlightKey(fixtureRef, highlights.head.blob, "head-sha", "src/widget.ts"),
      highlights.head,
    );
  }
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<DiffPane />, { wrapper });
};

const codeOf = (kind: "add" | "del"): string[] =>
  [...document.querySelectorAll(`tr[data-row-kind="${kind}"] [data-excerpt-code]`)].map(
    (cell) => cell.textContent ?? "",
  );

describe("suggestion blocks in the diff view", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("renders a single-line thread's suggestion against that line's current text", () => {
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "nit:\n```suggestion\n  const b = 3;\n```" })],
          }),
        ],
      }),
    );
    expect(codeOf("del")).toEqual(["  const b = 2;"]);
    expect(codeOf("add")).toEqual(["  const b = 3;"]);
    expect(screen.getByText("nit:")).toBeTruthy();
  });

  it("removes EVERY line of a multi-line thread's anchored range", () => {
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            startLine: 7,
            originalLine: 8,
            comments: [makeComment({ body: "```suggestion\n  const merged = 3;\n```" })],
          }),
        ],
      }),
    );
    expect(codeOf("del")).toEqual(["  const a = 1;", "  const b = 2;"]);
    expect(codeOf("add")).toEqual(["  const merged = 3;"]);
  });

  it("shows no removed side for an OUTDATED thread (head's text isn't what it commented on)", () => {
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            isOutdated: true,
            comments: [makeComment({ body: "```suggestion\nx\n```" })],
          }),
        ],
      }),
    );
    expect(codeOf("del")).toEqual([]);
    expect(codeOf("add")).toEqual(["x"]);
  });

  it("keeps a plain ```code fence rendering as a code block", () => {
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "like this:\n```ts\nconst c = 3;\n```" })],
          }),
        ],
      }),
    );
    expect(document.querySelector("table[data-suggestion-diff]")).toBeNull();
    expect(document.querySelector(".comment-body pre code")?.textContent).toContain("const c = 3;");
  });

  it("links the comment on github.com rather than offering to commit the suggestion", () => {
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            comments: [
              makeComment({
                pending: false,
                url: "https://github.com/octo/purr/pull/7#discussion_r1",
                body: "```suggestion\nx\n```",
              }),
            ],
          }),
        ],
      }),
    );
    expect(screen.queryByText(/Commit suggestion/)).toBeNull();
    expect(screen.getByRole("link", { name: "Apply on github.com" }).getAttribute("href")).toBe(
      "https://github.com/octo/purr/pull/7#discussion_r1",
    );
  });

  it("withholds the apply link on a PENDING comment (its URL resolves for no one yet)", () => {
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            comments: [makeComment({ pending: true, body: "```suggestion\nx\n```" })],
          }),
        ],
      }),
    );
    expect(codeOf("add")).toEqual(["x"]);
    expect(screen.queryByRole("link", { name: "Apply on github.com" })).toBeNull();
  });

  it("renders a CRLF body from github.com's own comment box as a mini diff", () => {
    // The shape every web-authored suggestion actually arrives in. Before the
    // parser normalized line endings this rendered as raw backticks.
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "nit:\r\n```suggestion\r\n  const b = 3;\r\n```" })],
          }),
        ],
      }),
    );
    expect(codeOf("del")).toEqual(["  const b = 2;"]);
    expect(codeOf("add")).toEqual(["  const b = 3;"]);
    expect(screen.getByText("nit:")).toBeTruthy();
  });

  it("shows no mini diff for a thread whose range the diff covers only partially", () => {
    // Anchored 8..60 across the hunk gap: purr can't show what would be
    // replaced, so it shows the proposal alone rather than four sampled rows
    // numbered as if they were 53 contiguous ones.
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 60,
            startLine: 8,
            originalLine: 60,
            comments: [makeComment({ body: "```suggestion\n  merged();\n```" })],
          }),
        ],
      }),
      GAPPY_DIFF,
    );
    expect(codeOf("add")).toEqual(["  merged();"]);
    expect(codeOf("del")).toEqual([]);
  });

  it("renders a FILE-level thread's suggestion as a plain code block", () => {
    // No line anchor at all — same reasoning as a conversation comment.
    renderPane(
      makeReview({
        threads: [
          makeThread({
            subjectType: "FILE",
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "```suggestion\nwhole file\n```" })],
          }),
        ],
      }),
    );
    expect(document.querySelector("table[data-suggestion-diff]")).toBeNull();
    expect(document.querySelector(".comment-body pre code")?.textContent).toContain("whole file");
  });

  it("colours a placed thread's removed rows from the file's blob highlight and added rows via the snippets route", async () => {
    const snippetRequests: HighlightSnippetsBody[] = [];
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          snippetRequests.push(
            typeof init?.body === "string" ? JSON.parse(init.body) : { snippets: [] },
          );
          return new Response(
            JSON.stringify({
              snippets: [
                {
                  status: "ok",
                  lines: [
                    '  <span class="hl-keyword">const</span> b = <span class="hl-attr">3</span>;',
                  ],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return baseFetch(url, init);
      }),
    );

    const headLines = Array.from({ length: 8 }, (_, i) =>
      i === 7
        ? '  <span class="hl-keyword">const</span> b = <span class="hl-attr">2</span>;'
        : `// line ${i + 1}`,
    );
    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "```suggestion\n  const b = 3;\n```" })],
          }),
        ],
      }),
      DIFF,
      {
        head: { blob: "head-blob", language: "typescript", lines: headLines },
      },
    );

    const delCode = document.querySelector('tr[data-row-kind="del"] [data-excerpt-code]')!;
    expect(delCode.querySelector(".hl-keyword")?.textContent).toBe("const");
    expect(delCode.querySelector(".hl-attr")?.textContent).toBe("2");

    await waitFor(() => {
      const addCode = document.querySelector('tr[data-row-kind="add"] [data-excerpt-code]')!;
      expect(addCode.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(addCode.querySelector(".hl-attr")?.textContent).toBe("3");
    });
    expect(snippetRequests).toEqual([
      { snippets: [{ language: "typescript", text: "  const b = 3;" }] },
    ]);
  });

  it("keeps an outdated thread's suggestion plain and makes no snippet request", () => {
    const snippetRequests: unknown[] = [];
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          snippetRequests.push(init?.body);
        }
        return baseFetch(url, init);
      }),
    );

    renderPane(
      makeReview({
        threads: [
          makeThread({
            line: 8,
            originalLine: 8,
            isOutdated: true,
            comments: [makeComment({ body: "```suggestion\nconst x = 1;\n```" })],
          }),
        ],
      }),
    );

    expect(codeOf("del")).toEqual([]);
    expect(codeOf("add")).toEqual(["const x = 1;"]);
    expect(document.querySelector('tr[data-row-kind="add"] .hl-keyword')).toBeNull();
    expect(snippetRequests).toHaveLength(0);
  });
});

const suggestButton = (): HTMLElement => screen.getByRole("button", { name: "Suggest a change" });

describe("the composer's suggest affordance", () => {
  beforeEach(() =>
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    }),
  );

  it("prefills the commented line's exact current text, caret inside the fence", () => {
    renderPane();
    act(() => openComposer("RIGHT", 8));
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("```suggestion\n  const b = 2;\n```\n");
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(
      "  const b = 2;",
    );
  });

  it("prefills every line of a multi-line selection", () => {
    renderPane();
    act(() =>
      useUi.setState({ composer: { path: "src/widget.ts", side: "RIGHT", line: 8, startLine: 7 } }),
    );
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("```suggestion\n  const a = 1;\n  const b = 2;\n```\n");
  });

  it("REFUSES to prefill a range spanning a gap in the diff, and says why", () => {
    // The data-loss case: 8..60 across the hunk gap. GitHub applies a
    // suggestion to the whole anchored range, so prefilling the ~4 lines purr
    // holds would propose deleting the 51 in between.
    renderPane(emptyReview, GAPPY_DIFF);
    act(() =>
      useUi.setState({
        composer: { path: "src/widget.ts", side: "RIGHT", line: 60, startLine: 8 },
      }),
    );
    expect(screen.queryByRole("button", { name: "Suggest a change" })).toBeNull();
    expect(screen.getByText(/can't offer a suggestion for it/)).toBeTruthy();
  });

  it("still offers it for a multi-line range that lies inside ONE hunk", () => {
    renderPane(emptyReview, GAPPY_DIFF);
    act(() =>
      useUi.setState({
        composer: { path: "src/widget.ts", side: "RIGHT", line: 61, startLine: 60 },
      }),
    );
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("```suggestion\n  far();\n  away();\n```\n");
    expect(screen.queryByText(/can't offer a suggestion for it/)).toBeNull();
  });

  it("offers the affordance in a thread's reply box too, prefilled from the thread's range", () => {
    renderPane(
      makeReview({
        threads: [
          makeThread({
            id: "PRRT_9",
            line: 8,
            originalLine: 8,
            comments: [makeComment({ body: "please fix" })],
          }),
        ],
      }),
    );
    fireEvent.click(screen.getByText("Reply"));
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-reply-box] textarea")!;
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("```suggestion\n  const b = 2;\n```\n");
  });

  it("highlights removed and added rows in the composer's Preview tab", async () => {
    vi.useFakeTimers();
    const snippetRequests: HighlightSnippetsBody[] = [];
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          snippetRequests.push(
            typeof init?.body === "string" ? JSON.parse(init.body) : { snippets: [] },
          );
          return new Response(
            JSON.stringify({
              snippets: [
                {
                  status: "ok",
                  lines: [
                    '  <span class="hl-keyword">const</span> b = <span class="hl-attr">9</span>;',
                  ],
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return baseFetch(url, init);
      }),
    );

    const headLines = Array.from({ length: 8 }, (_, i) =>
      i === 7
        ? '  <span class="hl-keyword">const</span> b = <span class="hl-attr">2</span>;'
        : `// line ${i + 1}`,
    );
    renderPane(emptyReview, DIFF, {
      head: { blob: "head-blob", language: "typescript", lines: headLines },
    });

    act(() => openComposer("RIGHT", 8));
    const textarea = document.querySelector<HTMLTextAreaElement>(".comment-row.composer textarea")!;
    fireEvent.change(textarea, { target: { value: "```suggestion\n  const b = 9;\n```" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    const delCode = document.querySelector('tr[data-row-kind="del"] [data-excerpt-code]')!;
    expect(delCode.querySelector(".hl-keyword")?.textContent).toBe("const");
    expect(delCode.querySelector(".hl-attr")?.textContent).toBe("2");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });

    const addCode = document.querySelector('tr[data-row-kind="add"] [data-excerpt-code]')!;
    expect(addCode.querySelector(".hl-keyword")?.textContent).toBe("const");
    expect(addCode.querySelector(".hl-attr")?.textContent).toBe("9");
    expect(snippetRequests).toEqual([
      { snippets: [{ language: "typescript", text: "  const b = 9;" }] },
    ]);
    vi.useRealTimers();
  });
});
