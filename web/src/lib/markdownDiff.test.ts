import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import type { DiffFile, DiffHunk, DiffLine, PrRefPayload } from "@purr/api-types";
import { addCommentAt, jumpToFailedLineComment, switchScope } from "../actions.ts";
import {
  commentAnchorQuery,
  resolveCommentAnchor,
  useCommentAnchor,
} from "../queries/commentAnchor.ts";
import { sessionQuery } from "../queries/session.ts";
import { queryClient } from "../queryClient.ts";
import { lineDraftKey, saveDraft, useUi } from "../store.ts";
import { makeCommit, makeFile, makeSession } from "../test/fixtures.tsx";
import { isMarkdownFilename } from "./diff.ts";
import {
  buildMarkdownDiff,
  buildRenderedNavModel,
  resolveRenderedCommentTarget,
  resolveRenderedMarkSpan,
} from "./markdownDiff.ts";
import { sanitizeHtml } from "./sanitizeHtml.ts";
import { sideLineLabel } from "./threads.ts";

const queryWrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

const makeDiffFile = (
  baseText: string,
  headText: string,
  overrides: Partial<DiffFile> = {},
): DiffFile => {
  const oldLines = baseText ? baseText.replace(/\n$/, "").split("\n") : [];
  const newLines = headText ? headText.replace(/\n$/, "").split("\n") : [];
  const diffLines: DiffLine[] = [];

  let oi = 0;
  let ni = 0;
  while (oi < oldLines.length || ni < newLines.length) {
    if (oi < oldLines.length && ni < newLines.length && oldLines[oi] === newLines[ni]) {
      diffLines.push({
        type: "context",
        oldNumber: oi + 1,
        newNumber: ni + 1,
        text: oldLines[oi]!,
      });
      oi++;
      ni++;
      continue;
    }
    // Look ahead for next exact sync line
    let nextSyncO = -1;
    let nextSyncN = -1;
    outer: for (let lookO = oi; lookO < oldLines.length; lookO++) {
      for (let lookN = ni; lookN < newLines.length; lookN++) {
        if (oldLines[lookO] === newLines[lookN] && oldLines[lookO] !== "") {
          nextSyncO = lookO;
          nextSyncN = lookN;
          break outer;
        }
      }
    }
    const endO = nextSyncO === -1 ? oldLines.length : nextSyncO;
    const endN = nextSyncN === -1 ? newLines.length : nextSyncN;
    while (oi < endO) {
      diffLines.push({
        type: "del",
        oldNumber: oi + 1,
        newNumber: null,
        text: oldLines[oi]!,
      });
      oi++;
    }
    while (ni < endN) {
      diffLines.push({
        type: "add",
        oldNumber: null,
        newNumber: ni + 1,
        text: newLines[ni]!,
      });
      ni++;
    }
  }

  const hunks: DiffHunk[] = diffLines.some((l) => l.type !== "context")
    ? [
        {
          header: `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
          oldStart: 1,
          newStart: 1,
          lines: diffLines,
        },
      ]
    : [];

  return {
    oldPath: "docs/deploying.md",
    path: "docs/deploying.md",
    oldBlob: "blob-old",
    newBlob: "blob-new",
    status: "modified",
    binary: false,
    hunks,
    displayPath: "docs/deploying.md",
    additions: diffLines.filter((l) => l.type === "add").length,
    deletions: diffLines.filter((l) => l.type === "del").length,
    ...overrides,
  };
};

describe("isMarkdownFilename", () => {
  it("recognizes .md and .markdown case-insensitively and rejects other extensions", () => {
    expect(isMarkdownFilename("README.md")).toBe(true);
    expect(isMarkdownFilename("docs/GUIDE.MD")).toBe(true);
    expect(isMarkdownFilename("notes.markdown")).toBe(true);
    expect(isMarkdownFilename("notes.MARKDOWN?raw=1#top")).toBe(true);
    expect(isMarkdownFilename("component.mdx")).toBe(false);
    expect(isMarkdownFilename("script.ts")).toBe(false);
    expect(isMarkdownFilename(null)).toBe(false);
  });
});

describe("buildMarkdownDiff", () => {
  it("assigns every changed source line to a rendered row including link definitions, blank lines, empty fences, and list continuations (Review Focus #2)", () => {
    const base = "- parent\n  - child\n\n  old continuation\n\n[ref]: https://old.example\n";
    const head =
      "- parent\n  - child\n\n  new continuation\n\n\n[ref]: https://new.example\n\n```\n```\n";
    const file = makeDiffFile(base, head);
    const model = buildMarkdownDiff({ file, baseText: base, headText: head });

    const expectedDel = new Set(
      file.hunks.flatMap((h) => h.lines.filter((l) => l.type === "del").map((l) => l.oldNumber!)),
    );
    const expectedAdd = new Set(
      file.hunks.flatMap((h) => h.lines.filter((l) => l.type === "add").map((l) => l.newNumber!)),
    );
    const actualDel = new Set(model.lines.flatMap((l) => l.changedLeftLines));
    const actualAdd = new Set(model.lines.flatMap((l) => l.changedRightLines));

    expect(actualDel).toEqual(expectedDel);
    expect(actualAdd).toEqual(expectedAdd);

    const parentLine = model.lines.find((l) => l.plainText === "parent");
    expect(parentLine?.status).toBe("unchanged");

    const childLine = model.lines.find((l) => l.plainText === "child");
    expect(childLine?.status).toBe("unchanged");

    const continuationLine = model.lines.find(
      (l) => l.listMeta?.isContinuation && l.plainText.includes("continuation"),
    );
    expect(continuationLine?.status).toBe("edited");

    const refLine = model.lines.find((l) => l.unifiedHtml.includes("md-source-meta"));
    expect(refLine?.status).toBe("edited");
    expect(refLine?.unifiedHtml).toContain('<del class="md-intraline-del">old</del>');
    expect(refLine?.unifiedHtml).toContain('<ins class="md-intraline-add">new</ins>');
    expect(refLine?.unifiedHtml).toContain(".example");

    const emptyFenceLine = model.lines.find((l) => l.blockKind === "fence");
    expect(emptyFenceLine?.status).toBe("added");
  });

  it("resolves base images/links with leftContext (oldPath/left rev) and head images/links with rightContext (path/right rev) on a renamed file", () => {
    const base = "![old](../a.png)\n\n[Old guide](./intro.md)\n";
    const head = "![new](../b.png)\n\n[New guide](./intro.md)\n";
    const file = makeDiffFile(base, head, {
      status: "renamed",
      oldPath: "docs/old/guide.md",
      path: "docs/new/guide.md",
    });

    const model = buildMarkdownDiff({
      file,
      baseText: base,
      headText: head,
      leftContext: {
        filePath: "docs/old/guide.md",
        rev: "base-sha",
        resolveImageUrl: (p) => `/raw/base-sha/${p}`,
        resolveLinkUrl: (p, hash) => `https://github.com/o/r/blob/base-sha/${p}${hash}`,
      },
      rightContext: {
        filePath: "docs/new/guide.md",
        rev: "head-sha",
        resolveImageUrl: (p) => `/raw/head-sha/${p}`,
        resolveLinkUrl: (p, hash) => `https://github.com/o/r/blob/head-sha/${p}${hash}`,
      },
    });

    const imgLine = model.lines[0]!;
    expect(imgLine.leftHtml).toContain('src="/raw/base-sha/docs/a.png"');
    expect(imgLine.rightHtml).toContain('src="/raw/head-sha/docs/b.png"');

    const linkLine = model.lines[1]!;
    expect(linkLine.leftHtml).toContain(
      'href="https://github.com/o/r/blob/base-sha/docs/old/intro.md"',
    );
    expect(linkLine.rightHtml).toContain(
      'href="https://github.com/o/r/blob/head-sha/docs/new/intro.md"',
    );
  });

  it("pairs edited prose with sanitized <del class='md-intraline-del'> and <ins class='md-intraline-add'> preserving inline code, internal/trailing images, and hard breaks exactly once", () => {
    const base =
      "Run `deploy --old` and see ![icon](https://x.test/i.png) here  \nbefore ![tail](https://x.test/t.png)\n";
    const head =
      "Run `deploy --new` and see ![icon](https://x.test/i.png) now  \nbefore ![tail](https://x.test/t.png)\n";
    const file = makeDiffFile(base, head);
    const model = buildMarkdownDiff({ file, baseText: base, headText: head });

    expect(model.lines).toHaveLength(1);
    const line = model.lines[0]!;
    expect(line.status).toBe("edited");
    expect(line.unifiedHtml).toBe(sanitizeHtml(line.unifiedHtml));
    expect(line.unifiedHtml).toContain('<del class="md-intraline-del">');
    expect(line.unifiedHtml).toContain('<ins class="md-intraline-add">');
    expect(line.unifiedHtml).toContain("<code>");
    expect(line.unifiedHtml.match(/<img\b/g)).toHaveLength(2);
    expect(line.unifiedHtml.match(/<br\s*\/?>/g)).toHaveLength(1);
  });

  it("marks whole old and new text when an edited paragraph has < 40% surviving characters", () => {
    const base = "Alpha beta gamma delta epsilon.\n";
    const head = "Completely different sentence with zero shared words.\n";
    const file = makeDiffFile(base, head);
    const model = buildMarkdownDiff({ file, baseText: base, headText: head });

    expect(model.lines).toHaveLength(1);
    const line = model.lines[0]!;
    expect(line.status).toBe("edited");
    expect(line.unifiedHtml).toContain(
      '<del class="md-intraline-del">Alpha beta gamma delta epsilon.</del>',
    );
    expect(line.unifiedHtml).toContain(
      '<ins class="md-intraline-add">Completely different sentence with zero shared words.</ins>',
    );
  });

  it("never pairs blocks of different element kinds and sets formChange on heading level, list kind, and fence language changes", () => {
    const base = [
      "| A | B |",
      "| - | - |",
      "| 1 | 2 |",
      "",
      "## Section Title",
      "",
      "- list item",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
    ].join("\n");
    const head = [
      "Replaced table with a plain paragraph.",
      "",
      "### Section Title",
      "",
      "1. list item",
      "",
      "```tsx",
      "const x = 1;",
      "```",
      "",
    ].join("\n");
    const file = makeDiffFile(base, head);
    const model = buildMarkdownDiff({ file, baseText: base, headText: head });

    const tableLines = model.lines.filter((l) => l.blockKind === "table");
    expect(tableLines.length).toBeGreaterThan(0);
    expect(tableLines.every((l) => l.status === "removed")).toBe(true);

    const addedPara = model.lines.find(
      (l) => l.blockKind === "paragraph" && l.plainText.includes("Replaced table"),
    );
    expect(addedPara?.status).toBe("added");

    const headingLine = model.lines.find((l) => l.blockKind === "heading");
    expect(headingLine?.status).toBe("edited");
    expect(headingLine?.formChange).toBe("H2 → H3");

    const listLine = model.lines.find((l) => l.blockKind === "list");
    expect(listLine?.status).toBe("edited");
    expect(listLine?.formChange).toBe("bulleted → numbered");

    const fenceLine = model.lines.find((l) => l.blockKind === "fence");
    expect(fenceLine?.status).toBe("edited");
    expect(fenceLine?.formChange).toBe("ts → tsx");
  });

  it("preserves startSide through resolveCommentAnchor, commentAnchorQuery, and useCommentAnchor in head and mapped scopes, while keeping existing same-side atCommit ranges intact (Review Focus #4)", async () => {
    const pr: PrRefPayload = { owner: "octo", repo: "smoke", number: 42 };
    const fileView = makeFile("docs/deploying.md", { additions: 5, deletions: 5 });
    const session = makeSession({
      snapshotId: "snap-1",
      base: "base-sha",
      head: "head-sha",
      commits: [
        makeCommit({ oid: "commit-1", left: "base-sha", files: [fileView] }),
        makeCommit({ oid: "head-sha", left: "commit-1", files: [fileView] }),
      ],
      headFiles: [fileView],
    });
    queryClient.setQueryData(sessionQuery(pr).queryKey, session);

    const file = {
      path: "docs/deploying.md",
      oldPath: "docs/deploying.md",
      displayPath: "docs/deploying.md",
    };

    // 1. Head scope fast path with equal and decreasing line numbers across LEFT->RIGHT
    const headEqual = resolveCommentAnchor(pr, session, "head", file, {
      side: "RIGHT",
      line: 10,
      startLine: 10,
      startSide: "LEFT",
    });
    expect(headEqual).toEqual({
      path: "docs/deploying.md",
      side: "RIGHT",
      line: 10,
      startLine: 10,
      startSide: "LEFT",
    });

    const headDecreasing = resolveCommentAnchor(pr, session, "head", file, {
      side: "RIGHT",
      line: 10,
      startLine: 12,
      startSide: "LEFT",
    });
    expect(headDecreasing).toEqual({
      path: "docs/deploying.md",
      side: "RIGHT",
      line: 10,
      startLine: 12,
      startSide: "LEFT",
    });

    const { result: hookHead } = renderHook(
      () =>
        useCommentAnchor(pr, "head", file, {
          side: "RIGHT",
          line: 10,
          startLine: 12,
          startSide: "LEFT",
        }),
      { wrapper: queryWrapper },
    );
    expect(hookHead.current).toEqual({
      path: "docs/deploying.md",
      side: "RIGHT",
      line: 10,
      startLine: 12,
      startSide: "LEFT",
    });

    // 2. Mapped commit scope ("commit-1") preserving startSide: "LEFT" via commentAnchorQuery
    let lineMapStatus: "same" | "absent" = "same";
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ status: lineMapStatus, hunks: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    try {
      const mappedCrossSide = await queryClient.fetchQuery(
        commentAnchorQuery(pr, session, "commit-1", file, {
          side: "RIGHT",
          line: 10,
          startLine: 12,
          startSide: "LEFT",
        }),
      );
      expect(mappedCrossSide).toEqual({
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 10,
        startLine: 12,
        startSide: "LEFT",
      });

      // 3. Cross-side L12 -> R10 range with RIGHT additions R8..R10:
      //    - Kept as LEFT -> RIGHT under both merged and split local hunks when LEFT exists in base
      const fileSplitHunks = {
        ...file,
        hunks: [
          {
            header: "@@ -12,1 +3,1 @@",
            oldStart: 12,
            newStart: 3,
            lines: [{ type: "del" as const, oldNumber: 12, newNumber: null, text: "old 12" }],
          },
          {
            header: "@@ -20,0 +8,3 @@",
            oldStart: 20,
            newStart: 8,
            lines: [
              { type: "add" as const, oldNumber: null, newNumber: 8, text: "new 8" },
              { type: "add" as const, oldNumber: null, newNumber: 9, text: "new 9" },
              { type: "add" as const, oldNumber: null, newNumber: 10, text: "new 10" },
            ],
          },
        ],
      };
      expect(
        resolveCommentAnchor(pr, session, "head", fileSplitHunks, {
          side: "RIGHT",
          line: 10,
          startLine: 12,
          startSide: "LEFT",
          rightStartLine: 8,
        }),
      ).toEqual({
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 10,
        startLine: 12,
        startSide: "LEFT",
      });

      // 4. When LEFT does not exist in base (mappedStart === null in commit scope "head-sha"),
      //    L12 -> R10 with RIGHT additions R8..R10 falls back to R8..R10 (purely RIGHT coordinates)
      globalThis.fetch = async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        const isLeftToBase = url.includes("commit-1") && url.includes("base-sha");
        return new Response(
          JSON.stringify({ status: isLeftToBase ? "absent" : "same", hunks: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };
      const fallbackRightRange = await resolveCommentAnchor(
        pr,
        session,
        "head-sha",
        fileSplitHunks,
        {
          side: "RIGHT",
          line: 10,
          startLine: 12,
          startSide: "LEFT",
        },
      );
      expect(fallbackRightRange).toEqual({
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 10,
        startLine: 8,
        startSide: "RIGHT",
      });

      // Query key includes rightStartLine so different RIGHT fallback bounds never collide in cache
      const qA = commentAnchorQuery(pr, session, "head-sha", fileSplitHunks, {
        side: "RIGHT",
        line: 10,
        startLine: 12,
        startSide: "LEFT",
        rightStartLine: 8,
      });
      const qB = commentAnchorQuery(pr, session, "head-sha", fileSplitHunks, {
        side: "RIGHT",
        line: 10,
        startLine: 12,
        startSide: "LEFT",
        rightStartLine: 10,
      });
      expect(qA.queryKey).not.toEqual(qB.queryKey);

      // 5. Commit fallback (mappedEnd === null in "commit-1") when LEFT maps to base (mappedStart !== null)
      //    preserves the LEFT -> RIGHT range in base...commit-1
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ status: "absent", hunks: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      const crossSideAtCommit = await resolveCommentAnchor(
        pr,
        session,
        "commit-1",
        fileSplitHunks,
        {
          side: "RIGHT",
          line: 10,
          startLine: 12,
          startSide: "LEFT",
          rightStartLine: 8,
        },
      );
      expect(crossSideAtCommit).toEqual({
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 10,
        startLine: 12,
        startSide: "LEFT",
        commit: "commit-1",
      });

      // 6. Same-side range in commit scope whose lines do not survive to head still returns atCommit() with startLine preserved
      lineMapStatus = "absent";
      const sameSideAtCommit = await resolveCommentAnchor(pr, session, "commit-1", file, {
        side: "RIGHT",
        line: 15,
        startLine: 12,
      });
      expect(sameSideAtCommit).toEqual({
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 15,
        startLine: 12,
        commit: "commit-1",
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(sideLineLabel("RIGHT", 10, 12, "LEFT")).toBe("lines L12–R10");
    expect(sideLineLabel("RIGHT", 10, 10, "LEFT")).toBe("lines L10–R10");
    expect(sideLineLabel("RIGHT", 10, 10, "RIGHT")).toBe("line R10");
  });

  it("retains cross-side composer drafts across scope switches, reopens failed cross-side submissions, and isolates completion by startSide", async () => {
    const pr: PrRefPayload = { owner: "octo", repo: "smoke", number: 42 };
    const fileView = makeFile("docs/deploying.md", { additions: 5, deletions: 5 });
    const session = makeSession({
      snapshotId: "snap-1",
      base: "base-sha",
      head: "head-sha",
      commits: [makeCommit({ oid: "commit-1", left: "base-sha", files: [fileView] })],
      headFiles: [fileView],
    });
    queryClient.setQueryData(sessionQuery(pr).queryKey, session);

    const crossKey = lineDraftKey("docs/deploying.md", "RIGHT", 10, 10, "LEFT");
    const sameKey = lineDraftKey("docs/deploying.md", "RIGHT", 10, 10, "RIGHT");
    expect(crossKey).not.toBe(sameKey);

    saveDraft(crossKey, "cross-side draft text");
    useUi.setState({
      pr,
      scope: "head",
      path: "docs/deploying.md",
      composer: {
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 10,
        startLine: 10,
        startSide: "LEFT",
      },
    });

    // 1. Survives switchScope
    switchScope("commit-1");
    expect(useUi.getState().composer).toEqual({
      path: "docs/deploying.md",
      side: "RIGHT",
      line: 10,
      startLine: 10,
      startSide: "LEFT",
    });

    // 2. jumpToFailedLineComment restores startSide: "LEFT" and rightStartLine
    useUi.setState({ composer: null });
    await jumpToFailedLineComment(pr, "head", "docs/deploying.md", "RIGHT", 10, 10, "LEFT", 8);
    expect(useUi.getState().composer).toEqual({
      path: "docs/deploying.md",
      side: "RIGHT",
      line: 10,
      startLine: 10,
      startSide: "LEFT",
      rightStartLine: 8,
    });

    // 2b. Selecting only middle edited list item 2 among edited items 1..3 carries rightStartLine: 2
    //     so when LEFT mapping is absent, it falls back to single-line RIGHT 2 (not R1..R2)
    const listBase = "- old item 1\n- old item 2\n- old item 3\n";
    const listHead = "- new item 1\n- new item 2\n- new item 3\n";
    const listFile = makeDiffFile(listBase, listHead);
    const listModel = buildMarkdownDiff({
      file: listFile,
      baseText: listBase,
      headText: listHead,
    });
    const item2Target = resolveRenderedCommentTarget(listModel, listFile, "RIGHT", 2, 2);
    expect(item2Target).toEqual({
      side: "RIGHT",
      line: 2,
      startLine: 2,
      startSide: "LEFT",
      rightStartLine: 2,
    });

    const origFetchForList = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      const isLeftToBase = url.includes("commit-1") && url.includes("base-sha");
      return new Response(JSON.stringify({ status: isLeftToBase ? "absent" : "same", hunks: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    try {
      const sessionWithTwoCommits = makeSession({
        snapshotId: "snap-1",
        base: "base-sha",
        head: "head-sha",
        commits: [
          makeCommit({ oid: "commit-1", left: "base-sha", files: [fileView] }),
          makeCommit({ oid: "head-sha", left: "commit-1", files: [fileView] }),
        ],
        headFiles: [fileView],
      });
      const resolvedItem2 = await resolveCommentAnchor(
        pr,
        sessionWithTwoCommits,
        "head-sha",
        listFile,
        item2Target,
      );
      expect(resolvedItem2).toEqual({
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 2,
      });
    } finally {
      globalThis.fetch = origFetchForList;
    }

    // 3. Successful post on L10-R10 does not close a newly opened R8-R10 composer
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      // Simulate user switching composer to R8-R10 while L10-R10 post is in flight
      useUi.setState({
        composer: {
          path: "docs/deploying.md",
          side: "RIGHT",
          line: 10,
          startLine: 8,
        },
      });
      return new Response(
        JSON.stringify({
          threads: [],
          conversationComments: [],
          reviews: [],
          pendingReview: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    try {
      const outcome = await addCommentAt(
        {
          path: "docs/deploying.md",
          oldPath: "docs/deploying.md",
          displayPath: "docs/deploying.md",
        },
        {
          path: "docs/deploying.md",
          side: "RIGHT",
          line: 10,
          startLine: 10,
          startSide: "LEFT",
        },
        "posting cross-side",
        "single",
      );
      expect(outcome.posted).toBe(true);
      expect(useUi.getState().composer).toEqual({
        path: "docs/deploying.md",
        side: "RIGHT",
        line: 10,
        startLine: 8,
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("clips a rendered line's comment range to the source lines present in the diff hunks, and keeps unclipped range when wholly outside hunks", () => {
    const lines = Array.from({ length: 40 }, (_, idx) => {
      const n = idx + 1;
      if (n >= 25 && n <= 35) return `Paragraph line ${n}`;
      if (n === 1 || n === 2) return `Intro line ${n}`;
      return "";
    });
    const headText = `${lines.join("\n")}\n`;
    const baseText = headText.replace("Paragraph line 31", "Old paragraph line 31");

    // Hunk only covers lines 30..32 (with 1-line context around line 31)
    const file: DiffFile = {
      oldPath: "docs/deploying.md",
      path: "docs/deploying.md",
      oldBlob: "blob-old",
      newBlob: "blob-new",
      status: "modified",
      binary: false,
      displayPath: "docs/deploying.md",
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -30,3 +30,3 @@",
          oldStart: 30,
          newStart: 30,
          lines: [
            { type: "context", oldNumber: 30, newNumber: 30, text: "Paragraph line 30" },
            { type: "del", oldNumber: 31, newNumber: null, text: "Old paragraph line 31" },
            { type: "add", oldNumber: null, newNumber: 31, text: "Paragraph line 31" },
            { type: "context", oldNumber: 32, newNumber: 32, text: "Paragraph line 32" },
          ],
        },
      ],
    };

    const model = buildMarkdownDiff({ file, baseText, headText });
    // Added/unchanged range clipping on RIGHT 25..35 where hunk covers 30..32:
    const uneditedFile: DiffFile = {
      ...file,
      hunks: [
        {
          header: "@@ -30,3 +30,3 @@",
          oldStart: 30,
          newStart: 30,
          lines: [
            { type: "context", oldNumber: 30, newNumber: 30, text: "Paragraph line 30" },
            { type: "add", oldNumber: null, newNumber: 31, text: "Paragraph line 31" },
            { type: "context", oldNumber: 32, newNumber: 32, text: "Paragraph line 32" },
          ],
        },
      ],
    };
    const uneditedModel = buildMarkdownDiff({ file: uneditedFile, baseText, headText });
    expect(resolveRenderedCommentTarget(uneditedModel, uneditedFile, "RIGHT", 25, 25)).toEqual({
      side: "RIGHT",
      startLine: 30,
      line: 32,
    });

    // Paragraph covering RIGHT 1..2 wholly outside all hunks:
    expect(resolveRenderedCommentTarget(model, file, "RIGHT", 1, 1)).toEqual({
      side: "RIGHT",
      startLine: 1,
      line: 2,
    });
  });

  it("resolveRenderedMarkSpan covers both LEFT del and RIGHT add lines of an edited unified line", () => {
    const base = "First unchanged\n\nOld edited line\n";
    const head = "First unchanged\n\nNew edited line\n";
    const file = makeDiffFile(base, head);
    const model = buildMarkdownDiff({ file, baseText: base, headText: head });

    const span = resolveRenderedMarkSpan(model, "RIGHT", { start: 3, end: 3 });
    expect(span.bounds).toEqual({
      LEFT: { start: 3, end: 3 },
      RIGHT: { start: 3, end: 3 },
    });
    expect(span.rows.map((r) => r.type)).toEqual(["del", "add"]);
  });

  it("enforces Part 1 file-mode security and link/image rules on buildMarkdownDiff output (Finding #1)", () => {
    const base = [
      '<img class="comment-image" src="./spoofed.png" srcset="./s1.png 1x, ./s2.png 2x">',
      "",
      "![escape](../../../etc/passwd) and [bad link](../../../secret.md)",
      "",
      "Jump to [section](#overview) old.",
      "",
    ].join("\n");
    const head = [
      '<img class="comment-image" src="./spoofed.png" srcset="./s1.png 1x, ./s2.png 2x">',
      "",
      "![escape](../../../etc/passwd) and [bad link](../../../secret.md)",
      "",
      "Jump to [section](#overview) new.",
      "",
    ].join("\n");
    const file = makeDiffFile(base, head, {
      oldPath: "docs/guide.md",
      path: "docs/guide.md",
    });
    const imageCalls: string[] = [];
    const linkCalls: string[] = [];
    const model = buildMarkdownDiff({
      file,
      baseText: base,
      headText: head,
      rightContext: {
        filePath: "docs/guide.md",
        rev: "head-sha",
        resolveImageUrl: (p) => {
          imageCalls.push(p);
          return `/raw/head-sha/${p}`;
        },
        resolveLinkUrl: (p, hash) => {
          linkCalls.push(p);
          return `https://github.com/o/r/blob/head-sha/${p}${hash}`;
        },
      },
    });

    // 1. Author-supplied class="comment-image" must NOT bypass src or srcset resolution
    const rawImgLine = model.lines[0]!;
    expect(rawImgLine.unifiedHtml).toContain('src="/raw/head-sha/docs/spoofed.png"');
    expect(rawImgLine.unifiedHtml).toContain(
      'srcset="/raw/head-sha/docs/s1.png 1x, /raw/head-sha/docs/s2.png 2x"',
    );

    // 2. Above-root paths are rejected inertly without calling resolvers or falling back to rawUrl
    const escapeLine = model.lines[1]!;
    expect(escapeLine.unifiedHtml).not.toContain("etc/passwd");
    expect(escapeLine.unifiedHtml).not.toContain("secret.md");
    expect(escapeLine.unifiedHtml).not.toContain("href=");
    expect(imageCalls).not.toContain("../../../etc/passwd");
    expect(linkCalls).not.toContain("../../../secret.md");

    // 3. Edited paragraph with in-page #fragment link keeps href="#overview" without target="_blank"
    const editedFragLine = model.lines[2]!;
    expect(editedFragLine.status).toBe("edited");
    expect(editedFragLine.unifiedHtml).toContain('href="#overview"');
    expect(editedFragLine.unifiedHtml).not.toContain('target="_blank"');
  });

  it("pairs 4,000 paragraphs in sub-quadratic time via indexed line alignment (Finding #2)", () => {
    const count = 4000;
    const baseParas = Array.from(
      { length: count },
      (_, idx) => `Paragraph ${idx + 1}: release note entry for item ${idx + 1}.`,
    );
    const headParas = [...baseParas];
    headParas[10] = "Paragraph 11: updated release note entry for item 11.";
    headParas[2000] = "Paragraph 2001: updated release note entry for item 2001.";
    headParas[3999] = "Paragraph 4000: updated release note entry for item 4000.";

    const baseText = `${baseParas.join("\n\n")}\n`;
    const headText = `${headParas.join("\n\n")}\n`;
    const file: DiffFile = {
      oldPath: "CHANGELOG.md",
      path: "CHANGELOG.md",
      oldBlob: "blob-old",
      newBlob: "blob-new",
      status: "modified",
      binary: false,
      displayPath: "CHANGELOG.md",
      additions: 3,
      deletions: 3,
      hunks: [10, 2000, 3999].map((idx) => {
        const lineNum = idx * 2 + 1;
        return {
          header: `@@ -${lineNum},1 +${lineNum},1 @@`,
          oldStart: lineNum,
          newStart: lineNum,
          lines: [
            { type: "del" as const, oldNumber: lineNum, newNumber: null, text: baseParas[idx]! },
            { type: "add" as const, oldNumber: null, newNumber: lineNum, text: headParas[idx]! },
          ],
        };
      }),
    };

    const model = buildMarkdownDiff({ file, baseText, headText });

    expect(model.blocks).toHaveLength(count);
    expect(model.lines).toHaveLength(count);
    expect(model.lines[10]?.status).toBe("edited");
    expect(model.lines[2000]?.status).toBe("edited");
    expect(model.lines[3999]?.status).toBe("edited");
    expect(model.lines[500]?.status).toBe("unchanged");
    expect(model.candidateCount).toBe(count);
  });

  it("bounds candidate generation linearly on a 1,500-paragraph wholesale replacement hunk (Round 2 Finding #3)", () => {
    const count = 1500;
    const baseParas = Array.from(
      { length: count },
      (_, idx) => `Old paragraph ${idx + 1}: legacy release note ${idx + 1}.`,
    );
    const headParas = Array.from(
      { length: count },
      (_, idx) => `New paragraph ${idx + 1}: rewritten release note ${idx + 1}.`,
    );
    const baseText = `${baseParas.join("\n\n")}\n`;
    const headText = `${headParas.join("\n\n")}\n`;
    const totalLines = count * 2 - 1;
    const hunkLines = [
      ...Array.from({ length: totalLines }, (_, i) => ({
        type: "del" as const,
        oldNumber: i + 1,
        newNumber: null,
        text: i % 2 === 0 ? baseParas[i / 2]! : "",
      })),
      ...Array.from({ length: totalLines }, (_, i) => ({
        type: "add" as const,
        oldNumber: null,
        newNumber: i + 1,
        text: i % 2 === 0 ? headParas[i / 2]! : "",
      })),
    ];
    const file: DiffFile = {
      oldPath: "CHANGELOG.md",
      path: "CHANGELOG.md",
      oldBlob: "blob-old",
      newBlob: "blob-new",
      status: "modified",
      binary: false,
      displayPath: "CHANGELOG.md",
      additions: totalLines,
      deletions: totalLines,
      hunks: [
        {
          header: `@@ -1,${totalLines} +1,${totalLines} @@`,
          oldStart: 1,
          newStart: 1,
          lines: hunkLines,
        },
      ],
    };

    const model = buildMarkdownDiff({ file, baseText, headText });
    expect(model.blocks).toHaveLength(count);
    expect(model.lines).toHaveLength(count);
    expect(model.lines[0]?.status).toBe("edited");
    expect(model.lines[count - 1]?.status).toBe("edited");
    // Bounded window (radius 2 => <= 5 candidates per block) instead of count^2 (2,250,000)
    expect(model.candidateCount).toBeLessThanOrEqual(count * 5);
  });

  it("assigns every source line (including unchanged blank separator lines) a deterministic rendered owner (Finding #5)", () => {
    const base = "# Heading\n\nBody paragraph\n\nSecond paragraph\n";
    const head = "# Heading\n\nEdited body paragraph\n\nSecond paragraph\n";
    const file = makeDiffFile(base, head);
    const model = buildMarkdownDiff({ file, baseText: base, headText: head });

    for (let ln = 1; ln <= 5; ln++) {
      const rightOwners = model.lines.filter(
        (l) => l.rightRange !== null && ln >= l.rightRange[0] && ln <= l.rightRange[1],
      );
      expect(rightOwners.length).toBeGreaterThanOrEqual(1);
    }
    // Primary lines still point to the content lines (1, 3, 5), not the blank separator lines (2, 4)
    expect(model.lines.map((l) => l.primaryLine)).toEqual([1, 3, 5]);
  });

  it("recursively extracts headings, code fences, lists, and tables inside blockquotes and alerts (Finding #9)", () => {
    const base = [
      "> # Quoted Heading",
      ">",
      "> ```js",
      "> const x = 1;",
      "> ```",
      ">",
      "> - quoted item 1",
      "> - quoted item 2",
      ">",
      "> | Col A | Col B |",
      "> | --- | --- |",
      "> | old | val |",
      "",
      "Unrelated paragraph old.",
      "",
    ].join("\n");
    const head = [
      "> # Quoted Heading",
      ">",
      "> ```js",
      "> const x = 1;",
      "> ```",
      ">",
      "> - quoted item 1",
      "> - quoted item 2",
      ">",
      "> | Col A | Col B |",
      "> | --- | --- |",
      "> | new | val |",
      "",
      "Unrelated paragraph new.",
      "",
    ].join("\n");
    const file = makeDiffFile(base, head);
    const model = buildMarkdownDiff({ file, baseText: base, headText: head });

    const quoteLines = model.lines.filter((l) => l.quoteMeta !== undefined);
    expect(quoteLines.some((l) => l.unifiedHtml.includes("Quoted Heading"))).toBe(true);
    expect(quoteLines.some((l) => l.fenceMeta?.codeText === "const x = 1;")).toBe(true);
    expect(quoteLines.some((l) => l.plainText === "quoted item 1")).toBe(true);
    const editedTableQuoteRow = quoteLines.find((l) => l.tableMeta && !l.tableMeta.isHeader);
    expect(editedTableQuoteRow?.status).toBe("edited");
  });

  it("maps all lines of each raw hunk (leading/trailing context included) before widening, and merges hunks whose context edges enter a shared element (Round 8 Finding #1)", () => {
    // 1. Raw hunk starts at source line 3 (context inside a paragraph spanning 1-3),
    //    changes paragraph at line 5, and ends with context in paragraph at line 7.
    const base3Para = [
      "First paragraph line one",
      "first paragraph line two",
      "first paragraph line three.",
      "",
      "Middle paragraph old.",
      "",
      "Third paragraph unchanged.",
      "",
    ].join("\n");
    const head3Para = [
      "First paragraph line one",
      "first paragraph line two",
      "first paragraph line three.",
      "",
      "Middle paragraph new.",
      "",
      "Third paragraph unchanged.",
      "",
    ].join("\n");
    const file3Para: DiffFile = {
      oldPath: "docs/deploying.md",
      path: "docs/deploying.md",
      oldBlob: "blob-old",
      newBlob: "blob-new",
      status: "modified",
      binary: false,
      displayPath: "docs/deploying.md",
      additions: 1,
      deletions: 1,
      hunks: [
        {
          header: "@@ -3,5 +3,5 @@",
          oldStart: 3,
          newStart: 3,
          lines: [
            {
              type: "context",
              oldNumber: 3,
              newNumber: 3,
              text: "first paragraph line three.",
            },
            { type: "context", oldNumber: 4, newNumber: 4, text: "" },
            { type: "del", oldNumber: 5, newNumber: null, text: "Middle paragraph old." },
            { type: "add", oldNumber: null, newNumber: 5, text: "Middle paragraph new." },
            { type: "context", oldNumber: 6, newNumber: 6, text: "" },
            {
              type: "context",
              oldNumber: 7,
              newNumber: 7,
              text: "Third paragraph unchanged.",
            },
          ],
        },
      ],
    };
    const model3Para = buildMarkdownDiff({
      file: file3Para,
      baseText: base3Para,
      headText: head3Para,
    });
    expect(model3Para.lines).toHaveLength(3);
    expect(model3Para.renderedHunks).toHaveLength(1);
    expect(model3Para.renderedHunks[0]?.startLineIndex).toBe(0);
    expect(model3Para.renderedHunks[0]?.endLineIndex).toBe(2);

    // 2. Two hunks whose changed lines are in paragraphs above and below a shared list,
    //    but whose trailing/leading context enters that list -> widen to the list and merge!
    const sharedBase = [
      "Intro old paragraph.",
      "",
      "- shared item 1",
      "- shared item 2",
      "- shared item 3",
      "- shared item 4",
      "",
      "Outro old paragraph.",
      "",
    ].join("\n");
    const sharedHead = [
      "Intro new paragraph.",
      "",
      "- shared item 1",
      "- shared item 2",
      "- shared item 3",
      "- shared item 4",
      "",
      "Outro new paragraph.",
      "",
    ].join("\n");
    const sharedFile: DiffFile = {
      oldPath: "docs/deploying.md",
      path: "docs/deploying.md",
      oldBlob: "blob-old",
      newBlob: "blob-new",
      status: "modified",
      binary: false,
      displayPath: "docs/deploying.md",
      additions: 2,
      deletions: 2,
      hunks: [
        {
          header: "@@ -1,3 +1,3 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "del", oldNumber: 1, newNumber: null, text: "Intro old paragraph." },
            { type: "add", oldNumber: null, newNumber: 1, text: "Intro new paragraph." },
            { type: "context", oldNumber: 2, newNumber: 2, text: "" },
            { type: "context", oldNumber: 3, newNumber: 3, text: "- shared item 1" },
          ],
        },
        {
          header: "@@ -6,3 +6,3 @@",
          oldStart: 6,
          newStart: 6,
          lines: [
            { type: "context", oldNumber: 6, newNumber: 6, text: "- shared item 4" },
            { type: "context", oldNumber: 7, newNumber: 7, text: "" },
            { type: "del", oldNumber: 8, newNumber: null, text: "Outro old paragraph." },
            { type: "add", oldNumber: null, newNumber: 8, text: "Outro new paragraph." },
          ],
        },
      ],
    };
    const sharedModel = buildMarkdownDiff({
      file: sharedFile,
      baseText: sharedBase,
      headText: sharedHead,
    });
    expect(sharedModel.renderedHunks).toHaveLength(1);
    expect(sharedModel.renderedHunks[0]?.startLineIndex).toBe(0);
    expect(sharedModel.renderedHunks[0]?.endLineIndex).toBe(sharedModel.lines.length - 1);
  });

  it("maps 1,000 separated hunks across 8,000 source lines in linear O(totalHunkLines) lookups via per-side index (Round 8 Finding #2)", () => {
    const hunkCount = 1000;
    const baseChunks: string[] = [];
    const headChunks: string[] = [];
    const hunks: DiffFile["hunks"] = [];

    // Every 8 source lines (4 paragraphs separated by blank lines): 3 unchanged + 1 edited
    for (let h = 0; h < hunkCount; h++) {
      const baseLineStart = h * 8 + 1;
      const p0 = `Section ${h} para A unchanged.`;
      const p1 = `Section ${h} para B unchanged.`;
      const p2Old = `Section ${h} para C old value ${h}.`;
      const p2New = `Section ${h} para C new value ${h}.`;
      const p3 = `Section ${h} para D unchanged.`;
      baseChunks.push(p0, "", p1, "", p2Old, "", p3, "");
      headChunks.push(p0, "", p1, "", p2New, "", p3, "");

      const editLine = baseLineStart + 4;
      hunks.push({
        header: `@@ -${editLine - 2},5 +${editLine - 2},5 @@`,
        oldStart: editLine - 2,
        newStart: editLine - 2,
        lines: [
          { type: "context", oldNumber: editLine - 2, newNumber: editLine - 2, text: p1 },
          { type: "context", oldNumber: editLine - 1, newNumber: editLine - 1, text: "" },
          { type: "del", oldNumber: editLine, newNumber: null, text: p2Old },
          { type: "add", oldNumber: null, newNumber: editLine, text: p2New },
          { type: "context", oldNumber: editLine + 1, newNumber: editLine + 1, text: "" },
          { type: "context", oldNumber: editLine + 2, newNumber: editLine + 2, text: p3 },
        ],
      });
    }

    const baseText = baseChunks.join("\n");
    const headText = headChunks.join("\n");
    const file: DiffFile = {
      oldPath: "LARGE.md",
      path: "LARGE.md",
      oldBlob: "blob-old",
      newBlob: "blob-new",
      status: "modified",
      binary: false,
      displayPath: "LARGE.md",
      additions: hunkCount,
      deletions: hunkCount,
      hunks,
    };

    const model = buildMarkdownDiff({ file, baseText, headText });
    expect(model.lines).toHaveLength(hunkCount * 4);
    expect(model.renderedHunks).toHaveLength(hunkCount);
    // Exact 1 lookup per DiffLine in realHunks (6 * 1,000 = 6,000), never O(hunks * renderedLines) (4,000,000)
    expect(model.hunkLookupCount).toBe(hunkCount * 6);
  });

  it("extracts fences and tables nested inside list items (and nested list items) as per-line rendered rows with syntax highlighting, source ranges, change marks, and comment targets, and splits every fence in the real plan file", () => {
    const baseNested = [
      "- Modify `GithubPipelineOptions` in `web/src/lib/githubPipeline.ts`:",
      "  ```ts",
      "  export interface GithubPipelineOptions {",
      "    repo?: { owner: string; repo: string };",
      '    mode?: "comment";',
      "  }",
      "  ```",
      "  - Nested bullet with fence:",
      "    ```ts",
      "    const nestedVal = 1;",
      "    ```",
      "- Table item:",
      "  | Key | Value |",
      "  | --- | --- |",
      "  | alpha | old |",
      "  | beta | unchanged |",
      "",
    ].join("\n");

    const headNested = [
      "- Modify `GithubPipelineOptions` in `web/src/lib/githubPipeline.ts`:",
      "  ```ts",
      "  export interface GithubPipelineOptions {",
      "    repo?: { owner: string; repo: string };",
      '    mode?: "comment" | "file";',
      "  }",
      "  ```",
      "  - Nested bullet with fence:",
      "    ```ts",
      "    const nestedVal = 2;",
      "    ```",
      "- Table item:",
      "  | Key | Value |",
      "  | --- | --- |",
      "  | alpha | new |",
      "  | beta | unchanged |",
      "",
    ].join("\n");

    const nestedFile = makeDiffFile(baseNested, headNested, {
      oldPath: "docs/plan.md",
      path: "docs/plan.md",
    });
    const nestedModel = buildMarkdownDiff({
      file: nestedFile,
      baseText: baseNested,
      headText: headNested,
    });

    // 1. Both list-nested ts fences (depth 0 and depth 1) are registered in model.fences with language "typescript"
    const rightFences = nestedModel.fences.filter((f) => f.fenceId.startsWith("R-fence-"));
    expect(rightFences).toHaveLength(2);
    expect(rightFences.map((f) => f.language)).toEqual(["typescript", "typescript"]);

    // 2. The first fence (lines 2..7, 4 code lines) yields 4 rendered lines with exact source ranges [2,3], [4,4], [5,5], [6,7]
    const firstFenceLines = nestedModel.lines.filter(
      (l) => l.fenceMeta?.fenceId === rightFences[0]!.fenceId,
    );
    expect(firstFenceLines).toHaveLength(4);
    expect(firstFenceLines.map((l) => l.rightOwnRange)).toEqual([
      [2, 3],
      [4, 4],
      [5, 5],
      [6, 7],
    ]);
    expect(
      firstFenceLines.every((l) => l.listMeta?.isContinuation === true && l.listMeta.depth === 0),
      "firstFenceLines continuation",
    ).toBe(true);

    // 3. The changed code line inside the list-nested fence (line 5) gets its own edited status, change mark, and comment target
    const changedFenceLine = firstFenceLines[2]!;
    expect(changedFenceLine.status).toBe("edited");
    expect(changedFenceLine.changedLeftLines).toEqual([5]);
    expect(changedFenceLine.changedRightLines).toEqual([5]);
    expect(
      (changedFenceLine.fenceMeta?.newSegments?.length ?? 0) > 0,
      "changedFenceLine newSegments",
    ).toBe(true);
    const commentTarget = resolveRenderedCommentTarget(nestedModel, nestedFile, "RIGHT", 5, 5);
    expect(commentTarget).toEqual({
      side: "RIGHT",
      line: 5,
      startSide: "LEFT",
      startLine: 5,
      rightStartLine: 5,
    });
    const markSpan = resolveRenderedMarkSpan(nestedModel, "RIGHT", { start: 5, end: 5 });
    expect(markSpan.bounds).toEqual({
      LEFT: { start: 5, end: 5 },
      RIGHT: { start: 5, end: 5 },
    });

    // 4. Nested bullet at depth 1 has its fence at depth 1 (isContinuation: true)
    const secondFenceLines = nestedModel.lines.filter(
      (l) => l.fenceMeta?.fenceId === rightFences[1]!.fenceId,
    );
    expect(secondFenceLines).toHaveLength(1);
    expect(secondFenceLines[0]?.status).toBe("edited");
    expect(secondFenceLines[0]?.listMeta).toEqual({
      kind: "bulleted",
      depth: 1,
      isContinuation: true,
    });

    // 5. Table inside list item yields per-row rendered lines with tableMeta and listMeta
    const tableLines = nestedModel.lines.filter((l) => l.tableMeta !== undefined);
    expect(tableLines).toHaveLength(3); // header + 2 body rows
    expect(tableLines[0]?.tableMeta?.isHeader).toBe(true);
    expect(tableLines[1]?.status).toBe("edited");
    expect(tableLines[2]?.status).toBe("unchanged");
    expect(
      tableLines.every((l) => l.listMeta?.isContinuation === true),
      "tableLines continuation",
    ).toBe(true);

    // 6. Real plan file fixture: every fence (including lines 77-84 and 305-319 indented under "- ") is registered and split per line
    const planPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../docs/superpowers/plans/2026-11-07-markdown-preview.md",
    );
    const planText = readFileSync(planPath, "utf8");
    const planBase = "# Rendered Markdown in the Diff Pane Implementation Plan\n";
    const planFile = makeDiffFile(planBase, planText, {
      oldPath: "docs/superpowers/plans/2026-11-07-markdown-preview.md",
      path: "docs/superpowers/plans/2026-11-07-markdown-preview.md",
    });
    const planModel = buildMarkdownDiff({
      file: planFile,
      baseText: planBase,
      headText: planText,
    });
    const headPlanFences = planModel.fences.filter((f) => f.fenceId.startsWith("R-fence-"));
    // All 36 fences in the plan file are registered
    expect(headPlanFences.length).toBeGreaterThanOrEqual(36);
    // Specifically check the list-nested fence at lines 77-84 (GithubPipelineOptions) and lines 305-319
    const line78Row = planModel.lines.find(
      (l) => l.rightOwnRange != null && l.rightOwnRange[0] <= 78 && l.rightOwnRange[1] >= 78,
    );
    expect(line78Row?.fenceMeta?.language).toBe("typescript");
    expect(line78Row?.fenceMeta?.codeText).toContain("export interface GithubPipelineOptions");
    expect(line78Row?.listMeta?.isContinuation).toBe(true);

    const line308Row = planModel.lines.find(
      (l) => l.rightOwnRange != null && l.rightOwnRange[0] <= 308 && l.rightOwnRange[1] >= 308,
    );
    expect(line308Row?.fenceMeta).toBeDefined();
    expect(line308Row?.listMeta?.isContinuation).toBe(true);

    // No non-fence row in the entire plan model has an unsplit <pre><code> block
    const unsplitPreRows = planModel.lines.filter(
      (l) => !l.fenceMeta && l.unifiedHtml.includes("<pre><code"),
    );
    expect(unsplitPreRows).toHaveLength(0);
  });

  it("emits no phantom lead row for block-only list items (fence, table, blockquote on the marker line) so every source line has a unique owner and navigation target", () => {
    const headFenceItem = ["- ```ts", "  let x = 1;", "  let y = 2;", "  ```", ""].join("\n");
    const addedFenceFile: DiffFile = {
      oldPath: null,
      path: "docs/block-list.md",
      oldBlob: null,
      newBlob: "blob-new",
      status: "added",
      binary: false,
      displayPath: "docs/block-list.md",
      additions: 4,
      deletions: 0,
      hunks: [
        {
          header: "@@ -0,0 +1,4 @@",
          oldStart: 0,
          newStart: 1,
          lines: [
            { type: "add", oldNumber: null, newNumber: 1, text: "- ```ts" },
            { type: "add", oldNumber: null, newNumber: 2, text: "  let x = 1;" },
            { type: "add", oldNumber: null, newNumber: 3, text: "  let y = 2;" },
            { type: "add", oldNumber: null, newNumber: 4, text: "  ```" },
          ],
        },
      ],
    };

    const model = buildMarkdownDiff({
      file: addedFenceFile,
      baseText: "",
      headText: headFenceItem,
    });

    // Exactly 2 rendered lines (one per fence code line), no empty lead row
    expect(model.lines).toHaveLength(2);
    expect(model.lines.map((l) => l.rightOwnRange)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(model.lines.map((l) => l.primaryLine)).toEqual([1, 3]);
    expect(model.lines.map((l) => l.changedRightLines)).toEqual([
      [1, 2],
      [3, 4],
    ]);

    // First code row carries the bullet marker (isContinuation omitted); second row is continuation
    expect(model.lines[0]?.listMeta).toEqual({ kind: "bulleted", depth: 0 });
    expect(model.lines[1]?.listMeta).toEqual({
      kind: "bulleted",
      depth: 0,
      isContinuation: true,
    });

    // Every source line 1..4 is owned by exactly one rendered line
    for (let ln = 1; ln <= 4; ln++) {
      const owners = model.lines.filter(
        (l) => l.rightOwnRange != null && ln >= l.rightOwnRange[0] && ln <= l.rightOwnRange[1],
      );
      expect(owners).toHaveLength(1);
    }

    // Navigation rows and targets are unique ([RIGHT:1, RIGHT:3], never [RIGHT:1, RIGHT:1, RIGHT:3])
    const nav = buildRenderedNavModel(model);
    expect(nav.rows).toEqual(["RIGHT:1", "RIGHT:3"]);
    expect(
      nav.targets({
        coveredOld: new Set(),
        coveredNew: new Set(),
      }),
    ).toEqual(["RIGHT:1", "RIGHT:3"]);

    // Numbered items and same-line table/blockquote block-only items also attach markers to their first row with unique ownership
    const baseMixed = [
      "1. ```ts",
      "   const first = 1;",
      "   ```",
      "2. ```ts",
      "   const second = 2;",
      "   const third = 3;",
      "   ```",
      "",
      "- | Col | Val |",
      "  | --- | --- |",
      "  | a | 1 |",
      "",
      "- > quote 1",
      "  >",
      "  > quote 2",
      "",
    ].join("\n");
    const headMixed = baseMixed
      .replace("const first = 1;", "const first = 10;")
      .replace("| a | 1 |", "| a | 2 |");
    const mixedFile = makeDiffFile(baseMixed, headMixed);
    const mixedModel = buildMarkdownDiff({
      file: mixedFile,
      baseText: baseMixed,
      headText: headMixed,
    });

    const numberedItem1 = mixedModel.lines[0]!;
    const numberedItem2First = mixedModel.lines[1]!;
    const numberedItem2Second = mixedModel.lines[2]!;
    expect(numberedItem1.listMeta).toEqual({ kind: "numbered", depth: 0, orderNumber: 1 });
    expect(numberedItem1.status).toBe("edited");
    expect(numberedItem2First.listMeta).toEqual({ kind: "numbered", depth: 0, orderNumber: 2 });
    expect(numberedItem2Second.listMeta).toEqual({
      kind: "numbered",
      depth: 0,
      isContinuation: true,
    });

    // Comment target and mark span on the first code row of numbered item 1 cover lines 1..3
    expect(resolveRenderedCommentTarget(mixedModel, mixedFile, "RIGHT", 2, 2)).toEqual({
      side: "RIGHT",
      line: 2,
      startSide: "LEFT",
      startLine: 2,
      rightStartLine: 2,
    });
    expect(resolveRenderedMarkSpan(mixedModel, "RIGHT", { start: 1, end: 1 }).bounds).toEqual({
      LEFT: { start: 2, end: 2 },
      RIGHT: { start: 2, end: 2 },
    });

    const tableRows = mixedModel.lines.filter((l) => l.tableMeta !== undefined);
    expect(tableRows).toHaveLength(2);
    expect(tableRows[0]?.listMeta).toEqual({ kind: "bulleted", depth: 0 });
    expect(tableRows[1]?.listMeta).toEqual({
      kind: "bulleted",
      depth: 0,
      isContinuation: true,
    });

    const quoteRows = mixedModel.lines.filter((l) => l.quoteMeta !== undefined);
    expect(quoteRows).toHaveLength(2);
    expect(quoteRows[0]?.listMeta).toEqual({ kind: "bulleted", depth: 0 });
    expect(quoteRows[1]?.listMeta).toEqual({
      kind: "bulleted",
      depth: 0,
      isContinuation: true,
    });

    const mixedNav = buildRenderedNavModel(mixedModel);
    expect(new Set(mixedNav.rows).size).toBe(mixedNav.rows.length);
  });

  it("pairs structural changes within a 4,000-line list (removing fence markers around nested list items) in linear O(n) structure checks", () => {
    const childCount = 4000;
    const childLines = Array.from({ length: childCount }, (_, i) => `  - child ${i}`);
    const baseText = `${["- parent", "  ```", ...childLines, "  ```"].join("\n")}\n`;
    const headText = `${["- parent", ...childLines].join("\n")}\n`;

    const hunkLines: DiffLine[] = [
      { type: "context", oldNumber: 1, newNumber: 1, text: "- parent" },
      { type: "del", oldNumber: 2, newNumber: null, text: "  ```" },
      ...childLines.map((text, i) => ({
        type: "context" as const,
        oldNumber: i + 3,
        newNumber: i + 2,
        text,
      })),
      { type: "del", oldNumber: childCount + 3, newNumber: null, text: "  ```" },
    ];
    const file: DiffFile = {
      oldPath: "docs/list-fence.md",
      path: "docs/list-fence.md",
      oldBlob: "blob-old",
      newBlob: "blob-new",
      status: "modified",
      binary: false,
      displayPath: "docs/list-fence.md",
      additions: 0,
      deletions: 2,
      hunks: [
        {
          header: `@@ -1,${childCount + 3} +1,${childCount + 1} @@`,
          oldStart: 1,
          newStart: 1,
          lines: hunkLines,
        },
      ],
    };

    const model = buildMarkdownDiff({ file, baseText, headText });

    // Parent bullet pairs 1-to-1; the 4,000 fence lines on LEFT do not pair with the 4,000 list items on RIGHT
    expect(model.lines[0]?.plainText).toBe("parent");
    expect(model.lines[0]?.status).toBe("unchanged");
    // Linear O(n) structure checks (~4,000, never ~16,000,000) and bounded candidates
    expect(model.structureCheckCount).toBeLessThanOrEqual(childCount * 2 + 10);
    expect(model.candidateCount).toBeLessThanOrEqual(10);
  });
});
