import { isTemporaryReviewComment } from "../lib/reviewEdits.ts";
import {
  ArrowUp,
  Check,
  CornerRightUp,
  FileDiff,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageSquare,
  Minus,
  Pencil,
  RotateCcw,
  UserMinus,
  UserPlus,
  X,
} from "lucide-react";
// The PR's Conversation surface: the description, the issue comments and the
// GitHub timeline interleaved chronologically, and the reply composer.
//
// It is PR-LEVEL, not a scope: a right-hand column beside the dock (see
// `App.tsx`'s `.layout`), so consulting the description never unmounts the
// diff you were reading. It used to be `scope === "overview"`, rendered inside
// every diff panel — which discarded the panel's file (and retitled its tab
// "No file") every time you looked at the description, and rendered the
// conversation N times in an N-way split.
//
// It shares `DiffPane.tsx`'s comment primitives (`CommentBody`, `CommentTime`,
// `EditControls`, `CommentEditor`, `LocalCommentChip`, `Reactions`), which the
// thread views use too, so those are imported rather than duplicated.

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  ConversationCommentPayload,
  ReviewEventState,
  TimelineEventPayload,
} from "@purr/api-types";

import {
  addConversationComment,
  deleteConversationComment,
  getPrDescription,
  selectCommit,
  updateConversationComment,
  updatePrDescription,
  updateSubmittedReview,
} from "../actions.ts";
import { isPrAuthor } from "../lib/author.ts";
import { CommentControls, insertMarkdownQuote } from "./CommentControls.tsx";
import {
  CommentBody,
  CommentEditor,
  CommentTime,
  LocalCommentChip,
  Reactions,
  useComposerDraft,
  useEditing,
} from "./DiffPane.tsx";
import { UserHoverTrigger } from "./Hovercard.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { CommentDiscussionIcon } from "./icons.tsx";
import { MergeBox } from "./MergeBox.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import {
  conversationCommentKey,
  editCommentKey,
  runExclusive,
  useInflight,
} from "../lib/inflight.ts";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { useReview, useSession } from "../queries.ts";
import { conversationDraftKey, prTabKey, toggleConversation, useUi } from "../store.ts";

const ConversationComment = ({
  comment,
  onQuoteReply,
}: {
  comment: ConversationCommentPayload;
  onQuoteReply: (body: string) => void;
}): ReactNode => {
  const [editing, setEditing] = useEditing(comment.id);
  const saving = useInflight(editCommentKey(comment.id));
  const prAuthor = useSession().data?.pr.author;
  const save = async (body: string): Promise<boolean> => {
    if (!body || body === comment.body) {
      setEditing(false);
      return true;
    }
    // Only success closes the editor — see `ThreadComment.save`'s comment:
    // `updateConversationComment` used to be void and this closed
    // unconditionally, discarding the revised body on a failed PATCH.
    const saved = await updateConversationComment(comment.id, body);
    if (saved) setEditing(false);
    return saved;
  };
  return (
    <div className="comment-card">
      <header>
        <span>
          {comment.author ? (
            <UserHoverTrigger
              login={comment.author}
              kind={comment.authorIsBot ? "bot" : undefined}
              url={comment.authorUrl}
              className="comment-author"
            >
              {comment.author}
            </UserHoverTrigger>
          ) : (
            ""
          )}
          {/* #15: see `ThreadComment`'s identical chip. */}
          {isPrAuthor(comment.author, prAuthor) && <span className="chip author-chip">Author</span>}
          <LocalCommentChip comment={comment} />
          <CommentTime createdAt={comment.createdAt} url={comment.url} />
        </span>
        <CommentControls
          id={comment.id}
          body={comment.body}
          url={comment.url}
          editing={editing}
          viewerCanUpdate={comment.viewerCanUpdate}
          onEdit={() => setEditing(true)}
          viewerCanDelete={comment.viewerCanDelete}
          onDelete={() => deleteConversationComment(comment.id)}
          onQuoteReply={() => onQuoteReply(comment.body)}
        />
      </header>
      {editing ? (
        <CommentEditor
          commentId={comment.id}
          initial={comment.body}
          busy={saving}
          onCancel={() => setEditing(false)}
          onSave={save}
        />
      ) : (
        <>
          <CommentBody text={comment.body} url={comment.url} />
          {/* A local comment has no GitHub node id to react to yet. */}
          {!comment.local && !isTemporaryReviewComment(comment.id) && (
            <Reactions subjectId={comment.id} reactions={comment.reactions} />
          )}
        </>
      )}
    </div>
  );
};

/* --------------------------------------------------------- timeline events
 *
 * Everything on the PR's GitHub timeline (submitted reviews, force-pushes,
 * commit pushes, review requests, ready/draft toggles, merge/close/reopen,
 * title renames) — interleaved chronologically with the issue comments in
 * `Overview`. Read-only: purr never mutates any of these.
 */

const REVIEW_STATE_LABEL: Record<ReviewEventState, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  COMMENTED: "Commented",
  DISMISSED: "Dismissed",
};

const REVIEW_STATE_CLASS: Record<ReviewEventState, string> = {
  APPROVED: "review-chip-approved",
  CHANGES_REQUESTED: "review-chip-changes",
  COMMENTED: "review-chip-commented",
  DISMISSED: "review-chip-dismissed",
};

const REVIEW_STATE_VERB: Record<ReviewEventState, string> = {
  APPROVED: "approved these changes",
  CHANGES_REQUESTED: "requested changes",
  COMMENTED: "reviewed",
  DISMISSED: "reviewed (later dismissed)",
};

/** The actor byline shared by every timeline row: a hoverable login, or a neutral fallback. */
const TimelineActor = ({
  actor,
  actorIsBot,
  actorUrl,
}: {
  actor?: string;
  /** Absent for the few event types whose query still asks for `actor{login}`
   * alone — `PullRequestCommit`, `HeadRefForcePushedEvent`,
   * `RenamedTitleEvent` (see `TIMELINE_QUERY`'s own doc in src/github.ts). */
  actorIsBot?: boolean;
  actorUrl?: string;
}): ReactNode =>
  actor ? (
    <UserHoverTrigger
      login={actor}
      kind={actorIsBot ? "bot" : undefined}
      url={actorUrl}
      className="comment-author"
    >
      {actor}
    </UserHoverTrigger>
  ) : (
    <span className="comment-author">Someone</span>
  );

// Each timeline event's icon, built once — the timeline renders one per
// event. Decorative (`aria-hidden` on the glyph slot): the summary line beside
// it says what happened in words. Same shapes as the review pill's marks
// (`components/statusIcons.tsx`) for the same review states.
const TIMELINE_ICON_SIZE = 14;
const TIMELINE_ICON = {
  approved: <Check size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
  changesRequested: (
    <FileDiff size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />
  ),
  commented: <MessageSquare size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
  dismissed: <Minus size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
  reviewRequested: (
    <UserPlus size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />
  ),
  reviewRequestRemoved: (
    <UserMinus size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />
  ),
  pushed: <ArrowUp size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
  forcePushed: (
    <CornerRightUp size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />
  ),
  merged: <GitMerge size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
  ready: <GitPullRequest size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
  draft: (
    <GitPullRequestDraft size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />
  ),
  closed: (
    <GitPullRequestClosed size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />
  ),
  reopened: <RotateCcw size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
  renamed: <Pencil size={TIMELINE_ICON_SIZE} className="inline-icon" aria-hidden="true" />,
};

const CLOSE_ICON = <X size={16} aria-hidden="true" />;

/**
 * One timeline row's shell: an icon, then the actor/verb/time summary line,
 * with any extra content (a review body, an expandable commit list) below.
 */
const TimelineRow = ({
  glyph,
  summary,
  children,
}: {
  glyph: ReactNode;
  summary: ReactNode;
  children?: ReactNode;
}): ReactNode => (
  <div className="timeline-event">
    <div className="timeline-event-summary">
      <span className="timeline-event-glyph" aria-hidden="true">
        {glyph}
      </span>
      {summary}
    </div>
    {children}
  </div>
);

const TimelineReview = ({
  event,
  onQuoteReply,
}: {
  event: TimelineEventPayload & { type: "review" };
  onQuoteReply: (body: string) => void;
}): ReactNode => {
  const [editing, setEditing] = useEditing(event.id);
  const saving = useInflight(editCommentKey(event.id));
  const prAuthor = useSession().data?.pr.author;
  const canEdit = Boolean(event.body) && event.viewerCanUpdate === true;
  const save = async (body: string): Promise<boolean> => {
    if (!body || body === event.body) {
      setEditing(false);
      return true;
    }
    const saved = await updateSubmittedReview(event.id, body);
    if (saved) setEditing(false);
    return saved;
  };
  return (
    <TimelineRow
      glyph={
        event.state === "APPROVED"
          ? TIMELINE_ICON.approved
          : event.state === "CHANGES_REQUESTED"
            ? TIMELINE_ICON.changesRequested
            : TIMELINE_ICON.commented
      }
      summary={
        <>
          <TimelineActor
            actor={event.actor}
            actorIsBot={event.actorIsBot}
            actorUrl={event.actorUrl}
          />{" "}
          {/* #15: see `ThreadComment`'s identical chip. */}
          {isPrAuthor(event.actor, prAuthor) && (
            <span className="chip author-chip">Author</span>
          )}{" "}
          {REVIEW_STATE_VERB[event.state]}
          <span className={`chip review-chip ${REVIEW_STATE_CLASS[event.state]}`}>
            {REVIEW_STATE_LABEL[event.state]}
          </span>
          <CommentTime createdAt={event.at} url={event.url} />
          <CommentControls
            id={event.id}
            body={event.body}
            url={event.url}
            editing={editing}
            viewerCanUpdate={canEdit}
            onEdit={() => setEditing(true)}
            onQuoteReply={event.body ? () => onQuoteReply(event.body) : undefined}
          />
        </>
      }
    >
      {editing ? (
        <CommentEditor
          commentId={event.id}
          initial={event.body}
          busy={saving}
          onCancel={() => setEditing(false)}
          onSave={save}
        />
      ) : (
        event.body && <CommentBody text={event.body} />
      )}
      {event.commentCount > 0 && (
        <p className="timeline-event-detail">
          {event.commentCount} inline comment{event.commentCount === 1 ? "" : "s"}
          {event.url && (
            <>
              {" "}
              —{" "}
              <a href={event.url} target="_blank" rel="noreferrer">
                view on GitHub
              </a>
            </>
          )}
        </p>
      )}
    </TimelineRow>
  );
};

const TimelineReviewDismissed = ({
  event,
}: {
  event: TimelineEventPayload & { type: "review_dismissed" };
}): ReactNode => (
  <TimelineRow
    glyph={TIMELINE_ICON.dismissed}
    summary={
      <>
        <TimelineActor
          actor={event.actor}
          actorIsBot={event.actorIsBot}
          actorUrl={event.actorUrl}
        />{" "}
        dismissed a review
        <CommentTime createdAt={event.at} url={null} />
      </>
    }
  >
    {event.dismissalMessage && <p className="timeline-event-detail">{event.dismissalMessage}</p>}
  </TimelineRow>
);

const TimelineReviewRequested = ({
  event,
}: {
  event: TimelineEventPayload & { type: "review_requested" };
}): ReactNode => (
  <TimelineRow
    glyph={TIMELINE_ICON.reviewRequested}
    summary={
      <>
        <TimelineActor
          actor={event.actor}
          actorIsBot={event.actorIsBot}
          actorUrl={event.actorUrl}
        />{" "}
        requested a review
        {event.requestedReviewer && <> from {event.requestedReviewer}</>}
        <CommentTime createdAt={event.at} url={null} />
      </>
    }
  />
);

const TimelineReviewRequestRemoved = ({
  event,
}: {
  event: TimelineEventPayload & { type: "review_request_removed" };
}): ReactNode => (
  <TimelineRow
    glyph={TIMELINE_ICON.reviewRequestRemoved}
    summary={
      <>
        <TimelineActor
          actor={event.actor}
          actorIsBot={event.actorIsBot}
          actorUrl={event.actorUrl}
        />{" "}
        removed the review request
        {event.requestedReviewer && <> for {event.requestedReviewer}</>}
        <CommentTime createdAt={event.at} url={null} />
      </>
    }
  />
);

/**
 * One commit row inside an expanded commits-pushed run — clicking opens it in
 * the commit rail.
 *
 * GitHub keeps the timeline's `PullRequestCommit` nodes for commits a later
 * force-push removed from the PR, so some of these rows name commits that are
 * NOT in the PR's commit list. Selecting one would set a scope with no rail
 * row, no files and a "commit undefined" header, so those rows link out to the
 * commit on GitHub instead of pretending purr can scope to it.
 */
const GONE_FROM_PR = "No longer part of this pull request (force-pushed away)";

const TimelineCommitRow = ({
  commit,
}: {
  commit: { oid: string; short: string; messageHeadline: string; author?: string };
}): ReactNode => {
  const session = useSession().data;
  const inPr = session?.commits.some((entry) => entry.oid === commit.oid) ?? false;
  const repoUrl = session?.pr.url.replace(/\/pull\/\d+.*$/, "") ?? null;
  // A commit the PR still has is a scope to select; one it doesn't is a link out
  // to GitHub — unless the repo URL is unknown, when all that is left is an inert
  // row saying why.
  const linkOut = !inPr && repoUrl !== null;
  const label = (
    <>
      <code>{commit.short}</code> {commit.messageHeadline}
    </>
  );
  const control = linkOut ? (
    <a
      className="btn btn-ghost timeline-commit-link"
      href={`${repoUrl}/commit/${commit.oid}`}
      target="_blank"
      rel="noreferrer"
    >
      {label}
    </a>
  ) : (
    <button
      className="btn btn-ghost timeline-commit-link"
      disabled={!inPr}
      onClick={() => selectCommit(commit.oid)}
    >
      {label}
    </button>
  );
  return (
    <li className="timeline-commit-row">
      {/* The app's own tooltip, never a native `title` (see README): hover-intent
          delayed, styled, and — for the disabled button — hoverable at all, which
          a disabled control's own events are not. */}
      {inPr ? (
        control
      ) : (
        <Tooltip content={linkOut ? `${GONE_FROM_PR} — view on GitHub` : GONE_FROM_PR}>
          {control}
        </Tooltip>
      )}
      {commit.author && <span className="timeline-commit-author">{commit.author}</span>}
    </li>
  );
};

const TimelineCommitsPushed = ({
  event,
}: {
  event: TimelineEventPayload & { type: "commits_pushed" };
}): ReactNode => {
  const [expanded, setExpanded] = useState(false);
  const count = event.commits.length;
  return (
    <TimelineRow
      glyph={TIMELINE_ICON.pushed}
      summary={
        <>
          pushed {count} commit{count === 1 ? "" : "s"}
          <button className="btn btn-ghost timeline-toggle" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "hide" : "show"}
          </button>
          <CommentTime createdAt={event.at} url={null} />
        </>
      }
    >
      {expanded && (
        <ul className="timeline-commit-list">
          {event.commits.map((commit) => (
            <TimelineCommitRow key={commit.oid} commit={commit} />
          ))}
        </ul>
      )}
    </TimelineRow>
  );
};

const TimelineForcePushed = ({
  event,
}: {
  event: TimelineEventPayload & { type: "force_pushed" };
}): ReactNode => {
  const prUrl = useSession().data?.pr.url;
  const compareUrl =
    prUrl && event.beforeCommit && event.afterCommit
      ? `${prUrl}/files/${event.beforeCommit.oid}..${event.afterCommit.oid}`
      : undefined;
  return (
    <TimelineRow
      glyph={TIMELINE_ICON.forcePushed}
      summary={
        <>
          <TimelineActor actor={event.actor} /> force-pushed
          {event.beforeCommit && event.afterCommit && (
            <>
              {" "}
              from <code>{event.beforeCommit.short}</code> to <code>{event.afterCommit.short}</code>
            </>
          )}
          {compareUrl && (
            <>
              {" "}
              —{" "}
              <a href={compareUrl} target="_blank" rel="noreferrer">
                compare
              </a>
            </>
          )}
          <CommentTime createdAt={event.at} url={null} />
        </>
      }
    />
  );
};

/**
 * The PR merged (#9 of the design spec, §5.1): same "merged into {ref}" line
 * every other timeline row uses, but with the merge commit's short oid
 * linked to the real GitHub commit — `event.commit` is null only for the
 * old/edge-case merges `TimelineMergedEvent`'s own doc calls out, in which
 * case this falls back to the plain unlinked text rather than hiding the
 * detail outright. Mirrors `lifecycleTooltip`'s own merge-commit link in
 * `Header.tsx`, but this is the one place a reader without a repo URL to
 * hand (`useSession` not yet resolved — never true once this timeline event
 * itself exists, but kept total) degrades gracefully instead of omitting
 * the row.
 */
const TimelineMerged = ({
  event,
}: {
  event: TimelineEventPayload & { type: "merged" };
}): ReactNode => {
  const prUrl = useSession().data?.pr.url;
  const repoUrl = prUrl ? prUrl.replace(/\/pull\/\d+.*$/, "") : null;
  return (
    <TimelineRow
      glyph={TIMELINE_ICON.merged}
      summary={
        <>
          <TimelineActor
            actor={event.actor}
            actorIsBot={event.actorIsBot}
            actorUrl={event.actorUrl}
          />{" "}
          merged
          {event.commit &&
            (repoUrl ? (
              <>
                {" "}
                <a href={`${repoUrl}/commit/${event.commit.oid}`} target="_blank" rel="noreferrer">
                  <code>{event.commit.short}</code>
                </a>
              </>
            ) : (
              <>
                {" "}
                <code>{event.commit.short}</code>
              </>
            ))}{" "}
          into {event.mergeRefName}
          <CommentTime createdAt={event.at} url={null} />
        </>
      }
    />
  );
};

const TimelineSimple = ({
  glyph,
  verb,
  event,
}: {
  glyph: ReactNode;
  verb: ReactNode;
  // `actorIsBot`/`actorUrl` are absent for `renamed_title` (its query still
  // asks for `actor{login}` alone — out of scope, see `TIMELINE_QUERY`'s own
  // doc) — `TimelineActor` renders a plain (non-bot) trigger for that case,
  // same as before this type gained the two fields.
  event: { at: string; actor?: string; actorIsBot?: boolean; actorUrl?: string };
}): ReactNode => (
  <TimelineRow
    glyph={glyph}
    summary={
      <>
        <TimelineActor
          actor={event.actor}
          actorIsBot={event.actorIsBot}
          actorUrl={event.actorUrl}
        />{" "}
        {verb}
        <CommentTime createdAt={event.at} url={null} />
      </>
    }
  />
);

const TimelineEvent = ({
  event,
  onQuoteReply,
}: {
  event: TimelineEventPayload;
  onQuoteReply: (body: string) => void;
}): ReactNode => {
  switch (event.type) {
    case "review":
      return <TimelineReview event={event} onQuoteReply={onQuoteReply} />;
    case "review_dismissed":
      return <TimelineReviewDismissed event={event} />;
    case "review_requested":
      return <TimelineReviewRequested event={event} />;
    case "review_request_removed":
      return <TimelineReviewRequestRemoved event={event} />;
    case "commits_pushed":
      return <TimelineCommitsPushed event={event} />;
    case "force_pushed":
      return <TimelineForcePushed event={event} />;
    case "ready_for_review":
      return (
        <TimelineSimple
          glyph={TIMELINE_ICON.ready}
          verb="marked this ready for review"
          event={event}
        />
      );
    case "convert_to_draft":
      return (
        <TimelineSimple glyph={TIMELINE_ICON.draft} verb="marked this as a draft" event={event} />
      );
    case "merged":
      return <TimelineMerged event={event} />;
    case "closed":
      return (
        <TimelineSimple
          glyph={TIMELINE_ICON.closed}
          verb="closed this pull request"
          event={event}
        />
      );
    case "reopened":
      return (
        <TimelineSimple
          glyph={TIMELINE_ICON.reopened}
          verb="reopened this pull request"
          event={event}
        />
      );
    case "renamed_title":
      return (
        <TimelineSimple
          glyph={TIMELINE_ICON.renamed}
          verb={
            <>
              changed the title from <strong>{event.previousTitle}</strong> to{" "}
              <strong>{event.currentTitle}</strong>
            </>
          }
          event={event}
        />
      );
    default:
      return null;
  }
};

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
const overviewRows = (
  conversation: ConversationCommentPayload[],
  timeline: TimelineEventPayload[],
): OverviewRow[] =>
  [
    ...conversation.map((comment) => ({
      kind: "comment" as const,
      at: Date.parse(comment.createdAt),
      comment,
    })),
    ...timeline.map((event) => ({ kind: "event" as const, at: Date.parse(event.at), event })),
  ].toSorted((a, b) => a.at - b.at);

const ConversationReply = ({
  textareaOutRef,
}: {
  textareaOutRef: { current: HTMLTextAreaElement | null };
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  const pr = useUi((state) => state.pr);
  const busy = useInflight(pr ? conversationCommentKey(pr) : null) || attach.uploading;
  const draft = useComposerDraft(conversationDraftKey(), mention.textareaRef);
  const focusRequested = useUi((state) => state.conversationReplyFocusRequest);
  const textareaNode = mention.textareaRef.current;
  const mentionRef = mention.ref;
  const setTextareaNode = useCallback(
    (node: HTMLTextAreaElement | null): void => {
      mentionRef(node);
      textareaOutRef.current = node;
    },
    [mentionRef, textareaOutRef],
  );

  useEffect(() => {
    if (focusRequested && textareaNode) {
      useUi.setState({ conversationReplyFocusRequest: false });
      textareaNode.focus();
    }
  }, [focusRequested, textareaNode]);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const send = async (): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) return;
    draft.submitting(body);
    if (await addConversationComment(body)) {
      draft.sent();
      if (containerRef.current) containerRef.current.dataset.empty = "true";
    }
  };
  return (
    <div
      ref={containerRef}
      className="reply-box conversation-reply"
      data-empty={draft.initial.trim().length === 0 ? "true" : "false"}
      onInput={(event) => {
        if (event.target instanceof HTMLTextAreaElement && containerRef.current) {
          containerRef.current.dataset.empty =
            event.target.value.trim().length === 0 ? "true" : "false";
        }
      }}
    >
      <MarkdownEditor
        placeholder="Leave a comment on the conversation…"
        defaultValue={draft.initial}
        readOnly={busy}
        onBlur={draft.onBlur}
        mentionRef={setTextareaNode}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            // See `CommentEditor`'s onKeyDown for why both keys stop here.
            event.preventDefault();
            event.stopPropagation();
            if (!busy) void send();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            // No open/close state to cancel out of — this composer is always
            // mounted, unlike its siblings — so Escape just gives up focus
            // rather than fighting the global keymap's unrelated resets.
            mention.textareaRef.current?.blur();
          }
        }}
      />
      <div className="btn-row">
        <button
          className="btn btn-primary"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void send()}
        >
          <ButtonProgress busy={busy} idleLabel="Comment" busyLabel="Commenting…" />
        </button>
      </div>
    </div>
  );
};

const PrDescription = ({ onQuoteReply }: { onQuoteReply: (body: string) => void }): ReactNode => {
  const session = useSession().data;
  const pr = useUi((state) => state.pr);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [baseBody, setBaseBody] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);

  if (!session) return null;

  const descId = `pr-description:${pr ? prTabKey(pr) : session.pr.number}`;

  const startEditing = (): Promise<void> =>
    runExclusive(editCommentKey(descId), async () => {
      let body = session.pr.body ?? "";
      try {
        body = await getPrDescription();
      } catch {
        // If the read fails (offline, error), open with session.pr.body as today
      }
      setBaseBody(body);
      setConflict(null);
      setEditing(true);
    });

  const save = async (overrideBase?: string): Promise<void> => {
    const text = mention.textareaRef.current?.value ?? "";
    const baseToSend = overrideBase !== undefined ? overrideBase : baseBody;
    setSaving(true);
    try {
      const res = await updatePrDescription(text, baseToSend);
      if (res.ok) {
        setEditing(false);
        setConflict(null);
      } else if (res.conflict !== undefined) {
        setConflict(res.conflict);
      }
    } finally {
      setSaving(false);
    }
  };

  const busy = saving || attach.uploading;

  return (
    <div className="overview-description-section">
      <div className="overview-description-header">
        <span>
          {session.pr.author && (
            <UserHoverTrigger
              login={session.pr.author}
              kind={session.pr.authorIsBot ? "bot" : undefined}
              url={session.pr.authorUrl}
              className="comment-author"
            >
              {session.pr.author}
            </UserHoverTrigger>
          )}
        </span>
        <CommentControls
          id={descId}
          body={session.pr.body ?? ""}
          url={session.pr.url || null}
          editing={editing}
          viewerCanUpdate
          editAriaLabel="Edit description"
          onEdit={() => void startEditing()}
          onQuoteReply={session.pr.body ? () => onQuoteReply(session.pr.body ?? "") : undefined}
          className="overview-description-edit"
        />
      </div>
      {editing ? (
        <div className="overview-description-editor">
          <MarkdownEditor
            defaultValue={baseBody}
            autoFocus
            readOnly={busy}
            mentionRef={mention.ref}
            after={mention.popup}
            {...attach.handlers}
            attachFiles={attach.attachFiles}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.stopPropagation();
                if (!busy) void save();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (!busy) {
                  setEditing(false);
                  setConflict(null);
                }
              }
            }}
          />
          {conflict !== null && (
            <div className="composer-error" role="alert">
              <div>The description changed on GitHub since you started editing.</div>
              <div className="btn-row btn-row-start btn-row-tight">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => void save(conflict)}
                >
                  Overwrite
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => {
                    if (mention.textareaRef.current) {
                      mention.textareaRef.current.value = conflict;
                      mention.textareaRef.current.dispatchEvent(
                        new Event("input", { bubbles: true }),
                      );
                    }
                    setBaseBody(conflict);
                    setConflict(null);
                  }}
                >
                  Use GitHub&apos;s version
                </button>
              </div>
            </div>
          )}
          <div className="btn-row">
            <button
              type="button"
              className="btn"
              onClick={() => {
                setEditing(false);
                setConflict(null);
              }}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void save()}
            >
              <ButtonProgress
                busy={busy}
                idleLabel="Save"
                busyLabel={attach.uploading ? "Uploading…" : "Saving…"}
              />
            </button>
          </div>
        </div>
      ) : (
        <CommentBody text={session.pr.body ?? ""} />
      )}
    </div>
  );
};

/**
 * The conversation document itself. Named `Overview` since the days it was a
 * scope rendered inside every diff panel; `ConversationPane` below is the
 * pane that hosts it.
 */
const Overview = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const replyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  if (!session) return null;
  const quoteReply = (body: string): void => {
    insertMarkdownQuote(replyTextareaRef.current, conversationDraftKey(), body);
  };
  return (
    <div className="overview">
      <PrDescription onQuoteReply={quoteReply} />
      <hr />
      {review?.timelineError && (
        <div className="review-error" role="alert">
          Couldn't load the timeline — {review.timelineError}
        </div>
      )}
      {overviewRows(review?.conversation ?? [], review?.timeline ?? []).map((row) =>
        row.kind === "comment" ? (
          <ConversationComment
            key={row.comment.id}
            comment={row.comment}
            onQuoteReply={quoteReply}
          />
        ) : (
          <TimelineEvent key={row.event.id} event={row.event} onQuoteReply={quoteReply} />
        ),
      )}
      <ConversationReply textareaOutRef={replyTextareaRef} />
    </div>
  );
};

/**
 * Conversation scroll positions per PR, so a tab switch (which unmounts the
 * whole PR view) and a close/reopen of the pane come back where they left off.
 * Plain module state, exactly like `DiffPane`'s own `scrollMemory`: it must
 * survive unmounts but never needs to trigger renders. In-session only —
 * comment lists shift under a refetch, so a stored offset would be a lie.
 */
const scrollMemory = new Map<string, number>();

/**
 * The Conversation pane: a PR-level column to the right of the dock, its own
 * scroller, resizable from the handle App renders beside it (`width` is that
 * handle's current value; the pane element is also the rect that drag
 * measures against, hence `paneRef`).
 *
 * `tabIndex={-1}` makes the column itself focusable so opening it can put the
 * keyboard there — arrow keys and space then scroll the conversation. It holds
 * no input until the reply box is focused, so the global keymap's own `typing`
 * check keeps every single-key binding live while the pane has focus.
 */
export const ConversationPane = ({
  width,
  paneRef,
  className,
}: {
  width?: number;
  paneRef?: RefObject<HTMLElement | null>;
  className?: string;
} = {}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const key = pr ? prTabKey(pr) : "none";
  const own = useRef<HTMLElement | null>(null);
  // One element, two consumers: this component restores its scroll, and App's
  // resize handle measures its rect.
  const attach = (node: HTMLElement | null): void => {
    own.current = node;
    if (paneRef) paneRef.current = node;
  };
  useEffect(() => {
    if (own.current) own.current.scrollTop = scrollMemory.get(key) ?? 0;
  }, [key]);
  return (
    <aside
      className={`conversation-pane${className ? ` ${className}` : ""}`}
      aria-label="Conversation"
      tabIndex={-1}
      ref={attach}
      style={width === undefined ? undefined : { width: `${width}px` }}
      onScroll={(event) => scrollMemory.set(key, event.currentTarget.scrollTop)}
    >
      <div className="conversation-head">
        <strong>Conversation</strong>
        <Tooltip content="Hide the conversation (d)">
          <button
            type="button"
            className="btn btn-ghost"
            aria-label="Hide the conversation"
            onClick={toggleConversation}
          >
            {CLOSE_ICON}
          </button>
        </Tooltip>
      </div>
      <Overview />
      {/* The merge box is a STICKY footer inside the scroller, not a sibling of
          it: GitHub puts it at the end of this timeline on purpose (you read
          "approved by X, checks passed" and the button to act on it is directly
          beneath), and sticking it keeps that reachable at any scroll position —
          the "always reachable" property a bottom-right drawer would have had,
          without detaching the action from its context (§2).

          KEYED PER PR, which is load-bearing rather than tidiness. The box holds
          its whole gesture in component state — the typed commit subject, the
          delete-branch tick, whether the editor is open, and the head oid it was
          opened FOR — and this pane is not remounted on a tab switch (only
          `PrDock` was keyed). So switching from #7 to #3 carried #7's state over:
          #3's box opened pre-ticked and pre-filled, showed the head-moved notice
          because #7's pinned oid did not match #3's head, and a Confirm would
          have sent `deleteBranch: true` for a PR the user never ticked it on.
          Keying here rather than on the whole pane deliberately: the pane owns
          per-PR scroll memory and a comment draft that a remount would discard.
      */}
      <MergeBox key={key} />
    </aside>
  );
};

/**
 * The toggle's accessible name, with the comment count folded IN rather than
 * left to a sighted-only pill — `aria-label` replaces the button's whole subtree
 * for assistive tech, so a bare "Conversation" would hide the badge entirely.
 * Same convention as the header's `inboxAriaLabel`/`notesAriaLabel`.
 *
 * The count is spelled out because it is NOT the same kind of number as the
 * Inbox's: this one counts comments on the PR itself, the Inbox's counts
 * unresolved review threads, and two bare pills side by side invite reading
 * them as the same measure.
 */
export const conversationAriaLabel = (commentCount: number): string =>
  commentCount > 0
    ? `Conversation, ${commentCount} comment${commentCount === 1 ? "" : "s"}`
    : "Conversation";

/**
 * The header's Conversation toggle, badged with the PR's comment count — the
 * badge the rail's old Conversation row carried. Self-contained (it reads its
 * own state and owns its own action) so it drops into the header's action
 * group as a single element.
 */
export const ConversationToggle = (): ReactNode => {
  const open = useUi((state) => state.conversationOpen);
  const count = useReview().data?.conversation?.length ?? 0;
  return (
    <Tooltip
      // "and merge" earns its place in an already-long tooltip because the merge
      // box has no header chrome of its own — this and the `m` key are how it is
      // discoverable at all (§2's discoverability list).
      content={
        count > 0
          ? `Conversation — the PR description, ${count} comment${count === 1 ? "" : "s"}, the timeline and merge (d)`
          : "Conversation — the PR description, comments, timeline and merge (d)"
      }
    >
      <button
        className="btn btn-icon-btn btn-toggle"
        aria-pressed={open}
        aria-label={conversationAriaLabel(count)}
        onClick={toggleConversation}
      >
        <CommentDiscussionIcon />
        {count > 0 && <span className="pill">{count}</span>}
      </button>
    </Tooltip>
  );
};
