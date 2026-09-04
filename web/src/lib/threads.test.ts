import { describe, expect, it } from "vitest";

import { makeComment, makeThread } from "../test/fixtures.tsx";
import {
  commentCountFor,
  groupThreads,
  pendingCommentCount,
  threadAnchorLine,
  threadsAt,
} from "./threads.ts";

describe("thread grouping", () => {
  it("groups a file's threads by side and anchor line", () => {
    const threads = [
      makeThread({ id: "T1", path: "a.ts", line: 3, side: "RIGHT" }),
      makeThread({ id: "T2", path: "a.ts", line: 3, side: "RIGHT" }),
      makeThread({ id: "T3", path: "a.ts", line: 3, side: "LEFT" }),
      makeThread({ id: "T4", path: "b.ts", line: 3, side: "RIGHT" }),
    ];
    const groups = groupThreads(threads, "a.ts");
    expect(threadsAt(groups, "RIGHT", 3).map((thread) => thread.id)).toEqual(["T1", "T2"]);
    expect(threadsAt(groups, "LEFT", 3).map((thread) => thread.id)).toEqual(["T3"]);
    expect(threadsAt(groups, "RIGHT", 4)).toEqual([]);
  });

  it("anchors a multi-line thread at its END line", () => {
    const range = makeThread({ id: "T1", line: 9, startLine: 4 });
    const groups = groupThreads([range], "src/widget.ts");
    expect(threadsAt(groups, "RIGHT", 9)).toHaveLength(1);
    expect(threadsAt(groups, "RIGHT", 4)).toHaveLength(0);
  });

  it("falls back to originalLine for outdated threads, dropping unplaceable ones", () => {
    const outdated = makeThread({ id: "T1", line: null, originalLine: 6, isOutdated: true });
    expect(threadAnchorLine(outdated)).toBe(6);
    const groups = groupThreads([outdated], "src/widget.ts");
    expect(threadsAt(groups, "RIGHT", 6).map((thread) => thread.id)).toEqual(["T1"]);

    const unplaceable = makeThread({ id: "T2", line: null, originalLine: null });
    expect(groupThreads([unplaceable], "src/widget.ts").size).toBe(0);
  });

  it("counts pending comments across all threads", () => {
    const threads = [
      makeThread({
        comments: [makeComment({ pending: true }), makeComment({ id: "c2", pending: false })],
      }),
      makeThread({ id: "T2", comments: [makeComment({ id: "c3", pending: true })] }),
    ];
    expect(pendingCommentCount(threads)).toBe(2);
    expect(pendingCommentCount([])).toBe(0);
  });

  it("counts a file's comments for the file-pane badge", () => {
    const threads = [
      makeThread({ path: "a.ts", comments: [makeComment(), makeComment({ id: "c2" })] }),
      makeThread({ id: "T2", path: "b.ts" }),
    ];
    expect(commentCountFor(threads, "a.ts")).toBe(2);
    expect(commentCountFor(threads, "b.ts")).toBe(1);
    expect(commentCountFor(threads, "c.ts")).toBe(0);
  });
});
