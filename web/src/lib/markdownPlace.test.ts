// Where a match in a Markdown source is in its rendered text, through the renderer itself.
import {
  matchSpans,
  parseSearchQuery,
  plainQuery,
  splitLines,
  type SearchQuerySpec,
} from "@purr/search-query";
import { describe, expect, it } from "vitest";

import { markdownBlock, SOURCE_BLOCK_ATTR } from "../markdown.ts";
import { artifactBlocks, spanInSource, type ArtifactPlace } from "./artifactFind.ts";
import { markdownPlace } from "./markdownPlace.ts";

/** Every character a mark could be. */
const EVERY_PRIVATE = String.fromCharCode(...Array.from({ length: 0x1900 }, (_, i) => 0xe000 + i));

const OPTIONS = { repo: "octo/purr", labelVideoLinks: true };

const render = (source: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = markdownBlock(source, "doc", undefined, () => null, OPTIONS.repo, undefined, {
    labelVideoLinks: true,
    sourceBlocks: true,
  }).html;
  return root;
};

/** What search answers for `line` (from 1): its first match. */
const placeOn = (source: string, line: number, query: string | SearchQuerySpec): ArtifactPlace => {
  const text = splitLines(source)[line - 1]!;
  const [span] = matchSpans(parseSearchQuery(query), text, 1);
  if (!span) throw new Error(`nothing on line ${line}`);
  return { line, ...span };
};

/**
 * Where line `line`'s match is displayed: its line of text with the match in brackets, or, when it
 * isn't displayed, the text of the place gone to instead.
 */
const landing = (
  source: string,
  line: number,
  query: string | SearchQuerySpec = "retry",
  root = render(source),
): { match: string } | { around: string | undefined } => {
  const place = placeOn(source, line, query);
  const blocks = artifactBlocks(root);
  const { start } = spanInSource(source, place);
  const { match, around } = markdownPlace(source, start, root, blocks, OPTIONS);
  if (!match) return { around: around()?.toString().trim() };
  const { text } = blocks[match.block]!;
  const end = match.start + place.end - place.start;
  return {
    match: `${text.slice(0, match.start)}[${text.slice(match.start, end)}]${text.slice(end)}`,
  };
};

describe("markdownPlace", () => {
  it.each<[string, string, number[]]>([
    ["paragraphs", Array.from({ length: 6 }, () => "retry").join("\n\n"), [1, 3, 5, 7, 9, 11]],
    ["lines of one paragraph", "retry\\\nretry\\\nretry", [1, 2, 3]],
    ["lines of one fence", "```\nretry\nretry\nretry\n```", [2, 3, 4]],
    ["parts of one piece of raw HTML", "<p>retry</p>\n<p>retry</p>\n<p>retry</p>", [1, 2, 3]],
  ])("goes to the one of many equal %s that the source line is", (_name, source, lines) => {
    const root = render(source);
    const blocks = artifactBlocks(root);
    const found = lines.map((line) => {
      const { start } = spanInSource(source, placeOn(source, line, "retry"));
      return markdownPlace(source, start, root, blocks, OPTIONS).match?.block;
    });
    expect(found).toEqual(lines.map((_line, i) => i));
  });

  it.each<[string, string, number, string]>([
    ["the second line of a paragraph", "one retry\ntwo **retry** too", 2, "two [retry] too"],
    ["after a link whose address matches", "[a](http://x/b) then retry", 1, "a then [retry]"],
    ["a word after a reference to a private character", "&#xE000; retry", 1, "\ue000 [retry]"],
    ["a word partly bold", "say re**try** or retry", 1, "say retry or [retry]"],
    [
      "a heading after frontmatter",
      "---\ntitle: x\n---\n\n## The retry\n\nretry",
      5,
      "The [retry]",
    ],
    ["frontmatter itself", "---\ntitle: retry\n---\n\nretry", 2, "title: [retry]"],
    ["a tight list item", "- retry a\n- retry b\n  - retry c\n- retry d", 3, "[retry] c"],
    ["a tight item's own line", "- retry a\n  retry b\n  - retry c", 2, "[retry] b"],
    [
      "text after a fence in a tight item",
      "- a\n  ```\n  retry x\n  ```\n  retry y",
      5,
      "[retry] y",
    ],
    ["a loose list item", "1. retry a\n\n2. retry b\n\n   retry c", 5, "[retry] c"],
    ["a task", "- [ ] retry a\n- [x] retry b", 2, "[retry] b"],
    ["a line of a fence", "retry\n\n```ts\nretry(1);\n  retry(2);\n```", 5, "  [retry](2);"],
    ["indented code", "a\n\n    retry 1\n    retry 2", 4, "[retry] 2"],
    ["a quote", "> retry a\n>\n> retry b", 3, "[retry] b"],
    ["an alert", "> [!NOTE]\n> retry a\n> retry b", 3, "[retry] b"],
    ["a footnote", "retry[^1] a\n\n[^1]: retry b\n\nretry c", 3, "[retry] b ↩︎"],
    [
      "a line after a footnote",
      "a[^1]\n\n[^1]: retry b\n\nsee[^1] retry c",
      5,
      "see[1:1] [retry] c",
    ],
    [
      "a reference defined elsewhere",
      "[the docs][d] retry\n\n[d]: http://x",
      1,
      "the docs [retry]",
    ],
    ["an entity before it", "a &amp; b retry", 1, "a & b [retry]"],
    ["raw HTML", "<p>retry a</p>\n<p>retry b</p>\n\nretry c", 2, "[retry] b"],
    ["raw HTML after a comment", "retry\n\n<!-- x -->\n<p>retry b</p>\n\nretry c", 4, "[retry] b"],
    [
      "a summary",
      "<details>\n<summary>retry a</summary>\n\nretry b\n\n</details>\n\nretry c",
      2,
      "[retry] a",
    ],
    [
      "inside details",
      "<details>\n<summary>s</summary>\n\nretry b\n\n</details>\n\nretry c",
      4,
      "[retry] b",
    ],
  ])("finds %s", (_name, source, line, expected) => {
    expect(landing(source, line)).toEqual({ match: expected });
    // With Windows line ends too.
    expect(landing(source.replaceAll("\n", "\r\n"), line)).toEqual({ match: expected });
  });

  it("tells a table's cells apart, and the rows of equal ones", () => {
    const source = "| a | b |\n|---|---|\n| retry | x |\n| y | the retry |\n| retry | x |";
    expect(landing(source, 4)).toEqual({ match: "the [retry]" });
    const root = render(source);
    const blocks = artifactBlocks(root);
    const cellOf = (line: number): number | undefined =>
      markdownPlace(
        source,
        spanInSource(source, placeOn(source, line, "retry")).start,
        root,
        blocks,
        OPTIONS,
      ).match?.block;
    expect([cellOf(3), cellOf(5)]).toEqual([2, 6]);
    const same = "| a | b |\n|---|---|\n| no | no |\n| retry x | retry |";
    expect(landing(same, 4, "x")).toEqual({ match: "retry [x]" });
  });

  it("keeps a regex's and a whole word's place", () => {
    const source = "retrying retry\nretry";
    expect(landing(source, 1, { ...plainQuery("retry"), wholeWord: true })).toEqual({
      match: "retrying [retry]",
    });
    expect(landing(source, 2, { ...plainQuery("^r\\w+$"), regex: true })).toEqual({
      match: "[retry]",
    });
  });

  it.each<[string, string, number, string]>([
    ["a link's address", "one\n\nsee [the docs](http://retry.example)\n\nretry", 3, "see the docs"],
    ["an address beside its text", "[a](http://retry.example) retry", 1, "a retry"],
    ["an HTML comment", "one\n\n<!-- retry -->\n\ntwo", 3, "one"],
    ["a link's definition", "one\n\ntwo\n\n[d]: http://retry.example", 5, "two"],
    ["markup", "one\n\n<div title='retry'>two</div>", 3, "two"],
    // Search counts no line at a lone CR; the renderer does.
    ["an address below a lone CR", "a\rb\rc\n\n[d](http://retry.example)\n\nlast", 3, "d"],
    [
      "an address in a table's cell",
      "| a | b |\n|---|---|\n| first | [docs](https://retry.example) |\n| x | y |",
      3,
      "docs",
    ],
    [
      "a comment in a table's cell",
      "| a | b |\n|---|---|\n| first | two <!-- retry --> |",
      3,
      "two",
    ],
    // The mark can't be told from a character the text shows already.
    ["an address beside &#xE000;", "one\n\n&#xE000; [d](http://retry.example)", 3, "\ue000 d"],
    ["an address beside &#57344", "one\n\n<div>&#57344 <a href='retry'>d</a></div>", 3, "\ue000 d"],
    [
      "a word in a text with every private character",
      `one\n\n${EVERY_PRIVATE}retry`,
      3,
      `${EVERY_PRIVATE}retry`,
    ],
    ["a fence's language", "one\n\n```retry\ntwo\n```", 3, "two"],
  ])("goes to the block around %s, or the nearest", (_name, source, line, around) => {
    expect(landing(source, line)).toEqual({ around });
  });

  it("goes by the line where the mark makes another block of it", () => {
    const source = "see[^1]\n\n[^1]: note\n\nlast";
    expect(landing(source, 3, { ...plainQuery("^\\[\\^1\\]: "), regex: true })).toEqual({
      around: "note ↩︎",
    });
  });

  it("goes to the diagram shown in its source's place", () => {
    const source = "one\n\n```mermaid\nretry --> x\n```";
    const root = render(source);
    const pre = root.querySelector("pre")!;
    const diagram = document.createElement("div");
    diagram.textContent = "the diagram";
    pre.before(diagram);
    pre.hidden = true;
    expect(landing(source, 4, "retry", root)).toEqual({ around: "the diagram" });
  });

  it("finds a line an image's notice shares", () => {
    const source = "![x](http://a/b.png) retry";
    const root = render(source);
    const notice = document.createElement("span");
    notice.textContent = "Image from a";
    root.querySelector("img")!.after(notice);
    expect(landing(source, 1, "retry", root)).toEqual({ match: "Image from a [retry]" });
  });
});

describe("source blocks", () => {
  const FAKES = [
    `<p ${SOURCE_BLOCK_ATTR}="0 0 1">a</p>`,
    `<p ${SOURCE_BLOCK_ATTR}="9 9 9" data-purr-source="1-abc">a</p>`,
    `x <b ${SOURCE_BLOCK_ATTR}="0 0 1" data-purr-source="">a</b>`,
  ];

  it("can't be set or replaced by the author", () => {
    const root = render(["one", ...FAKES].join("\n\n"));
    expect(
      [...root.querySelectorAll(`[${SOURCE_BLOCK_ATTR}]`)].map((element) =>
        element.getAttribute(SOURCE_BLOCK_ATTR),
      ),
    ).toEqual(["0 0 1", "1 2 3", "2 4 5", "3 6 7"]);
    expect(root.innerHTML).not.toContain("data-purr-source");
  });

  it("are only where they are asked for", () => {
    const { html } = markdownBlock(["one", "```\nx\n```", ...FAKES].join("\n\n"), "doc");
    expect(html).not.toContain(SOURCE_BLOCK_ATTR);
  });
});
