import { describe, expect, it } from "vitest";

import { makeComment, makeReview, makeThread } from "../test/fixtures.tsx";
import { toggleReactionInGroups, toggleReactionInPayload, viewerHasReaction } from "./reactions.ts";

describe("reaction toggling (the optimistic cache update)", () => {
  it("adds the viewer to an existing group", () => {
    const groups = [{ content: "ROCKET" as const, count: 2, viewerHasReacted: false }];
    expect(toggleReactionInGroups(groups, "ROCKET")).toEqual([
      { content: "ROCKET", count: 3, viewerHasReacted: true },
    ]);
  });

  it("removes the viewer from a group they reacted in", () => {
    const groups = [{ content: "EYES" as const, count: 1, viewerHasReacted: true }];
    expect(toggleReactionInGroups(groups, "EYES")).toEqual([
      { content: "EYES", count: 0, viewerHasReacted: false },
    ]);
  });

  it("creates a group when the content had none", () => {
    expect(toggleReactionInGroups([], "HEART")).toEqual([
      { content: "HEART", count: 1, viewerHasReacted: true },
    ]);
  });

  it("toggles only the target comment inside the whole payload", () => {
    const payload = makeReview({
      threads: [
        makeThread({
          comments: [
            makeComment({ id: "c1", reactions: [] }),
            makeComment({ id: "c2", reactions: [] }),
          ],
        }),
      ],
      conversation: [
        {
          id: "ic1",
          databaseId: 1,
          author: "octocat",
          body: "hello",
          createdAt: "2026-08-30T00:00:00Z",
          reactions: [],
        },
      ],
    });

    const toggled = toggleReactionInPayload(payload, "c2", "LAUGH");
    expect(toggled.threads[0]!.comments[0]!.reactions).toEqual([]);
    expect(toggled.threads[0]!.comments[1]!.reactions).toEqual([
      { content: "LAUGH", count: 1, viewerHasReacted: true },
    ]);

    const conversationToggle = toggleReactionInPayload(payload, "ic1", "EYES");
    expect(conversationToggle.conversation[0]!.reactions).toEqual([
      { content: "EYES", count: 1, viewerHasReacted: true },
    ]);
    // The original payload is never mutated (React Query cache safety).
    expect(payload.threads[0]!.comments[1]!.reactions).toEqual([]);
    expect(payload.conversation[0]!.reactions).toEqual([]);
  });

  it("viewerHasReaction reads the viewer's state for one content", () => {
    const groups = [
      { content: "EYES" as const, count: 2, viewerHasReacted: true },
      { content: "HEART" as const, count: 1, viewerHasReacted: false },
    ];
    expect(viewerHasReaction(groups, "EYES")).toBe(true);
    expect(viewerHasReaction(groups, "HEART")).toBe(false);
    expect(viewerHasReaction(groups, "ROCKET")).toBe(false);
  });
});
