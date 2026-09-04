import { describe, expect, it } from "vitest";

import { makeComment, makeFileThread, makeThread } from "../test/fixtures.tsx";
import {
  commentCountFor,
  commentSnippet,
  fileThreadsFor,
  groupThreads,
  pendingComments,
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

  it("counts a file's comments for the file-pane badge, file-level threads included", () => {
    const threads = [
      makeThread({ path: "a.ts", comments: [makeComment(), makeComment({ id: "c2" })] }),
      makeThread({ id: "T2", path: "b.ts" }),
      makeFileThread({ path: "a.ts", comments: [makeComment({ id: "c3" })] }),
    ];
    expect(commentCountFor(threads, "a.ts")).toBe(3);
    expect(commentCountFor(threads, "b.ts")).toBe(1);
    expect(commentCountFor(threads, "c.ts")).toBe(0);
  });

  it("a file-level thread has no resolvable anchor line — never grouped into the diff", () => {
    const fileThread = makeFileThread({ path: "a.ts" });
    expect(threadAnchorLine(fileThread)).toBeNull();
    expect(groupThreads([fileThread], "a.ts").size).toBe(0);
  });

  it("a FILE thread is anchor-less even when GitHub's `line` is non-null (verified live: GitHub returned line:1 on a real file-level thread)", () => {
    const fileThread = makeFileThread({ path: "a.ts", line: 1, originalLine: 1 });
    expect(threadAnchorLine(fileThread)).toBeNull();
    expect(groupThreads([fileThread], "a.ts").size).toBe(0);
  });

  it("fileThreadsFor isolates a file's FILE-subjectType threads by path", () => {
    const threads = [
      makeFileThread({ id: "F1", path: "a.ts" }),
      makeThread({ id: "T1", path: "a.ts" }),
      makeFileThread({ id: "F2", path: "b.ts" }),
    ];
    expect(fileThreadsFor(threads, "a.ts").map((thread) => thread.id)).toEqual(["F1"]);
    expect(fileThreadsFor(threads, "b.ts").map((thread) => thread.id)).toEqual(["F2"]);
    expect(fileThreadsFor(threads, "c.ts")).toEqual([]);
  });

  it("flattens pending comments with their thread's path/side/line, ordered by file then line", () => {
    const threads = [
      makeThread({
        id: "T1",
        path: "src/widget.ts",
        line: 9,
        side: "RIGHT",
        comments: [
          makeComment({ id: "c1", pending: true }),
          makeComment({ id: "c2", pending: false }),
        ],
      }),
      makeThread({
        id: "T2",
        path: "src/widget.ts",
        line: 3,
        side: "LEFT",
        comments: [makeComment({ id: "c3", pending: true })],
      }),
      makeThread({
        id: "T3",
        path: "README.md",
        line: 1,
        side: "RIGHT",
        comments: [makeComment({ id: "c4", pending: true })],
      }),
      // Outdated with no resolvable anchor: the pending comment is still
      // INCLUDED (with line: null) — pendingComments must never disagree
      // with pendingCommentCount (the header badge), which counts every
      // pending comment regardless of anchor. It sorts after every anchored
      // comment for the same path.
      makeThread({
        id: "T4",
        path: "README.md",
        line: null,
        originalLine: null,
        side: "RIGHT",
        comments: [makeComment({ id: "c5", pending: true })],
      }),
    ];
    const flags = { viewerCanUpdate: false, viewerCanDelete: false };
    expect(pendingComments(threads)).toEqual([
      {
        id: "c4",
        path: "README.md",
        side: "RIGHT",
        line: 1,
        body: "a comment",
        local: false,
        ...flags,
      },
      {
        id: "c5",
        path: "README.md",
        side: "RIGHT",
        line: null,
        body: "a comment",
        local: false,
        ...flags,
      },
      {
        id: "c3",
        path: "src/widget.ts",
        side: "LEFT",
        line: 3,
        body: "a comment",
        local: false,
        ...flags,
      },
      {
        id: "c1",
        path: "src/widget.ts",
        side: "RIGHT",
        line: 9,
        body: "a comment",
        local: false,
        ...flags,
      },
    ]);
    expect(pendingComments([])).toEqual([]);
  });

  it("strips markdown and truncates for the ReviewBar's snippet", () => {
    expect(commentSnippet("**bold** and _italic_ and `code`")).toBe("bold and italic and code");
    expect(commentSnippet("[a link](https://example.com) works")).toBe("a link works");
    expect(commentSnippet("# heading\n- one\n- two")).toBe("heading one two");
    const long = "x".repeat(100);
    const snippet = commentSnippet(long);
    expect(snippet.length).toBe(80);
    expect(snippet.endsWith("…")).toBe(true);
    expect(commentSnippet("short")).toBe("short");
  });

  it("truncates on code points, never splitting a surrogate pair", () => {
    // 🎉 is one code point but two UTF-16 units — placed right at a naive
    // slice(0, max - 1) boundary, a plain `.slice` would cut it in half and
    // emit an unpaired surrogate.
    const body = `${"x".repeat(79)}🎉${"y".repeat(20)}`;
    const snippet = commentSnippet(body);
    expect(snippet).toBe(`${"x".repeat(79)}…`);
    // No lone surrogate half anywhere in the result.
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/.test(snippet),
    ).toBe(false);
  });
});
