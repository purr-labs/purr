// The review inbox (`i` / header button): the author-side queue of review
// threads — filterable, stepped one by one, each with a compact diff excerpt
// and the full comment chain, with reply / resolve / jump inline. Resolving
// auto-advances to the next unresolved thread. Design:
// docs/superpowers/specs/2026-09-01-review-inbox-design.md.

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { Check, X } from "lucide-react";
import type { DiffFile, ReviewThreadPayload } from "@purr/api-types";

import {
  jumpToThread,
  replyToThreadFromInbox,
  resolveThreadFromInbox,
  setThreadResolved,
} from "../actions.ts";
import {
  excerptAround,
  inboxItems,
  inboxProgress,
  originalExcerpt,
  stepCursor,
  INBOX_FILTERS,
  type InboxFilter,
} from "../lib/inbox.ts";
import { replyKey, useInflight } from "../lib/inflight.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import { matchesShortcut, withShortcut } from "../lib/shortcuts.ts";
import { commentSnippet, isLocalThread, threadLocationLabel } from "../lib/threads.ts";
import { type Placement } from "../lib/threadPlacement.ts";
import { useExcerptDiff, useReview, useSession } from "../queries.ts";
import {
  replyDraftKey,
  setInboxCursor,
  setInboxFilter,
  setInboxReplyOpen,
  useUi,
} from "../store.ts";
import { ThreadActions, copyCommentLink, insertMarkdownQuote } from "./CommentControls.tsx";
import { ThreadComment, threadAnchor, useComposerDraft, useThreadPlacements } from "./DiffPane.tsx";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { ButtonProgress, LoadingLine, SkeletonRows } from "./Spinner.tsx";
import { SuggestionAnchorProvider } from "./SuggestionDiff.tsx";
import { Tooltip } from "./Tooltip.tsx";

const FILTER_LABELS: Record<InboxFilter, string> = {
  unresolved: "Unresolved",
  all: "All",
  resolved: "Resolved",
  pending: "Pending",
  outdated: "Outdated",
};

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
  placement,
  loading,
  error,
}: {
  thread: ReviewThreadPayload;
  /** The file's head diff at full context, once loaded. */
  file: DiffFile | null;
  /** The thread's position in `file` — null when it has none, undefined while resolving. */
  placement: Placement | null | undefined;
  loading: boolean;
  error: boolean;
}): ReactNode => {
  // A file-level thread has no diff slice to show — say so plainly (the
  // caller skips the excerpt fetch entirely for one). `subjectType`, not
  // `line`, is what tells it apart from a LINE thread (see lib/threads.ts).
  if (thread.subjectType === "FILE") {
    return <div className="inbox-excerpt-missing">File-level comment — no diff slice to show.</div>;
  }
  if (error) {
    return <div className="inbox-excerpt-missing">Couldn't load the diff excerpt.</div>;
  }
  if (loading || placement === undefined) {
    return (
      <LoadingLine
        text="Loading excerpt…"
        size="sm"
        className="inbox-excerpt-missing loading-line-inline"
      />
    );
  }
  const live =
    placement && file
      ? excerptAround(file, placement.side, placement.line, placement.startLine)
      : null;
  if (live) return <ExcerptTable excerpt={live} />;
  const original = originalExcerpt(thread);
  if (!original) {
    return (
      <div className="inbox-excerpt-missing">
        This line is no longer part of the current diff, and GitHub has no snippet of the original.
      </div>
    );
  }
  return (
    <>
      <div className="inbox-excerpt-missing">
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
}: {
  thread: ReviewThreadPayload;
  onClose: () => void;
  textareaOutRef?: { current: HTMLTextAreaElement | null };
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  const busy = useInflight(replyKey(thread.id)) || attach.uploading;
  const draft = useComposerDraft(replyDraftKey(thread.id), mention.textareaRef);
  const mentionRef = mention.ref;
  const setTextareaNode = useCallback(
    (node: HTMLTextAreaElement | null): void => {
      mentionRef(node);
      if (textareaOutRef) textareaOutRef.current = node;
    },
    [mentionRef, textareaOutRef],
  );
  const cancel = (): void => {
    draft.discard();
    onClose();
  };
  const send = async (resolve: boolean): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      cancel();
      return;
    }
    draft.submitting(body);
    if (await replyToThreadFromInbox(thread, body, { resolve })) {
      draft.sent();
      onClose();
    }
  };
  return (
    <div className="reply-box">
      <MarkdownEditor
        placeholder="Reply…"
        autoFocus
        defaultValue={draft.initial}
        onBlur={draft.onBlur}
        mentionRef={setTextareaNode}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        onSubmit={() => {
          if (!busy) void send(false);
        }}
        onCancel={cancel}
      />
      <div className="btn-row">
        <button className="btn" onClick={cancel}>
          Cancel
        </button>
        <button
          className="btn"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void send(false)}
        >
          <ButtonProgress busy={busy} idleLabel="Reply" busyLabel="Replying…" />
        </button>
        {!thread.isResolved && thread.viewerCanResolve && (
          <button
            className="btn btn-primary"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void send(true)}
          >
            <ButtonProgress busy={busy} idleLabel="Reply & resolve" busyLabel="Replying…" />
          </button>
        )}
      </div>
    </div>
  );
};

/** The expanded cursor thread: excerpt, comment chain, and the action row. */
const ThreadDetail = ({ thread }: { thread: ReviewThreadPayload }): ReactNode => {
  const replying = useUi((state) => state.inboxReplyTo === thread.id);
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
  const quoteReply = !local
    ? (quotedBody: string): void => {
        if (useUi.getState().inboxReplyTo !== thread.id) {
          flushSync(() => setReplying(true));
        }
        insertMarkdownQuote(replyTextareaRef.current, replyDraftKey(thread.id), quotedBody);
      }
    : undefined;
  return (
    <SuggestionAnchorProvider value={anchor}>
      <div className="inbox-detail">
        <ExcerptView
          thread={thread}
          file={file}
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
          <div className="thread-truncated">
            Some comments could not be loaded — see this thread on GitHub for the rest.
          </div>
        )}
        {replying ? (
          <InboxReplyBox
            thread={thread}
            onClose={() => setReplying(false)}
            textareaOutRef={replyTextareaRef}
          />
        ) : (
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
        )}
      </div>
    </SuggestionAnchorProvider>
  );
};

/** One queue entry: a click-to-expand summary row, plus the detail when it's the cursor. */
const InboxItem = ({
  thread,
  active,
}: {
  thread: ReviewThreadPayload;
  active: boolean;
}): ReactNode => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (active) cardRef.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const root = thread.comments[0];
  return (
    <div ref={cardRef} className={`inbox-item${active ? " active" : ""}`}>
      <button
        type="button"
        className="inbox-item-head"
        aria-expanded={active}
        onClick={() => setInboxCursor(active ? null : thread.id)}
      >
        <span className="inbox-item-loc">
          {thread.isResolved && (
            <span className="inbox-check" role="img" aria-label="resolved">
              <Check size={12} className="inline-icon" aria-hidden="true" />
            </span>
          )}
          {locationLabel(thread)}
          {thread.isOutdated && <span className="chip outdated-chip">Outdated</span>}
          {isLocalThread(thread) && (
            <span className="chip local-chip">
              <CloudOffIcon /> pending sync
            </span>
          )}
          {!isLocalThread(thread) && root?.pending && (
            <span className="chip pending-chip">pending</span>
          )}
        </span>
        <span className="inbox-item-snippet">
          {root?.author ? `${root.author}: ` : ""}
          {commentSnippet(root?.body ?? "")}
        </span>
      </button>
      {active && <ThreadDetail thread={thread} />}
    </div>
  );
};

export const InboxPanel = ({
  open: openProp,
  onClose,
  className,
}: {
  open?: boolean;
  onClose?: () => void;
  className?: string;
} = {}): ReactNode => {
  const storeOpen = useUi((state) => state.inboxOpen);
  const open = openProp ?? storeOpen;
  const filter = useUi((state) => state.inboxFilter);
  const cursor = useUi((state) => state.inboxCursor);
  const query = useReview();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const handleClose = onClose ?? close;
  // The panel takes focus on open so its scoped keys (n/p/o/e) work at once.
  useEffect(() => {
    if (open) rootRef.current?.focus();
  }, [open]);
  if (!open) return null;

  if (query.isError || !query.data) {
    return (
      <div
        className={`inbox-panel${className ? ` ${className}` : ""}`}
        data-inbox-panel=""
        ref={rootRef}
        tabIndex={-1}
      >
        <header>
          <h3>Review inbox</h3>
          <button className="btn btn-ghost" aria-label="Close review inbox" onClick={handleClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        {query.isError ? (
          <div className="empty">
            Couldn't load review data from GitHub
            {query.error instanceof Error ? ` — ${query.error.message}` : ""}.
            <button className="btn" onClick={() => void query.refetch()}>
              Retry
            </button>
          </div>
        ) : (
          <div className="inbox-list-loading">
            <LoadingLine text="Loading review data…" size="sm" className="loading-line-inline" />
            <SkeletonRows count={5} widths={[70, 45]} />
          </div>
        )}
      </div>
    );
  }

  const threads = query.data.threads;
  const items = inboxItems(threads, filter);
  const progress = inboxProgress(threads);
  const cursorThread = items.find((thread) => thread.id === cursor) ?? null;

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
        setInboxCursor(stepCursor(items, cursor, 1));
        return true;
      }
      if (matchesShortcut(event, "inbox.prev")) {
        setInboxCursor(stepCursor(items, cursor, -1));
        return true;
      }
      if (matchesShortcut(event, "inbox.openSplit")) {
        if (!cursorThread) return false;
        jumpToThread(cursorThread, { split: true });
        return true;
      }
      if (matchesShortcut(event, "inbox.open")) {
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
      className={`inbox-panel${className ? ` ${className}` : ""}`}
      data-inbox-panel=""
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <header>
        <h3>
          Review inbox
          {progress.unresolved > 0 && (
            <Tooltip content="Unresolved threads">
              <span className="pill">{progress.unresolved}</span>
            </Tooltip>
          )}
        </h3>
        <button className="btn btn-ghost" aria-label="Close review inbox" onClick={handleClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="inbox-progress">
        {progress.total === 0
          ? "No review threads yet."
          : progress.unresolved === 0
            ? `All ${progress.total} threads resolved 🎉`
            : `${progress.resolved} of ${progress.total} resolved · ${progress.unresolved} to go`}
      </div>
      <div className="inbox-filters" role="radiogroup" aria-label="Thread filter">
        {INBOX_FILTERS.map((value) => (
          <button
            key={value}
            className="btn btn-toggle"
            aria-pressed={filter === value}
            onClick={() => setInboxFilter(value)}
          >
            {FILTER_LABELS[value]}
          </button>
        ))}
      </div>
      <div className="inbox-list">
        {items.length === 0 && (
          <div className="empty">
            {filter === "unresolved" && progress.total > 0
              ? "Nothing unresolved — switch the filter to see the rest."
              : "No threads match this filter."}
          </div>
        )}
        {items.map((thread, index) => (
          <Fragment key={thread.id}>
            {(index === 0 || items[index - 1]!.path !== thread.path) && (
              <div className="inbox-file">{thread.path}</div>
            )}
            <InboxItem thread={thread} active={thread.id === cursor} />
          </Fragment>
        ))}
      </div>
      <div className="inbox-keys">n / p next · o open in diff · e resolve · y copy link</div>
    </div>
  );
};
