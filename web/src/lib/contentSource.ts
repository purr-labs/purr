/**
 * Where a render's content came from (`ContentSource`): `published` only for text GitHub already
 * has as shown. The server decides what that allows (sending its image URLs to GitHub to render);
 * the client only says which it is, and says `unpublished` whenever it can't be sure.
 */
import type { ContentSource } from "@purr/api-types";
import { isTemporaryReviewComment } from "./reviewEdits.ts";

declare module "@purr/api-types" {
  /** Client-only: the body shown is an optimistic edit GitHub hasn't confirmed yet. */
  interface ReviewCommentPayload {
    bodyUnconfirmed?: true;
  }
  interface ConversationCommentPayload {
    bodyUnconfirmed?: true;
  }
  interface TimelineReviewEvent {
    bodyUnconfirmed?: true;
  }
  interface PrInfo {
    bodyUnconfirmed?: true;
  }
}

/** A comment's (or a review's) source: unpublished while only purr has its body. */
export const commentSource = (comment: {
  readonly id: string;
  readonly local?: boolean | undefined;
  readonly bodyUnconfirmed?: true | undefined;
}): ContentSource =>
  comment.local === true || isTemporaryReviewComment(comment.id) || comment.bodyUnconfirmed
    ? "unpublished"
    : "published";
