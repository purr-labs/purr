// The review inbox (`i` / header button): the author-side queue of review
// threads — filterable, stepped one by one, each with a compact diff excerpt
// and the full comment chain, with reply / resolve / jump inline. Resolving
// auto-advances to the next unresolved thread. Design:
// docs/superpowers/specs/2026-09-01-review-inbox-design.md.

import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type { ReviewThreadPayload } from "@purr/api-types";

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
  stepCursor,
  INBOX_FILTERS,
  type InboxFilter,
} from "../lib/inbox.ts";
import { replyKey, resolveKey, useInflight } from "../lib/inflight.ts";
import { commentSnippet, isLocalThread, threadAnchorLine } from "../lib/threads.ts";
import { useExcerptDiff, useReview } from "../queries.ts";
import { setInboxCursor, setInboxFilter, useUi } from "../store.ts";
import { ThreadComment, threadAnchor } from "./DiffPane.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { SuggestionAnchorProvider, useSuggestionAnchor } from "./SuggestionDiff.tsx";
import { Tooltip } from "./Tooltip.tsx";

const FILTER_LABELS: Record<InboxFilter, string> = {
  unresolved: "Unresolved",
  all: "All",
  resolved: "Resolved",
  pending: "Pending",
  outdated: "Outdated",
};

const close = (): void => useUi.setState({ inboxOpen: false });

/** A thread's one-line location: `line 4` / `lines 2–4` / `(file)` / nothing. */
const locationLabel = (thread: ReviewThreadPayload): string => {
  if (thread.subjectType === "FILE") return "(file)";
  const line = threadAnchorLine(thread);
  if (line === null) return "no line anchor";
  return thread.startLine !== null && thread.startLine !== line
    ? `lines ${thread.startLine}–${line}`
    : `line ${line}`;
};

/**
 * The compact read-only diff excerpt above the cursor thread's comments: ~7
 * lines of the head diff around the anchor, the anchored range highlighted.
 * A purpose-built table rather than DiffPane's row machinery — see the spec
 * for why (`UnifiedRow` is entangled with per-tab store state and hosts the
 * thread cards itself).
 */
const ExcerptView = ({ thread }: { thread: ReviewThreadPayload }): ReactNode => {
  // A file-level thread has no diff slice to show — say so plainly, and
  // skip the excerpt fetch entirely (nothing would use it). This is
  // distinct from a LINE thread whose anchor is merely gone (outdated,
  // handled below by the `!excerpt` branch): `subjectType`, not `line`, is
  // what tells the two apart (see lib/threads.ts `threadAnchorLine`).
  const query = useExcerptDiff(thread.path, thread.subjectType !== "FILE");
  if (thread.subjectType === "FILE") {
    return <div className="inbox-excerpt-missing">File-level comment — no diff slice to show.</div>;
  }
  const line = threadAnchorLine(thread);
  if (line === null) {
    return <div className="inbox-excerpt-missing">No line anchor.</div>;
  }
  if (query.isError) {
    return <div className="inbox-excerpt-missing">Couldn't load the diff excerpt.</div>;
  }
  if (!query.data) return <div className="inbox-excerpt-missing">Loading excerpt…</div>;
  const file = query.data.files.find((entry) => entry.path === thread.path) ?? null;
  const excerpt = file ? excerptAround(file, thread.side, line, thread.startLine) : null;
  if (!excerpt) {
    // The usual reason: an outdated thread whose anchor line is gone at head.
    return (
      <div className="inbox-excerpt-missing">This line is no longer part of the current diff.</div>
    );
  }
  return (
    <table className="inbox-excerpt">
      <tbody>
        {excerpt.lines.map((row, index) => (
          <tr
            // Excerpts are read-only snapshots; the index is stable within one render.
            key={index}
            className={`excerpt-${row.type}${
              index >= excerpt.anchorStart && index <= excerpt.anchorEnd ? " excerpt-anchor" : ""
            }`}
          >
            <td className="excerpt-num">{row.oldNumber ?? ""}</td>
            <td className="excerpt-num">{row.newNumber ?? ""}</td>
            <td className="excerpt-sign">
              {row.type === "add" ? "+" : row.type === "del" ? "−" : ""}
            </td>
            <td className="excerpt-code">{row.text}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

/** The inbox's reply composer: mention autocomplete, reply-and-resolve. */
const InboxReplyBox = ({
  thread,
  onClose,
}: {
  thread: ReviewThreadPayload;
  onClose: () => void;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  const anchor = useSuggestionAnchor();
  // Both buttons are the same mutation (one reply per thread), so both go inert
  // together — clicking "Reply" then "Reply & resolve" was another way to end up
  // with two replies. An in-progress image upload blocks them too: sending now
  // would post a body still holding the upload's placeholder text.
  const busy = useInflight(replyKey(thread.id)) || attach.uploading;
  const send = async (resolve: boolean): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      onClose();
      return;
    }
    // Only success closes the box — a failure keeps the text in place (the
    // same convention as the diff view's composer and reply box).
    if (await replyToThreadFromInbox(thread, body, { resolve })) onClose();
  };
  return (
    <div className="reply-box">
      <MarkdownEditor
        placeholder="Reply…"
        autoFocus
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        suggestion={anchor?.lines}
        onKeyDown={(event) => {
          // Escape closes just the reply box (like the diff composer), not
          // the whole panel — stop it before the global close-everything.
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      />
      <div className="row">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void send(false)}
        >
          {busy ? "Replying…" : "Reply"}
        </button>
        {!thread.isResolved && thread.viewerCanResolve && (
          <button
            className="btn btn-primary"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void send(true)}
          >
            {busy ? "Replying…" : "Reply & resolve"}
          </button>
        )}
      </div>
    </div>
  );
};

/** The expanded cursor thread: excerpt, comment chain, and the action row. */
const ThreadDetail = ({ thread }: { thread: ReviewThreadPayload }): ReactNode => {
  const [replying, setReplying] = useState(false);
  const local = isLocalThread(thread);
  // "Done" is a reply (+resolve) — it shares the thread's reply key with the
  // composer above, so the reply that a Done kicked off keeps every reply
  // affordance for this thread inert until it lands. Resolve/Unresolve share
  // the resolve key with the diff view's buttons and with `e`.
  const sendingReply = useInflight(replyKey(thread.id));
  const resolving = useInflight(resolveKey(thread.id));
  // Resolve is OPTIMISTIC (the flag flips before the request lands), so while one
  // is in flight the button on screen is the OPPOSITE direction's — its pending
  // label has to name the operation actually running. Same rule as the diff
  // view's thread card.
  const resolvingLabel = thread.isResolved ? "Resolving…" : "Unresolving…";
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
  const anchor = threadAnchor(
    excerpt.data?.files.find((entry) => entry.path === thread.path) ?? null,
    thread,
  );
  return (
    <SuggestionAnchorProvider value={anchor}>
      <div className="inbox-detail">
        <ExcerptView thread={thread} />
        {root && <ThreadComment comment={root} isReply={false} />}
        {replies.map((comment) => (
          <ThreadComment key={comment.id} comment={comment} isReply />
        ))}
        {thread.commentsTruncated && (
          <div className="thread-truncated">
            Some comments could not be loaded — see this thread on GitHub for the rest.
          </div>
        )}
        {replying ? (
          <InboxReplyBox thread={thread} onClose={() => setReplying(false)} />
        ) : (
          <div className="row thread-actions">
            {/* A local (unsynced) thread has no GitHub node id yet — no
              GitHub-side actions until it syncs, same as the diff view. */}
            {!local && (
              <button
                className="btn btn-ghost"
                disabled={sendingReply}
                aria-busy={sendingReply || undefined}
                onClick={() => setReplying(true)}
              >
                {sendingReply ? "Replying…" : "Reply"}
              </button>
            )}
            {!local && !thread.isResolved && thread.viewerCanResolve && (
              <>
                <Tooltip content={'Reply "Done" and resolve'}>
                  <button
                    className="btn btn-ghost"
                    disabled={sendingReply}
                    aria-busy={sendingReply || undefined}
                    onClick={() => void replyToThreadFromInbox(thread, "Done", { resolve: true })}
                  >
                    {sendingReply ? "Sending…" : "Done"}
                  </button>
                </Tooltip>
                <Tooltip content="Resolve and go to the next unresolved thread (e)">
                  <button
                    className="btn btn-ghost"
                    disabled={resolving}
                    aria-busy={resolving || undefined}
                    onClick={() => void resolveThreadFromInbox(thread)}
                  >
                    {resolving ? resolvingLabel : "Resolve"}
                  </button>
                </Tooltip>
              </>
            )}
            {!local && thread.isResolved && thread.viewerCanUnresolve && (
              <button
                className="btn btn-ghost"
                disabled={resolving}
                aria-busy={resolving || undefined}
                onClick={() => void setThreadResolved(thread.id, false)}
              >
                {resolving ? resolvingLabel : "Unresolve"}
              </button>
            )}
            {/* A FILE-level thread has no line to anchor to, but its file
              still opens — so it gets the jump action too, worded for a file. */}
            {(threadAnchorLine(thread) !== null || thread.subjectType === "FILE") && (
              <Tooltip
                content={
                  thread.subjectType === "FILE"
                    ? "Open this file in the diff (o) — ⌘-click splits"
                    : "Open this line in the diff (o) — ⌘-click splits"
                }
              >
                <button
                  className="btn btn-ghost"
                  onClick={(event) =>
                    jumpToThread(thread, { split: event.metaKey || event.ctrlKey })
                  }
                >
                  Jump to diff
                </button>
              </Tooltip>
            )}
          </div>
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
            <span className="inbox-check" aria-label="resolved">
              ✓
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

export const InboxPanel = (): ReactNode => {
  const open = useUi((state) => state.inboxOpen);
  const filter = useUi((state) => state.inboxFilter);
  const cursor = useUi((state) => state.inboxCursor);
  const query = useReview();
  const rootRef = useRef<HTMLDivElement | null>(null);
  // The panel takes focus on open so its scoped keys (n/p/o/e) work at once.
  useEffect(() => {
    if (open) rootRef.current?.focus();
  }, [open]);
  if (!open) return null;

  if (query.isError || !query.data) {
    return (
      <div className="inbox-panel" ref={rootRef} tabIndex={-1}>
        <header>
          <h3>Review inbox</h3>
          <button className="btn btn-ghost" onClick={close}>
            ×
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
          <div className="empty">Loading review data…</div>
        )}
      </div>
    );
  }

  const threads = query.data.threads;
  const items = inboxItems(threads, filter);
  const progress = inboxProgress(threads);
  const cursorThread = items.find((thread) => thread.id === cursor) ?? null;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // Typing in the reply box (or any input) never triggers queue keys —
    // the same guard the global map uses. A focused BUTTON is exempt too:
    // Enter activates buttons on keydown, and that activation must never be
    // hijacked into jump-to-diff (keyboard users couldn't Reply otherwise).
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target && (["INPUT", "TEXTAREA"].includes(target.tagName) || target.closest("button")))
      return;
    // ⌘/ctrl on the jump keys means split; other modified keys stay with
    // the browser (matching the global map's modifier rules).
    const split = event.metaKey || event.ctrlKey;
    const jumpKey = event.key === "o" || event.key === "Enter";
    if (!jumpKey && (event.metaKey || event.ctrlKey || event.altKey)) return;
    const handled = ((): boolean => {
      switch (event.key) {
        case "n":
          setInboxCursor(stepCursor(items, cursor, 1));
          return true;
        case "p":
          setInboxCursor(stepCursor(items, cursor, -1));
          return true;
        case "o":
        case "Enter":
          if (!cursorThread) return false;
          jumpToThread(cursorThread, { split });
          return true;
        case "e":
          if (!cursorThread || isLocalThread(cursorThread)) return false;
          if (!cursorThread.isResolved && cursorThread.viewerCanResolve) {
            void resolveThreadFromInbox(cursorThread);
          } else if (cursorThread.isResolved && cursorThread.viewerCanUnresolve) {
            void setThreadResolved(cursorThread.id, false);
          }
          return true;
        default:
          return false;
      }
    })();
    if (handled) {
      // Panel-scoped: a handled key never reaches the global keymap.
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    // The keys are panel-scoped by focus, not global — see the design doc.
    <div className="inbox-panel" ref={rootRef} tabIndex={-1} onKeyDown={onKeyDown}>
      <header>
        <h3>
          Review inbox
          {progress.unresolved > 0 && (
            <Tooltip content="Unresolved threads">
              <span className="pill">{progress.unresolved}</span>
            </Tooltip>
          )}
        </h3>
        <button className="btn btn-ghost" onClick={close}>
          ×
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
      <div className="inbox-keys">n / p next · o open in diff · e resolve</div>
    </div>
  );
};
