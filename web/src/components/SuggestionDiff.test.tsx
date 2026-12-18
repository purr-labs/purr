import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type {
  HighlightPayload,
  HighlightSnippetsBody,
  HighlightSnippetsPayload,
} from "@purr/api-types";

import { useUi } from "../store.ts";
import { queryClient } from "../queryClient.ts";
import { highlightKey, highlightSnippetKey } from "../queries/keys.ts";
import { SuggestionBody, SuggestionDiff, suggestionRecipe } from "./SuggestionDiff.tsx";
import {
  clientOnOrigin,
  fixtureRef,
  makeConversationComment,
  makeReview,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";

afterEach(cleanup);

const rowsOf = (kind: "add" | "del"): string[] =>
  [...document.querySelectorAll(`tr[data-row-kind="${kind}"] [data-excerpt-code]`)].map(
    (cell) => cell.textContent ?? "",
  );

describe("SuggestionDiff", () => {
  it("renders the anchored range as removed rows and the suggestion as added rows", () => {
    renderWithData(
      <SuggestionDiff
        anchor={{ lines: ["const a = 1;"], firstLine: 7 }}
        added={["const a = 2;"]}
      />,
    );
    expect(rowsOf("del")).toEqual(["const a = 1;"]);
    expect(rowsOf("add")).toEqual(["const a = 2;"]);
    expect(screen.getByText("Suggested change")).toBeTruthy();
  });

  it("numbers the removed rows from the range's first line", () => {
    renderWithData(
      <SuggestionDiff anchor={{ lines: ["a", "b", "c"], firstLine: 10 }} added={["z"]} />,
    );
    const numbers = [
      ...document.querySelectorAll('tr[data-row-kind="del"] [data-excerpt-num]'),
    ].map((cell) => cell.textContent);
    expect(numbers).toEqual(["10", "11", "12"]);
    // Added lines exist in no revision yet — no number to show.
    expect(document.querySelector('tr[data-row-kind="add"] [data-excerpt-num]')?.textContent).toBe(
      "",
    );
  });

  it("renders every line of a multi-line suggestion, in order", () => {
    renderWithData(
      <SuggestionDiff
        anchor={{ lines: ["old"], firstLine: 1 }}
        added={["if (a) {", "  b();", "}"]}
      />,
    );
    expect(rowsOf("add")).toEqual(["if (a) {", "  b();", "}"]);
  });

  it("says so when the suggestion is empty (a deletion)", () => {
    renderWithData(<SuggestionDiff anchor={{ lines: ["doomed"], firstLine: 1 }} added={[]} />);
    expect(rowsOf("del")).toEqual(["doomed"]);
    expect(rowsOf("add")).toEqual([]);
    expect(screen.getByText(/deleting the line/)).toBeTruthy();
  });

  it("renders only the proposal when the anchored range can't be resolved", () => {
    renderWithData(<SuggestionDiff anchor={{ lines: [], firstLine: null }} added={["new line"]} />);
    expect(rowsOf("del")).toEqual([]);
    expect(rowsOf("add")).toEqual(["new line"]);
  });

  it("does not claim to be deleting 'the line(s) above' when there are none", () => {
    // Both sides empty: an empty fence on a thread whose range purr couldn't
    // resolve. The copy may describe the proposal, never a phantom removed side.
    renderWithData(<SuggestionDiff anchor={{ lines: [], firstLine: null }} added={[]} />);
    expect(screen.queryByText(/line\(s\) above/)).toBeNull();
    expect(screen.getByText(/purr can't show here/)).toBeTruthy();
  });

  it("links the comment on github.com instead of offering a Commit button", () => {
    renderWithData(
      <SuggestionDiff
        anchor={{ lines: ["a"], firstLine: 1 }}
        added={["b"]}
        url="https://github.com/o/r/pull/1#d_r1"
      />,
    );
    // Applying a suggestion has no public API — purr never pretends it can.
    expect(screen.queryByText(/Commit suggestion/)).toBeNull();
    const link = screen.getByRole("link", { name: "Apply on GitHub" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/pull/1#d_r1");
  });

  it("says nothing about applying when the comment has no URL yet (pending/offline)", () => {
    renderWithData(<SuggestionDiff anchor={{ lines: ["a"], firstLine: 1 }} added={["b"]} />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("renders suggestion content as TEXT, never as markup", () => {
    const hostile = '<img src=x onerror="alert(1)"> **not bold**';
    renderWithData(<SuggestionDiff anchor={{ lines: ["safe"], firstLine: 1 }} added={[hostile]} />);
    expect(rowsOf("add")).toEqual([hostile]);
    expect(document.querySelector('tr[data-row-kind="add"] img')).toBeNull();
    expect(document.querySelector('tr[data-row-kind="add"] strong')).toBeNull();
  });

  it("uses zero-specificity :where(td) in table cell defaults so sign keeps paddingInline: 1", () => {
    const raw = suggestionRecipe.raw();
    expect(raw.table["& :where(td)"]).toMatchObject({ paddingInline: "3" });
    expect(raw.table).not.toHaveProperty("& td");
    expect(raw.sign).toMatchObject({ paddingInline: "1" });
  });
});

describe("SuggestionBody footnotes", () => {
  it("a footnote click in prose stays in the block: no hash change, the PR stays open", () => {
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"see[^1]\n\n[^1]: the note\n\n```suggestion\nconst better = 1;\n```"}
        anchor={{ lines: ["const worse = 1;"], firstLine: 1 }}
      />,
    );
    window.location.hash = "";
    const before = useUi.getState();
    const ref = document.querySelector("[data-suggestion-prose] sup a")!;
    expect(fireEvent.click(ref)).toBe(false); // preventDefault was called
    expect(window.location.hash).toBe("");
    expect(useUi.getState()).toBe(before);
  });
});

describe("SuggestionBody", () => {
  it("interleaves prose and the mini diff, in source order", () => {
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"nit: rename it\n\n```suggestion\nconst better = 1;\n```\n\nthanks!"}
        anchor={{ lines: ["const worse = 1;"], firstLine: 1 }}
      />,
    );
    const body = document.querySelector("[data-suggestion-body]")!;
    const prose = [...body.querySelectorAll("[data-suggestion-prose]")].map(
      (node) => node.textContent,
    );
    expect(prose).toEqual(["nit: rename it", "thanks!"]);
    expect(rowsOf("del")).toEqual(["const worse = 1;"]);
    expect(rowsOf("add")).toEqual(["const better = 1;"]);
    // Order: prose, table, prose.
    const kinds = [...body.children].map((node) =>
      node.hasAttribute("data-suggestion-prose")
        ? "prose"
        : node.hasAttribute("data-suggestion")
          ? "suggestion"
          : "other",
    );
    expect(kinds).toEqual(["prose", "suggestion", "prose"]);
  });

  it("renders a CRLF body (github.com's own) the same as an LF one", () => {
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"nit: rename it\r\n\r\n```suggestion\r\nconst better = 1;\r\n```"}
        anchor={{ lines: ["const worse = 1;"], firstLine: 1 }}
      />,
    );
    expect(rowsOf("del")).toEqual(["const worse = 1;"]);
    expect(rowsOf("add")).toEqual(["const better = 1;"]);
    expect(
      [...document.querySelectorAll("[data-suggestion-prose]")].map((node) => node.textContent),
    ).toEqual(["nit: rename it"]);
  });

  it("renders each of several suggestion blocks against the same anchored range", () => {
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"```suggestion\none\n```\nor:\n```suggestion\ntwo\n```"}
        anchor={{ lines: ["current"], firstLine: 1 }}
      />,
    );
    expect(document.querySelectorAll("table[data-suggestion-diff]").length).toBe(2);
    expect(rowsOf("del")).toEqual(["current", "current"]);
    expect(rowsOf("add")).toEqual(["one", "two"]);
  });

  it("still renders prose markdown through the app's pipeline", () => {
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"see **this**\n```suggestion\nx\n```"}
        anchor={{ lines: ["y"], firstLine: 1 }}
      />,
    );
    expect(document.querySelector("[data-suggestion-prose] strong")?.textContent).toBe("this");
  });

  it("renders an image in the prose beside a suggestion, and NOT inside one", () => {
    // The attachments layer taught `markdown()` the `![alt](url)` rule; prose
    // segments run through that same pipeline, while a suggestion's lines are
    // text in a `<td>` — an image marker inside the fence stays literal.
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"![shot](https://example.com/a.png)\n\n```suggestion\n![not an image](x.png)\n```"}
        anchor={{ lines: ["y"], firstLine: 1 }}
      />,
    );
    const image = document.querySelector("[data-suggestion-prose] img");
    expect(image?.getAttribute("alt")).toBe("shot");
    // An absolute image has no source until the server's disposition for it is in.
    expect(image?.hasAttribute("src")).toBe(false);
    expect(document.querySelector("table[data-suggestion-diff] img")).toBeNull();
    expect(rowsOf("add")).toEqual(["![not an image](x.png)"]);
  });

  it("leaves a plain code fence in the prose as a code block and highlights it via useFenceHighlight", async () => {
    resetUi();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/highlight/snippets")) {
          return new Response(
            JSON.stringify({
              snippets: [{ status: "ok", lines: ['<span class="hl-keyword">const</span> x = 1;'] }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}");
      }),
    );

    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"```ts\nconst x = 1;\n```\n```suggestion\nz\n```"}
        anchor={{ lines: ["y"], firstLine: 1 }}
      />,
      { client: queryClient },
    );
    const fence = document.querySelector("[data-suggestion-prose] pre > code.hl-fence")!;
    expect(fence).not.toBeNull();
    expect(fence.textContent).toBe("const x = 1;\n");
    await waitFor(() => {
      expect(fence.querySelector(".hl-keyword")?.textContent).toBe("const");
    });
    expect(rowsOf("add")).toEqual(["z"]);
  });

  // Regression coverage for the `resolveMentionUrl` argument `ProseSegment`
  // threads into `markdown()`: `claude` is a REAL, distinct human account
  // today, IN ADDITION to being a well-known bot login (verified live) —
  // with this PR's own confirmed data (a `claude` comment authored by a
  // real `User`, not a `Bot`) wired through, her mention must link to her
  // own profile, not the bot's `apps/claude` page. Removing the argument
  // from `SuggestionDiff.tsx`'s `ProseSegment` would fall back to the
  // well-known static list alone and wrongly produce `apps/claude` here.
  it("builds prose mentions and references on the Enterprise origin, and renders them as text with none", () => {
    for (const [origin, hrefs] of [
      [
        "https://ghe.example:8443",
        ["https://ghe.example:8443/octocat", "https://ghe.example:8443/cli/cli/issues/9"],
      ],
      [undefined, []],
    ] as const) {
      resetUi();
      const { unmount } = renderWithData(
        <SuggestionBody
          source="published"
          incarnation={null}
          text={"cc @octocat, see cli/cli#9\n```suggestion\nz\n```"}
          anchor={{ lines: ["y"], firstLine: 1 }}
        />,
        { client: clientOnOrigin(origin) },
      );
      const prose = document.querySelector("[data-suggestion-prose]");
      expect(prose?.textContent).toContain("cc @octocat, see cli/cli#9");
      expect([...(prose?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href"))).toEqual(
        hrefs,
      );
      unmount();
    }
  });

  it("resolves a prose mention using THIS PR's own participant data, not just the well-known-bots list", () => {
    resetUi();
    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={"cc @claude\n```suggestion\nz\n```"}
        anchor={{ lines: ["y"], firstLine: 1 }}
      />,
      {
        review: makeReview({
          conversation: [makeConversationComment({ author: "claude", authorIsBot: false })],
        }),
      },
    );
    const mentionLink = document.querySelector("[data-suggestion-prose] a.mention-link");
    expect(mentionLink?.textContent).toBe("@claude");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/claude");
  });
});

const parseSnippetsBody = (init?: RequestInit): HighlightSnippetsBody =>
  typeof init?.body === "string" ? JSON.parse(init.body) : { snippets: [] };

const jsonResponse = (
  payload: HighlightSnippetsPayload | HighlightPayload,
  status = 200,
): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("SuggestionDiff syntax highlighting", () => {
  it("renders escaped text first, then colours removed rows from the blob's highlight query by line number", async () => {
    resetUi();
    const gate = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.includes("/highlight?")) return gate.promise;
        return Promise.resolve(new Response("{}"));
      }),
    );

    const side = { blob: "blob-panel", rev: "head-sha", path: "src/components/Panel.tsx" };
    renderWithData(
      <SuggestionDiff
        anchor={{
          lines: ["const a = 1 < 2;", "return <Panel />;"],
          firstLine: 2,
          side,
        }}
        added={[]}
      />,
      { client: queryClient },
    );

    const delCells = [...document.querySelectorAll('tr[data-row-kind="del"] [data-excerpt-code]')];
    expect(delCells).toHaveLength(2);
    expect(delCells[0]?.innerHTML).toBe("const a = 1 &lt; 2;");
    expect(delCells[1]?.innerHTML).toBe("return &lt;Panel /&gt;;");

    await act(async () => {
      gate.resolve(
        jsonResponse({
          blob: "blob-panel",
          language: "tsx",
          lines: [
            "// line 1",
            '<span class="hl-keyword">const</span> a = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
            '<span class="hl-keyword">return</span> &lt;<span class="hl-tag">Panel</span> /&gt;;',
          ],
        }),
      );
      await gate.promise;
    });

    await waitFor(() => {
      expect(delCells[0]?.querySelector(".hl-keyword")?.textContent).toBe("const");
    });
    expect(delCells[0]?.innerHTML).toBe(
      '<span class="hl-keyword">const</span> a = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
    );
    expect(delCells[1]?.querySelector(".hl-tag")?.textContent).toBe("Panel");
  });

  it("highlights added rows as one snippet in the file's language (languageFor) and splits into lines", async () => {
    resetUi();
    const gate = Promise.withResolvers<Response>();
    const calls: { url: string; body: HighlightSnippetsBody }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          calls.push({ url, body: parseSnippetsBody(init) });
          return gate.promise;
        }
        return Promise.resolve(new Response("{}"));
      }),
    );

    renderWithData(
      <SuggestionDiff
        anchor={{
          lines: ["const oldVal = 1;"],
          firstLine: 5,
          path: "src/components/Panel.tsx",
        }}
        added={["const nextVal = 1 < 2;", "return <Panel />;"]}
      />,
      { client: queryClient },
    );

    const addCells = [...document.querySelectorAll('tr[data-row-kind="add"] [data-excerpt-code]')];
    expect(addCells).toHaveLength(2);
    expect(addCells[0]?.innerHTML).toBe("const nextVal = 1 &lt; 2;");
    expect(addCells[1]?.innerHTML).toBe("return &lt;Panel /&gt;;");

    expect(calls).toEqual([
      {
        url: "/api/pr/L1/highlight/snippets",
        body: {
          snippets: [
            {
              language: "tsx",
              text: "const nextVal = 1 < 2;\nreturn <Panel />;",
            },
          ],
        },
      },
    ]);

    await act(async () => {
      gate.resolve(
        jsonResponse({
          snippets: [
            {
              status: "ok",
              lines: [
                '<span class="hl-keyword">const</span> nextVal = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
                '<span class="hl-keyword">return</span> &lt;<span class="hl-tag">Panel</span> /&gt;;',
              ],
            },
          ],
        }),
      );
      await gate.promise;
    });

    await waitFor(() => {
      expect(addCells[0]?.querySelector(".hl-keyword")?.textContent).toBe("const");
    });
    expect(addCells[1]?.querySelector(".hl-tag")?.textContent).toBe("Panel");
    expect(rowsOf("add")).toEqual(["const nextVal = 1 < 2;", "return <Panel />;"]);
  });

  it("makes no highlight requests and keeps rows escaped for unsupported extensions without a blob side", () => {
    resetUi();
    const snippetCalls: HighlightSnippetsBody[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          snippetCalls.push(parseSnippetsBody(init));
        }
        return new Response("{}");
      }),
    );

    renderWithData(
      <SuggestionDiff
        anchor={{
          lines: ["const a = 1 < 2;"],
          firstLine: 1,
          path: "docs/notes.unknown",
        }}
        added={["const b = 2 > 1;"]}
      />,
      { client: queryClient },
    );
    expect(snippetCalls).toHaveLength(0);
    expect(document.querySelector('tr[data-row-kind="del"] [data-excerpt-code]')?.innerHTML).toBe(
      "const a = 1 &lt; 2;",
    );
    expect(document.querySelector('tr[data-row-kind="add"] [data-excerpt-code]')?.innerHTML).toBe(
      "const b = 2 &gt; 1;",
    );
  });

  it("keeps added rows escaped when the snippets route returns plain", async () => {
    resetUi();
    const snippetCalls: HighlightSnippetsBody[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/highlight/snippets")) {
          snippetCalls.push(parseSnippetsBody(init));
          return jsonResponse({ snippets: [{ status: "plain" }] });
        }
        return new Response("{}");
      }),
    );

    renderWithData(
      <SuggestionDiff
        anchor={{ lines: [], firstLine: null, path: "src/widget.ts" }}
        added={["const plainCode = 1 < 2;"]}
      />,
      { client: queryClient },
    );
    await waitFor(() => {
      expect(snippetCalls).toHaveLength(1);
    });
    expect(document.querySelector('tr[data-row-kind="add"] [data-excerpt-code]')?.innerHTML).toBe(
      "const plainCode = 1 &lt; 2;",
    );
  });

  it("keeps added rows escaped when the snippets route returns busy", async () => {
    vi.useFakeTimers();
    resetUi();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/highlight/snippets")) {
          return jsonResponse({ snippets: [{ status: "busy" }] });
        }
        return new Response("{}");
      }),
    );

    renderWithData(
      <SuggestionDiff
        anchor={{ lines: [], firstLine: null, path: "src/widget.ts" }}
        added={["const busyCode = 1 < 2;"]}
      />,
      { client: queryClient },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(document.querySelector('tr[data-row-kind="add"] [data-excerpt-code]')?.innerHTML).toBe(
      "const busyCode = 1 &lt; 2;",
    );
    vi.useRealTimers();
  });

  it("keeps malicious content inert in both the suggestion text and a forged server response", async () => {
    resetUi();
    const hostileText = '<img src=x onerror="alert(1)"><script>alert(1)</script>';
    const side = { blob: "blob-sec", rev: "head-sha", path: "src/widget.ts" };

    // Seed a forged blob highlight response and stub a forged snippet highlight response.
    queryClient.setQueryData(highlightKey(fixtureRef, side.blob, side.rev, side.path), {
      blob: side.blob,
      language: "typescript",
      lines: [
        '<img src=x onerror="alert(1)"><script>alert(1)</script><span class="hl-keyword toolbar-btn" onclick="alert(1)">const</span> oldVal = 1;',
      ],
    });
    queryClient.setQueryData(
      highlightSnippetKey("/api/pr/L1/highlight/snippets", "typescript", hostileText),
      {
        status: "ok",
        lines: [
          '<img src=x onerror="alert(1)"><script>alert(1)</script><span class="hl-keyword danger-zone" onclick="alert(1)">const</span> newVal = 2;',
        ],
      },
    );

    renderWithData(
      <SuggestionBody
        source="published"
        incarnation={null}
        text={`\`\`\`suggestion\n${hostileText}\n\`\`\``}
        anchor={{
          lines: [hostileText],
          firstLine: 1,
          side,
          path: side.path,
        }}
      />,
      { client: queryClient },
    );

    const table = document.querySelector("table[data-suggestion-diff]")!;
    expect(table.querySelector("script")).toBeNull();
    expect(table.querySelector("[onerror]")).toBeNull();
    expect(table.querySelector("[onclick]")).toBeNull();
    expect(table.querySelector(".toolbar-btn")).toBeNull();
    expect(table.querySelector(".danger-zone")).toBeNull();
    expect(table.querySelector('tr[data-row-kind="del"] .hl-keyword')?.textContent).toBe("const");
    expect(table.querySelector('tr[data-row-kind="add"] .hl-keyword')?.textContent).toBe("const");
  });
});
