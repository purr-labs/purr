import type {
  ReactionContent,
  ReviewPayload,
  ProcessStamp,
  Side,
  WriteReceipt,
} from "@purr/api-types";
import { toggleReactionInPayload, viewerHasReaction } from "./reactions.ts";
import { includesAcknowledgement } from "./stamp.ts";

export type ReviewEdit =
  | { kind: "reaction"; subjectId: string; content: ReactionContent; active: boolean }
  | { kind: "resolve"; threadId: string; resolved: boolean }
  | { kind: "response"; patch: ReviewPatch }
  | { kind: "comment-change"; id: string; body?: string }
  | { kind: "pending-body"; id: string; body: string }
  | { kind: "finish-review"; discard: boolean }
  | {
      kind: "temporary";
      id: string;
      body: string;
      createdAt: string;
      target:
        | { type: "conversation" }
        | { type: "reply"; threadId: string; pending: boolean }
        | {
            type: "thread";
            path: string;
            side: Side;
            line: number | null;
            startLine: number | null;
            commit: string | null;
            pending: boolean;
          };
    };

export const isTemporaryReviewComment = (id: string): boolean => id.startsWith("temporary-review:");

type ItemPatch<T> = { upsert: T[]; removed: string[] };
export interface ReviewPatch {
  threads: ItemPatch<ReviewPayload["threads"][number]>;
  conversation: ItemPatch<ReviewPayload["conversation"][number]>;
  timeline: ItemPatch<ReviewPayload["timeline"][number]>;
  fields: Partial<Pick<ReviewPayload, "pending" | "offline" | "timelineError" | "heldOutbox">>;
}

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
function diffItems<T extends { id: string }>(before: T[], after: T[]): ItemPatch<T> {
  const old = new Map(before.map((item) => [item.id, item]));
  const current = new Set(after.map((item) => item.id));
  return {
    upsert: after.filter((item) => !equal(old.get(item.id), item)),
    removed: before.filter((item) => !current.has(item.id)).map((item) => item.id),
  };
}
export function reviewResponsePatch(before: ReviewPayload, after: ReviewPayload): ReviewPatch {
  const fields: ReviewPatch["fields"] = {};
  if (!equal(before.pending, after.pending)) fields.pending = after.pending;
  if (before.offline !== after.offline) fields.offline = after.offline;
  if (before.timelineError !== after.timelineError) fields.timelineError = after.timelineError;
  if (!equal(before.heldOutbox, after.heldOutbox)) fields.heldOutbox = after.heldOutbox;
  return {
    threads: diffItems(before.threads, after.threads),
    conversation: diffItems(before.conversation, after.conversation),
    timeline: diffItems(before.timeline, after.timeline),
    fields,
  };
}
function applyItems<T extends { id: string }>(items: T[], patch: ItemPatch<T>): T[] {
  const replacements = new Map(patch.upsert.map((item) => [item.id, item]));
  const removed = new Set(patch.removed);
  const result = items
    .filter((item) => !removed.has(item.id))
    .map((item) => {
      const replacement = replacements.get(item.id);
      replacements.delete(item.id);
      return replacement ?? item;
    });
  return [...result, ...replacements.values()];
}

export interface PendingReviewEdit {
  edit: ReviewEdit;
  ack?: ProcessStamp;
  /**
   * Its write changed the outbox (queued to it, or a change of it alone): a review that merges
   * the outbox past `ack` shows it.
   */
  outbox?: boolean;
}

/** Whether a write's receipt names a change of the outbox: queued to it, or of it alone. */
export const changedOutbox = (receipt: WriteReceipt | undefined): boolean =>
  receipt?.queued === true || receipt?.outbox === true;

export function isReviewEditConfirmed(payload: ReviewPayload, pending: PendingReviewEdit): boolean {
  return (
    includesAcknowledgement(payload.stamp, pending.ack) ||
    (pending.outbox === true && includesAcknowledgement(payload.outboxStamp, pending.ack))
  );
}

export const applyPendingReviewEdits = (
  payload: ReviewPayload,
  pending: PendingReviewEdit[],
): ReviewPayload => {
  let displayed = payload;
  for (const pendingEdit of pending) {
    if (isReviewEditConfirmed(payload, pendingEdit)) continue;
    const { edit } = pendingEdit;
    if (edit.kind === "temporary") {
      const comment = {
        id: edit.id,
        databaseId: null,
        body: edit.body,
        createdAt: edit.createdAt,
        viewerCanUpdate: false,
        viewerCanDelete: false,
        url: null,
        reactions: [],
      };
      const target = edit.target;
      if (target.type === "conversation")
        displayed = { ...displayed, conversation: [...displayed.conversation, comment] };
      else if (target.type === "reply")
        displayed = {
          ...displayed,
          threads: displayed.threads.map((thread) =>
            thread.id === target.threadId
              ? {
                  ...thread,
                  comments: [...thread.comments, { ...comment, pending: target.pending }],
                }
              : thread,
          ),
        };
      else
        displayed = {
          ...displayed,
          threads: [
            ...displayed.threads,
            {
              id: edit.id,
              path: target.path,
              subjectType: target.line === null ? "FILE" : "LINE",
              line: target.line,
              startLine: target.startLine,
              originalLine: target.line,
              originalStartLine: target.startLine,
              originalCommit: target.commit,
              commit: target.commit,
              diffHunk: "",
              side: target.side,
              startSide: target.startLine === null ? null : target.side,
              isResolved: false,
              isOutdated: false,
              viewerCanResolve: false,
              viewerCanUnresolve: false,
              comments: [{ ...comment, pending: target.pending }],
              commentsTruncated: false,
            },
          ],
        };
    } else if (edit.kind === "pending-body") {
      displayed = {
        ...displayed,
        pending: { id: displayed.pending?.id ?? edit.id, body: edit.body },
      };
    } else if (edit.kind === "finish-review") {
      displayed = {
        ...displayed,
        pending: null,
        threads: displayed.threads
          .map((thread) => ({
            ...thread,
            comments: edit.discard
              ? thread.comments.filter((comment) => !comment.pending)
              : thread.comments.map((comment) =>
                  comment.pending ? { ...comment, pending: false } : comment,
                ),
          }))
          .filter((thread) => thread.comments.length > 0),
      };
    } else if (edit.kind === "comment-change") {
      // An edited body is purr's until GitHub reads it back (`bodyUnconfirmed`: `contentSource.ts`).
      const change = <T extends { id: string; body: string }>(items: T[]): T[] =>
        edit.body === undefined
          ? items.filter((item) => item.id !== edit.id)
          : items.map((item) =>
              item.id === edit.id ? { ...item, body: edit.body!, bodyUnconfirmed: true } : item,
            );
      displayed = {
        ...displayed,
        conversation: change(displayed.conversation),
        timeline:
          edit.body === undefined
            ? displayed.timeline
            : displayed.timeline.map((event) =>
                event.type === "review" && event.id === edit.id
                  ? { ...event, body: edit.body!, bodyUnconfirmed: true as const }
                  : event,
              ),
        threads: displayed.threads
          .map((thread) => ({ ...thread, comments: change(thread.comments) }))
          .filter(
            (thread) =>
              thread.comments.length > 0 ||
              !displayed.threads
                .find((old) => old.id === thread.id)
                ?.comments.some((comment) => comment.id === edit.id),
          ),
      };
    } else if (edit.kind === "response") {
      displayed = {
        ...displayed,
        ...edit.patch.fields,
        threads: applyItems(displayed.threads, edit.patch.threads),
        conversation: applyItems(displayed.conversation, edit.patch.conversation),
        timeline: applyItems(displayed.timeline, edit.patch.timeline),
      };
    } else if (edit.kind === "resolve") {
      displayed = {
        ...displayed,
        threads: displayed.threads.map((thread) =>
          thread.id === edit.threadId ? { ...thread, isResolved: edit.resolved } : thread,
        ),
      };
    } else {
      const comment =
        displayed.conversation.find((item) => item.id === edit.subjectId) ??
        displayed.threads
          .flatMap((thread) => thread.comments)
          .find((item) => item.id === edit.subjectId);
      if (comment && viewerHasReaction(comment.reactions, edit.content) !== edit.active) {
        displayed = toggleReactionInPayload(displayed, edit.subjectId, edit.content);
      }
    }
  }
  return displayed;
};
