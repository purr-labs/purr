// The operations purr's review workflow performs on one change under review, named by what
// the workflow does with them and typed in purr's own shapes. Each provider has an adapter
// that reads and writes its own provider and normalizes inside itself, so no provider's wire
// shape crosses these types.
//
// Adapter contract (see `ProviderCapabilities`): an adapter sends no data for a capability its
// column declares false. Here that means no `draft` on an opened change without `draftState`,
// no reactions without `reactions`, and no pending comments without `batchedReview`.

import type {
  ConversationCommentPayload,
  ProviderCapabilities,
  ReviewThreadPayload,
  Side,
} from "@purr/api-types";

/** Where a change stands. */
export type ChangeState = "open" | "closed" | "merged";

/** What opening a change for review yields: the facts a review is built on. */
export interface OpenedChange {
  /** The provider's id for the change: opaque to purr, stable while the change exists. */
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  /** Who opened it; null when the provider no longer knows them (a deleted account). */
  readonly author: string | null;
  readonly state: ChangeState;
  /** The branch the change merges into. */
  readonly baseBranch: string;
  /** The branch the change is built on. */
  readonly headBranch: string;
  /** The head commit: what the diff is read at. */
  readonly head: string;
  /** The change's commits the provider returned with the open, oldest first. */
  readonly commits: readonly string[];
  /** False when the provider holds more commits than `commits` lists. */
  readonly commitsComplete: boolean;
  /** Whether the change is marked draft. Present only where the provider declares `draftState`. */
  readonly draft?: boolean;
}

/** Where a new comment sits: a whole file, or a line (or range of lines) on one side of the diff. */
export type CommentAnchor =
  | { readonly subjectType: "FILE"; readonly path: string }
  | {
      readonly subjectType: "LINE";
      readonly path: string;
      /** The last line of the range, numbered in `side`'s file. */
      readonly line: number;
      readonly side: Side;
      /** The first line of a multi-line range. */
      readonly startLine?: number;
      readonly startSide?: Side;
    };

/** A new comment on the diff. */
export type NewComment = CommentAnchor & { readonly body: string };

/** The change's head and base branch, as `diffBase` reads them. */
export type DiffEnds = Pick<OpenedChange, "baseBranch" | "head">;

/** The review workflow's operations on one change, bound to it by the adapter's factory. */
export interface ChangeOperations {
  /** The provider's column: which capabilities the answers below may carry data for. */
  readonly capabilities: ProviderCapabilities;
  /** Reads the change's facts. */
  open(): Promise<OpenedChange>;
  /**
   * The commit the change's diff starts from (the merge base of `head` and `baseBranch`), or
   * null when the provider cannot say; the caller then falls back to the first commit's parent.
   */
  diffBase(ends: DiffEnds): Promise<string | null>;
  /** Every review thread on the diff, oldest first. */
  threads(): Promise<ReviewThreadPayload[]>;
  /** The change's top-level conversation comments, oldest first. */
  conversation(): Promise<ConversationCommentPayload[]>;
  /**
   * Publishes one comment at once, anchored in the diff at commit `at` (the head the diff was
   * shown at, or an earlier commit of the change). Answers the new comment's id.
   */
  postComment(at: string, comment: NewComment): Promise<string>;
  /** Replies to a thread. */
  reply(threadId: string, body: string): Promise<void>;
  /** Adds a top-level conversation comment. */
  postConversationComment(body: string): Promise<void>;
}
