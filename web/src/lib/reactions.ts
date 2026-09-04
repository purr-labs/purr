// Reaction display and the optimistic cache toggle, pure for testing.

import type { ReactionContent, ReactionGroup, ReviewPayload } from "@purr/api-types";

/** GitHub's eight reactions, in picker order. */
export const REACTION_CONTENTS: readonly ReactionContent[] = [
  "THUMBS_UP",
  "THUMBS_DOWN",
  "LAUGH",
  "HOORAY",
  "CONFUSED",
  "HEART",
  "ROCKET",
  "EYES",
];

/** The emoji each reaction renders as. */
export const REACTION_EMOJI: Record<ReactionContent, string> = {
  THUMBS_UP: "👍",
  THUMBS_DOWN: "👎",
  LAUGH: "😄",
  HOORAY: "🎉",
  CONFUSED: "😕",
  HEART: "❤️",
  ROCKET: "🚀",
  EYES: "👀",
};

/**
 * Toggles the viewer's reaction inside one comment's groups. A content with
 * no group yet (GitHub omits empty groups in some payloads) gets one.
 */
export const toggleReactionInGroups = (
  groups: ReactionGroup[],
  content: ReactionContent,
): ReactionGroup[] => {
  const existing = groups.find((group) => group.content === content);
  if (!existing) return [...groups, { content, count: 1, viewerHasReacted: true }];
  return groups.map((group) =>
    group.content === content
      ? {
          ...group,
          viewerHasReacted: !group.viewerHasReacted,
          count: group.count + (group.viewerHasReacted ? -1 : 1),
        }
      : group,
  );
};

/**
 * The optimistic cache update for a reaction toggle: a new payload where the
 * comment (thread or conversation) with `subjectId` has `content` flipped.
 * Returns the payload untouched when the subject isn't in it.
 */
export const toggleReactionInPayload = (
  payload: ReviewPayload,
  subjectId: string,
  content: ReactionContent,
): ReviewPayload => ({
  ...payload,
  threads: payload.threads.map((thread) => ({
    ...thread,
    comments: thread.comments.map((comment) =>
      comment.id === subjectId
        ? { ...comment, reactions: toggleReactionInGroups(comment.reactions, content) }
        : comment,
    ),
  })),
  conversation: payload.conversation.map((comment) =>
    comment.id === subjectId
      ? { ...comment, reactions: toggleReactionInGroups(comment.reactions, content) }
      : comment,
  ),
});

/** Whether the viewer currently has `content` on the subject (drives add vs remove). */
export const viewerHasReaction = (groups: ReactionGroup[], content: ReactionContent): boolean =>
  groups.some((group) => group.content === content && group.viewerHasReacted);
