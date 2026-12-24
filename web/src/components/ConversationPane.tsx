import { isTemporaryReviewComment } from "../lib/reviewEdits.ts";
import { commentSource } from "../lib/contentSource.ts";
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

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { cx, sva } from "styled-system/css";
import { button } from "styled-system/recipes";
import type {
  ConversationCommentPayload,
  ReviewEventState,
  TimelineEventPayload,
} from "@purr/api-types";

import { Badge, Button, IconButton, Pill, Text, Toggle, Tooltip, Wrap } from "@/ui";
import {
  addConversationComment,
  deleteConversationComment,
  discardDraft,
  getPrDescription,
  selectCommit,
  updateConversationComment,
  updatePrDescription,
  updateSubmittedReview,
} from "../actions.ts";
import { isPrAuthor } from "../lib/author.ts";
import { ArtifactsSummaryCard } from "./artifacts/ArtifactsSummaryCard.tsx";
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
import { ConversationFindBar, ConversationFindButton } from "./ConversationFindBar.tsx";
import { CommentDiscussionIcon } from "./icons.tsx";
import { MatchOverlay } from "./MatchOverlay.tsx";
import { MergeBox } from "./MergeBox.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { ActingAs } from "./ActingAs.tsx";
import {
  conversationCommentKey,
  editCommentKey,
  runExclusive,
  useInflight,
} from "../lib/inflight.ts";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { useReview, useSession } from "../queries.ts";
import { useReviewIncarnation } from "../queries/review.ts";
import { useCapability, useProviderName, useSessionIncarnation } from "../queries/session.ts";
import { conversationDraftKey, toast, toggleConversation, useUi } from "../store.ts";
import { withShortcut } from "../lib/shortcuts.ts";
import { sessionHasCommit } from "../lib/scope.ts";
import { createBlockHeights } from "../lib/blockHeights.ts";
import { conversationFind, FIND_EXPAND_EVENT } from "../lib/conversationFind.ts";
import { useWidthHold } from "../lib/widthHold.ts";
import {
  createPlaceKeeper,
  PlaceDiv,
  PlaceKeeperContext,
  usePlaceBlock,
} from "../lib/placeKeeper.ts";

const conversationRecipe = sva({
  slots: [
    "pane",
    "head",
    "headRow",
    "headActions",
    "overview",
    "hrWrap",
    "hr",
    "commentCardWrap",
    "commentCard",
    "commentHeader",
    "authorMeta",
    "commentAuthor",
    "authorChip",
    "timelineEvent",
    "timelineSummary",
    "timelineActor",
    "timelineGlyph",
    "timelineIcon",
    "timelineDetail",
    "timelineBodyIndent",
    "timelineToggle",
    "timelineCommitList",
    "timelineCommitRow",
    "timelineCommitLink",
    "replyBox",
    "reviewError",
    "overviewDescSection",
    "overviewDescHeader",
    "overviewDescEdit",
    "overviewDescEditor",
    "composerError",
  ],
  base: {
    pane: {
      flex: "none",
      width: "[400px]",
      minWidth: "[0]",
      overflowY: "auto",
      scrollbarGutter: "stable",
      borderLeftWidth: "1px",
      borderLeftStyle: "solid",
      borderLeftColor: "border",
      background: "bg.sunken",
      outline: "[none]",
      display: "flex",
      flexDirection: "column",
      scrollbarColor: "[color-mix(in srgb, {colors.text} 24%, transparent) transparent]",
      scrollbarWidth: "thin",
    },
    head: {
      position: "sticky",
      top: "0",
      zIndex: "local",
      background: "bg.sunken",
    },
    headRow: {
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "border",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "4",
      paddingBlock: "4",
      paddingInline: "5.5",
    },
    headActions: {
      display: "flex",
      alignItems: "center",
      gap: "2",
    },
    overview: {
      maxWidth: "none",
      paddingBlock: "5.5",
      paddingInline: "6",
      fontFamily: "sans",
    },
    hrWrap: {
      // oxlint-disable-next-line @pandacss/prefer-token -- 18px vertical spacing replaces .overview hr margin: 18px 0
      paddingBlock: "[18px]",
    },
    hr: {
      borderTopWidth: "1px",
      borderRightWidth: "0",
      borderBottomWidth: "0",
      borderLeftWidth: "0",
      borderTopStyle: "solid",
      borderTopColor: "border.muted",
    },
    commentCardWrap: {
      paddingBlock: "2",
    },
    commentCard: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "hairline",
      borderRadius: "card",
      background: "bg.raised",
      boxShadow: "commentCard",
      paddingBlock: "4",
      paddingInline: "4.5",
      fontFamily: "sans",
      maxWidth: "[820px]",
      transform: "[translate(0)]",
    },
    commentHeader: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: "2",
      color: "text.muted",
      fontSize: "small",
    },
    authorMeta: {
      display: "inline-flex",
      alignItems: "center",
      flexWrap: "wrap",
      gap: "3",
    },
    commentAuthor: {
      display: "inline-flex",
      alignItems: "center",
      gap: "2",
      cursor: "default",
      borderBottomWidth: "1px",
      borderBottomStyle: "dotted",
      borderBottomColor: "transparent",
      "&:hover, &:focus-visible": {
        borderBottomColor: "text.muted",
      },
    },
    authorChip: {
      fontFamily: "[inherit]",
      fontSize: "xs",
      display: "inline-flex",
      alignItems: "center",
      height: "[18px]",
      background: "control.bg",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border.muted",
      borderRadius: "full",
      paddingBlock: "0",
      paddingInline: "3.5",
      color: "text.muted",
      textTransform: "uppercase",
      letterSpacing: "[0.02em]",
      whiteSpace: "nowrap",
      boxSizing: "border-box",
    },
    timelineEvent: {
      paddingBlock: "4",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "border.muted",
      fontSize: "body",
      transform: "[translate(0)]",
      display: "flex",
      flexDirection: "column",
      gap: "3",
    },
    timelineSummary: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      flexWrap: "wrap",
      color: "text.muted",
    },
    timelineActor: {
      color: "text",
    },
    timelineGlyph: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "[16px]",
      flex: "none",
    },
    timelineIcon: {
      display: "inline-block",
      flex: "none",
      verticalAlign: "[-0.125em]",
    },
    timelineDetail: {
      paddingInlineStart: "7",
      color: "text.muted",
      fontSize: "caption",
    },
    timelineBodyIndent: {
      paddingInlineStart: "7",
      display: "flex",
      flexDirection: "column",
      gap: "3",
    },
    timelineToggle: {
      paddingBlock: "0",
      paddingInline: "2",
      height: "auto",
      fontSize: "small",
    },
    timelineCommitList: {
      paddingInlineStart: "7",
      listStyle: "none",
      display: "flex",
      flexDirection: "column",
      gap: "1",
      "&[hidden]": {
        display: "none",
      },
    },
    timelineCommitRow: {
      display: "flex",
      alignItems: "center",
      gap: "4",
      paddingBlock: "1",
    },
    timelineCommitLink: {
      fontSize: "caption",
      paddingBlock: "0",
      paddingInline: "0",
      height: "auto",
    },
    replyBox: {
      paddingTop: "5.5",
      maxWidth: "[820px]",
      display: "flex",
      flexDirection: "column",
      gap: "3",
      '&[data-empty="true"] [data-reply-submit]:not([aria-busy="true"]), &[data-empty="true"] [data-reply-submit]:not([aria-busy="true"]):hover':
        {
          background: "control.bg",
          borderColor: "hairline",
          color: "text.quiet",
          boxShadow: "none",
          fontWeight: "medium",
          cursor: "default",
        },
      '&[data-empty="true"] [data-reply-discard]': {
        display: "none",
      },
    },
    reviewError: {
      display: "flex",
      alignItems: "center",
      gap: "4.5",
      paddingBlock: "4",
      paddingInline: "4.5",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "red",
      borderRadius: "control",
      color: "red",
      fontSize: "caption",
    },
    overviewDescSection: {
      transform: "[translate(0)]",
    },
    overviewDescHeader: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      paddingBottom: "4",
      fontSize: "caption",
      color: "text.muted",
    },
    overviewDescEdit: {
      fontSize: "small",
      paddingBlock: "1",
      paddingInline: "2",
      height: "auto",
    },
    overviewDescEditor: {
      display: "flex",
      flexDirection: "column",
      gap: "3",
      paddingBottom: "5",
    },
    composerError: {
      fontSize: "small",
      color: "red",
      paddingTop: "2",
      paddingInline: "1",
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
  },
  variants: {
    inInspector: {
      true: {
        pane: {
          flex: "[1]",
          width: "full",
          maxWidth: "none",
          borderLeftWidth: "0",
          background: "transparent",
          minHeight: "[0]",
        },
        overview: {
          flex: "[1 0 auto]",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    inInspector: false,
  },
});

const convoClasses = conversationRecipe();

const ConversationComment = ({
  comment,
  onQuoteReply,
}: {
  comment: ConversationCommentPayload;
  onQuoteReply: (body: string) => void;
}): ReactNode => {
  const incarnation = useReviewIncarnation();
  const [editing, setEditing] = useEditing(comment.id);
  const showEditor = editing && comment.viewerCanUpdate;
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
    <div className={convoClasses.commentCardWrap}>
      <div data-comment-card="" className={convoClasses.commentCard}>
        <header className={convoClasses.commentHeader}>
          <span data-find-parts="" className={convoClasses.authorMeta}>
            {comment.author ? (
              <UserHoverTrigger
                login={comment.author}
                kind={comment.authorIsBot ? "bot" : undefined}
                url={comment.authorUrl}
                className={convoClasses.commentAuthor}
              >
                {comment.author}
              </UserHoverTrigger>
            ) : (
              ""
            )}
            {/* #15: see `ThreadComment`'s identical chip. */}
            {isPrAuthor(comment.author, prAuthor) && (
              <span data-author-chip="" className={convoClasses.authorChip}>
                Author
              </span>
            )}
            <LocalCommentChip comment={comment} />
            <CommentTime createdAt={comment.createdAt} url={comment.url} />
          </span>
          <CommentControls
            id={comment.id}
            body={comment.body}
            url={comment.url}
            editing={showEditor}
            viewerCanUpdate={comment.viewerCanUpdate}
            onEdit={() => setEditing(true)}
            viewerCanDelete={comment.viewerCanDelete}
            onDelete={() => deleteConversationComment(comment.id)}
            onQuoteReply={() => onQuoteReply(comment.body)}
          />
        </header>
        {showEditor ? (
          <CommentEditor
            commentId={comment.id}
            initial={comment.body}
            busy={saving}
            onCancel={() => setEditing(false)}
            onSave={save}
          />
        ) : (
          <>
            <CommentBody
              text={comment.body}
              incarnation={incarnation}
              source={commentSource(comment)}
              url={comment.url}
              onToggleTask={
                comment.viewerCanUpdate
                  ? (next) => updateConversationComment(comment.id, next, comment.body)
                  : undefined
              }
            />
            {/* A local comment has no GitHub node id to react to yet. */}
            {!comment.local && !isTemporaryReviewComment(comment.id) && (
              <Reactions subjectId={comment.id} reactions={comment.reactions} />
            )}
          </>
        )}
      </div>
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

const REVIEW_STATE_TONE: Record<ReviewEventState, "success" | "danger" | "neutral"> = {
  APPROVED: "success",
  CHANGES_REQUESTED: "danger",
  COMMENTED: "neutral",
  DISMISSED: "neutral",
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
      className={cx(convoClasses.commentAuthor, convoClasses.timelineActor)}
    >
      {actor}
    </UserHoverTrigger>
  ) : (
    <span className={cx(convoClasses.commentAuthor, convoClasses.timelineActor)}>Someone</span>
  );

// Each timeline event's icon, built once — the timeline renders one per
// event. Decorative (`aria-hidden` on the glyph slot): the summary line beside
// it says what happened in words. Same shapes as the review pill's marks
// (`components/statusIcons.tsx`) for the same review states.
const TIMELINE_ICON_SIZE = 14;
const TIMELINE_ICON = {
  approved: (
    <Check size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  changesRequested: (
    <FileDiff size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  commented: (
    <MessageSquare
      size={TIMELINE_ICON_SIZE}
      className={convoClasses.timelineIcon}
      aria-hidden="true"
    />
  ),
  dismissed: (
    <Minus size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  reviewRequested: (
    <UserPlus size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  reviewRequestRemoved: (
    <UserMinus size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  pushed: (
    <ArrowUp size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  forcePushed: (
    <CornerRightUp
      size={TIMELINE_ICON_SIZE}
      className={convoClasses.timelineIcon}
      aria-hidden="true"
    />
  ),
  merged: (
    <GitMerge size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  ready: (
    <GitPullRequest
      size={TIMELINE_ICON_SIZE}
      className={convoClasses.timelineIcon}
      aria-hidden="true"
    />
  ),
  draft: (
    <GitPullRequestDraft
      size={TIMELINE_ICON_SIZE}
      className={convoClasses.timelineIcon}
      aria-hidden="true"
    />
  ),
  closed: (
    <GitPullRequestClosed
      size={TIMELINE_ICON_SIZE}
      className={convoClasses.timelineIcon}
      aria-hidden="true"
    />
  ),
  reopened: (
    <RotateCcw size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
  renamed: (
    <Pencil size={TIMELINE_ICON_SIZE} className={convoClasses.timelineIcon} aria-hidden="true" />
  ),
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
  <div data-timeline-event="" className={convoClasses.timelineEvent}>
    <div data-timeline-summary="" data-find-parts="" className={convoClasses.timelineSummary}>
      <span className={convoClasses.timelineGlyph} aria-hidden="true">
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
  const incarnation = useReviewIncarnation();
  const [editing, setEditing] = useEditing(event.id);
  const saving = useInflight(editCommentKey(event.id));
  const prAuthor = useSession().data?.pr.author;
  // A submitted review's body is edited only where the provider serves it.
  const reviewEditsOffered = useCapability("reviewEdits");
  const canEdit = Boolean(event.body) && event.viewerCanUpdate === true && reviewEditsOffered;
  const showEditor = editing && canEdit;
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
            <span data-author-chip="" className={convoClasses.authorChip}>
              Author
            </span>
          )}{" "}
          {REVIEW_STATE_VERB[event.state]}
          <Badge variant="outline" size="sm" tone={REVIEW_STATE_TONE[event.state]}>
            {REVIEW_STATE_LABEL[event.state]}
          </Badge>
          <CommentTime createdAt={event.at} url={event.url} />
          <CommentControls
            id={event.id}
            body={event.body}
            url={event.url}
            editing={showEditor}
            viewerCanUpdate={canEdit}
            onEdit={() => setEditing(true)}
            onQuoteReply={event.body ? () => onQuoteReply(event.body) : undefined}
          />
        </>
      }
    >
      {showEditor ? (
        <div className={convoClasses.timelineBodyIndent}>
          <CommentEditor
            commentId={event.id}
            initial={event.body}
            busy={saving}
            onCancel={() => setEditing(false)}
            onSave={save}
          />
        </div>
      ) : (
        event.body && (
          <div className={convoClasses.timelineBodyIndent}>
            <CommentBody
              text={event.body}
              incarnation={incarnation}
              source={commentSource(event)}
              onToggleTask={
                canEdit ? (next) => updateSubmittedReview(event.id, next, event.body) : undefined
              }
            />
          </div>
        )
      )}
      {event.commentCount > 0 && (
        <div data-timeline-detail="" className={convoClasses.timelineDetail}>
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
        </div>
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
    {event.dismissalMessage && (
      <div data-timeline-detail="" className={convoClasses.timelineDetail}>
        {event.dismissalMessage}
      </div>
    )}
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
  const inPr = sessionHasCommit(session, commit.oid);
  const repoUrl = session?.pr.url?.replace(/\/pull\/\d+.*$/, "") ?? null;
  // A commit the PR still has is a scope to select; one it doesn't is a link out
  // to GitHub — unless the repo URL is unknown, when all that is left is an inert
  // row saying why.
  const linkOut = !inPr && repoUrl !== null;
  const label = (
    <span data-find-text="">
      <code>{commit.short}</code> {commit.messageHeadline}
    </span>
  );
  const control = linkOut ? (
    <a
      className={cx(button({ variant: "ghost", size: "sm" }), convoClasses.timelineCommitLink)}
      href={`${repoUrl}/commit/${commit.oid}`}
      target="_blank"
      rel="noreferrer"
    >
      {label}
    </a>
  ) : (
    <button
      type="button"
      className={cx(button({ variant: "ghost", size: "sm" }), convoClasses.timelineCommitLink)}
      disabled={!inPr}
      onClick={() => selectCommit(commit.oid)}
    >
      {label}
    </button>
  );
  return (
    <li data-find-parts="" className={convoClasses.timelineCommitRow}>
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
      {commit.author && (
        <Text size="small" tone="muted">
          {commit.author}
        </Text>
      )}
    </li>
  );
};

const TimelineCommitsPushed = ({
  event,
}: {
  event: TimelineEventPayload & { type: "commits_pushed" };
}): ReactNode => {
  const [expanded, setExpanded] = useState(false);
  // Find counts a collapsed run's commits, so while its bar is open they are in the page, hidden.
  const findOpen = useSyncExternalStore(
    conversationFind.subscribe,
    () => conversationFind.getSnapshot().open,
  );
  const collapsed = findOpen && !expanded;
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!collapsed || !list) return undefined;
    // At once: find scrolls to the match as soon as the event returns.
    const expand = (): void => flushSync(() => setExpanded(true));
    list.addEventListener(FIND_EXPAND_EVENT, expand);
    return () => list.removeEventListener(FIND_EXPAND_EVENT, expand);
  }, [collapsed]);
  const count = event.commits.length;
  return (
    <TimelineRow
      glyph={TIMELINE_ICON.pushed}
      summary={
        <>
          pushed {count} commit{count === 1 ? "" : "s"}
          <button
            type="button"
            className={cx(button({ variant: "ghost", size: "sm" }), convoClasses.timelineToggle)}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? "hide" : "show"}
          </button>
          <CommentTime createdAt={event.at} url={null} />
        </>
      }
    >
      {(expanded || collapsed) && (
        <ul
          ref={listRef}
          className={convoClasses.timelineCommitList}
          hidden={collapsed}
          data-find-collapsed={collapsed ? "" : undefined}
        >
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
          <TimelineActor
            actor={event.actor}
            actorIsBot={event.actorIsBot}
            actorUrl={event.actorUrl}
          />{" "}
          force-pushed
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

const ConversationReply = ({
  textareaOutRef,
}: {
  textareaOutRef: { current: HTMLTextAreaElement | null };
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const pr = useUi((state) => state.pr);
  const draft = useComposerDraft(conversationDraftKey(), mention.textareaRef);
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  draft.bindUpload(attach);
  const busy = useInflight(pr ? conversationCommentKey(pr) : null) || attach.uploading;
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
      const end = textareaNode.value.length;
      if (end > 0) textareaNode.setSelectionRange(end, end);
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
      data-conversation-reply=""
      className={convoClasses.replyBox}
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
        editorSize="compact"
        defaultValue={draft.initial}
        readOnly={busy}
        onBlur={draft.onBlur}
        mentionRef={setTextareaNode}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onSubmit={() => {
          if (!busy) void send();
        }}
        onCancel={() => {
          mention.textareaRef.current?.blur();
        }}
      />
      <Wrap gap="4" justify="end" align="center">
        <ActingAs pr={pr} />
        <Button
          variant="ghost"
          data-reply-discard=""
          disabled={busy}
          onClick={() => {
            draft.onBlur();
            discardDraft(conversationDraftKey());
            if (containerRef.current) containerRef.current.dataset.empty = "true";
          }}
        >
          Discard
        </Button>
        <Button
          variant="primary"
          data-reply-submit=""
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void send()}
        >
          <ButtonProgress busy={busy} idleLabel="Comment" busyLabel="Commenting…" />
        </Button>
      </Wrap>
    </div>
  );
};

const PrDescription = ({ onQuoteReply }: { onQuoteReply: (body: string) => void }): ReactNode => {
  const session = useSession().data;
  const pr = useUi((state) => state.pr);
  const bodyIncarnation = useSessionIncarnation(pr);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [baseBody, setBaseBody] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const providerName = useProviderName();
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);

  if (!session) return null;

  const descId = `pr-description:${pr ? pr.locator : session.pr.number}`;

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
  // The provider's answer; where it gave none, the edit is offered and the provider decides.
  const canEditDescription = session.pr.viewerCanUpdate !== false;

  // A task tick saves the whole description from the body it was ticked in; a description that
  // changed since is refused, and the session then shows the current one.
  const tickTask = async (next: string): Promise<boolean> => {
    const res = await updatePrDescription(next, session.pr.body ?? "", { quiet: true });
    if (!res.ok && res.conflict !== undefined) {
      toast("The description changed since it was loaded — showing the latest");
    }
    return res.ok;
  };

  return (
    <div className={convoClasses.overviewDescSection}>
      <div className={convoClasses.overviewDescHeader}>
        <span>
          {session.pr.author && (
            <UserHoverTrigger
              login={session.pr.author}
              kind={session.pr.authorIsBot ? "bot" : undefined}
              url={session.pr.authorUrl}
              className={convoClasses.commentAuthor}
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
          viewerCanUpdate={canEditDescription}
          editAriaLabel="Edit description"
          onEdit={() => void startEditing()}
          onQuoteReply={session.pr.body ? () => onQuoteReply(session.pr.body ?? "") : undefined}
          className={convoClasses.overviewDescEdit}
        />
      </div>
      {editing ? (
        <div data-overview-description-editor="" className={convoClasses.overviewDescEditor}>
          <MarkdownEditor
            defaultValue={baseBody}
            editorSize="tall"
            autoFocus
            readOnly={busy}
            mentionRef={mention.ref}
            after={mention.popup}
            {...attach.handlers}
            attachFiles={attach.attachFiles}
            onSubmit={() => {
              if (!busy) void save();
            }}
            onCancel={() => {
              if (!busy) {
                setEditing(false);
                setConflict(null);
              }
            }}
          />
          {conflict !== null && (
            <div className={convoClasses.composerError} role="alert">
              <div>
                The description changed{providerName === null ? "" : ` on ${providerName}`} since
                you started editing.
              </div>
              <Wrap gap="2" justify="start" align="center">
                <Button size="sm" disabled={busy} onClick={() => void save(conflict)}>
                  Overwrite
                </Button>
                <Button
                  size="sm"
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
                  {providerName === null
                    ? "Use the current version"
                    : `Use ${providerName}'s version`}
                </Button>
              </Wrap>
            </div>
          )}
          <Wrap gap="4" justify="end" align="center">
            <Button
              onClick={() => {
                setEditing(false);
                setConflict(null);
              }}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void save()}
            >
              <ButtonProgress
                busy={busy}
                idleLabel="Save"
                busyLabel={attach.uploading ? "Uploading…" : "Saving…"}
              />
            </Button>
          </Wrap>
        </div>
      ) : (
        <CommentBody
          text={session.pr.body ?? ""}
          incarnation={bodyIncarnation}
          source={session.pr.bodyUnconfirmed ? "unpublished" : "published"}
          onToggleTask={canEditDescription ? tickTask : undefined}
        />
      )}
    </div>
  );
};

/** The find bar's marks on its matches, beside the text they sit on. */
const ConversationMatches = ({ root }: { root: RefObject<Element | null> }): ReactNode => {
  const ranges = useSyncExternalStore(conversationFind.subscribe, conversationFind.ranges);
  return <MatchOverlay root={root} ranges={ranges} />;
};

/**
 * The conversation document itself. Named `Overview` since the days it was a
 * scope rendered inside every diff panel; `ConversationPane` below is the
 * pane that hosts it.
 */
const Overview = ({
  overviewClass,
  reveal,
}: {
  overviewClass: string;
  /** Scrolls the pane to a find match. */
  reveal: (range: Range) => void;
}): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  const replyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  // The document is the keeper's root block, as the diff pane's DocumentRoot: a part
  // arriving, leaving or replaced above the reader is a change under a block the keeper
  // knows, not a new baseline or an unplaced departure.
  const documentRef = useRef<HTMLDivElement>(null);
  usePlaceBlock(documentRef, { kind: "block" });
  const hasDocument = session !== undefined;
  useEffect(() => {
    const root = documentRef.current;
    return hasDocument && root ? conversationFind.attach(root, reveal) : undefined;
  }, [hasDocument, reveal]);
  if (!session) return null;
  const quoteReply = (body: string): void => {
    insertMarkdownQuote(replyTextareaRef.current, conversationDraftKey(), body);
  };
  return (
    <>
      <div ref={documentRef} data-overview="" className={overviewClass}>
        <PlaceDiv data-conversation-block="" data-conversation-item="description">
          <PrDescription onQuoteReply={quoteReply} />
        </PlaceDiv>
        <PlaceDiv data-conversation-block="">
          <ArtifactsSummaryCard />
        </PlaceDiv>
        <div className={convoClasses.hrWrap}>
          <hr className={convoClasses.hr} />
        </div>
        {review?.timelineError && (
          <PlaceDiv data-conversation-block="">
            <div className={convoClasses.reviewError} role="alert">
              Couldn't load the timeline — {review.timelineError}
            </div>
          </PlaceDiv>
        )}
        {overviewRows(review?.conversation ?? [], review?.timeline ?? []).map((row) =>
          row.kind === "comment" ? (
            <PlaceDiv
              key={row.comment.id}
              data-conversation-block=""
              data-conversation-item={overviewItem(row)}
            >
              <ConversationComment comment={row.comment} onQuoteReply={quoteReply} />
            </PlaceDiv>
          ) : (
            <PlaceDiv
              key={row.event.id}
              data-conversation-block=""
              data-conversation-item={overviewItem(row)}
            >
              <TimelineEvent event={row.event} onQuoteReply={quoteReply} />
            </PlaceDiv>
          ),
        )}
        <PlaceDiv data-conversation-block="">
          <ConversationReply textareaOutRef={replyTextareaRef} />
        </PlaceDiv>
      </div>
      <ConversationMatches root={documentRef} />
    </>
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
 * Whether the engine keeps the reader's place itself (CSS scroll anchoring:
 * Chrome yes, WebKit before Safari 27 no). Where it does, the pane's place
 * keeper watches nothing: the browser already corrects a change above the
 * reader, and it also anchors inside the comment being read (an image
 * loading above the reader's line in that comment), which the keeper,
 * correcting only blocks wholly above the reader, can't. Both at once would
 * correct a change twice.
 */
const anchorsNatively = (): boolean =>
  typeof CSS !== "undefined" && CSS.supports("overflow-anchor", "auto");

/** How far to scroll so that `from`–`to` shows between `start` and `end`: 0 if it does, else to its middle. */
const scrollToShow = (from: number, to: number, start: number, end: number): number => {
  if (from >= start && to <= end) return 0;
  // Too long to fit: its beginning.
  return from - start - Math.max(0, (end - start - (to - from)) / 2);
};

/** Scrolls the tables and code blocks around `range`, inside `pane`, sideways until it shows. */
const showSideways = (range: Range, pane: Element): void => {
  let element = range.startContainer.parentElement;
  for (; element && element !== pane; element = element.parentElement) {
    if (element.scrollWidth <= element.clientWidth) continue;
    if (!/auto|scroll/.test(getComputedStyle(element).overflowX)) continue;
    const { left, right } = range.getBoundingClientRect();
    const start = element.getBoundingClientRect().left + element.clientLeft;
    const by = scrollToShow(left, right, start, start + element.clientWidth);
    if (by !== 0) element.scrollLeft += by;
  }
};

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
  inInspector = false,
}: {
  width?: number;
  paneRef?: RefObject<HTMLElement | null>;
  inInspector?: boolean;
} = {}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const key = pr ? pr.locator : "none";
  // The box shows only for a change its provider merges: the session's one answer.
  const mergeOffered = useCapability("merge");
  const own = useRef<HTMLElement | null>(null);
  const paneClasses = conversationRecipe({ inInspector });
  // The pane's place keeper: content changing height above the reader (the
  // artifacts card arriving, an image loading, a comment growing) is
  // corrected before paint on engines without scroll anchoring. It stands
  // aside while the width hold has the reader's line, and a jump it makes ends
  // that hold. No block records a height.
  const hold = useWidthHold(own, "[data-overview]", useSession().data !== undefined);
  const placeKeeper = useMemo(() => {
    const keeper = createPlaceKeeper({
      scroller: () => own.current,
      inSession: hold.inSession,
      heights: createBlockHeights(),
      observeResize: anchorsNatively() ? () => null : undefined,
    });
    return {
      ...keeper,
      revealInPane: (element: Element, options?: ScrollIntoViewOptions): void => {
        hold.release();
        keeper.revealInPane(element, options);
      },
    };
  }, [hold]);
  // One element, two consumers: this component restores its scroll, and App's
  // resize handle measures its rect.
  const attach = (node: HTMLElement | null): void => {
    own.current = node;
    if (paneRef) paneRef.current = node;
  };
  const headRef = useRef<HTMLDivElement>(null);
  const revealMatch = useCallback(
    (range: Range): void => {
      const pane = own.current;
      const head = headRef.current;
      if (!pane || !head || range.getClientRects().length === 0) return;
      showSideways(range, pane);
      const { top, bottom } = range.getBoundingClientRect();
      const end =
        pane.querySelector("[data-merge-box]")?.getBoundingClientRect().top ??
        pane.getBoundingClientRect().top + pane.clientTop + pane.clientHeight;
      const by = scrollToShow(top, bottom, head.getBoundingClientRect().bottom, end);
      if (by === 0) return;
      hold.release();
      placeKeeper.scrollPaneBy(by);
    },
    [hold, placeKeeper],
  );
  // The find bar takes room above the whole conversation. The reader's line stays where it is,
  // except at the very top, where the bar would then cover what they read.
  const findBarHeight = useRef(0);
  const onFindBarHeight = useCallback(
    (height: number): void => {
      const change = height - findBarHeight.current;
      findBarHeight.current = height;
      if (!own.current) return;
      // The text moves and no scroll says so: the line held for a resize is no longer in its place.
      if (own.current.scrollTop === 0) hold.navigate();
      else if (!anchorsNatively()) placeKeeper.scrollPaneBy(change);
    },
    [hold, placeKeeper],
  );
  const closeFind = useCallback((): void => {
    conversationFind.close();
    // So the keys that scroll the conversation go on working.
    own.current?.focus({ preventScroll: true });
  }, []);
  // The bar is one PR's, and gone with the pane. Told by the store rather than by an effect on
  // the PR: the bar has then left the header by the time the next PR's place is restored.
  useEffect(() => {
    const unsubscribe = useUi.subscribe((state, previous) => {
      if (state.pr?.locator !== previous.pr?.locator) conversationFind.close();
    });
    return () => {
      unsubscribe();
      conversationFind.close();
    };
  }, []);
  useEffect(() => {
    // Through the keeper, so the restore is a move it has seen, not a drift.
    placeKeeper.scrollPaneTo(scrollMemory.get(key) ?? 0);
    hold.navigate();
  }, [key, placeKeeper, hold]);
  return (
    <aside
      data-conversation-pane=""
      className={paneClasses.pane}
      aria-label="Conversation"
      tabIndex={-1}
      ref={attach}
      style={width === undefined ? undefined : { width: `${width}px` }}
      onScroll={(event) => {
        // Without the find bar, which is closed when this place is restored.
        scrollMemory.set(key, Math.max(0, event.currentTarget.scrollTop - findBarHeight.current));
        hold.onScroll();
      }}
    >
      <div ref={headRef} data-conversation-head="" className={paneClasses.head}>
        {/* In the Inspector, its tab strip stands in for this row. */}
        {!inInspector && (
          <div className={paneClasses.headRow}>
            <strong>Conversation</strong>
            <div className={paneClasses.headActions}>
              <ConversationFindButton />
              <Tooltip content={withShortcut("Hide the conversation", "pr.toggleConversation")}>
                <IconButton
                  variant="ghost"
                  icon={CLOSE_ICON}
                  aria-label="Hide the conversation"
                  onClick={toggleConversation}
                />
              </Tooltip>
            </div>
          </div>
        )}
        <ConversationFindBar onClose={closeFind} onHeight={onFindBarHeight} />
      </div>
      <PlaceKeeperContext.Provider value={placeKeeper}>
        <Overview overviewClass={paneClasses.overview} reveal={revealMatch} />
      </PlaceKeeperContext.Provider>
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
      {mergeOffered && <MergeBox key={key} />}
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
      content={withShortcut(
        count > 0
          ? `Conversation — the PR description, ${count} comment${count === 1 ? "" : "s"}, the timeline and merge`
          : "Conversation — the PR description, comments, timeline and merge",
        "pr.toggleConversation",
      )}
    >
      <Toggle
        pressed={open}
        onPressedChange={toggleConversation}
        tabIndex={0}
        aria-label={conversationAriaLabel(count)}
      >
        <CommentDiscussionIcon />
        {count > 0 && <Pill>{count}</Pill>}
      </Toggle>
    </Tooltip>
  );
};
