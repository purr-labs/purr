import type {
  ConversationCommentPayload,
  PendingReviewPayload,
  ReactionContent,
  ReactionGroup,
  ReviewCommentPayload,
  ReviewPayload,
  ReviewThreadPayload,
  TimelineEventPayload,
  TimelineReviewEvent,
} from "@purr/api-types";

export type SharedReaction = Omit<ReactionGroup, "viewerHasReacted">;
export type SharedReviewComment = Omit<
  ReviewCommentPayload,
  "viewerCanUpdate" | "viewerCanDelete" | "reactions" | "pending" | "local" | "syncError"
> & { reactions: SharedReaction[] };
export type SharedReviewThread = Omit<
  ReviewThreadPayload,
  "viewerCanResolve" | "viewerCanUnresolve" | "comments"
> & { comments: SharedReviewComment[] };
export type SharedConversationComment = Omit<
  ConversationCommentPayload,
  "viewerCanUpdate" | "viewerCanDelete" | "reactions" | "local" | "syncError"
> & { reactions: SharedReaction[] };

export type SharedTimelineEvent =
  | Omit<TimelineReviewEvent, "viewerCanUpdate">
  | Exclude<TimelineEventPayload, TimelineReviewEvent>;

/** Everything in a ReviewPayload that does not depend on the viewer. */
export interface SharedReview {
  threads: SharedReviewThread[];
  conversation: SharedConversationComment[];
  timeline: SharedTimelineEvent[];
  timelineError?: ReviewPayload["timelineError"];
}

export interface ViewerNodeFacts {
  viewerCanUpdate?: boolean;
  viewerCanDelete?: boolean;
  viewerCanResolve?: boolean;
  viewerCanUnresolve?: boolean;
  /** Reaction contents the viewer has reacted with, in the original group order. */
  reacted: ReactionContent[];
}

/** Everything in a ReviewPayload that depends on the viewer. */
export interface ViewerReview {
  pending: PendingReviewPayload | null;
  /** Keyed by thread, comment or timeline review node id. */
  facts: Record<string, ViewerNodeFacts>;
  /** Viewer-only comments (PENDING, or outbox `local`) with their index in their thread. */
  threadComments: { threadId: string; index: number; comment: ReviewCommentPayload }[];
  /** Threads whose comments are all viewer-only, with their index in `threads`. */
  threads: { index: number; thread: ReviewThreadPayload }[];
  /** Viewer-only conversation comments (outbox `local`) with their index. */
  conversation: { index: number; comment: ConversationCommentPayload }[];
  /** View metadata carried through unchanged. */
  meta: Pick<
    ReviewPayload,
    "stamp" | "ackStamp" | "outboxWrite" | "writeUnconfirmed" | "offline" | "heldOutbox"
  >;
  /** The split payload's top-level key order, which differs between producers. */
  keys: string[];
}

// Key orders of the payload types, so a composed payload serialises exactly
// like the one that was split.
const COMMENT_KEYS = [
  "id",
  "databaseId",
  "author",
  "authorIsBot",
  "authorUrl",
  "body",
  "createdAt",
  "pending",
  "viewerCanUpdate",
  "viewerCanDelete",
  "url",
  "reactions",
  "local",
  "syncError",
];
const THREAD_KEYS = [
  "id",
  "path",
  "subjectType",
  "line",
  "startLine",
  "originalLine",
  "originalStartLine",
  "originalCommit",
  "commit",
  "diffHunk",
  "side",
  "startSide",
  "isResolved",
  "isOutdated",
  "viewerCanResolve",
  "viewerCanUnresolve",
  "comments",
  "commentsTruncated",
];
const CONVERSATION_KEYS = [
  "id",
  "databaseId",
  "author",
  "authorIsBot",
  "authorUrl",
  "body",
  "createdAt",
  "url",
  "viewerCanUpdate",
  "viewerCanDelete",
  "reactions",
  "local",
  "syncError",
];
const META_KEYS = [
  "stamp",
  "ackStamp",
  "outboxStamp",
  "outboxWrite",
  "writeUnconfirmed",
  "offline",
  "heldOutbox",
] as const;

/**
 * Compile-time guard: every top-level `ReviewPayload` key is placed by split
 * and compose. A new key fails here until it is handled.
 */
type HandledKey =
  | "pending"
  | "threads"
  | "conversation"
  | "timeline"
  | "timelineError"
  | (typeof META_KEYS)[number];
type AllHandled<Unhandled extends never> = Unhandled;
type _EveryPayloadKeyHandled = AllHandled<Exclude<keyof ReviewPayload, HandledKey>>;

/** `source` with its keys in `keys` order (unknown keys last); the type is `source`'s own. */
function ordered<T extends object>(keys: readonly string[], source: T): T {
  const read: Record<string, unknown> = Object.fromEntries(Object.entries(source));
  const out: Record<string, unknown> = {};
  for (const key of keys) if (key in read) out[key] = read[key];
  for (const key of Object.keys(read)) if (!(key in out)) out[key] = read[key];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same keys and values as `source`, only reordered
  return out as T;
}

function viewerOnlyComment(comment: ReviewCommentPayload): boolean {
  return comment.pending || comment.local === true;
}

function sharedReactions(groups: ReactionGroup[]): SharedReaction[] {
  return groups.map(({ content, count }) => ({ content, count }));
}

function reactedContents(groups: ReactionGroup[]): ReactionContent[] {
  return groups.filter((group) => group.viewerHasReacted).map((group) => group.content);
}

function composeReactions(groups: SharedReaction[], reacted: ReactionContent[]): ReactionGroup[] {
  return groups.map((group) => ({ ...group, viewerHasReacted: reacted.includes(group.content) }));
}

export function splitReviewPayload(payload: ReviewPayload): {
  shared: SharedReview;
  viewer: ViewerReview;
} {
  const facts: Record<string, ViewerNodeFacts> = {};
  const threadComments: ViewerReview["threadComments"] = [];
  const viewerThreads: ViewerReview["threads"] = [];
  const sharedThreads: SharedReviewThread[] = [];

  payload.threads.forEach((thread, index) => {
    if (thread.comments.length > 0 && thread.comments.every(viewerOnlyComment)) {
      viewerThreads.push({ index, thread });
      return;
    }
    const { viewerCanResolve, viewerCanUnresolve, comments, ...threadRest } = thread;
    facts[thread.id] = { viewerCanResolve, viewerCanUnresolve, reacted: [] };
    const sharedComments: SharedReviewComment[] = [];
    comments.forEach((comment, commentIndex) => {
      if (viewerOnlyComment(comment)) {
        threadComments.push({ threadId: thread.id, index: commentIndex, comment });
        return;
      }
      const {
        viewerCanUpdate,
        viewerCanDelete,
        reactions,
        pending: _pending,
        local: _local,
        syncError: _syncError,
        ...rest
      } = comment;
      facts[comment.id] = { viewerCanUpdate, viewerCanDelete, reacted: reactedContents(reactions) };
      sharedComments.push({ ...rest, reactions: sharedReactions(reactions) });
    });
    sharedThreads.push({ ...threadRest, comments: sharedComments });
  });

  const viewerConversation: ViewerReview["conversation"] = [];
  const sharedConversation: SharedConversationComment[] = [];
  payload.conversation.forEach((comment, index) => {
    if (comment.local === true) {
      viewerConversation.push({ index, comment });
      return;
    }
    const {
      viewerCanUpdate,
      viewerCanDelete,
      reactions,
      local: _local,
      syncError: _syncError,
      ...rest
    } = comment;
    facts[comment.id] = { viewerCanUpdate, viewerCanDelete, reacted: reactedContents(reactions) };
    sharedConversation.push({ ...rest, reactions: sharedReactions(reactions) });
  });

  // A review event's `viewerCanUpdate` is the producer's last, optional key:
  // it becomes a fact only when present, so compose can re-append it as is.
  const sharedTimeline: SharedTimelineEvent[] = payload.timeline.map((event) => {
    if (event.type !== "review" || !("viewerCanUpdate" in event)) return event;
    const { viewerCanUpdate, ...rest } = event;
    facts[event.id] = { viewerCanUpdate, reacted: [] };
    return rest;
  });

  const shared: SharedReview = {
    threads: sharedThreads,
    conversation: sharedConversation,
    timeline: sharedTimeline,
  };
  if ("timelineError" in payload) shared.timelineError = payload.timelineError;

  const meta: ViewerReview["meta"] = {};
  for (const key of META_KEYS) {
    if (key in payload) (meta as Record<string, unknown>)[key] = payload[key];
  }

  return {
    shared,
    viewer: {
      pending: payload.pending,
      facts,
      threadComments,
      threads: viewerThreads,
      conversation: viewerConversation,
      meta,
      keys: Object.keys(payload),
    },
  };
}

export function composeReviewPayload(shared: SharedReview, viewer: ViewerReview): ReviewPayload {
  const noFacts: ViewerNodeFacts = { reacted: [] };

  const threads: ReviewThreadPayload[] = shared.threads.map((thread) => {
    const threadFacts = viewer.facts[thread.id] ?? noFacts;
    const comments: ReviewCommentPayload[] = thread.comments.map((comment) => {
      const commentFacts = viewer.facts[comment.id] ?? noFacts;
      return ordered(COMMENT_KEYS, {
        ...comment,
        pending: false,
        viewerCanUpdate: commentFacts.viewerCanUpdate ?? false,
        viewerCanDelete: commentFacts.viewerCanDelete ?? false,
        reactions: composeReactions(comment.reactions, commentFacts.reacted),
      });
    });
    const mine = viewer.threadComments
      .filter((entry) => entry.threadId === thread.id)
      .toSorted((a, b) => a.index - b.index);
    for (const { index, comment } of mine) comments.splice(index, 0, comment);
    return ordered(THREAD_KEYS, {
      ...thread,
      viewerCanResolve: threadFacts.viewerCanResolve ?? false,
      viewerCanUnresolve: threadFacts.viewerCanUnresolve ?? false,
      comments,
    });
  });
  for (const { index, thread } of viewer.threads.toSorted((a, b) => a.index - b.index)) {
    threads.splice(index, 0, thread);
  }

  const conversation: ConversationCommentPayload[] = shared.conversation.map((comment) => {
    const commentFacts = viewer.facts[comment.id] ?? noFacts;
    return ordered(CONVERSATION_KEYS, {
      ...comment,
      viewerCanUpdate: commentFacts.viewerCanUpdate ?? false,
      viewerCanDelete: commentFacts.viewerCanDelete ?? false,
      reactions: composeReactions(comment.reactions, commentFacts.reacted),
    });
  });
  for (const { index, comment } of viewer.conversation.toSorted((a, b) => a.index - b.index)) {
    conversation.splice(index, 0, comment);
  }

  const timeline: TimelineEventPayload[] = shared.timeline.map((event) => {
    const viewerCanUpdate = viewer.facts[event.id]?.viewerCanUpdate;
    if (event.type !== "review" || viewerCanUpdate === undefined) return event;
    return { ...event, viewerCanUpdate };
  });

  const payload: ReviewPayload = {
    ...viewer.meta,
    pending: viewer.pending,
    threads,
    conversation,
    timeline,
  };
  if ("timelineError" in shared) payload.timelineError = shared.timelineError;
  return ordered(viewer.keys, payload);
}
