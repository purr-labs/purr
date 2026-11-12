import { describe, expect, it } from "vitest";

import { makeComment, makeFileThread, makeThread } from "../test/fixtures.tsx";
import {
  commentCountFor,
  commentSnippet,
  fileThreadsFor,
  pendingComments,
  pendingCommentCount,
  sideLineLabel,
  threadAnchorLine,
  threadLocationLabel,
  threadLocationLine,
  threadLocationStart,
} from "./threads.ts";

describe("side-qualified line labels", () => {
  it("names the side and the line, or the range", () => {
    expect(sideLineLabel("LEFT", 6, null)).toBe("line L6");
    expect(sideLineLabel("RIGHT", 9, 4)).toBe("lines R4–R9");
  });

  it("labels a thread where GitHub numbers it: its own side, the original line when outdated", () => {
    expect(threadLocationLabel(makeThread({ side: "LEFT", line: 6 }))).toBe("line L6");
    expect(threadLocationLabel(makeThread({ line: 9, startLine: 4 }))).toBe("lines R4–R9");
    expect(threadLocationLabel(makeThread({ isOutdated: true, line: null, originalLine: 5 }))).toBe(
      "line R5",
    );
    expect(threadLocationLabel(makeFileThread())).toBeNull();
  });
});

describe("thread anchor and location lines", () => {
  it("a live thread's anchor is GitHub's head `line` — the END of a multi-line range", () => {
    expect(threadAnchorLine(makeThread({ line: 9, startLine: 4 }))).toBe(9);
    expect(threadLocationLine(makeThread({ line: 9, startLine: 4 }))).toBe(9);
    expect(threadLocationStart(makeThread({ line: 9, startLine: 4 }))).toBe(4);
    // GitHub reports startLine as null or as `line` itself for single lines.
    expect(threadLocationStart(makeThread({ line: 9, startLine: 9 }))).toBeNull();
    expect(threadLocationStart(makeThread({ line: 9, startLine: null }))).toBeNull();
  });

  it("an OUTDATED thread has NO head anchor, even when GitHub still reports a `line`", () => {
    // Observed live (cli/cli#14278): outdated threads with a non-null `line`
    // that differs from `originalLine` and an empty diffHunk — that number is
    // not where the commented content is, so nothing may render there.
    const outdated = makeThread({
      line: 158,
      startLine: 155,
      originalLine: 165,
      originalStartLine: 155,
      isOutdated: true,
    });
    expect(threadAnchorLine(outdated)).toBeNull();
    // Its LABEL is still the head line GitHub reports when it has one…
    expect(threadLocationLine(outdated)).toBe(158);
    expect(threadLocationStart(outdated)).toBe(155);
    // …and the original line when it doesn't.
    const gone = makeThread({
      line: null,
      startLine: null,
      originalLine: 6,
      originalStartLine: 2,
      isOutdated: true,
    });
    expect(threadAnchorLine(gone)).toBeNull();
    expect(threadLocationLine(gone)).toBe(6);
    expect(threadLocationStart(gone)).toBe(2);
    const unlabelled = makeThread({ line: null, originalLine: null, isOutdated: true });
    expect(threadLocationLine(unlabelled)).toBeNull();
    expect(threadLocationStart(unlabelled)).toBeNull();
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

  it("a file-level thread has no anchor or location line at all", () => {
    const fileThread = makeFileThread({ path: "a.ts" });
    expect(threadAnchorLine(fileThread)).toBeNull();
    expect(threadLocationLine(fileThread)).toBeNull();
  });

  it("a FILE thread is anchor-less even when GitHub's `line` is non-null (verified live: GitHub returned line:1 on a real file-level thread)", () => {
    const fileThread = makeFileThread({ path: "a.ts", line: 1, originalLine: 1 });
    expect(threadAnchorLine(fileThread)).toBeNull();
    expect(threadLocationLine(fileThread)).toBeNull();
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
    const flags = {
      url: "https://github.com/octo/purr/pull/7#discussion_r1",
      viewerCanUpdate: false,
      viewerCanDelete: false,
    };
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

  it("previews a comment that is only a suggestion or a code block", () => {
    expect(commentSnippet("```suggestion\nconst total = a + b;\n```")).toBe(
      "Suggested change: const total = a + b;",
    );
    expect(commentSnippet("```suggestion\n```")).toBe("Suggested change: remove the lines");
    expect(commentSnippet("````suggestion\n  first();\n  second();\n````")).toBe(
      "Suggested change: first(); second();",
    );
    expect(commentSnippet("```ts\nconst snake_case = *ptr;\n```")).toBe("const snake_case = *ptr;");
    expect(commentSnippet("Rename this:\n```suggestion\nconst total = 1;\n```")).toBe(
      "Rename this: Suggested change: const total = 1;",
    );
    expect(commentSnippet("~~~\nunclosed fence")).toBe("unclosed fence");
    expect(commentSnippet("use `snake_case` here")).toBe("use snake_case here");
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
