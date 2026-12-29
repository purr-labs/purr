import { describe, expect, it } from "vitest";

import { markdownBlocks } from "./markdown.ts";

describe("markdownBlocks", () => {
  it("leaves out the block still being written, until the text is whole", () => {
    const text = "One.\n\nTwo is **not";
    expect(markdownBlocks(text, false)).toEqual(["One.\n"]);
    expect(markdownBlocks(text, true)).toEqual(["One.\n", "Two is **not"]);
    expect(markdownBlocks("One", false)).toEqual([]);
  });

  it("shows a list as its items are done", () => {
    const text = "Before.\n\n- one\n- two\n- thr";
    expect(markdownBlocks(text, false)).toEqual(["Before.\n", "- one\n- two"]);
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
