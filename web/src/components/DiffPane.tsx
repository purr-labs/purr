import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  ConversationCommentPayload,
  DiffFile,
  DiffLine,
  ReactionGroup,
  ReviewCommentPayload,
  ReviewThreadPayload,
  Side,
} from "@purr/api-types";

import {
  addComment,
  addConversationComment,
  deleteComment,
  replyToThread,
  setThreadResolved,
  toggleReaction,
  updateComment,
} from "../actions.ts";
import { highlight, languageFor } from "../highlight.ts";
import { markdown } from "../markdown.ts";
import { splitPairs } from "../lib/diff.ts";
import { inSelection, selectionAnchor } from "../lib/lineSelection.ts";
import { REACTION_CONTENTS, REACTION_EMOJI } from "../lib/reactions.ts";
import { groupThreads, threadsAt } from "../lib/threads.ts";
import { useDiff, useReview, useSession } from "../queries.ts";
import {
  beginLineSelection,
  dragLineSelection,
  prTabKey,
  useUi,
  type ComposerTarget,
} from "../store.ts";

const LONG_COMMENT = 600;

const CommentBody = ({ text }: { text: string }): ReactNode =>
  text.length <= LONG_COMMENT ? (
    <div className="comment-body" dangerouslySetInnerHTML={{ __html: markdown(text) }} />
  ) : (
    <details className="comment-body">
      <summary>
        {text.slice(0, 180)}… <em>show all</em>
      </summary>
      <div dangerouslySetInnerHTML={{ __html: markdown(text) }} />
    </details>
  );

const closeReply = (): void => useUi.setState({ replyTo: null });
const closeComposer = (): void => useUi.setState({ composer: null, lineSelection: null });

/* ------------------------------------------------------------- reactions */

/**
 * One comment's reaction chips (groups with any weight) plus the picker
 * offering all eight; both toggle the viewer's reaction optimistically.
 */
const Reactions = ({
  subjectId,
  reactions,
}: {
  subjectId: string;
  reactions: ReactionGroup[];
}): ReactNode => {
  const [pickerOpen, setPickerOpen] = useState(false);
  const visible = reactions.filter((group) => group.count > 0 || group.viewerHasReacted);
  return (
    <div className="reactions">
      {visible.map((group) => (
        <button
          key={group.content}
          className={`reaction-chip ${group.viewerHasReacted ? "mine" : ""}`}
          title={group.content.toLowerCase()}
          onClick={() => void toggleReaction(subjectId, group.content)}
        >
          {REACTION_EMOJI[group.content]} {group.count}
        </button>
      ))}
      <button
        className="reaction-chip reaction-add"
        title="Add reaction"
        onClick={() => setPickerOpen((open) => !open)}
      >
        {pickerOpen ? "×" : "☺+"}
      </button>
      {pickerOpen && (
        <span className="reaction-picker">
          {REACTION_CONTENTS.map((content) => (
            <button
              key={content}
              className="reaction-chip"
              title={content.toLowerCase()}
              onClick={() => {
                setPickerOpen(false);
                void toggleReaction(subjectId, content);
              }}
            >
              {REACTION_EMOJI[content]}
            </button>
          ))}
        </span>
      )}
    </div>
  );
};

/* --------------------------------------------------------------- threads */

/** One comment inside a thread: pending ones are editable and deletable. */
const ThreadComment = ({
  comment,
  isReply,
}: {
  comment: ReviewCommentPayload;
  isReply: boolean;
}): ReactNode => {
  const [editing, setEditing] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const save = (): void => {
    const body = textarea.current?.value.trim() ?? "";
    setEditing(false);
    if (body && body !== comment.body) void updateComment(comment.id, body);
  };
  return (
    <div className={`comment-card ${comment.pending ? "draft" : ""} ${isReply ? "reply" : ""}`}>
      <header>
        <span>
          {comment.author ?? ""}
          {comment.pending && <span className="chip pending-chip">pending</span>}
        </span>
        <span className="row">
          {comment.viewerCanUpdate && !editing && (
            <button className="btn btn-ghost" onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
          {comment.viewerCanDelete && (
            <button className="btn btn-ghost" onClick={() => void deleteComment(comment.id)}>
              Delete
            </button>
          )}
        </span>
      </header>
      {editing ? (
        <>
          <textarea defaultValue={comment.body} autoFocus ref={textarea} />
          <div className="row">
            <button className="btn" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={save}>
              Save
            </button>
          </div>
        </>
      ) : (
        <>
          <CommentBody text={comment.body} />
          {/* GitHub rejects reactions on pending comments, so no affordance. */}
          {!comment.pending && <Reactions subjectId={comment.id} reactions={comment.reactions} />}
        </>
      )}
    </div>
  );
};

const ReplyBox = ({ threadId }: { threadId: string }): ReactNode => {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const send = (): void => {
    const body = textarea.current?.value.trim() ?? "";
    if (!body) {
      closeReply();
      return;
    }
    void replyToThread(threadId, body);
  };
  return (
    <div className="reply-box">
      <textarea placeholder="Reply…" autoFocus ref={textarea} />
      <div className="row">
        <button className="btn" onClick={closeReply}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={send}>
          Reply
        </button>
      </div>
    </div>
  );
};

/** A thread's location label, e.g. `lines 4–9` for a multi-line range. */
const threadRange = (thread: ReviewThreadPayload): string => {
  const line = thread.line ?? thread.originalLine;
  if (line === null) return "";
  return thread.startLine !== null && thread.startLine !== line
    ? `lines ${thread.startLine}–${line}`
    : `line ${line}`;
};

/**
 * One review thread: root comment plus nested replies, resolve control, and
 * outdated marker. Resolved threads collapse to an expandable summary row.
 */
const ThreadCard = ({ thread }: { thread: ReviewThreadPayload }): ReactNode => {
  const replyTo = useUi((state) => state.replyTo);
  const [root, ...replies] = thread.comments;
  const body = (
    <>
      {root && <ThreadComment comment={root} isReply={false} />}
      {replies.map((comment) => (
        <ThreadComment key={comment.id} comment={comment} isReply />
      ))}
      {replyTo === thread.id ? (
        <ReplyBox threadId={thread.id} />
      ) : (
        <div className="row thread-actions">
          <button className="btn btn-ghost" onClick={() => useUi.setState({ replyTo: thread.id })}>
            Reply
          </button>
          {thread.isResolved && thread.viewerCanUnresolve && (
            <button
              className="btn btn-ghost"
              onClick={() => void setThreadResolved(thread.id, false)}
            >
              Unresolve
            </button>
          )}
          {!thread.isResolved && thread.viewerCanResolve && (
            <button
              className="btn btn-ghost"
              onClick={() => void setThreadResolved(thread.id, true)}
            >
              Resolve
            </button>
          )}
        </div>
      )}
    </>
  );
  const badges = (
    <>
      {thread.isOutdated && <span className="chip outdated-chip">outdated</span>}
      {thread.startLine !== null && thread.startLine !== thread.line && (
        <span className="chip">{threadRange(thread)}</span>
      )}
    </>
  );
  if (thread.isResolved) {
    return (
      <details className="thread resolved">
        <summary>
          Resolved — {root?.author ?? ""}: {(root?.body ?? "").slice(0, 80)} {badges}
        </summary>
        {body}
      </details>
    );
  }
  return (
    <div className="thread">
      {(thread.isOutdated || (thread.startLine !== null && thread.startLine !== thread.line)) && (
        <div className="thread-head">{badges}</div>
      )}
      {body}
    </div>
  );
};

const ThreadsRow = ({
  threads,
  columns,
}: {
  threads: ReviewThreadPayload[];
  columns: number;
}): ReactNode =>
  threads.length === 0 ? null : (
    <tr className="comment-row">
      <td colSpan={columns}>
        {threads.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} />
        ))}
      </td>
    </tr>
  );

/* -------------------------------------------------------------- composer */

const ComposerRow = ({
  target,
  columns,
}: {
  target: ComposerTarget;
  columns: number;
}): ReactNode => {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const save = (): void => {
    const body = textarea.current?.value.trim() ?? "";
    if (!body) {
      closeComposer();
      return;
    }
    void addComment({
      side: target.side,
      line: target.line,
      ...(target.startLine === undefined ? {} : { startLine: target.startLine }),
      body,
    });
  };
  const location =
    target.startLine === undefined
      ? `line ${target.line}`
      : `lines ${target.startLine}–${target.line}`;
  return (
    <tr className="comment-row composer">
      <td colSpan={columns}>
        <div className="comment-card draft">
          <header>
            <span>New comment on {location}</span>
          </header>
          <textarea
            placeholder="Leave a comment…"
            autoFocus
            ref={textarea}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();
              if (event.key === "Escape") closeComposer();
            }}
          />
          <div className="row">
            <button className="btn" onClick={closeComposer}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={save}>
              Add review comment
            </button>
          </div>
        </div>
      </td>
    </tr>
  );
};

/** The threads of one file, grouped by their `side:line` anchor. */
const useThreadGroups = (path: string): Map<string, ReviewThreadPayload[]> => {
  const review = useReview().data;
  const threads = review?.threads;
  return useMemo(() => groupThreads(threads ?? [], path), [threads, path]);
};

const focusOn = (side: Side, line: number): void =>
  useUi.setState({ focusLine: `${side}:${line}` });

/**
 * Opens the composer at a line of the ACTIVE file. A gutter range selection
 * covering that side+line — in the SAME file — turns it into a multi-line
 * comment for the selected range; a leftover selection from another file is
 * ignored (comments post to the active file's path).
 */
export const openComposer = (side: Side, line: number): void => {
  const { lineSelection, path } = useUi.getState();
  const target: ComposerTarget =
    lineSelection && path !== null && inSelection(lineSelection, path, side, line)
      ? { ...selectionAnchor(lineSelection) }
      : { side, line };
  useUi.setState({ composer: target });
};

const CommentButton = ({ side, line }: { side: Side; line: number }): ReactNode => (
  <button
    className="comment-button"
    onClick={(event) => {
      event.stopPropagation();
      openComposer(side, line);
    }}
  >
    +
  </button>
);

/**
 * A gutter line-number cell. Mousedown starts a range selection (shift
 * extends), dragging across cells with the button held grows it, and the
 * highlight class shows the in-progress range.
 */
const GutterCell = ({
  path,
  side,
  line,
  display = line,
}: {
  path: string;
  side: Side;
  /** The comment anchor this cell stands for. */
  line: number | null;
  /** What the cell shows; defaults to the anchor line. */
  display?: number | null;
}): ReactNode => {
  const selected = useUi(
    (state) => line !== null && inSelection(state.lineSelection, path, side, line),
  );
  if (line === null || display === null) return <td className="num" />;
  return (
    <td
      className={`num ${selected ? "range-selected" : ""}`}
      onMouseDown={(event) => {
        event.preventDefault(); // no text selection while dragging the gutter
        beginLineSelection(path, side, line, event.shiftKey);
      }}
      onMouseEnter={(event) => {
        if (event.buttons === 1) dragLineSelection(path, side, line);
      }}
    >
      {display}
    </td>
  );
};

const HunkHead = ({
  hunk,
  columns,
}: {
  hunk: DiffFile["hunks"][number];
  columns: number;
}): ReactNode => (
  <tr className="hunk-head">
    <td colSpan={columns}>
      @@ -{hunk.oldStart} +{hunk.newStart} @@ {hunk.header}
    </td>
  </tr>
);

const UnifiedRows = ({
  file,
  language,
  active,
}: {
  file: DiffFile;
  language: string | null;
  active: boolean;
}): ReactNode => {
  // Line focus and the composer belong to the ACTIVE panel; an inactive
  // panel showing the same file must not mirror them.
  const focusLine = useUi((state) => (active ? state.focusLine : null));
  const composer = useUi((state) => (active ? state.composer : null));
  const path = file.displayPath ?? "";
  const groups = useThreadGroups(path);
  return file.hunks.map((hunk, hunkIndex) => (
    <Fragment key={hunkIndex}>
      <HunkHead hunk={hunk} columns={3} />
      {hunk.lines.map((line, lineIndex) => {
        const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
        const number = line.type === "del" ? line.oldNumber : line.newNumber;
        const marker = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
        const focused = number !== null && focusLine === `${side}:${number}`;
        // A unified context row stands for BOTH sides of the line: existing
        // LEFT-side threads must render here (they have no other home in
        // unified view), and the composer matches whichever side it targets.
        // NEW comments from a context row are normalized to RIGHT — both
        // gutter cells anchor RIGHT:newNumber (GitHub's unified behavior).
        const composerOpen =
          composer !== null &&
          ((line.newNumber !== null &&
            composer.side === "RIGHT" &&
            composer.line === line.newNumber) ||
            (line.oldNumber !== null &&
              line.type !== "add" &&
              composer.side === "LEFT" &&
              composer.line === line.oldNumber));
        const threads = [
          ...(line.oldNumber === null || line.type === "add"
            ? []
            : threadsAt(groups, "LEFT", line.oldNumber)),
          ...(line.newNumber === null ? [] : threadsAt(groups, "RIGHT", line.newNumber)),
        ];
        return (
          <Fragment key={lineIndex}>
            <tr
              className={`${line.type} ${focused ? "focus" : ""}`}
              onClick={() => {
                if (number !== null) focusOn(side, number);
              }}
            >
              <GutterCell
                path={path}
                side={line.type === "context" ? "RIGHT" : "LEFT"}
                line={line.type === "context" ? line.newNumber : line.oldNumber}
                display={line.oldNumber}
              />
              <GutterCell path={path} side="RIGHT" line={line.newNumber} />
              <td className="code">
                {number !== null && <CommentButton side={side} line={number} />}
                <span className="marker">{marker}</span>
                <span dangerouslySetInnerHTML={{ __html: highlight(line.text, language) }} />
              </td>
            </tr>
            {composerOpen && <ComposerRow target={composer} columns={3} />}
            <ThreadsRow threads={threads} columns={3} />
          </Fragment>
        );
      })}
    </Fragment>
  ));
};

const SplitCell = ({
  path,
  line,
  language,
  side,
}: {
  path: string;
  line: DiffLine | null;
  language: string | null;
  side: Side;
}): ReactNode => {
  if (!line) {
    return (
      <>
        <td className="num" />
        <td className="code" />
      </>
    );
  }
  const number = side === "LEFT" ? line.oldNumber : line.newNumber;
  return (
    <>
      <GutterCell path={path} side={side} line={number} />
      <td className="code">
        {number !== null && <CommentButton side={side} line={number} />}
        <span dangerouslySetInnerHTML={{ __html: highlight(line.text, language) }} />
      </td>
    </>
  );
};

/** Which side+line the open composer anchors to within a split pair, if either. */
const composerInPair = (
  composer: ComposerTarget | null,
  left: DiffLine | null,
  right: DiffLine | null,
): ComposerTarget | null => {
  if (!composer) return null;
  const anchored =
    composer.side === "LEFT"
      ? left?.oldNumber === composer.line
      : right?.newNumber === composer.line;
  return anchored ? composer : null;
};

const SplitRows = ({
  file,
  language,
  active,
}: {
  file: DiffFile;
  language: string | null;
  active: boolean;
}): ReactNode => {
  const focusLine = useUi((state) => (active ? state.focusLine : null));
  const composer = useUi((state) => (active ? state.composer : null));
  const path = file.displayPath ?? "";
  const groups = useThreadGroups(path);
  return file.hunks.map((hunk, hunkIndex) => (
    <Fragment key={hunkIndex}>
      <HunkHead hunk={hunk} columns={4} />
      {splitPairs(hunk.lines).map(({ left, right }, pairIndex) => {
        const rowClass =
          left && right && left === right
            ? "context"
            : right && !left
              ? "add"
              : left && !right
                ? "del"
                : "mixed";
        const anchor = right?.newNumber ?? null;
        const leftAnchor = left?.oldNumber ?? null;
        const focused = anchor !== null && focusLine === `RIGHT:${anchor}`;
        const open = composerInPair(composer, left, right);
        const threads = [
          ...(leftAnchor === null ? [] : threadsAt(groups, "LEFT", leftAnchor)),
          ...(anchor === null ? [] : threadsAt(groups, "RIGHT", anchor)),
        ];
        return (
          <Fragment key={pairIndex}>
            <tr
              className={`${rowClass} ${focused ? "focus" : ""}`}
              onClick={() => {
                if (anchor !== null) focusOn("RIGHT", anchor);
              }}
            >
              <SplitCell path={path} line={left} language={language} side="LEFT" />
              <SplitCell path={path} line={right} language={language} side="RIGHT" />
            </tr>
            {open && <ComposerRow target={open} columns={4} />}
            <ThreadsRow threads={threads} columns={4} />
          </Fragment>
        );
      })}
    </Fragment>
  ));
};

/* -------------------------------------------------------------- overview */

const ConversationComment = ({ comment }: { comment: ConversationCommentPayload }): ReactNode => (
  <div className="comment-card" key={comment.id}>
    <header>
      <span>{comment.author ?? ""}</span>
    </header>
    <CommentBody text={comment.body} />
    <Reactions subjectId={comment.id} reactions={comment.reactions} />
  </div>
);

const ConversationReply = (): ReactNode => {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const send = (): void => {
    const body = textarea.current?.value.trim() ?? "";
    if (body) void addConversationComment(body);
    if (textarea.current) textarea.current.value = "";
  };
  return (
    <div className="reply-box conversation-reply">
      <textarea placeholder="Leave a comment on the conversation…" ref={textarea} />
      <div className="row">
        <button className="btn btn-primary" onClick={send}>
          Comment
        </button>
      </div>
    </div>
  );
};

const Overview = (): ReactNode => {
  const session = useSession().data;
  const review = useReview().data;
  if (!session) return null;
  return (
    <div className="overview">
      <h2>{session.pr.title}</h2>
      <div
        className="comment-body"
        dangerouslySetInnerHTML={{ __html: markdown(session.pr.body ?? "") }}
      />
      <hr />
      {(review?.conversation ?? []).map((comment) => (
        <ConversationComment key={comment.id} comment={comment} />
      ))}
      <ConversationReply />
    </div>
  );
};

/**
 * Diff scroll positions per PR+panel, so a tab switch (which unmounts the
 * whole PR view) comes back where it left off. Plain module state: it must
 * survive unmounts but never needs to trigger renders.
 */
const scrollMemory = new Map<string, { path: string | null; top: number }>();

/**
 * One diff view. Inside a PR it is always hosted by a Dockview panel
 * (`panelId` names it, and its file comes from that panel's slot in the
 * store layout); without a `panelId` it follows the active panel — the
 * single-panel behavior, kept for tests.
 */
export const DiffPane = ({ panelId }: { panelId?: string } = {}): ReactNode => {
  const session = useSession();
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const path = useUi((state) =>
    panelId
      ? (state.panels.panels.find((panel) => panel.id === panelId)?.path ?? null)
      : state.path,
  );
  const active = useUi((state) => (panelId ? state.panels.active === panelId : true));
  const view = useUi((state) => state.view);
  const context = useUi((state) => state.context);
  const booted = useUi((state) => state.booted);
  const diff = useDiff(path);
  const container = useRef<HTMLDivElement>(null);
  const memoryKey = `${pr ? prTabKey(pr) : "none"}|${panelId ?? "main"}`;
  // While a new file's diff loads, `diff.data` is the previous file's
  // (keepPreviousData). Rendering that under the new file's header would show
  // the wrong hunks, so mismatched placeholder data never falls back to [0].
  const file =
    diff.data?.files.find((entry) => entry.displayPath === path) ??
    (diff.isPlaceholderData ? null : (diff.data?.files[0] ?? null));
  // Same guard as `file`: a stale placeholder's flag belongs to the previous
  // file, not this one.
  const whitespaceOnly = !diff.isPlaceholderData && (diff.data?.whitespaceOnly ?? false);

  // A new file/scope/context/view starts reading from the top.
  const contentKey = `${scope} ${path} ${context} ${view} ${file ? "y" : "n"}`;
  const [scrollKey, setScrollKey] = useState(contentKey);
  useEffect(() => {
    if (scrollKey === contentKey) return;
    setScrollKey(contentKey);
    if (container.current) container.current.scrollTop = 0;
  }, [scrollKey, contentKey]);

  // On (re)mount, once the same file's content is up, restore the remembered
  // scroll position — once, so the reset-to-top above wins afterwards.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !file || !container.current) return;
    restored.current = true;
    const saved = scrollMemory.get(memoryKey);
    if (saved && saved.path === path) container.current.scrollTop = saved.top;
  }, [file, path, memoryKey]);

  const body = (): ReactNode => {
    if (session.isError) {
      return (
        <div className="empty">
          {session.error instanceof Error ? session.error.message : String(session.error)}
        </div>
      );
    }
    if (!booted) return null;
    if (scope === "overview") return <Overview />;
    if (!path) return <div className="empty">Select a file</div>;
    if (diff.isPending || (diff.isPlaceholderData && !file)) return null;
    if (!file) {
      if (whitespaceOnly) return <div className="empty">Only whitespace changes (hidden)</div>;
      return <div className="empty">No textual diff for this file</div>;
    }
    if (file.binary) return <div className="empty">Binary file</div>;
    const language = languageFor(path);
    return (
      <table className="diff-table">
        <tbody>
          {view === "split" ? (
            <SplitRows file={file} language={language} active={active} />
          ) : (
            <UnifiedRows file={file} language={language} active={active} />
          )}
        </tbody>
      </table>
    );
  };

  return (
    <div
      className="diff"
      ref={container}
      onScroll={(event) =>
        scrollMemory.set(memoryKey, { path, top: event.currentTarget.scrollTop })
      }
    >
      {body()}
    </div>
  );
};
