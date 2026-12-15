// The review inbox (`i` / header button): the author-side queue of review
// threads — filterable, stepped one by one, each with a compact diff excerpt
// and the full comment chain, with reply / resolve / jump inline. Resolving
// auto-advances to the next unresolved thread.

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { Check, Copy, CornerUpRight, PenLine, Trash2, X } from "lucide-react";
import { cva, cx, sva } from "styled-system/css";
import { button } from "styled-system/recipes";
import type { DiffFile, DiffResponse, ReviewThreadPayload } from "@purr/api-types";

import {
  Badge,
  Button,
  EmptyState,
  HStack,
  IconButton,
  Notice,
  Pill,
  Toggle,
  Tooltip,
  Wrap,
} from "@/ui";
import {
  discardDraft,
  jumpToDraft,
  jumpToThread,
  replyToThreadFromInbox,
  resolveThreadFromInbox,
  setThreadResolved,
} from "../actions.ts";
import {
  draftHeadPath,
  flushActiveDrafts,
  resolveDrafts,
  type LineDraftEntry,
  type ResolvedDraft,
} from "../lib/drafts.ts";
import type { SessionWithRanges } from "../lib/scope.ts";
import {
  excerptAround,
  inboxFilterInForce,
  inboxItems,
  inboxProgress,
  inboxShowsDrafts,
  originalExcerpt,
  stepCursorIds,
  INBOX_FILTERS,
  type InboxFilter,
} from "../lib/inbox.ts";
import { replyKey, useInflight } from "../lib/inflight.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import { matchesShortcut, withShortcut } from "../lib/shortcuts.ts";
import { commentSnippet, isLocalThread, threadLocationLabel } from "../lib/threads.ts";
import { type Placement } from "../lib/threadPlacement.ts";
import { useCapability, useProviderName } from "../queries/session.ts";
import { useExcerptDiff, useReview, useSession } from "../queries.ts";
import {
  editDraftKey,
  replyDraftKey,
  setInboxCursor,
  setInboxFilter,
  setInboxReplyOpen,
  useUi,
} from "../store.ts";
import {
  ThreadActions,
  copyCommentLink,
  copyCommentMarkdown,
  insertMarkdownQuote,
} from "./CommentControls.tsx";
import {
  DiffFileContext,
  DraftCard,
  RowRevsContext,
  CommentSeverityBadge,
  ThreadComment,
  threadAnchor,
  useComposerDraft,
  useThreadPlacements,
} from "./DiffPane.tsx";
import { DraftSurfaceEditor } from "./DraftSurfaceEditor.tsx";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { GLOBAL_READ_SCOPE, prReadScope } from "../lib/prRef.ts";
import { ReadScopeProvider } from "../lib/readScope.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useThreadsWithActiveReply } from "../lib/useThreadsWithActiveReply.ts";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { ButtonProgress, LoadingLine, SkeletonRows } from "./Spinner.tsx";
import { ActingAs } from "./ActingAs.tsx";
import { SuggestionAnchorProvider } from "./SuggestionDiff.tsx";

const inboxRecipe = sva({
  slots: [
    "panel",
    "header",
    "title",
    "closeBtn",
    "progress",
    "filters",
    "list",
    "listLoading",
    "file",
    "itemHead",
    "itemLoc",
    "check",
    "itemSnippet",
    "detail",
    "excerptMissing",
    "threadTruncated",
    "draftsGroup",
    "draftsHeading",
    "draftRow",
    "draftIcon",
    "draftActions",
    "replyBox",
    "replyBoxHeader",
    "discardBtn",
    "keys",
  ],
  base: {
    panel: {
      display: "flex",
      flexDirection: "column",
      borderStyle: "solid",
      borderColor: "hairline",
      overflow: "hidden",
      outline: "[none]",
    },
    header: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      paddingBottom: "2",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
      display: "flex",
      alignItems: "center",
      gap: "3",
    },
    closeBtn: {
      display: "inline-flex",
    },
    progress: {
      fontSize: "caption",
      color: "text.muted",
      paddingBottom: "4",
    },
    filters: {
      display: "flex",
      flexWrap: "wrap",
      gap: "3",
      paddingBottom: "4",
    },
    list: {
      flex: "[1]",
      minHeight: "[0]",
      overflowY: "auto",
      paddingRight: "4",
      scrollbarGutter: "stable",
      display: "flex",
      flexDirection: "column",
      gap: "3",
      scrollbarColor: "[color-mix(in srgb, {colors.text} 24%, transparent) transparent]",
      scrollbarWidth: "thin",
    },
    listLoading: {
      flex: "[1]",
      display: "flex",
      flexDirection: "column",
      gap: "4.5",
      paddingBlock: "2",
    },
    file: {
      flexShrink: "0",
      fontFamily: "mono",
      fontSize: "small",
      color: "text.muted",
      paddingTop: "3",
      wordBreak: "break-all",
    },
    itemHead: {
      display: "flex",
      flexDirection: "column",
      alignItems: "stretch",
      gap: "1",
      width: "full",
      textAlign: "left",
      background: "transparent",
      borderWidth: "0",
      paddingBlock: "3",
      paddingInline: "4",
      color: "text",
      cursor: "pointer",
      font: "[inherit]",
      "&:hover": {
        background: "bg.sunken",
      },
    },
    itemLoc: {
      display: "flex",
      alignItems: "center",
      gap: "3",
      fontFamily: "mono",
      fontSize: "small",
      color: "text.muted",
    },
    check: {
      color: "green",
      fontWeight: "semibold",
      display: "inline-flex",
      alignItems: "center",
    },
    itemSnippet: {
      fontSize: "caption",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    detail: {
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "border.muted",
      padding: "4",
      display: "flex",
      flexDirection: "column",
      gap: "4",
    },
    excerptMissing: {
      fontSize: "caption",
      color: "text.muted",
      background: "bg",
      borderWidth: "1px",
      borderStyle: "dashed",
      borderColor: "border.muted",
      borderRadius: "control",
      paddingBlock: "3",
      paddingInline: "4",
    },
    threadTruncated: {
      color: "text.muted",
      fontSize: "caption",
      fontStyle: "italic",
      paddingBlock: "2",
    },
    draftsGroup: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    draftsHeading: {
      fontSize: "caption",
      fontWeight: "medium",
      color: "yellow",
      paddingTop: "1",
    },
    draftRow: {
      display: "flex",
      alignItems: "center",
      gap: "1",
      "& > [data-inbox-item-head]": {
        flex: "[1 1 auto]",
        minWidth: "[0]",
      },
    },
    draftIcon: {
      color: "yellow",
      flex: "none",
    },
    draftActions: {
      flex: "none",
      paddingRight: "2",
      display: "inline-flex",
      alignItems: "center",
      gap: "2",
    },
    replyBox: {
      display: "flex",
      flexDirection: "column",
      gap: "3",
      paddingTop: "2",
    },
    replyBoxHeader: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: "2",
      color: "text.muted",
      fontSize: "caption",
    },
    discardBtn: {
      "&:hover:not(:disabled)": {
        color: "red",
      },
    },
    keys: {
      fontSize: "small",
      color: "text.muted",
      paddingTop: "4",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "border.muted",
    },
  },
  variants: {
    inInspector: {
      true: {
        panel: {
          position: "static",
          width: "full",
          height: "full",
          flex: "[1]",
          borderWidth: "0",
          borderRadius: "none",
          boxShadow: "none",
          background: "transparent",
          paddingTop: "4.5",
          paddingBottom: "5",
          paddingInline: "5",
          minHeight: "[0]",
        },
        closeBtn: {
          display: "none",
        },
      },
      false: {
        panel: {
          position: "fixed",
          // oxlint-disable-next-line @pandacss/prefer-token -- 60px top offset clears toolbar below header
          top: "[60px]",
          right: "6",
          bottom: "6",
          width: "[440px]",
          background: "bg.raised",
          borderWidth: "1px",
          borderRadius: "lg",
          paddingBlock: "5",
          paddingInline: "5.5",
          zIndex: "overlay",
          boxShadow: "pop",
        },
      },
    },
  },
  defaultVariants: {
    inInspector: false,
  },
});

const inboxItemRecipe = cva({
  base: {
    flexShrink: "0",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border",
    borderRadius: "card",
    overflow: "hidden",
  },
  variants: {
    active: {
      true: {
        borderColor: "accent",
      },
      false: {},
    },
    draft: {
      true: {
        borderStyle: "dashed",
        borderColor: "[color-mix(in srgb, {colors.yellow} 65%, {colors.border})]",
        background: "[color-mix(in srgb, {colors.yellow} 4%, transparent)]",
      },
      false: {},
    },
  },
  compoundVariants: [
    {
      draft: true,
      active: true,
      css: {
        borderStyle: "solid",
        borderColor: "yellow",
      },
    },
  ],
  defaultVariants: {
    active: false,
    draft: false,
  },
});

const inboxClasses = inboxRecipe();

const FILTER_LABELS: Record<InboxFilter, string> = {
  unresolved: "Unresolved",
  all: "All",
  resolved: "Resolved",
  pending: "Pending",
  outdated: "Outdated",
  drafts: "Drafts",
};

const draftCursorId = (draftKey: string): string => `draft:${draftKey}`;

const close = (): void => useUi.setState({ inboxOpen: false });

/**
 * A thread's one-line location: `line R4` / `lines R2–R4` / `(file)` / `no line anchor`.
 * The head line for a live thread, the ORIGINAL line for an outdated one
 * (the number github.com labels it with) — a label only, never where
 * anything is drawn (see lib/threads.ts `threadLocationLine`).
 */
const locationLabel = (thread: ReviewThreadPayload): string => {
  if (thread.subjectType === "FILE") return "(file)";
  return threadLocationLabel(thread) ?? "no line anchor";
};

/**
 * The compact read-only diff excerpt above the cursor thread's comments: ~7
 * lines of the head diff around the thread's PLACED line (the same placement
 * rule the diff panes use — lib/threadPlacement.ts — so the two agree), the
 * anchored range highlighted. A thread the head diff does not place (an
 * outdated one, or one written against a commit a force-push removed) shows
 * GitHub's own snippet of the original diff instead, labelled as such —
 * never head's same-numbered line, which is not the commented content.
 * A purpose-built table rather than DiffPane's row machinery — see the spec
 * for why (`UnifiedRow` is entangled with per-tab store state and hosts the
 * thread cards itself).
 */
const ExcerptView = ({
  thread,
  file,
  revs,
  session,
  placement,
  loading,
  error,
}: {
  thread: ReviewThreadPayload;
  /** The file's head diff at full context, once loaded. */
  file: DiffFile | null;
  revs: DiffResponse["revs"] | null;
  session: SessionWithRanges | undefined;
  /** The thread's position in `file` — null when it has none, undefined while resolving. */
  placement: Placement | null | undefined;
  loading: boolean;
  error: boolean;
}): ReactNode => {
  // A file-level thread has no diff slice to show — say so plainly (the
  // caller skips the excerpt fetch entirely for one). `subjectType`, not
  // `line`, is what tells it apart from a LINE thread (see lib/threads.ts).
  if (thread.subjectType === "FILE") {
    return (
      <div className={inboxClasses.excerptMissing}>File-level comment — no diff slice to show.</div>
    );
  }
  if (error) {
    return <div className={inboxClasses.excerptMissing}>Couldn't load the diff excerpt.</div>;
  }
  if (loading || placement === undefined) {
    return (
      <div className={inboxClasses.excerptMissing}>
        <LoadingLine text="Loading excerpt…" size="sm" inline />
      </div>
    );
  }
  const live =
    placement && file
      ? excerptAround(file, placement.side, placement.line, placement.startLine)
      : null;
  if (live) return <ExcerptTable excerpt={live} file={file} revs={revs} session={session} />;
  const original = originalExcerpt(thread);
  if (!original) {
    return (
      <div className={inboxClasses.excerptMissing}>
        This line is no longer part of the current diff, and GitHub has no snippet of the original.
      </div>
    );
  }
  return (
    <>
      <div className={inboxClasses.excerptMissing}>
        {thread.isOutdated ? "Outdated — " : ""}this line is no longer part of the current diff.
        Showing GitHub's snippet of the diff it was written against
        {thread.originalCommit ? ` (${thread.originalCommit.slice(0, 7)})` : ""}.
      </div>
      <ExcerptTable excerpt={original} />
    </>
  );
};

/** The inbox's reply composer: mention autocomplete, reply-and-resolve. */
const InboxReplyBox = ({
  thread,
  onClose,
  textareaOutRef,
  deleted = false,
}: {
  thread: ReviewThreadPayload;
  onClose: () => void;
  textareaOutRef?: { current: HTMLTextAreaElement | null };
  deleted?: boolean;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const mention = useMentionAutocomplete();
  const draft = useComposerDraft(replyDraftKey(thread.id), mention.textareaRef);
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  draft.bindUpload(attach);
  const busy = useInflight(replyKey(thread.id)) || attach.uploading;
  const mentionRef = mention.ref;
  const setTextareaNode = useCallback(
    (node: HTMLTextAreaElement | null): void => {
      mentionRef(node);
      if (textareaOutRef) textareaOutRef.current = node;
    },
    [mentionRef, textareaOutRef],
  );
  const cancel = (): void => {
    if (deleted) {
      const raw = mention.textareaRef.current?.value ?? "";
      if (raw.trim()) {
        // Persist the live text before discarding so the standard undo toast can restore it.
        draft.onBlur();
        discardDraft(replyDraftKey(thread.id));
      } else {
        draft.discard();
      }
      onClose();
      return;
    }
    draft.cancel();
    onClose();
  };
  const send = async (resolve: boolean): Promise<void> => {
    if (deleted) return;
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      onClose();
      return;
    }
    draft.submitting(body);
    const outcome = await replyToThreadFromInbox(thread, body, { resolve });
    if (outcome.posted && outcome.closes) onClose();
  };
  const hasSavedDraft = draft.initial !== "";
  const copyLiveDraft = (): void => {
    const raw = mention.textareaRef.current?.value ?? draft.initial;
    if (raw.trim()) copyCommentMarkdown(raw);
  };
  return (
    <div
      data-reply-box=""
      data-thread-deleted={deleted ? "true" : undefined}
      className={inboxClasses.replyBox}
    >
      {deleted && (
        <Notice role="status">
          This comment was deleted — copy your reply or dismiss to close.
        </Notice>
      )}
      {hasSavedDraft && (
        <header className={inboxClasses.replyBoxHeader}>
          <span>Draft reply</span>
          <HStack gap="2" justify="end">
            <Tooltip content="Copy markdown">
              <IconButton
                variant="ghost"
                size="sm"
                icon={<Copy size={13} aria-hidden="true" />}
                aria-label="Copy draft"
                onClick={copyLiveDraft}
              />
            </Tooltip>
            <Tooltip content="Delete draft">
              <button
                type="button"
                className={cx(
                  button({ variant: "ghost", size: "sm", icon: true }),
                  inboxClasses.discardBtn,
                )}
                aria-label="Delete draft"
                disabled={busy}
                onClick={() => {
                  discardDraft(replyDraftKey(thread.id));
                  onClose();
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          </HStack>
        </header>
      )}
      <ReadScopeProvider scope={pr ? prReadScope(pr) : GLOBAL_READ_SCOPE}>
        <MarkdownEditor
          placeholder="Reply…"
          editorSize="compact"
          autoFocus
          readOnly={busy}
          defaultValue={draft.initial}
          onBlur={draft.onBlur}
          mentionRef={setTextareaNode}
          after={mention.popup}
          {...attach.handlers}
          attachFiles={attach.attachFiles}
          onSubmit={() => {
            if (!busy && !deleted) void send(false);
          }}
          onCancel={() => {
            if (!busy) cancel();
          }}
        />
      </ReadScopeProvider>
      <Wrap gap="4" justify="end" align="center">
        <ActingAs pr={pr} />
        {deleted && <Button onClick={copyLiveDraft}>Copy reply</Button>}
        <Button onClick={cancel} disabled={busy}>
          {deleted ? "Dismiss" : "Cancel"}
        </Button>
        <Button
          disabled={busy || deleted}
          aria-busy={busy || undefined}
          onClick={() => void send(false)}
        >
          <ButtonProgress busy={busy} idleLabel="Reply" busyLabel="Replying…" />
        </Button>
        {!thread.isResolved && thread.viewerCanResolve && (
          <Button
            variant="primary"
            disabled={busy || deleted}
            aria-busy={busy || undefined}
            onClick={() => void send(true)}
          >
            <ButtonProgress busy={busy} idleLabel="Reply & resolve" busyLabel="Replying…" />
          </Button>
        )}
      </Wrap>
    </div>
  );
};

/** The expanded cursor thread: excerpt, comment chain, and the action row. */
const ThreadDetail = ({
  thread,
  deleted = false,
}: {
  thread: ReviewThreadPayload;
  deleted?: boolean;
}): ReactNode => {
  const replying = useUi((state) => state.inboxReplyTo === thread.id);
  const replyDraft = useUi((state) => state.drafts[replyDraftKey(thread.id)]);
  const setReplying = (open: boolean): void => setInboxReplyOpen(thread.id, open);
  const local = isLocalThread(thread);
  const [root, ...replies] = thread.comments;
  // The excerpt query the view below already renders from doubles as the
  // suggestion anchor's source (same query key — react-query serves one fetch
  // to both): the inbox has no `DiffFileContext`, since it isn't inside a diff
  // body, so it resolves the thread's anchored range from this file itself.
  //
  // Gated exactly like `ExcerptView`'s own copy: a FILE-level thread anchors
  // to no lines, so there is no range for a suggestion to replace and no
  // excerpt to render — fetching the diff for one would be a wasted request
  // on every file-comment the cursor lands on.
  const excerpt = useExcerptDiff(thread.path, thread.subjectType !== "FILE");
  // `displayPath`, not `path`: a deleted file's diff has `path: null` and
  // lives under its old path — which is the path GitHub gives its threads.
  const file = excerpt.data?.files.find((entry) => entry.displayPath === thread.path) ?? null;
  const session = useSession().data;
  // The head-scope placement — the SAME rule the diff panes apply (see
  // `useThreadPlacements`), so the excerpt's row is the row the head diff
  // shows the thread under. A file with no head diff still needs a file
  // shape for the hook; its threads are then simply unplaced.
  const bareFile = useMemo(
    () => ({ path: thread.path, oldPath: thread.path, displayPath: thread.path }),
    [thread.path],
  );
  // No context expansion here: the excerpt diff is already full-context, so
  // every line of the file is a row — a placed thread always has one.
  const { placements } = useThreadPlacements(
    file ?? bareFile,
    "head",
    excerpt.data?.revs ?? null,
    false,
    session ?? undefined,
  );
  // Gated per THREAD: a slow map for some other thread of this file must not
  // hold this excerpt back.
  const placement = placements.pending.includes(thread.id)
    ? undefined
    : (placements.byId.get(thread.id) ?? null);
  const revs = excerpt.data?.revs ?? null;
  const anchor = useMemo(
    () => threadAnchor(file, thread, placement, revs),
    [file, thread, placement, revs],
  );
  const replyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const quoteReply =
    !local && !deleted
      ? (quotedBody: string): void => {
          if (useUi.getState().inboxReplyTo !== thread.id) {
            flushSync(() => setReplying(true));
          }
          insertMarkdownQuote(replyTextareaRef.current, replyDraftKey(thread.id), quotedBody);
        }
      : undefined;
  return (
    <SuggestionAnchorProvider value={anchor}>
      <div className={inboxClasses.detail}>
        <ExcerptView
          thread={thread}
          file={file}
          revs={revs}
          session={session}
          placement={placement}
          loading={thread.subjectType !== "FILE" && !excerpt.data}
          error={excerpt.isError}
        />
        {root && (
          <ThreadComment
            comment={root}
            isReply={false}
            onQuoteReply={quoteReply}
            copyLinkShortcut="y"
          />
        )}
        {replies.map((comment) => (
          <ThreadComment key={comment.id} comment={comment} isReply onQuoteReply={quoteReply} />
        ))}
        {thread.commentsTruncated && (
          <div className={inboxClasses.threadTruncated}>
            Some comments could not be loaded — see this thread on GitHub for the rest.
          </div>
        )}
        {replying ? (
          <InboxReplyBox
            thread={thread}
            onClose={() => setReplying(false)}
            textareaOutRef={replyTextareaRef}
            deleted={deleted}
          />
        ) : (
          <>
            {replyDraft && (
              <DraftCard
                draftKey={replyDraftKey(thread.id)}
                label="reply draft"
                badge="Draft reply"
                text={replyDraft}
                onResume={() => setReplying(true)}
                onDiscard={() => discardDraft(replyDraftKey(thread.id))}
              />
            )}
            <ThreadActions
              thread={thread}
              session={session}
              onOpenReply={() => setReplying(true)}
              onDone={() => void replyToThreadFromInbox(thread, "Done", { resolve: true })}
              onResolve={() => void resolveThreadFromInbox(thread)}
              onUnresolve={() => void setThreadResolved(thread.id, false)}
              resolveTooltip={withShortcut(
                "Resolve and go to the next unresolved thread",
                "inbox.resolve",
              )}
              showJumpToDiff
            />
          </>
        )}
      </div>
    </SuggestionAnchorProvider>
  );
};

const useInboxActiveScroll = (active: boolean) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (active) cardRef.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  return cardRef;
};

/** One queue entry: a click-to-expand summary row, plus the detail when it's the cursor. */
const InboxItem = ({
  thread,
  active,
  deleted = false,
}: {
  thread: ReviewThreadPayload;
  active: boolean;
  deleted?: boolean;
}): ReactNode => {
  const cardRef = useInboxActiveScroll(active);
  const root = thread.comments[0];
  const hasThreadDraft = useUi((state) =>
    Boolean(
      state.drafts[replyDraftKey(thread.id)] ||
      thread.comments.some((c) => c.viewerCanUpdate && state.drafts[editDraftKey(c.id)]),
    ),
  );
  return (
    <div ref={cardRef} className={inboxItemRecipe({ active })}>
      <button
        type="button"
        data-inbox-item-head=""
        className={inboxClasses.itemHead}
        aria-expanded={active}
        onClick={() => setInboxCursor(active ? null : thread.id)}
      >
        <span className={inboxClasses.itemLoc}>
          {thread.isResolved && (
            <span className={inboxClasses.check} role="img" aria-label="resolved">
              <Check size={12} aria-hidden="true" />
            </span>
          )}
          {locationLabel(thread)}
          <CommentSeverityBadge severity={root?.severity} />
          {thread.isOutdated && (
            <Badge tone="neutral" variant="outline" size="sm">
              Outdated
            </Badge>
          )}
          {isLocalThread(thread) && (
            <Badge tone="warning" variant="outline" size="sm">
              <CloudOffIcon /> pending sync
            </Badge>
          )}
          {!isLocalThread(thread) && root?.pending && (
            <Badge tone="warning" variant="outline" size="sm">
              pending
            </Badge>
          )}
          {hasThreadDraft && (
            <Badge tone="warning" variant="outline" size="sm">
              draft
            </Badge>
          )}
        </span>
        <span className={inboxClasses.itemSnippet}>
          {root?.author ? `${root.author}: ` : ""}
          {commentSnippet(root?.body ?? "")}
        </span>
      </button>
      {active && <ThreadDetail thread={thread} deleted={deleted} />}
    </div>
  );
};

const LineDraftDetail = ({
  resolved,
  entry,
  onClose,
}: {
  resolved: ResolvedDraft;
  entry: LineDraftEntry;
  onClose: () => void;
}): ReactNode => {
  const session = useSession().data;
  const headPath = useMemo(
    () => draftHeadPath(entry.path, entry.meta, session ?? undefined),
    [entry.path, entry.meta, session],
  );
  const excerpt = useExcerptDiff(headPath, Boolean(headPath));
  const file =
    excerpt.data?.files.find(
      (candidate) => candidate.displayPath === headPath || candidate.path === headPath,
    ) ?? null;
  const bareFile = useMemo(
    () => ({ path: headPath, oldPath: headPath, displayPath: headPath }),
    [headPath],
  );
  const { draftPlacements } = useThreadPlacements(
    file ?? bareFile,
    "head",
    excerpt.data?.revs ?? null,
    false,
    session ?? undefined,
    [entry],
  );
  let excerptNode: ReactNode = null;
  if (!excerpt.isError && headPath) {
    if (!excerpt.data || draftPlacements.pending.includes(entry.key)) {
      excerptNode = (
        <div className={inboxClasses.excerptMissing}>
          <LoadingLine text="Loading excerpt…" size="sm" inline />
        </div>
      );
    } else {
      let placed = null;
      for (const list of draftPlacements.groups.values()) {
        const found = list.find((item) => item.draft.key === entry.key);
        if (found) {
          placed = found;
          break;
        }
      }
      const slice =
        placed && file ? excerptAround(file, placed.side, placed.line, placed.startLine) : null;
      if (slice) {
        excerptNode = (
          <ExcerptTable excerpt={slice} file={file} revs={excerpt.data.revs} session={session} />
        );
      }
    }
  }
  const canProvideHeadFile = !entry.meta?.scope || entry.meta.scope === "head";
  const headRowRevs = useMemo(
    () =>
      canProvideHeadFile && excerpt.data?.revs ? { ...excerpt.data.revs, leftCommit: null } : null,
    [canProvideHeadFile, excerpt.data?.revs],
  );
  return (
    <DiffFileContext.Provider value={canProvideHeadFile ? file : null}>
      <RowRevsContext.Provider value={headRowRevs}>
        {excerptNode}
        <DraftSurfaceEditor resolved={resolved} fromInbox onClose={onClose} />
      </RowRevsContext.Provider>
    </DiffFileContext.Provider>
  );
};

const InboxDraftItem = ({
  draft,
  active,
}: {
  draft: ResolvedDraft;
  active: boolean;
}): ReactNode => {
  const cardRef = useInboxActiveScroll(active);
  const cursorId = draftCursorId(draft.key);
  const jumpLabel =
    draft.entry.kind === "conversation" ||
    ((draft.entry.kind === "edit" || draft.entry.kind === "posting-edit") &&
      draft.scopePath === null)
      ? "Open in conversation"
      : "Open in diff";
  return (
    <div ref={cardRef} className={inboxItemRecipe({ active, draft: true })}>
      <div className={inboxClasses.draftRow}>
        <button
          type="button"
          data-inbox-item-head=""
          className={inboxClasses.itemHead}
          aria-expanded={active}
          onClick={() => setInboxCursor(active ? null : cursorId)}
        >
          <span className={inboxClasses.itemLoc}>
            <PenLine size={11} className={inboxClasses.draftIcon} aria-hidden="true" />
            {draft.locationLabel}
            <Badge tone="warning" variant="outline" size="sm">
              draft
            </Badge>
          </span>
          <span className={inboxClasses.itemSnippet}>{draft.snippet}</span>
        </button>
        {!active && (
          <span className={inboxClasses.draftActions}>
            {!draft.posted && (
              <Tooltip content={jumpLabel}>
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon={<CornerUpRight size={13} aria-hidden="true" />}
                  aria-label={`${jumpLabel} (${draft.locationLabel})`}
                  onClick={() => jumpToDraft(draft)}
                />
              </Tooltip>
            )}
            <Tooltip content="Copy markdown">
              <IconButton
                variant="ghost"
                size="sm"
                icon={<Copy size={13} aria-hidden="true" />}
                aria-label={`Copy draft on ${draft.locationLabel}`}
                onClick={() => copyCommentMarkdown(draft.entry.text)}
              />
            </Tooltip>
            <Tooltip content="Discard draft">
              <button
                type="button"
                className={cx(
                  button({ variant: "ghost", size: "sm", icon: true }),
                  inboxClasses.discardBtn,
                )}
                aria-label={`Discard draft on ${draft.locationLabel}`}
                onClick={() => discardDraft(draft.key)}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            </Tooltip>
          </span>
        )}
      </div>
      {active && (
        <div className={inboxClasses.detail}>
          {draft.entry.kind === "line" ? (
            <LineDraftDetail
              resolved={draft}
              entry={draft.entry}
              onClose={() => setInboxCursor(null)}
            />
          ) : (
            <DraftSurfaceEditor resolved={draft} fromInbox onClose={() => setInboxCursor(null)} />
          )}
        </div>
      )}
    </div>
  );
};

const EMPTY_INBOX_THREADS: readonly ReviewThreadPayload[] = [];

export const InboxPanel = ({
  open: openProp,
  onClose,
  inInspector = false,
}: {
  open?: boolean;
  onClose?: () => void;
  inInspector?: boolean;
} = {}): ReactNode => {
  const storeOpen = useUi((state) => state.inboxOpen);
  const open = openProp ?? storeOpen;
  const pendingOffered = useCapability("batchedReview");
  const filter = inboxFilterInForce(
    useUi((state) => state.inboxFilter),
    pendingOffered,
  );
  const cursor = useUi((state) => state.inboxCursor);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  const scope = useUi((state) => state.scope);
  const query = useReview();
  const providerName = useProviderName();
  const session = useSession().data;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const handleClose = onClose ?? close;
  const panelClasses = inboxRecipe({ inInspector });

  useLayoutEffect(() => {
    if (open) flushActiveDrafts();
  }, [open]);

  const resolvedDrafts = useMemo(
    () => resolveDrafts(drafts, query.data ?? undefined, session ?? undefined, scope, draftMeta),
    [drafts, draftMeta, query.data, session, scope],
  );

  // Never leave the panel stranded on a vanished `Drafts` filter after the last draft is posted/discarded.
  useEffect(() => {
    if (filter === "drafts" && query.data && resolvedDrafts.length === 0) {
      setInboxFilter("unresolved");
    }
  }, [filter, query.data, resolvedDrafts.length]);

  const inboxReplyTo = useUi((state) => state.inboxReplyTo);
  const liveThreads = query.data?.threads ?? EMPTY_INBOX_THREADS;
  const { threads, deletedThreadId } = useThreadsWithActiveReply(
    liveThreads,
    open ? inboxReplyTo : null,
  );

  // The panel takes focus on open so its scoped keys (n/p/o/e) work at once.
  useEffect(() => {
    if (open) rootRef.current?.focus();
  }, [open]);
  if (!open) return null;

  if (query.isError || !query.data) {
    return (
      <div className={panelClasses.panel} data-inbox-panel="" ref={rootRef} tabIndex={-1}>
        <header className={panelClasses.header}>
          <div role="heading" aria-level={3} className={panelClasses.title}>
            Review inbox
          </div>
          <div className={panelClasses.closeBtn}>
            <IconButton
              variant="ghost"
              icon={<X size={16} aria-hidden="true" />}
              aria-label="Close review inbox"
              onClick={handleClose}
            />
          </div>
        </header>
        {query.isError ? (
          <EmptyState compact>
            <span>
              Couldn't load review data{providerName === null ? "" : ` from ${providerName}`}
              {query.error instanceof Error ? ` — ${query.error.message}` : ""}.
            </span>
            <Button onClick={() => void query.refetch()}>Retry</Button>
          </EmptyState>
        ) : (
          <div className={panelClasses.listLoading}>
            <LoadingLine text="Loading review data…" size="sm" inline inset="sm" />
            <SkeletonRows count={5} widths={[70, 45]} inset="sm" />
          </div>
        )}
      </div>
    );
  }

  const items = inboxItems(threads, filter);
  const shownThreadIds = new Set(items.map((t) => t.id));
  const shownCommentIds = new Set(items.flatMap((t) => t.comments.map((c) => c.id)));
  const visibleDrafts = inboxShowsDrafts(filter)
    ? resolvedDrafts.filter((d) => {
        if (filter === "drafts") return true;
        if (d.entry.kind === "reply" && shownThreadIds.has(d.entry.threadId)) return false;
        if (d.entry.kind === "edit" && shownCommentIds.has(d.entry.commentId)) return false;
        return true;
      })
    : [];
  const allCursorIds = [
    ...visibleDrafts.map((d) => draftCursorId(d.key)),
    ...items.map((t) => t.id),
  ];
  const progress = inboxProgress(threads);
  const cursorThread = items.find((thread) => thread.id === cursor) ?? null;
  const cursorDraft = visibleDrafts.find((d) => draftCursorId(d.key) === cursor) ?? null;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // Typing in the reply box (or any text field) never triggers queue keys;
    // open menus own their own keyboard navigation. On a focused `<button>`,
    // only `Enter` and `Space` stay with native button activation (so keyboard
    // users can press Reply/Filter), while `n`/`p`/`o`/`e`/`y` keep working.
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target && (isTypingTarget(target) || target.closest('[role="menuitem"], [role="menu"]'))) {
      return;
    }
    const plainButtonActivate =
      (event.key === "Enter" || event.key === " ") &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey;
    if (target?.closest("button") && plainButtonActivate) {
      return;
    }
    const handled = ((): boolean => {
      if (matchesShortcut(event, "inbox.next")) {
        setInboxCursor(stepCursorIds(allCursorIds, cursor, 1));
        return true;
      }
      if (matchesShortcut(event, "inbox.prev")) {
        setInboxCursor(stepCursorIds(allCursorIds, cursor, -1));
        return true;
      }
      if (matchesShortcut(event, "inbox.openSplit")) {
        if (cursorDraft) {
          jumpToDraft(cursorDraft);
          return true;
        }
        if (!cursorThread) return false;
        jumpToThread(cursorThread, { split: true });
        return true;
      }
      if (matchesShortcut(event, "inbox.open")) {
        if (cursorDraft) {
          jumpToDraft(cursorDraft);
          return true;
        }
        if (!cursorThread) return false;
        jumpToThread(cursorThread, { split: false });
        return true;
      }
      if (matchesShortcut(event, "inbox.resolve")) {
        if (!cursorThread || isLocalThread(cursorThread)) return false;
        if (!cursorThread.isResolved && cursorThread.viewerCanResolve) {
          void resolveThreadFromInbox(cursorThread);
        } else if (cursorThread.isResolved && cursorThread.viewerCanUnresolve) {
          void setThreadResolved(cursorThread.id, false);
        }
        return true;
      }
      if (matchesShortcut(event, "inbox.copyLink")) {
        if (cursorDraft) {
          copyCommentMarkdown(cursorDraft.entry.text);
          return true;
        }
        if (!cursorThread || isLocalThread(cursorThread)) return false;
        const root = cursorThread.comments[0];
        if (!root?.url) return false;
        copyCommentLink(root.url);
        return true;
      }
      return false;
    })();
    if (handled) {
      // Panel-scoped: a handled key never reaches the global keymap.
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    // The keys are panel-scoped by focus, not global — see the design doc.
    <div
      className={panelClasses.panel}
      data-inbox-panel=""
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <header className={panelClasses.header}>
        <div role="heading" aria-level={3} className={panelClasses.title}>
          Review inbox
          {progress.unresolved > 0 && (
            <Tooltip content="Unresolved threads">
              <Pill>{progress.unresolved}</Pill>
            </Tooltip>
          )}
          {resolvedDrafts.length > 0 && (
            <Tooltip content="Unsent drafts">
              <Badge tone="warning" variant="outline" size="sm">
                {resolvedDrafts.length} draft{resolvedDrafts.length === 1 ? "" : "s"}
              </Badge>
            </Tooltip>
          )}
        </div>
        <div className={panelClasses.closeBtn}>
          <IconButton
            variant="ghost"
            icon={<X size={16} aria-hidden="true" />}
            aria-label="Close review inbox"
            onClick={handleClose}
          />
        </div>
      </header>
      <div className={panelClasses.progress}>
        {progress.total === 0
          ? "No review threads yet."
          : progress.unresolved === 0
            ? `All ${progress.total} threads resolved 🎉`
            : `${progress.resolved} of ${progress.total} resolved · ${progress.unresolved} to go`}
      </div>
      <div className={panelClasses.filters} role="radiogroup" aria-label="Thread filter">
        {INBOX_FILTERS.filter(
          (value) =>
            (value !== "drafts" || resolvedDrafts.length > 0) &&
            (value !== "pending" || pendingOffered),
        ).map((value) => (
          <Toggle
            key={value}
            pressed={filter === value}
            onPressedChange={() => setInboxFilter(value)}
          >
            {value === "drafts" ? `Drafts (${resolvedDrafts.length})` : FILTER_LABELS[value]}
          </Toggle>
        ))}
      </div>
      <div className={panelClasses.list}>
        {visibleDrafts.length > 0 && (
          <div className={panelClasses.draftsGroup} role="region" aria-label="Unsent drafts">
            <div className={panelClasses.draftsHeading}>Unsent drafts ({visibleDrafts.length})</div>
            {visibleDrafts.map((draft) => (
              <InboxDraftItem
                key={draft.key}
                draft={draft}
                active={cursor === draftCursorId(draft.key)}
              />
            ))}
          </div>
        )}
        {items.length === 0 && visibleDrafts.length === 0 && (
          <EmptyState compact>
            {filter === "unresolved" && progress.total > 0
              ? "Nothing unresolved — switch the filter to see the rest."
              : "No threads match this filter."}
          </EmptyState>
        )}
        {items.map((thread, index) => (
          <Fragment key={thread.id}>
            {(index === 0 || items[index - 1]!.path !== thread.path) && (
              <div data-inbox-file="" className={panelClasses.file}>
                {thread.path}
              </div>
            )}
            <InboxItem
              thread={thread}
              active={thread.id === cursor}
              deleted={thread.id === deletedThreadId}
            />
          </Fragment>
        ))}
      </div>
      <div className={panelClasses.keys}>n / p next · o open in diff · e resolve · y copy link</div>
    </div>
  );
};
