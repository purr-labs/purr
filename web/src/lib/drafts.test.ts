import { describe, expect, it } from "vitest";

import {
  asDraftMetaMap,
  asDrafts,
  conversationDraftKey,
  draftIndex,
  editDraftKey,
  EMPTY_LINE_DRAFTS,
  fileDraftForScopePath,
  fileDraftKey,
  groupResolvedDraftsByPath,
  lineDraftKey,
  lineDraftsForScopePath,
  draftUpkeep,
  parseDraftKey,
  placeLineDrafts,
  postingEditDraftKey,
  replyDraftKey,
  resolveDraftScopePath,
  resolveDrafts,
  type DraftMeta,
} from "./drafts.ts";
import {
  makeComment,
  makeCommit,
  makeConversationComment,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
} from "../test/fixtures.tsx";

describe("drafts key parsing, metadata, rename chains, blob placement, and orphan pruning", () => {
  it("round-trips every canonical draft key format and rejects malformed keys", () => {
    const singleKey = lineDraftKey("src/widget.ts", "RIGHT", 42);
    expect(parseDraftKey(singleKey)).toEqual({
      kind: "line",
      key: singleKey,
      path: "src/widget.ts",
      side: "RIGHT",
      line: 42,
    });

    const rangeKey = lineDraftKey("src/dir/a|b.ts", "LEFT", 18, 12);
    expect(parseDraftKey(rangeKey)).toEqual({
      kind: "line",
      key: rangeKey,
      path: "src/dir/a|b.ts",
      side: "LEFT",
      line: 18,
      startLine: 12,
    });

    const crossSideKey = lineDraftKey("docs/readme.md", "RIGHT", 15, 10, "LEFT");
    expect(parseDraftKey(crossSideKey)).toEqual({
      kind: "line",
      key: crossSideKey,
      path: "docs/readme.md",
      side: "RIGHT",
      line: 15,
      startLine: 10,
      startSide: "LEFT",
    });

    expect(parseDraftKey(fileDraftKey("src/widget.ts"))).toEqual({
      kind: "file",
      key: "file|src/widget.ts",
      path: "src/widget.ts",
    });
    expect(parseDraftKey(replyDraftKey("PRRT_123"))).toEqual({
      kind: "reply",
      key: "reply|PRRT_123",
      threadId: "PRRT_123",
    });
    expect(parseDraftKey(editDraftKey("PRRC_456"))).toEqual({
      kind: "edit",
      key: "edit|PRRC_456",
      commentId: "PRRC_456",
    });
    expect(parseDraftKey(conversationDraftKey())).toEqual({
      kind: "conversation",
      key: "conversation",
    });

    expect(parseDraftKey("")).toBeNull();
    expect(parseDraftKey("line|src/a.ts|RIGHT:0")).toBeNull();
    expect(parseDraftKey("line|src/a.ts|MIDDLE:4")).toBeNull();
    expect(parseDraftKey("file|")).toBeNull();
    expect(parseDraftKey("reply|")).toBeNull();
    expect(parseDraftKey("edit|")).toBeNull();
    expect(parseDraftKey("unknown|foo")).toBeNull();
  });

  it("preserves exact user whitespace (code indentation & quote trailing newlines) while dropping blank/invalid entries", () => {
    expect(asDrafts(null)).toBeUndefined();
    expect(asDrafts(["bad"])).toBeUndefined();
    expect(asDrafts({})).toEqual({});

    const validKey = lineDraftKey("src/widget.ts", "RIGHT", 7, 5);
    const quoteKey = replyDraftKey("T_quote");
    const validated = asDrafts({
      [validKey]: "    indentedCodeBlock();\n",
      [quoteKey]: "> quoted line\n\n",
      [lineDraftKey("src/widget.ts", "RIGHT", 9)]: "   \n  ",
      "not-a-valid-key": "ignored",
    });
    expect(validated).toEqual({
      [validKey]: "    indentedCodeBlock();\n",
      [quoteKey]: "> quoted line\n\n",
    });

    const meta = asDraftMetaMap(
      {
        [validKey]: {
          scope: "c1oid",
          oldPath: "src/old.ts",
          rightStartLine: 6,
          leftEndLine: 5,
          revs: { left: "blobL", right: "blobR", leftCommit: "c0oid", leftPath: "src/old.ts" },
        },
        [lineDraftKey("src/widget.ts", "RIGHT", 9)]: { scope: "c1oid" },
      },
      validated,
    );
    expect(meta).toEqual({
      [validKey]: {
        scope: "c1oid",
        oldPath: "src/old.ts",
        rightStartLine: 6,
        leftEndLine: 5,
        revs: { left: "blobL", right: "blobR", leftCommit: "c0oid", leftPath: "src/old.ts" },
      },
    });
  });

  it("keeps where the removed part of a range ends only while that part is the one shown", () => {
    const key = lineDraftKey("docs/guide.md", "RIGHT", 120, 20, "LEFT");
    const session = makeSession({ base: "baseOid", head: "headOid" });
    const revs = { left: "baseOid", right: "headOid", leftCommit: null };
    const meta = { [key]: { scope: "head", rightStartLine: 118, leftEndLine: 24, revs } };
    const entries = lineDraftsForScopePath(
      { [key]: "Why?" },
      meta,
      session,
      "head",
      "docs/guide.md",
    );
    const placedOn = (left: string) =>
      placeLineDrafts(
        entries,
        session,
        {
          left: { rev: left, path: "docs/guide.md" },
          right: { rev: "headOid", path: "docs/guide.md" },
        },
        () => ({ status: "same", hunks: [] }),
        new Set(["LEFT:20", "RIGHT:118", "RIGHT:119", "RIGHT:120"]),
      ).groups.get("RIGHT:120")?.[0];
    expect(placedOn("baseOid")).toMatchObject({
      startSide: "LEFT",
      startLine: 20,
      leftEndLine: 24,
    });
    expect(placedOn("otherOid")).not.toHaveProperty("leftEndLine");
  });

  it("maps draft paths across chained commit renames (C1 -> C2 -> C3 -> head and back)", () => {
    const session = makeSession({
      head: "c3oid",
      headFiles: [makeFile("src/final.ts", { oldPath: "src/legacy.ts", blob: "blob3" })],
      commits: [
        makeCommit({
          oid: "c1oid",
          files: [makeFile("src/legacy.ts", { oldPath: "src/legacy.ts", blob: "blob1" })],
        }),
        makeCommit({
          oid: "c2oid",
          parents: ["c1oid"],
          files: [makeFile("src/final.ts", { oldPath: "src/legacy.ts", blob: "blob2" })],
        }),
        makeCommit({
          oid: "c3oid",
          parents: ["c2oid"],
          files: [makeFile("src/final.ts", { oldPath: "src/final.ts", blob: "blob3" })],
        }),
      ],
    });

    const c1LineKey = lineDraftKey("src/legacy.ts", "RIGHT", 10);
    const c1FileKey = fileDraftKey("src/legacy.ts");
    const drafts = {
      [c1LineKey]: "drafted in C1",
      [c1FileKey]: "whole-file in C1",
    };
    const meta: Record<string, DraftMeta> = {
      [c1LineKey]: { scope: "c1oid" },
      [c1FileKey]: { scope: "c1oid" },
    };

    // Viewing C3 (after C2 renamed legacy.ts -> final.ts, and C3 itself has oldPath === path === final.ts):
    expect(resolveDraftScopePath("src/legacy.ts", session, "c3oid", meta[c1LineKey])).toBe(
      "src/final.ts",
    );
    expect(lineDraftsForScopePath(drafts, meta, session, "c3oid", "src/final.ts")).toHaveLength(1);
    expect(fileDraftForScopePath(drafts, meta, session, "c3oid", "src/final.ts")?.key).toBe(
      c1FileKey,
    );
    expect(lineDraftsForScopePath(drafts, meta, session, "c3oid", "src/other.ts")).toBe(
      EMPTY_LINE_DRAFTS,
    );

    // Viewing C1 when drafted on head ("src/final.ts") maps backward to "src/legacy.ts":
    expect(resolveDraftScopePath("src/final.ts", session, "c1oid", { scope: "head" })).toBe(
      "src/legacy.ts",
    );
  });

  it("places line drafts across commits via lineMap without cross-side range explosion", () => {
    const session = makeSession({
      base: "baseOid",
      head: "headOid",
      headFiles: [makeFile("docs/guide.md", { blob: "headBlob" })],
      commits: [
        makeCommit({
          oid: "c1oid",
          files: [makeFile("docs/guide.md", { blob: "c1Blob" })],
        }),
      ],
    });

    // 1) A C1 RIGHT:40 draft mapped via lineMap (+30 lines inserted at top in C2 -> RIGHT:70 at head)
    const c1Key = lineDraftKey("docs/guide.md", "RIGHT", 40);
    // 2) A cross-side LEFT:20 -> RIGHT:120 (rightStartLine: 118) draft at head
    const crossKey = lineDraftKey("docs/guide.md", "RIGHT", 120, 20, "LEFT");

    const drafts = {
      [c1Key]: "shifted comment",
      [crossKey]: "edited markdown block",
    };
    const meta: Record<string, DraftMeta> = {
      [c1Key]: {
        scope: "c1oid",
        revs: { left: "baseOid", right: "c1Blob", leftCommit: null },
      },
      [crossKey]: {
        scope: "head",
        rightStartLine: 118,
        revs: { left: "baseOid", right: "headOid", leftCommit: null },
      },
    };

    const entries = lineDraftsForScopePath(drafts, meta, session, "head", "docs/guide.md");
    const present = new Set(["LEFT:20", "RIGHT:70", "RIGHT:118", "RIGHT:119", "RIGHT:120"]);
    const placed = placeLineDrafts(
      entries,
      session,
      {
        left: { rev: "baseOid", path: "docs/guide.md" },
        right: { rev: "headOid", path: "docs/guide.md" },
      },
      () => ({
        status: "mapped",
        hunks: [{ fromStart: 0, fromCount: 0, toStart: 1, toCount: 30 }],
      }),
      present,
    );

    // C1 RIGHT:40 mapped to RIGHT:70!
    expect(placed.groups.get("RIGHT:70")?.[0]?.draft.key).toBe(c1Key);
    expect(placed.groups.get("RIGHT:40")).toBeUndefined();

    // Cross-side LEFT:20 -> RIGHT:120 marks ONLY LEFT:20 and RIGHT:118..120 — NEVER 20..120!
    expect([...placed.ranges].toSorted()).toEqual([
      "LEFT:20",
      "RIGHT:118",
      "RIGHT:119",
      "RIGHT:120",
      "RIGHT:70",
    ]);

    // ReviewBar location label formats cross-side as L20–R120
    const resolved = resolveDrafts(drafts, undefined, session, "head", meta);
    expect(resolved.find((r) => r.key === crossKey)?.locationLabel).toBe("docs/guide.md:L20–R120");
  });

  it("keeps a refused-while-posting edit across a reload and after its comment is gone", () => {
    const key = postingEditDraftKey("local:e1");
    expect(asDrafts({ [key]: "a correction" })).toEqual({ [key]: "a correction" });
    const drafts = { [key]: "a correction" };
    const meta = { [key]: { owner: "A" } };
    // Its comment was posted: the local row is gone, and the draft is neither orphaned nor hidden.
    expect(draftUpkeep(drafts, meta, makeReview(), "A")).toEqual({ orphaned: [], unowned: [] });
    const [resolved] = resolveDrafts(drafts, makeReview(), makeSession(), "head", meta);
    expect(resolved).toMatchObject({ key, posted: true, locationLabel: "Edit · posted comment" });
  });

  it("resolves timeline review edits, keeps non-editable ones to copy or discard, and identifies orphaned reply/edit keys", () => {
    const session = makeSession();
    const review = makeReview({
      threads: [
        makeThread({
          id: "T_live",
          path: "src/widget.ts",
          side: "RIGHT",
          line: 8,
          comments: [
            makeComment({ id: "C_mine", body: "my comment", viewerCanUpdate: true }),
            makeComment({ id: "C_other", body: "not mine", viewerCanUpdate: false }),
          ],
        }),
      ],
      conversation: [makeConversationComment({ id: "IC_1", body: "convo", viewerCanUpdate: true })],
      timeline: [
        {
          id: "PRR_submitted",
          type: "review",
          actor: "me",
          at: "2026-11-15T10:00:00Z",
          state: "COMMENTED",
          body: "my review summary",
          url: null,
          commentCount: 1,
          viewerCanUpdate: true,
        },
      ],
    });

    const drafts = {
      [replyDraftKey("T_live")]: "valid reply",
      [replyDraftKey("T_deleted")]: "orphaned reply",
      [editDraftKey("C_mine")]: "valid thread edit",
      [editDraftKey("C_other")]: "cannot update this comment",
      [editDraftKey("C_deleted")]: "orphaned edit",
      [editDraftKey("PRR_submitted")]: "updated review summary",
    };

    const mine = { owner: "U_me" };
    const ownedByMe = Object.fromEntries(Object.keys(drafts).map((key) => [key, mine]));
    expect(draftUpkeep(drafts, ownedByMe, review, "U_me").orphaned.toSorted()).toEqual(
      [editDraftKey("C_deleted"), replyDraftKey("T_deleted")].toSorted(),
    );
    // Another identity's view never judges these drafts.
    expect(draftUpkeep(drafts, ownedByMe, review, "U_other")).toEqual({
      orphaned: [],
      unowned: [],
    });
    // Without a recorded identity nothing is orphaned; reachable targets are claimable.
    expect(draftUpkeep(drafts, {}, review, "U_me")).toEqual({
      orphaned: [],
      unowned: [replyDraftKey("T_live"), editDraftKey("C_mine"), editDraftKey("PRR_submitted")],
    });
    // The recorded identity survives a reload of persisted metadata.
    expect(asDraftMetaMap(ownedByMe, drafts)?.[editDraftKey("C_mine")]).toEqual(mine);

    // Drafts on gone targets are dropped; one on a comment the viewer cannot edit stays, to copy
    // or discard (its editor saves nothing).
    const resolved = resolveDrafts(drafts, review, session, "head");
    expect(resolved.map((r) => [r.key, r.locationLabel])).toEqual([
      [replyDraftKey("T_live"), "Reply · src/widget.ts:8"],
      [editDraftKey("C_mine"), "Edit · src/widget.ts:8"],
      [editDraftKey("C_other"), "Edit · src/widget.ts:8"],
      [editDraftKey("PRR_submitted"), "Edit · Conversation"],
    ]);

    const grouped = groupResolvedDraftsByPath(resolved);
    expect(grouped.get("src/widget.ts")).toHaveLength(3);
    expect(draftIndex(drafts).count).toBe(6);
  });
});
