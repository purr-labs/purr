import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

import { queryClient } from "../queryClient.ts";
import { SuggestionBody, SuggestionDiff } from "./SuggestionDiff.tsx";
import { makeConversationComment, makeReview, renderWithData, resetUi } from "../test/fixtures.tsx";

afterEach(cleanup);

const rowsOf = (kind: "add" | "del"): string[] =>
  [...document.querySelectorAll(`tr.excerpt-${kind} .excerpt-code`)].map(
    (cell) => cell.textContent ?? "",
  );

describe("SuggestionDiff", () => {
  it("renders the anchored range as removed rows and the suggestion as added rows", () => {
    render(<SuggestionDiff removed={["const a = 1;"]} added={["const a = 2;"]} firstLine={7} />);
    expect(rowsOf("del")).toEqual(["const a = 1;"]);
    expect(rowsOf("add")).toEqual(["const a = 2;"]);
    expect(screen.getByText("Suggested change")).toBeTruthy();
  });

  it("numbers the removed rows from the range's first line", () => {
    render(<SuggestionDiff removed={["a", "b", "c"]} added={["z"]} firstLine={10} />);
    const numbers = [...document.querySelectorAll("tr.excerpt-del .excerpt-num")].map(
      (cell) => cell.textContent,
    );
    expect(numbers).toEqual(["10", "11", "12"]);
    // Added lines exist in no revision yet — no number to show.
    expect(document.querySelector("tr.excerpt-add .excerpt-num")?.textContent).toBe("");
  });

  it("renders every line of a multi-line suggestion, in order", () => {
    render(<SuggestionDiff removed={["old"]} added={["if (a) {", "  b();", "}"]} />);
    expect(rowsOf("add")).toEqual(["if (a) {", "  b();", "}"]);
  });

  it("says so when the suggestion is empty (a deletion)", () => {
    render(<SuggestionDiff removed={["doomed"]} added={[]} />);
    expect(rowsOf("del")).toEqual(["doomed"]);
    expect(rowsOf("add")).toEqual([]);
    expect(screen.getByText(/deleting the line/)).toBeTruthy();
  });

  it("renders only the proposal when the anchored range can't be resolved", () => {
    render(<SuggestionDiff removed={[]} added={["new line"]} />);
    expect(rowsOf("del")).toEqual([]);
    expect(rowsOf("add")).toEqual(["new line"]);
  });

  it("does not claim to be deleting 'the line(s) above' when there are none", () => {
    // Both sides empty: an empty fence on a thread whose range purr couldn't
    // resolve. The copy may describe the proposal, never a phantom removed side.
    render(<SuggestionDiff removed={[]} added={[]} />);
    expect(screen.queryByText(/line\(s\) above/)).toBeNull();
    expect(screen.getByText(/purr can't show here/)).toBeTruthy();
  });

  it("links the comment on github.com instead of offering a Commit button", () => {
    render(
      <SuggestionDiff removed={["a"]} added={["b"]} url="https://github.com/o/r/pull/1#d_r1" />,
    );
    // Applying a suggestion has no public API — purr never pretends it can.
    expect(screen.queryByText(/Commit suggestion/)).toBeNull();
    const link = screen.getByRole("link", { name: "Apply on github.com" });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/pull/1#d_r1");
  });

  it("says nothing about applying when the comment has no URL yet (pending/offline)", () => {
    render(<SuggestionDiff removed={["a"]} added={["b"]} />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("renders suggestion content as TEXT, never as markup", () => {
    const hostile = '<img src=x onerror="alert(1)"> **not bold**';
    render(<SuggestionDiff removed={["safe"]} added={[hostile]} />);
    expect(rowsOf("add")).toEqual([hostile]);
    expect(document.querySelector("tr.excerpt-add img")).toBeNull();
    expect(document.querySelector("tr.excerpt-add strong")).toBeNull();
  });
});

describe("SuggestionBody", () => {
  it("interleaves prose and the mini diff, in source order", () => {
    renderWithData(
      <SuggestionBody
        text={"nit: rename it\n\n```suggestion\nconst better = 1;\n```\n\nthanks!"}
        removed={["const worse = 1;"]}
      />,
    );
    const body = document.querySelector(".comment-body")!;
    const prose = [...body.querySelectorAll(".comment-prose")].map((node) => node.textContent);
    expect(prose).toEqual(["nit: rename it", "thanks!"]);
    expect(rowsOf("del")).toEqual(["const worse = 1;"]);
    expect(rowsOf("add")).toEqual(["const better = 1;"]);
    // Order: prose, table, prose.
    const kinds = [...body.children].map((node) => node.className);
    expect(kinds).toEqual(["comment-prose", "suggestion", "comment-prose"]);
  });

  it("renders a CRLF body (github.com's own) the same as an LF one", () => {
    renderWithData(
      <SuggestionBody
        text={"nit: rename it\r\n\r\n```suggestion\r\nconst better = 1;\r\n```"}
        removed={["const worse = 1;"]}
      />,
    );
    expect(rowsOf("del")).toEqual(["const worse = 1;"]);
    expect(rowsOf("add")).toEqual(["const better = 1;"]);
    expect(
      [...document.querySelectorAll(".comment-prose")].map((node) => node.textContent),
    ).toEqual(["nit: rename it"]);
  });

  it("renders each of several suggestion blocks against the same anchored range", () => {
    renderWithData(
      <SuggestionBody
        text={"```suggestion\none\n```\nor:\n```suggestion\ntwo\n```"}
        removed={["current"]}
      />,
    );
    expect(document.querySelectorAll("table.suggestion-diff").length).toBe(2);
    expect(rowsOf("del")).toEqual(["current", "current"]);
    expect(rowsOf("add")).toEqual(["one", "two"]);
  });

  it("still renders prose markdown through the app's pipeline", () => {
    renderWithData(<SuggestionBody text={"see **this**\n```suggestion\nx\n```"} removed={["y"]} />);
    expect(document.querySelector(".comment-prose strong")?.textContent).toBe("this");
  });

  it("renders an image in the prose beside a suggestion, and NOT inside one", () => {
    // The attachments layer taught `markdown()` the `![alt](url)` rule; prose
    // segments run through that same pipeline, while a suggestion's lines are
    // text in a `<td>` — an image marker inside the fence stays literal.
    renderWithData(
      <SuggestionBody
        text={"![shot](https://example.com/a.png)\n\n```suggestion\n![not an image](x.png)\n```"}
        removed={["y"]}
      />,
    );
    const image = document.querySelector(".comment-prose img");
    expect(image?.getAttribute("src")).toBe("https://example.com/a.png");
    expect(document.querySelector("table.suggestion-diff img")).toBeNull();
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
              snippets: [
                { status: "ok", lines: ['<span class="hljs-keyword">const</span> x = 1;'] },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}");
      }),
    );

    renderWithData(
      <SuggestionBody text={"```ts\nconst x = 1;\n```\n```suggestion\nz\n```"} removed={["y"]} />,
      { client: queryClient },
    );
    const fence = document.querySelector(".comment-prose pre > code.hl-fence")!;
    expect(fence).not.toBeNull();
    expect(fence.textContent).toBe("const x = 1;\n");
    await waitFor(() => {
      expect(fence.querySelector(".hljs-keyword")?.textContent).toBe("const");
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
  it("resolves a prose mention using THIS PR's own participant data, not just the well-known-bots list", () => {
    resetUi();
    renderWithData(<SuggestionBody text={"cc @claude\n```suggestion\nz\n```"} removed={["y"]} />, {
      review: makeReview({
        conversation: [makeConversationComment({ author: "claude", authorIsBot: false })],
      }),
    });
    const mentionLink = document.querySelector(".comment-prose a.mention-link");
    expect(mentionLink?.textContent).toBe("@claude");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/claude");
  });
});
