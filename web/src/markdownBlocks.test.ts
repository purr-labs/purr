import { describe, expect, it } from "vitest";

import { markdownBlock, markdownBlocks } from "./markdown.ts";

const shown = (text: string, whole: boolean): string[] =>
  markdownBlocks(text, whole).map((block) => block.text);

describe("markdownBlocks", () => {
  it("shows the block still being written, with the marks it opened closed", () => {
    const text = "One.\n\nTwo is **not";
    expect(shown(text, false)).toEqual(["One.\n", "Two is **not**"]);
    expect(shown(text, true)).toEqual(["One.\n", "Two is **not"]);
    expect(shown("See `src/wid", false)).toEqual(["See `src/wid`"]);
    expect(shown("- one\n- *tw", false)).toEqual(["- one\n- *tw*"]);
    expect(shown("```ts\nconst a = **b", false)).toEqual(["```ts\nconst a = **b"]);
  });

  it("changes nothing in it that is not a mark", () => {
    for (const text of ["It costs $$5", "20~25 of them", "- > 25", "a_b and c", "if a <b and c"]) {
      expect(shown(text, false)).toEqual([text]);
    }
  });

  it("shows no address or image before it is all there", () => {
    expect(shown("See [the guide](https://exa", false)).toEqual(["See the guide"]);
    expect(shown("See ![a chart](https://exa", false)).toEqual(["See"]);
    expect(shown("**See ![a", false)).toEqual(["**See**"]);
  });

  it("changes nothing in code, nor in what comes before what is written", () => {
    for (const text of [
      "    const xs = [1, 2",
      "    if (![a, b",
      "    const x = `string",
      "- one:\n\n      const xs = [1, 2",
      "- one:\n\n      f(**a\n\n  and so",
    ]) {
      expect(shown(text, false)).toEqual([text]);
    }
    // Nor does a mark left open above it say what the last item is.
    expect(shown("- a `b\n- see [the", false)).toEqual(["- a `b\n- see the"]);
  });

  it("says which block is still being written, also when none of it is shown", () => {
    const unfinished = (text: string, whole = false): boolean[] =>
      markdownBlocks(text, whole).map((block) => block.unfinished);
    expect(unfinished("One.\n\nTwo")).toEqual([false, true]);
    expect(unfinished("One.\n\nTwo", true)).toEqual([false, false]);
    expect(unfinished("One.\n\n| a")).toEqual([false]);
  });

  it("has no link that leads anywhere in what is still being written", () => {
    const text = `[a](https://a.example/) https://b.example/ <a href="https://c.example/">c</a>[^1]

[^1]: Note.`;
    const linksIn = (unfinished: boolean): (string | null)[] => {
      const { html } = markdownBlock(text, "x", undefined, undefined, undefined, undefined, {
        unfinished,
      });
      const { body } = new DOMParser().parseFromString(html, "text/html");
      return [...body.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    };
    const whole = linksIn(false);
    expect(whole.length).toBeGreaterThan(3);
    expect(whole).not.toContain(null);
    expect(linksIn(true)).toEqual(whole.map(() => null));
  });

  it("leaves out what cannot be shown by half until it is done", () => {
    const diagram = "```mermaid\ngraph TD";
    expect(shown(`One.\n\n${diagram}`, false)).toEqual(["One.\n"]);
    expect(shown(`- one\n\n  ${diagram.replace("\n", "\n  ")}`, false)).toEqual(["- one\n"]);
    expect(shown(`${diagram}\n\`\`\`\n\nEnd`, false)).toEqual([`${diagram}\n\`\`\`\n`, "End"]);
    expect(shown("<details>\n<summary>Mo", false)).toEqual([]);
    // Until its second line it reads as text full of bars.
    expect(shown("| a | b", false)).toEqual([]);
    expect(shown("| a | b |\n| -", false)).toEqual([]);
    const bars = "|n| is its absolute value.\nIt is";
    expect(shown(bars, false)).toEqual([bars]);
    const table = "| a | b |\n| - | - |\n| 1 |";
    expect(shown(table, false)).toEqual([table]);
  });

  it("keeps a fence, and a list with several paragraphs, in one piece", () => {
    const fence = "```ts\na\n\nb\n```";
    const list = "- one\n\n  more\n- two";
    expect(shown(`${fence}\n\n${list}\n\nEnd.`, true)).toEqual([`${fence}\n`, `${list}\n`, "End."]);
  });

  it("a block that is done stays the same as more text comes", () => {
    const text = "# A\n\nOne `x`.\n\n1. a\n2. b\n\n> q\n\n| a |\n| - |\n| b |\n\nEnd.\n";
    let before: string[] = [];
    for (let length = 1; length <= text.length; length++) {
      const blocks = shown(text.slice(0, length), false);
      expect(blocks.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
      before = blocks;
    }
  });
});
