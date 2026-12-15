import { describe, expect, it } from "vitest";

import { toggleTaskLine } from "./taskList.ts";

describe("toggleTaskLine", () => {
  it("ticks and unticks the named line only", () => {
    expect(toggleTaskLine("- [ ] a\n- [ ] b", 1, true)).toBe("- [ ] a\n- [x] b");
    expect(toggleTaskLine("- [x] a\n- [X] b", 1, false)).toBe("- [x] a\n- [ ] b");
  });

  it("refuses a line already in the asked-for state", () => {
    expect(toggleTaskLine("- [ ] a\n- [ ] b", 1, false)).toBeNull();
    expect(toggleTaskLine("- [x] a", 0, true)).toBeNull();
  });

  it("keeps CRLF line endings", () => {
    expect(toggleTaskLine("- [ ] a\r\n- [ ] b\r\n", 0, true)).toBe("- [x] a\r\n- [ ] b\r\n");
  });

  it("counts a bare CR as a line break, as the renderer does", () => {
    // markdown-it numbers `a` as line 1 here; flipping by `\n` alone would tick `b`.
    expect(toggleTaskLine("x\r- [ ] a\n- [ ] b", 1, true)).toBe("x\r- [x] a\n- [ ] b");
  });

  it("handles nested, ordered, starred, plus and quoted items", () => {
    for (const [line, ticked] of [
      ["  - [ ] n", "  - [x] n"],
      ["1. [ ] o", "1. [x] o"],
      ["3) [ ] o", "3) [x] o"],
      ["> - [ ] q", "> - [x] q"],
      ["* [ ] s", "* [x] s"],
      ["+ [ ] p", "+ [x] p"],
      ["- - [ ] m", "- - [x] m"],
      ["1. - [ ] m", "1. - [x] m"],
      ["> 1. > - [ ] m", "> 1. > - [x] m"],
    ] as const) {
      expect(toggleTaskLine(line, 0, true)).toBe(ticked);
    }
  });

  it("ticks an item whose box starts the line after its marker's", () => {
    // `-\n  [ ] a` renders as a task whose paragraph starts on line 1.
    expect(toggleTaskLine("-\n  [ ] a", 1, true)).toBe("-\n  [x] a");
  });

  it("refuses a line that is not a task, or out of range", () => {
    expect(toggleTaskLine("text [ ] no", 0, true)).toBeNull();
    expect(toggleTaskLine("- [ ] a", 1, true)).toBeNull();
    expect(toggleTaskLine("- [ ] a", -1, true)).toBeNull();
  });
});
