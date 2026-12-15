import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { Profiler, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  diffKey,
  diffPrefix,
  highlightKey,
  marksKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeMarks,
  makeRangeView,
  makeSession,
  resetUi,
  seedRangeView,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const testMarksKey = (scope: string) => marksKey(fixtureRef, "unbound", scope, "hidden");

const diff = {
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
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "",
          oldStart: 1,
          newStart: 1,
          lines: [
            {
              type: "context",
              oldNumber: 1,
              newNumber: 1,
              text: "// one",
            },
            {
              type: "del",
              oldNumber: 2,
              newNumber: null,
              text: "const value = 1;",
            },
            {
              type: "add",
              oldNumber: null,
              newNumber: 2,
              text: "const value = 2;",
            },
          ],
        },
      ],
    },
  ],
};

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

const cell = (): HTMLElement =>
  document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:2"] td.code')!;

describe("server-side diff row highlighting", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/highlight?")) {
        return new Promise(() => {});
      }
      if (url.includes("/marks")) {
        return Promise.resolve(
          new Response(JSON.stringify(makeMarks({}, { mode: "hidden" })), { status: 200 }),
        );
      }
      if (url.includes("/blob?")) {
        const rev = new URL(url, "http://localhost").searchParams.get("rev") ?? "";
        const lines = rev === "base-sha" ? ["# title", "old readme"] : ["# title", "new readme"];
        return Promise.resolve(
          new Response(
            JSON.stringify({
              repoPath: fixtureRef.repoPath,
              rev,
              oid: `blob-${rev}`,
              path: "README.md",
              content: `${lines.join("\n")}\n`,
              lines,
              totalLines: lines.length,
              binary: false,
              size: 20,
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession({ mode: "hidden" }));
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), makeMarks({}, { mode: "hidden" }));
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), diff);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders plain text until the server's highlighting arrives, then its HTML, at the same height", async () => {
    const session = makeSession();
    const { base, head } = { base: session.base, head: session.head };
    render(<DiffPane />, { wrapper });
    expect(cell().querySelector('[class*="hl-"]')).toBeNull();
    expect(cell().textContent).toContain("const value = 2;");
    act(() => {
      client.setQueryData(highlightKey(fixtureRef, "h", head, "src/widget.ts"), {
        blob: "h",
        language: "typescript",
        lines: [
          '<span class="hl-comment">// one</span>',
          '<span class="hl-keyword">const</span> value = 2;',
        ],
      });
      client.setQueryData(highlightKey(fixtureRef, "b", base, "src/widget.ts"), {
        blob: "b",
        language: "typescript",
        lines: [
          '<span class="hl-comment">// one</span>',
          '<span class="hl-keyword">const</span> value = 1;',
        ],
      });
    });
    await vi.waitFor(() => expect(cell().querySelector(".hl-keyword")).toBeTruthy());
    // Intraline marks still merge in.
    expect(cell().querySelector("mark")).toBeTruthy();
  });

  it("swaps the highlighting in after the render that received it, in a deferred one", async () => {
    const session = makeSession();
    // Whether the row showed highlighting at each commit, from the arrival on.
    const commits: boolean[] = [];
    let recording = false;
    render(
      <Profiler
        id="pane"
        onRender={() => {
          if (recording) commits.push(cell().querySelector(".hl-keyword") !== null);
        }}
      >
        <DiffPane />
      </Profiler>,
      { wrapper },
    );
    recording = true;
    await act(async () => {
      client.setQueryData(highlightKey(fixtureRef, "h", session.head, "src/widget.ts"), {
        blob: "h",
        language: "typescript",
        lines: [
          '<span class="hl-comment">// one</span>',
          '<span class="hl-keyword">const</span> value = 2;',
        ],
      });
      // The query cache notifies its observers on a timer.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The arrival's own (blocking) render commits the rows untouched; the swap,
    // which re-renders every mounted row, lands in a later, deferred render.
    expect(commits[0]).toBe(false);
    expect(commits.at(-1)).toBe(true);
  });

  it("never shows the previous file's highlighting on the next file's rows", async () => {
    const session = makeSession();
    const readme = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          ...diff.files[0]!,
          oldPath: "README.md",
          path: "README.md",
          oldBlob: "readme-b",
          newBlob: "readme-h",
          displayPath: "README.md",
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: [
                { type: "context", oldNumber: 1, newNumber: 1, text: "# title" },
                { type: "del", oldNumber: 2, newNumber: null, text: "old readme" },
                { type: "add", oldNumber: null, newNumber: 2, text: "new readme" },
              ],
            },
          ],
        },
      ],
    };
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "README.md", 3, true), readme);
    const highlight = (path: string, blob: string, rev: string, lines: string[]): void => {
      client.setQueryData(highlightKey(fixtureRef, blob, rev, path), {
        blob,
        language: "x",
        lines,
      });
    };
    highlight("src/widget.ts", "b", session.base, ["// one", "const value = 1;"]);
    highlight("src/widget.ts", "h", session.head, ["// one", "const value = 2;"]);
    highlight("README.md", "readme-b", session.base, ["# title", "old readme"]);
    highlight("README.md", "readme-h", session.head, ["# title", "new readme"]);
    // Every commit's text of README's added line, once README's table is up.
    const seen: string[] = [];
    render(
      <Profiler
        id="pane"
        onRender={() => {
          const added = document.querySelector(
            'table[data-path="README.md"] tr[data-right-key="RIGHT:2"] td.code',
          );
          if (added) seen.push(added.textContent ?? "");
        }}
      >
        <DiffPane />
      </Profiler>,
      { wrapper },
    );
    expect(cell().textContent).toContain("const value = 2;");
    await act(async () => {
      useUi.setState({ path: "README.md" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((text) => !text.includes("new readme"))).toEqual([]);
  });

  it("uses the server's HTML for a diff row", async () => {
    const session = makeSession();
    render(<DiffPane />, { wrapper });
    expect(cell().textContent).toContain("const value = 2;");
    act(() => {
      client.setQueryData(highlightKey(fixtureRef, "h", session.head, "src/widget.ts"), {
        blob: "h",
        language: "typescript",
        lines: [
          '<span class="hl-comment">// one</span>',
          '<span class="hl-keyword">const</span> value = 2;',
        ],
      });
    });
    await vi.waitFor(() => expect(cell().querySelector(".hl-keyword")).toBeTruthy());
  });
});

const keyword = (text: string): string => `<span class="hl-keyword">${text}</span>`;
const codeOf = (key: string): HTMLElement =>
  document.querySelector<HTMLElement>(
    `tr[data-${key.startsWith("LEFT") ? "left" : "right"}-key="${key}"] td.code`,
  )!;

describe("server highlighting is used only for the blob the diff shows", () => {
  /** The diff with each side's blob oid, as the server names them. */
  const withBlobs = {
    ...diff,
    files: [{ ...diff.files[0]!, oldBlob: "base-blob", newBlob: "head-blob" }],
  };
  /** Answers /highlight by rev with the given payload blob; everything else pends or is empty. */
  const serve = (blobByRev: Record<string, string>): void => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/diff?")) return new Promise(() => {});
      if (url.includes("/highlight?")) {
        const rev = new URL(url, "http://localhost").searchParams.get("rev") ?? "";
        const blob = blobByRev[rev];
        if (blob === undefined) return new Promise(() => {});
        const payload = { blob, language: "typescript", lines: [keyword("//"), keyword(rev)] };
        return Promise.resolve(new Response(JSON.stringify(payload), { status: 200 }));
      }
      if (url.includes("/marks")) {
        return Promise.resolve(
          new Response(JSON.stringify(makeMarks({}, { mode: "hidden" })), { status: 200 }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });
  };

  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      view: "unified",
    });
    client.setQueryData(sessionKey(fixtureRef), makeSession({ mode: "hidden" }));
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(testMarksKey("head"), makeMarks({}, { mode: "hidden" }));
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
      withBlobs,
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("ignores a payload whose blob is not the file's side blob", async () => {
    const session = makeSession();
    serve({ [session.base]: "base-blob", [session.head]: "some-other-blob" });
    render(<DiffPane />, { wrapper });
    // The base side's payload names the diff's own old blob: its row takes it.
    await vi.waitFor(() => expect(codeOf("LEFT:2").querySelector(".hl-keyword")).toBeTruthy());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(codeOf("RIGHT:2").querySelector(".hl-keyword")).toBeNull();
    expect(codeOf("RIGHT:2").textContent).toContain("const value = 2;");
  });

  it("a placeholder diff never shows another blob's highlighting", async () => {
    const session = makeSession();
    // The commit scope's head side is another blob; its diff never arrives, so
    // the pane keeps showing the head scope's diff as placeholder data.
    serve({ [session.base]: "base-blob", [session.head]: "head-blob", c1oid: "c1-blob" });
    const seen: string[] = [];
    render(
      <Profiler
        id="pane"
        onRender={() => {
          const added = codeOf("RIGHT:2");
          if (added) seen.push(added.innerHTML);
        }}
      >
        <DiffPane />
      </Profiler>,
      { wrapper },
    );
    await vi.waitFor(() => expect(codeOf("RIGHT:2").querySelector(".hl-keyword")).toBeTruthy());
    seen.length = 0;
    await act(async () => {
      useUi.setState({ scope: "c1oid" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(codeOf("RIGHT:2").textContent).toContain("const value = 2;");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((html) => html.includes("c1oid"))).toEqual([]);
  });

  it("keeps a since view's rows coloured when a push moves the view before the diff", async () => {
    const since = `since:${"5e".repeat(20)}`;
    const view = makeRangeView({ from: "c1oid", to: "head-sha", left: "tree-t" });
    seedRangeView(client, fixtureRef, since, view);
    client.setQueryData(diffKey(fixtureRef, "unbound", since, "src/widget.ts", 3, true), {
      ...withBlobs,
      revs: { left: "tree-t", right: "head-sha" },
    });
    useUi.setState({ scope: since });
    serve({ "tree-t": "base-blob", "head-sha": "head-blob", "new-head": "new-blob" });
    const colored: boolean[] = [];
    let recording = false;
    render(
      <Profiler
        id="pane"
        onRender={() => {
          if (recording) colored.push(codeOf("RIGHT:2").querySelector(".hl-keyword") !== null);
        }}
      >
        <DiffPane />
      </Profiler>,
      { wrapper },
    );
    await vi.waitFor(() => expect(codeOf("RIGHT:2").querySelector(".hl-keyword")).toBeTruthy());
    recording = true;
    // The push reaches the session and the view first; the file's diff (still
    // the old head's rows and blobs) refetches after.
    await act(async () => {
      client.setQueryData(sessionKey(fixtureRef), makeSession({ head: "new-head" }));
      seedRangeView(client, fixtureRef, since, { ...view, to: "new-head" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(colored.length).toBeGreaterThan(0);
    expect(colored.filter((shown) => !shown)).toEqual([]);
    const asked = vi
      .mocked(globalThis.fetch)
      .mock.calls.map(([input]) =>
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      )
      .filter((url) => url.includes("/highlight?") && url.includes("rev=new-head"));
    expect(asked).toEqual([]);
  });

  // The diff never waits for highlighting (a large blob's takes a while, and
  // the change is what the reader came for): a push's new rows land at once,
  // plain, and colour when their blob's highlighting arrives, asked for once.
  it("a diff refetched in place lands at once, and colours with one request", async () => {
    const session = makeSession();
    const color = (blob: string, rev: string, text: string): void => {
      client.setQueryData(highlightKey(fixtureRef, blob, rev, "src/widget.ts"), {
        blob,
        language: "typescript",
        lines: [keyword("//"), keyword(text)],
      });
    };
    color("base-blob", session.base, "one");
    color("head-blob", session.head, "two");
    // The push: the same file's diff, at a new head with a new blob.
    const pushed = {
      ...withBlobs,
      revs: { left: session.base, right: "new-head" },
      files: [
        {
          ...withBlobs.files[0]!,
          newBlob: "new-blob",
          hunks: [
            {
              ...withBlobs.files[0]!.hunks[0]!,
              lines: withBlobs.files[0]!.hunks[0]!.lines.map((line) =>
                line.type === "add" ? { ...line, text: "const value = 3;" } : line,
              ),
            },
          ],
        },
      ],
    };
    const asked: string[] = [];
    const release: { highlighting?: () => void } = {};
    const highlighted = new Promise<void>((resolve) => {
      release.highlighting = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      asked.push(url);
      if (url.includes("/diff?")) return new Response(JSON.stringify(pushed), { status: 200 });
      if (url.includes("/highlight?")) {
        await highlighted;
        const payload = {
          blob: "new-blob",
          language: "typescript",
          lines: [keyword("//"), keyword("three")],
        };
        return new Response(JSON.stringify(payload), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });
    render(<DiffPane />, { wrapper });
    expect(codeOf("RIGHT:2").querySelector(".hl-keyword")).toBeTruthy();
    await act(async () => {
      await client.invalidateQueries({ queryKey: diffPrefix(fixtureRef) });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // The new rows are up while their highlighting is still on its way.
    expect(codeOf("RIGHT:2").textContent).toContain("const value = 3;");
    expect(codeOf("RIGHT:2").querySelector(".hl-keyword")).toBeNull();
    await act(async () => {
      release.highlighting?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // Then the new blob's highlighting (its own text) is on the row.
    expect(codeOf("RIGHT:2").textContent).toContain("three");
    expect(asked.filter((url) => url.includes("/highlight"))).toHaveLength(1);
  });

  // The blob check alone would also keep another blob's lines off the rows;
  // this is the rule that placeholder data asks for no highlighting at all
  // (its blobs need not be what the new scope's revs name).
  it("a placeholder diff asks for no highlighting", async () => {
    const session = makeSession();
    serve({ [session.base]: "base-blob", [session.head]: "head-blob", c1oid: "c1-blob" });
    render(<DiffPane />, { wrapper });
    await vi.waitFor(() => expect(codeOf("RIGHT:2").querySelector(".hl-keyword")).toBeTruthy());
    await act(async () => {
      useUi.setState({ scope: "c1oid" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const asked = vi
      .mocked(globalThis.fetch)
      .mock.calls.map(([input]) =>
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      )
      .filter((url) => url.includes("/highlight?") && url.includes("rev=c1oid"));
    expect(asked).toEqual([]);
  });

  // Hiding whitespace shows a re-indented line as context. Its old side shows
  // the old file's highlighted line (old indentation), so its marks must be
  // laid out on that text: laid out on the new side's, every occurrence mark,
  // the one over a selection included, sat shifted by the indent difference.
  it("marks a re-indented context row's old side on its own text (split)", async () => {
    const session = makeSession();
    act(() => useUi.setState({ view: "split" }));
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true), {
      ...diff,
      files: [
        {
          ...diff.files[0]!,
          additions: 0,
          deletions: 0,
          hunks: [
            {
              header: "",
              oldStart: 1,
              newStart: 1,
              lines: [
                {
                  type: "context",
                  oldNumber: 1,
                  newNumber: 1,
                  text: "    run();",
                  oldText: "  run();",
                },
              ],
            },
          ],
        },
      ],
    });
    client.setQueryData(highlightKey(fixtureRef, "h", session.head, "src/widget.ts"), {
      blob: "h",
      language: "typescript",
      lines: ["    run();"],
    });
    client.setQueryData(highlightKey(fixtureRef, "b", session.base, "src/widget.ts"), {
      blob: "b",
      language: "typescript",
      lines: ["  run();"],
    });
    act(() =>
      useUi.setState({
        occurrence: { term: "run", wholeWord: true, slotKey: "1:run", at: null },
      }),
    );
    render(<DiffPane />, { wrapper });
    const left = (): HTMLElement =>
      document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:1"] [data-code-cell][data-side="LEFT"]',
      )!;
    await vi.waitFor(() => expect(left().querySelector("mark")).toBeTruthy());
    expect(left().textContent).toBe("  run();");
    const mark = left().querySelector("mark")!;
    expect(mark.textContent).toBe("run");
    // What precedes the mark in the cell: exactly the old indentation.
    const before = document.createRange();
    before.setStart(left(), 0);
    before.setEndBefore(mark);
    expect(before.toString()).toBe("  ");
  });
});
