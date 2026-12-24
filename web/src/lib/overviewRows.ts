// The Conversation pane's rows, and the names find, search and drafts know them by.
import type { ConversationCommentPayload, TimelineEventPayload } from "@purr/api-types";

/** One row of `Overview`'s interleaved conversation: either an issue comment or a timeline event. */
type OverviewRow =
  | { kind: "comment"; at: number; comment: ConversationCommentPayload }
  | { kind: "event"; at: number; event: TimelineEventPayload };

/**
 * Merges issue comments and timeline events into one chronological list —
 * the Conversation view's whole point: a submitted review or a force-push
 * reads in its actual place among the comments, not off in its own tab.
 * Stable sort (`Array.prototype.sort` is spec-guaranteed stable) keeps ties
 * (rare — same-instant events) in each source's own original order.
 */
export const overviewRows = (
  conversation: readonly ConversationCommentPayload[],
  timeline: readonly TimelineEventPayload[],
): OverviewRow[] =>
  [
    ...conversation.map((comment) => ({
      kind: "comment" as const,
      at: Date.parse(comment.createdAt),
      comment,
    })),
    ...timeline.map((event) => ({ kind: "event" as const, at: Date.parse(event.at), event })),
  ].toSorted((a, b) => a.at - b.at);

/** An overview row's `data-conversation-item`: what find and search name it by. */
export const overviewItem = (row: OverviewRow): string =>
  row.kind === "comment" ? `comment:${row.comment.id}` : `event:${row.event.id}`;
