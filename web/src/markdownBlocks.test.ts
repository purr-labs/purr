import { describe, expect, it } from "vitest";

import { markdownBlocks } from "./markdown.ts";

describe("markdownBlocks", () => {
  it("shows the block still being written, with the marks it opened closed", () => {
    const text = "One.\n\nTwo is **not";
    expect(markdownBlocks(text, false)).toEqual(["One.\n", "Two is **not**"]);
    expect(markdownBlocks(text, true)).toEqual(["One.\n", "Two is **not"]);
    expect(markdownBlocks("See `src/wid", false)).toEqual(["See `src/wid`"]);
    expect(markdownBlocks("- one\n- *tw", false)).toEqual(["- one\n- *tw*"]);
    expect(markdownBlocks("```ts\nconst a = **b", false)).toEqual(["```ts\nconst a = **b"]);
  });

  it("changes nothing in it that is not a mark", () => {
    for (const text of ["It costs $$5", "20~25 of them", "- > 25", "a_b and c", "if a <b and c"]) {
      expect(markdownBlocks(text, false)).toEqual([text]);
    }
  });

  it("shows no address or image before it is all there", () => {
    expect(markdownBlocks("See [the guide](https://exa", false)).toEqual(["See the guide"]);
    expect(markdownBlocks("See ![a chart](https://exa", false)).toEqual(["See"]);
    expect(markdownBlocks("**See ![a", false)).toEqual(["**See**"]);
  });

  it("leaves out what cannot be shown by half until it is done", () => {
    const diagram = "```mermaid\ngraph TD";
    expect(markdownBlocks(`One.\n\n${diagram}`, false)).toEqual(["One.\n"]);
    expect(markdownBlocks(`- one\n\n  ${diagram.replace("\n", "\n  ")}`, false)).toEqual([
      "- one\n",
    ]);
    expect(markdownBlocks(`${diagram}\n\`\`\`\n\nEnd`, false)).toEqual([
      `${diagram}\n\`\`\`\n`,
      "End",
    ]);
    expect(markdownBlocks("<details>\n<summary>Mo", false)).toEqual([]);
    // Until its second line it reads as text full of bars.
    expect(markdownBlocks("| a | b", false)).toEqual([]);
    expect(markdownBlocks("| a | b |\n| -", false)).toEqual([]);
    const table = "| a | b |\n| - | - |\n| 1 |";
    expect(markdownBlocks(table, false)).toEqual([table]);
  });

  it("keeps a fence, and a list with several paragraphs, in one piece", () => {
    const fence = "```ts\na\n\nb\n```";
    const list = "- one\n\n  more\n- two";
    expect(markdownBlocks(`${fence}\n\n${list}\n\nEnd.`, true)).toEqual([
      `${fence}\n`,
      `${list}\n`,
      "End.",
    ]);
  });

  it("a block that is done stays the same as more text comes", () => {
    const text = "# A\n\nOne `x`.\n\n1. a\n2. b\n\n> q\n\n| a |\n| - |\n| b |\n\nEnd.\n";
    let before: string[] = [];
    for (let length = 1; length <= text.length; length++) {
      const blocks = markdownBlocks(text.slice(0, length), false);
      expect(blocks.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
      before = blocks;
    }
  });
});
