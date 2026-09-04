import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type {
  ConversationCommentPayload,
  DiffFile,
  DiffLine,
  LabelPayload,
  ReactionGroup,
  ReviewCommentPayload,
  ReviewThreadPayload,
  Side,
} from "@purr/api-types";

import {
  addComment,
  addConversationComment,
  createLabel,
  deleteComment,
  deleteConversationComment,
  deleteLabel,
  renameLabel,
  replyToThread,
  setThreadResolved,
  toggleReaction,
  updateComment,
  updateConversationComment,
} from "../actions.ts";
import { highlight, languageFor } from "../highlight.ts";
import { FolderDiff } from "./FolderDiff.tsx";
import { useMentionHovercards, UserHoverTrigger, type MentionHovercards } from "./Hovercard.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { markdown } from "../markdown.ts";
import { pairedLines, splitPairs } from "../lib/diff.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { filesInScope } from "../lib/files.ts";
import { renderPairHtml } from "../lib/pairHighlight.ts";
import { inSelection, selectionAnchor } from "../lib/lineSelection.ts";
import { REACTION_CONTENTS, REACTION_EMOJI } from "../lib/reactions.ts";
import { groupThreads, threadsAt } from "../lib/threads.ts";
import { exactTime, relativeTimeLong } from "../lib/time.ts";
import { useDiff, useLabels, useReview, useSession } from "../queries.ts";
import {
  beginLineSelection,
  closeLabelForm,
  dragLineSelection,
  focusOn,
  openLabelForm,
  prTabKey,
  registerEditing,
  toast,
  unregisterEditing,
  useUi,
  type ComposerTarget,
  type LabelFormTarget,
} from "../store.ts";

const LONG_COMMENT = 600;

/**
 * The rendered-markdown element itself, split out so its
 * `dangerouslySetInnerHTML` object is memoized on `text`: an inline
 * `{ __html: ... }` literal is a fresh object every render, and React resets
 * `innerHTML` (tearing down and rebuilding every child node) whenever that
 * object's reference changes — even when the string itself is identical.
 * Left inline, that reset would fire on every render `CommentBody` gets for
 * ANY reason (e.g. its own hovercard's open/close state), destroying and
 * recreating every `a.mention-link` anchor underneath and breaking the
 * hover/focus continuity `useMentionHovercards` depends on.
 */
const RenderedMarkdown = ({
  text,
  containerRef,
  ...rest
}: {
  text: string;
  containerRef: MentionHovercards["containerRef"];
} & Omit<ComponentPropsWithoutRef<"div">, "ref" | "dangerouslySetInnerHTML">): ReactNode => {
  const html = useMemo(() => ({ __html: markdown(text) }), [text]);
  return <div ref={containerRef} dangerouslySetInnerHTML={html} {...rest} />;
};

/**
 * Renders a comment body's markdown, plus a delegated hovercard for any
 * `a.mention-link` inside it (see `Hovercard.tsx`'s `useMentionHovercards` —
 * those anchors are raw HTML, so they need one container-level listener
 * rather than a per-mention React handler).
 */
const CommentBody = ({ text }: { text: string }): ReactNode => {
  const { containerRef, hovercard } = useMentionHovercards();
  return text.length <= LONG_COMMENT ? (
    <>
      <RenderedMarkdown text={text} containerRef={containerRef} className="comment-body" />
      {hovercard}
    </>
  ) : (
    <details className="comment-body">
      <summary>
        {text.slice(0, 180)}… <em>show all</em>
      </summary>
      <RenderedMarkdown text={text} containerRef={containerRef} />
      {hovercard}
    </details>
  );
};

const closeReply = (): void => useUi.setState({ replyTo: null });
const closeComposer = (): void => useUi.setState({ composer: null, lineSelection: null });

/**
 * Copies a comment's canonical GitHub URL, like GitHub's own "Copy link"
 * affordance — toasts on success, or on failure. `navigator.clipboard` is
 * absent (and, per spec, may throw merely on *access*) in insecure contexts
 * (http on anything but localhost), so both the lookup and the write are
 * guarded rather than assumed.
 */
const copyCommentLink = (url: string): void => {
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }
  if (!clipboard) {
    toast("Could not copy link");
    return;
  }
  void clipboard
    .writeText(url)
    .then(() => toast("Link copied"))
    .catch(() => toast("Could not copy link"));
};

/**
 * A comment's timestamp, GitHub-style: relative text ("2 days ago",
 * "yesterday") with the exact time as a title tooltip. Once the comment has
 * a canonical URL, the text doubles as its permalink (opens in a new tab,
 * same as github.com) — except while `pending`: GitHub's own pending-review
 * comments carry a `url` that resolves to nothing (the review isn't
 * submitted yet), so the permalink is withheld until it is.
 */
const CommentTime = ({
  createdAt,
  url,
  pending = false,
}: {
  createdAt: string;
  url: string | null;
  pending?: boolean;
}): ReactNode => {
  const relative = relativeTimeLong(createdAt);
  const exact = exactTime(createdAt);
  if (!relative) return null;
  return url && !pending ? (
    <Tooltip content={exact}>
      <a className="comment-time" href={url} target="_blank" rel="noreferrer">
        {relative}
      </a>
    </Tooltip>
  ) : (
    <Tooltip content={exact}>
      <span className="comment-time">{relative}</span>
    </Tooltip>
  );
};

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
        <Tooltip key={group.content} content={group.content.toLowerCase()}>
          <button
            className={`reaction-chip ${group.viewerHasReacted ? "mine" : ""}`}
            onClick={() => void toggleReaction(subjectId, group.content)}
          >
            {REACTION_EMOJI[group.content]} {group.count}
          </button>
        </Tooltip>
      ))}
      <Tooltip content="Add reaction">
        <button
          className="reaction-chip reaction-add"
          onClick={() => setPickerOpen((open) => !open)}
        >
          {pickerOpen ? "×" : "☺+"}
        </button>
      </Tooltip>
      {pickerOpen && (
        <span className="reaction-picker">
          {REACTION_CONTENTS.map((content) => (
            <Tooltip key={content} content={content.toLowerCase()}>
              <button
                className="reaction-chip"
                onClick={() => {
                  setPickerOpen(false);
                  void toggleReaction(subjectId, content);
                }}
              >
                {REACTION_EMOJI[content]}
              </button>
            </Tooltip>
          ))}
        </span>
      )}
    </div>
  );
};

/* --------------------------------------------------------------- threads */

/**
 * Deleting a comment is irreversible, so the button asks twice: the first
 * click arms it ("Delete?"), the second fires. Escape (or the Cancel button)
 * disarms — same dismissal conventions as the label-chip popover.
 */
const DeleteButton = ({ onDelete }: { onDelete: () => void }): ReactNode => {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return undefined;
    // Registers with the shared dismiss stack (`lib/dismissStack.ts`)
    // rather than its own independent capture listener: N independent
    // `document` capture listeners for Escape all fire on a single
    // keypress regardless of any one of them calling `stopPropagation`
    // (that only stops propagation to OTHER nodes/phases, not sibling
    // listeners already on this same node/phase) — an armed delete-confirm
    // under an open tooltip used to disarm BOTH on one Escape instead of
    // peeling off the topmost only.
    return pushDismissible(() => setConfirming(false));
  }, [confirming]);
  if (!confirming) {
    return (
      <button className="btn btn-ghost" onClick={() => setConfirming(true)}>
        Delete
      </button>
    );
  }
  return (
    <>
      <button className="btn btn-ghost" onClick={() => setConfirming(false)}>
        Cancel
      </button>
      <button
        className="btn btn-ghost delete-confirm"
        onClick={() => {
          setConfirming(false);
          onDelete();
        }}
      >
        Delete?
      </button>
    </>
  );
};

/**
 * The Edit/Delete affordances shared by review and conversation comments —
 * shown wherever GitHub allows the action (`viewerCanUpdate`/`viewerCanDelete`
 * mirror github.com: own comments, plus whatever admin rights grant).
 */
const EditControls = ({
  comment,
  editing,
  onEdit,
  onDelete,
}: {
  comment: {
    viewerCanUpdate: boolean;
    viewerCanDelete: boolean;
    url: string | null;
    /** Pending review comments' `url` resolves for no one until submitted — see `CommentTime`. */
    pending?: boolean;
  };
  editing: boolean;
  onEdit: () => void;
  onDelete: () => void;
}): ReactNode => {
  const url = comment.url;
  return (
    <span className="row">
      {url && !comment.pending && !editing && (
        <button className="btn btn-ghost" onClick={() => copyCommentLink(url)}>
          Copy link
        </button>
      )}
      {comment.viewerCanUpdate && !editing && (
        <button className="btn btn-ghost" onClick={onEdit}>
          Edit
        </button>
      )}
      {comment.viewerCanDelete && <DeleteButton onDelete={onDelete} />}
    </span>
  );
};

/**
 * The file whose diff body the current subtree renders under — null in the
 * overview (conversation comments have no file section to pin).
 */
const FilePathContext = createContext<string | null>(null);

/** The inline comment editor: textarea prefilled with the body, save/cancel. */
const CommentEditor = ({
  initial,
  onCancel,
  onSave,
}: {
  initial: string;
  onCancel: () => void;
  onSave: (body: string) => void;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  // The draft lives in this uncontrolled textarea; while the editor is open,
  // its file is registered so the folder view never unmounts (and so never
  // discards) it — the same protection the composer gets via the active pin.
  const path = useContext(FilePathContext);
  useEffect(() => {
    if (path === null) return undefined;
    registerEditing(path);
    return () => unregisterEditing(path);
  }, [path]);
  return (
    <>
      <textarea defaultValue={initial} autoFocus ref={mention.ref} />
      {mention.popup}
      <div className="row">
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          onClick={() => onSave(mention.textareaRef.current?.value.trim() ?? "")}
        >
          Save
        </button>
      </div>
    </>
  );
};

/** One comment inside a thread, editable/deletable where GitHub allows it. */
const ThreadComment = ({
  comment,
  isReply,
}: {
  comment: ReviewCommentPayload;
  isReply: boolean;
}): ReactNode => {
  const [editing, setEditing] = useState(false);
  const save = (body: string): void => {
    setEditing(false);
    if (body && body !== comment.body) void updateComment(comment.id, body);
  };
  return (
    <div className={`comment-card ${comment.pending ? "draft" : ""} ${isReply ? "reply" : ""}`}>
      <header>
        <span>
          {comment.author ? (
            <UserHoverTrigger login={comment.author} className="comment-author">
              {comment.author}
            </UserHoverTrigger>
          ) : (
            ""
          )}
          {comment.pending && <span className="chip pending-chip">pending</span>}
          <CommentTime createdAt={comment.createdAt} url={comment.url} pending={comment.pending} />
        </span>
        <EditControls
          comment={comment}
          editing={editing}
          onEdit={() => setEditing(true)}
          onDelete={() => void deleteComment(comment.id)}
        />
      </header>
      {editing ? (
        <CommentEditor initial={comment.body} onCancel={() => setEditing(false)} onSave={save} />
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
  const mention = useMentionAutocomplete();
  const send = (): void => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      closeReply();
      return;
    }
    void replyToThread(threadId, body);
  };
  return (
    <div className="reply-box">
      <textarea placeholder="Reply…" autoFocus ref={mention.ref} />
      {mention.popup}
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
      {thread.commentsTruncated && (
        <div className="thread-truncated">
          Some comments could not be loaded — see this thread on GitHub for the rest.
        </div>
      )}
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
      {thread.isOutdated && (
        <Tooltip content="This comment refers to an earlier version of this line.">
          <span className="chip outdated-chip">Outdated</span>
        </Tooltip>
      )}
      {thread.startLine !== null && thread.startLine !== thread.line && (
        <span className="chip">{threadRange(thread)}</span>
      )}
    </>
  );
  if (thread.isResolved) {
    return (
      <details className="thread resolved">
        <summary>
          Resolved — {root?.author ?? ""}: {(root?.body ?? "").slice(0, 80)}{" "}
          {root && <CommentTime createdAt={root.createdAt} url={root.url} pending={root.pending} />}{" "}
          {badges}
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
  const mention = useMentionAutocomplete();
  const save = (): void => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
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
            ref={mention.ref}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) save();
              if (event.key === "Escape") closeComposer();
            }}
          />
          {mention.popup}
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
  <Tooltip content="Comment on this line (c)">
    <button
      className="comment-button"
      aria-label="Comment on this line"
      onClick={(event) => {
        event.stopPropagation();
        openComposer(side, line);
      }}
    >
      +
    </button>
  </Tooltip>
);

const LabelAddButton = ({ side, line }: { side: Side; line: number }): ReactNode => (
  <Tooltip content="Label this line (l)">
    <button
      className="comment-button label-add-button"
      aria-label="Label this line"
      onClick={(event) => {
        event.stopPropagation();
        openLabelForm(side, line);
      }}
    >
      L
    </button>
  </Tooltip>
);

/* ---------------------------------------------------------------- labels */

/**
 * The PR's labels that apply to `path` as CURRENTLY rendered, grouped by
 * `side:line`. Matched by blob, not by `resolved.scope`: a label's identity
 * is its blob, and the same blob can legitimately be on screen under more
 * than one scope (e.g. a file untouched between the commit it was labeled at
 * and head) — `resolved` only picks ONE canonical scope (preferring head),
 * so keying chip visibility off it would make the label vanish from every
 * other scope showing that same blob.
 */
const useLabelGroups = (path: string): Map<string, LabelPayload[]> => {
  const labels = useLabels().data?.labels;
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const blob = useMemo(() => {
    if (!session) return null;
    return filesInScope(session, scope).find((file) => file.path === path)?.blob ?? null;
  }, [session, scope, path]);
  return useMemo(() => {
    const groups = new Map<string, LabelPayload[]>();
    if (!blob) return groups;
    for (const label of labels ?? []) {
      if (label.blobSha !== blob) continue;
      const key = `${label.side}:${label.line}`;
      const group = groups.get(key) ?? [];
      group.push(label);
      groups.set(key, group);
    }
    return groups;
  }, [labels, blob]);
};

const labelsAt = (groups: Map<string, LabelPayload[]>, side: Side, line: number): LabelPayload[] =>
  groups.get(`${side}:${line}`) ?? [];

/** One label chip: click opens a small popover to rename, add/edit a note, or delete it. */
const LabelChip = ({ label }: { label: LabelPayload }): ReactNode => {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const note = useRef<HTMLInputElement>(null);
  // The global Escape handler (App.tsx) only touches store state — it can't
  // reach this popover's local `open` state — and a click anywhere outside
  // it should dismiss it too, same as the reaction picker's picker-toggle
  // button but with the "outside" case added.
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (wrap.current && event.target instanceof Node && !wrap.current.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);
  const save = (): void => {
    const nextName = name.current?.value.trim() ?? "";
    const nextNote = note.current?.value.trim() ?? "";
    setOpen(false);
    if (!nextName) return;
    const patch: { name?: string; note?: string } = {};
    if (nextName !== label.name) patch.name = nextName;
    if (nextNote !== (label.note ?? "")) patch.note = nextNote;
    if (Object.keys(patch).length > 0) void renameLabel(label.id, patch);
  };
  return (
    <span className="label-chip-wrap" ref={wrap}>
      <Tooltip content={label.note ? `${label.name} — ${label.note}` : label.name}>
        <button
          className="chip label-chip"
          onClick={(event) => {
            event.stopPropagation();
            setOpen((value) => !value);
          }}
        >
          🏷 {label.name}
        </button>
      </Tooltip>
      {open && (
        <span className="label-popover" onClick={(event) => event.stopPropagation()}>
          <input ref={name} defaultValue={label.name} maxLength={50} placeholder="Name" />
          <input ref={note} defaultValue={label.note ?? ""} placeholder="Note (optional)" />
          <span className="row">
            <button className="btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-ghost"
              onClick={() => {
                setOpen(false);
                void deleteLabel(label.id);
              }}
            >
              Delete
            </button>
            <button className="btn btn-primary" onClick={save}>
              Save
            </button>
          </span>
        </span>
      )}
    </span>
  );
};

const LabelChips = ({ labels }: { labels: LabelPayload[] }): ReactNode =>
  labels.length === 0 ? null : (
    <span className="label-chips">
      {labels.map((label) => (
        <LabelChip key={label.id} label={label} />
      ))}
    </span>
  );

/** The inline "new label" form, opened from the gutter's label button or the `l` shortcut. */
const LabelFormRow = ({
  target,
  columns,
}: {
  target: LabelFormTarget;
  columns: number;
}): ReactNode => {
  const name = useRef<HTMLInputElement>(null);
  const note = useRef<HTMLInputElement>(null);
  const save = (): void => {
    const text = name.current?.value.trim() ?? "";
    if (!text) {
      closeLabelForm();
      return;
    }
    void createLabel(target.side, target.line, text, note.current?.value.trim() || undefined);
  };
  return (
    <tr className="comment-row composer">
      <td colSpan={columns}>
        <div className="comment-card draft label-form">
          <header>
            <span>New label on line {target.line}</span>
          </header>
          <input
            placeholder="Name (required)"
            autoFocus
            ref={name}
            maxLength={50}
            onKeyDown={(event) => {
              if (event.key === "Enter") save();
              if (event.key === "Escape") closeLabelForm();
            }}
          />
          <input
            placeholder="Note (optional)"
            ref={note}
            onKeyDown={(event) => {
              if (event.key === "Enter") save();
              if (event.key === "Escape") closeLabelForm();
            }}
          />
          <div className="row">
            <button className="btn" onClick={closeLabelForm}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={save}>
              Add label
            </button>
          </div>
        </div>
      </td>
    </tr>
  );
};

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
  tone = "",
}: {
  path: string;
  side: Side;
  /** The comment anchor this cell stands for. */
  line: number | null;
  /** What the cell shows; defaults to the anchor line. */
  display?: number | null;
  /** Diff coloring for this cell: "add", "del", or "" (split view colors per cell). */
  tone?: string;
}): ReactNode => {
  const selected = useUi(
    (state) => line !== null && inSelection(state.lineSelection, path, side, line),
  );
  if (line === null || display === null) return <td className={`num ${tone}`} />;
  return (
    <td
      className={`num ${tone} ${selected ? "range-selected" : ""}`}
      // A Labels-panel jump scrolls to whichever gutter cell carries the
      // target's side+line — both unified's two per-row cells and split's
      // one-per-side cell expose the same key, so one selector covers both.
      data-line-key={`${side}:${line}`}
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
  const flashLine = useUi((state) => (active ? state.flashLine : null));
  const composer = useUi((state) => (active ? state.composer : null));
  const labelForm = useUi((state) => (active ? state.labelForm : null));
  const path = file.displayPath ?? "";
  const groups = useThreadGroups(path);
  const labelGroups = useLabelGroups(path);
  return file.hunks.map((hunk, hunkIndex) => {
    // Intraline marks apply only to a del/add line that has exactly one
    // paired partner on the other side — same pairing `splitPairs` (and thus
    // split view) uses, so both views agree on which lines get marks.
    const partners = pairedLines(hunk.lines);
    return (
      <Fragment key={hunkIndex}>
        <HunkHead hunk={hunk} columns={3} />
        {hunk.lines.map((line, lineIndex) => {
          const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
          const number = line.type === "del" ? line.oldNumber : line.newNumber;
          const marker = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
          const focused = number !== null && focusLine === `${side}:${number}`;
          // A unified context row stands for BOTH sides of the line: existing
          // LEFT-side threads (and labels) must render here — they have no
          // other home in unified view — and the composer matches whichever
          // side it targets. NEW comments from a context row are normalized to
          // RIGHT — both gutter cells anchor RIGHT:newNumber (GitHub's unified
          // behavior) — but a LEFT-side label already resolved to this row's
          // old number still needs its OWN scroll/flash anchor, since nothing
          // else on the row carries a LEFT key.
          const leftAnchor = line.oldNumber !== null && line.type !== "add" ? line.oldNumber : null;
          const rightAnchor = line.newNumber;
          const leftKey = leftAnchor === null ? null : `LEFT:${leftAnchor}`;
          const rightKey = rightAnchor === null ? null : `RIGHT:${rightAnchor}`;
          const flashed = flashLine !== null && (flashLine === leftKey || flashLine === rightKey);
          const composerOpen =
            composer !== null &&
            ((rightAnchor !== null && composer.side === "RIGHT" && composer.line === rightAnchor) ||
              (leftAnchor !== null && composer.side === "LEFT" && composer.line === leftAnchor));
          const labelFormOpen =
            labelForm !== null &&
            number !== null &&
            labelForm.side === side &&
            labelForm.line === number;
          const threads = [
            ...(leftAnchor === null ? [] : threadsAt(groups, "LEFT", leftAnchor)),
            ...(rightAnchor === null ? [] : threadsAt(groups, "RIGHT", rightAnchor)),
          ];
          const lineLabels = [
            ...(leftAnchor === null ? [] : labelsAt(labelGroups, "LEFT", leftAnchor)),
            ...(rightAnchor === null ? [] : labelsAt(labelGroups, "RIGHT", rightAnchor)),
          ];
          const partner = partners.get(line);
          const html =
            partner && line.type === "del"
              ? renderPairHtml(line.text, partner.text, language).oldHtml
              : partner && line.type === "add"
                ? renderPairHtml(partner.text, line.text, language).newHtml
                : highlight(line.text, language);
          return (
            <Fragment key={lineIndex}>
              <tr
                className={`${line.type} ${focused ? "focus" : ""} ${flashed ? "label-flash" : ""}`}
                data-left-key={leftKey ?? undefined}
                data-right-key={rightKey ?? undefined}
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
                  {number !== null && (
                    <span className="line-actions">
                      <CommentButton side={side} line={number} />
                      <LabelAddButton side={side} line={number} />
                    </span>
                  )}
                  {/* Nowrap's horizontal scrollbox lives on THIS inner wrapper, not
                      the cell — `.line-actions` sits outside it, anchored to the
                      cell (see styles.css), so it's never clipped by the
                      scrollport. */}
                  <div className="code-body">
                    <span className="marker">{marker}</span>
                    <span dangerouslySetInnerHTML={{ __html: html }} />
                    <LabelChips labels={lineLabels} />
                  </div>
                </td>
              </tr>
              {composerOpen && <ComposerRow target={composer} columns={3} />}
              {labelFormOpen && number !== null && (
                <LabelFormRow target={{ side, line: number }} columns={3} />
              )}
              <ThreadsRow threads={threads} columns={3} />
            </Fragment>
          );
        })}
      </Fragment>
    );
  });
};

const SplitCell = ({
  path,
  line,
  language,
  side,
  labels,
  html,
}: {
  path: string;
  line: DiffLine | null;
  language: string | null;
  side: Side;
  labels: LabelPayload[];
  /** Precomputed highlighted (+ intraline-marked, if paired) HTML for `line`. */
  html: string | null;
}): ReactNode => {
  // Split view colors diff state per CELL, not per row: a del/add pair shares
  // one row (red left, green right), and the missing side of a one-sided
  // change must stay neutral — a row-level add/del class would paint both.
  if (!line) {
    return (
      <>
        <td className="num empty" />
        <td className="code empty" />
      </>
    );
  }
  const number = side === "LEFT" ? line.oldNumber : line.newNumber;
  const tone =
    side === "LEFT" ? (line.type === "del" ? "del" : "") : line.type === "add" ? "add" : "";
  return (
    <>
      <GutterCell path={path} side={side} line={number} tone={tone} />
      <td className={`code ${tone}`}>
        {number !== null && (
          <span className="line-actions">
            <CommentButton side={side} line={number} />
            <LabelAddButton side={side} line={number} />
          </span>
        )}
        {/* See UnifiedRows' comment: nowrap scrolls this wrapper, not the cell. */}
        <div className="code-body">
          <span dangerouslySetInnerHTML={{ __html: html ?? highlight(line.text, language) }} />
          <LabelChips labels={labels} />
        </div>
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

/** Which side+line the open "new label" form anchors to within a split pair, if either. */
const labelFormInPair = (
  labelForm: LabelFormTarget | null,
  left: DiffLine | null,
  right: DiffLine | null,
): LabelFormTarget | null => {
  if (!labelForm) return null;
  const anchored =
    labelForm.side === "LEFT"
      ? left?.oldNumber === labelForm.line
      : right?.newNumber === labelForm.line;
  return anchored ? labelForm : null;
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
  const flashLine = useUi((state) => (active ? state.flashLine : null));
  const composer = useUi((state) => (active ? state.composer : null));
  const labelForm = useUi((state) => (active ? state.labelForm : null));
  const path = file.displayPath ?? "";
  const groups = useThreadGroups(path);
  const labelGroups = useLabelGroups(path);
  return file.hunks.map((hunk, hunkIndex) => (
    <Fragment key={hunkIndex}>
      <HunkHead hunk={hunk} columns={4} />
      {splitPairs(hunk.lines).map(({ left, right }, pairIndex) => {
        // No add/del class on the ROW: `tr.add td.code` (unified's coloring)
        // would paint BOTH columns, empty placeholder included. SplitCell
        // tones each cell instead.
        const anchor = right?.newNumber ?? null;
        const leftAnchor = left?.oldNumber ?? null;
        const focused = anchor !== null && focusLine === `RIGHT:${anchor}`;
        const flashed =
          (anchor !== null && flashLine === `RIGHT:${anchor}`) ||
          (leftAnchor !== null && flashLine === `LEFT:${leftAnchor}`);
        const open = composerInPair(composer, left, right);
        const labelFormTarget = labelFormInPair(labelForm, left, right);
        const threads = [
          ...(leftAnchor === null ? [] : threadsAt(groups, "LEFT", leftAnchor)),
          ...(anchor === null ? [] : threadsAt(groups, "RIGHT", anchor)),
        ];
        // Both sides of the pair are already in hand here — no lookup needed
        // (unified view's `pairedLines` map exists because it renders each
        // side on its own row and has to find the partner itself). Calling
        // `renderPairHtml` twice below (once per side) is a cache hit on
        // the second call, not a recompute.
        const leftHtml = left
          ? right
            ? renderPairHtml(left.text, right.text, language).oldHtml
            : highlight(left.text, language)
          : null;
        const rightHtml = right
          ? left
            ? renderPairHtml(left.text, right.text, language).newHtml
            : highlight(right.text, language)
          : null;
        return (
          <Fragment key={pairIndex}>
            <tr
              className={`${focused ? "focus" : ""} ${flashed ? "label-flash" : ""}`}
              data-left-key={leftAnchor === null ? undefined : `LEFT:${leftAnchor}`}
              data-right-key={anchor === null ? undefined : `RIGHT:${anchor}`}
              onClick={() => {
                if (anchor !== null) focusOn("RIGHT", anchor);
              }}
            >
              <SplitCell
                path={path}
                line={left}
                language={language}
                side="LEFT"
                labels={leftAnchor === null ? [] : labelsAt(labelGroups, "LEFT", leftAnchor)}
                html={leftHtml}
              />
              <SplitCell
                path={path}
                line={right}
                language={language}
                side="RIGHT"
                labels={anchor === null ? [] : labelsAt(labelGroups, "RIGHT", anchor)}
                html={rightHtml}
              />
            </tr>
            {open && <ComposerRow target={open} columns={4} />}
            {labelFormTarget && <LabelFormRow target={labelFormTarget} columns={4} />}
            <ThreadsRow threads={threads} columns={4} />
          </Fragment>
        );
      })}
    </Fragment>
  ));
};

/* -------------------------------------------------------------- overview */

const ConversationComment = ({ comment }: { comment: ConversationCommentPayload }): ReactNode => {
  const [editing, setEditing] = useState(false);
  const save = (body: string): void => {
    setEditing(false);
    if (body && body !== comment.body) void updateConversationComment(comment.id, body);
  };
  return (
    <div className="comment-card">
      <header>
        <span>
          {comment.author ? (
            <UserHoverTrigger login={comment.author} className="comment-author">
              {comment.author}
            </UserHoverTrigger>
          ) : (
            ""
          )}
          <CommentTime createdAt={comment.createdAt} url={comment.url} />
        </span>
        <EditControls
          comment={comment}
          editing={editing}
          onEdit={() => setEditing(true)}
          onDelete={() => void deleteConversationComment(comment.id)}
        />
      </header>
      {editing ? (
        <CommentEditor initial={comment.body} onCancel={() => setEditing(false)} onSave={save} />
      ) : (
        <>
          <CommentBody text={comment.body} />
          <Reactions subjectId={comment.id} reactions={comment.reactions} />
        </>
      )}
    </div>
  );
};

const ConversationReply = (): ReactNode => {
  const mention = useMentionAutocomplete();
  const send = (): void => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (body) void addConversationComment(body);
    if (mention.textareaRef.current) mention.textareaRef.current.value = "";
  };
  return (
    <div className="reply-box conversation-reply">
      <textarea placeholder="Leave a comment on the conversation…" ref={mention.ref} />
      {mention.popup}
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
 * Fixed width of every gutter (line-number) column, in px — wide enough for
 * five-digit line numbers with the existing padding. `table-layout: fixed`
 * needs an explicit width on every column (see `SplitColgroup`/
 * `UnifiedColgroup`), so this also has to match (or exceed) `.diff-table
 * td.num`'s CSS width.
 */
const GUTTER_WIDTH = 56;

/** One split code column's width: its share of whatever's left after both gutters. */
const splitCodeWidth = (percent: number): string =>
  `calc((100% - ${2 * GUTTER_WIDTH}px) * ${percent / 100})`;

/**
 * Split view's four columns — two fixed-width gutters and two code columns
 * sized by `ratio` (left's share, 0–100; right gets the remainder) — so the
 * two halves are equal by default and stay put regardless of how long an
 * unbreakable line on either side is. Without this, table-layout's default
 * `auto` sizing lets one long line balloon its whole column (and, because the
 * OTHER column then starves for width, wraps its own lines far taller).
 */
const SplitColgroup = ({ ratio }: { ratio: number }): ReactNode => (
  <colgroup>
    <col style={{ width: GUTTER_WIDTH }} />
    <col style={{ width: splitCodeWidth(ratio) }} />
    <col style={{ width: GUTTER_WIDTH }} />
    <col style={{ width: splitCodeWidth(100 - ratio) }} />
  </colgroup>
);

/** Unified view's three columns — two fixed gutters, one flexible code column. */
const UnifiedColgroup = (): ReactNode => (
  <colgroup>
    <col style={{ width: GUTTER_WIDTH }} />
    <col style={{ width: GUTTER_WIDTH }} />
    <col style={{ width: `calc(100% - ${2 * GUTTER_WIDTH}px)` }} />
  </colgroup>
);

/**
 * The drag handle on the split boundary. Dragging rebalances the two code
 * columns (clamped to 10/90 so neither can vanish); double-click resets to
 * 50/50. Ratio state is local to the hosting `FileDiffBody` — a per-pane,
 * per-file session preference, not persisted.
 */
const SplitResizeHandle = ({
  ratio,
  onChange,
  onReset,
}: {
  ratio: number;
  onChange: (ratio: number) => void;
  onReset: () => void;
}): ReactNode => {
  // The current drag's document-level listener teardown, if a drag is live —
  // also called on unmount, so switching files (e.g. `j`/`k`) mid-drag can't
  // leak listeners that would otherwise sit until a pointerup that may never
  // arrive for THIS drag.
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    // The handle is a sibling of the table (both direct children of
    // `.diff-table-wrap`), not a descendant of it — `closest` won't reach it.
    const table = event.currentTarget.parentElement?.querySelector("table");
    if (!table) return;
    event.preventDefault();
    // Not implemented in jsdom (the test environment) — real browsers always
    // have it, but the drag still works fine without it either way.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    endDrag.current?.(); // a stray previous drag's listeners, just in case
    const move = (moveEvent: PointerEvent): void => {
      const rect = table.getBoundingClientRect();
      const usable = rect.width - 2 * GUTTER_WIDTH;
      if (usable <= 0) return;
      const x = moveEvent.clientX - rect.left - GUTTER_WIDTH;
      onChange(Math.min(90, Math.max(10, (x / usable) * 100)));
    };
    const end = (): void => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      endDrag.current = null;
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", end);
    // A mid-drag pointercancel (e.g. the OS/browser reclaims the pointer —
    // touch scroll takeover, a system gesture) must end the drag exactly
    // like pointerup, or the listeners (and the drag) would otherwise hang
    // around indefinitely.
    document.addEventListener("pointercancel", end);
    endDrag.current = end;
  };
  const left = `calc(${GUTTER_WIDTH}px + (100% - ${2 * GUTTER_WIDTH}px) * ${ratio / 100})`;
  return (
    <Tooltip content="Drag to resize the split (double-click to reset to 50/50)">
      <div
        className="split-resize-handle"
        style={{ left }}
        aria-label="Drag to resize the split"
        onPointerDown={onPointerDown}
        onDoubleClick={onReset}
      />
    </Tooltip>
  );
};

/**
 * One file's diff body: the empty/binary/whitespace states plus the actual
 * unified/split diff table — everything below a file's header. Reused by the
 * single-file pane and by every folder-view section, so threads, composers,
 * labels, and line selection behave identically in both. `path` is resolved
 * against the store's current scope by `useDiff`; only the pane whose section
 * is `active` mirrors line focus and the open composer.
 */
export const FileDiffBody = ({
  path,
  active,
  loading = null,
}: {
  path: string;
  active: boolean;
  /** Rendered while the diff is in flight (folder sections show a skeleton). */
  loading?: ReactNode;
}): ReactNode => {
  const view = useUi((state) => state.view);
  const wrap = useUi((state) => state.wrap);
  // Not persisted — a lightweight per-pane, per-file preference (see
  // `SplitResizeHandle`); resets to 50/50 whenever this body remounts.
  const [splitRatio, setSplitRatio] = useState(50);
  const diff = useDiff(path);
  // While a new file's diff loads, `diff.data` is the previous file's
  // (keepPreviousData). Rendering that under the new file's header would show
  // the wrong hunks, so mismatched placeholder data never falls back to [0].
  const file =
    diff.data?.files.find((entry) => entry.displayPath === path) ??
    (diff.isPlaceholderData ? null : (diff.data?.files[0] ?? null));
  // Same guard as `file`: a stale placeholder's flag belongs to the previous
  // file, not this one.
  const whitespaceOnly = !diff.isPlaceholderData && (diff.data?.whitespaceOnly ?? false);
  if (diff.isPending || (diff.isPlaceholderData && !file)) return loading;
  if (!file) {
    if (whitespaceOnly) return <div className="empty">Only whitespace changes (hidden)</div>;
    return <div className="empty">No textual diff for this file</div>;
  }
  if (file.binary) return <div className="empty">Binary file</div>;
  const language = languageFor(path);
  return (
    <FilePathContext.Provider value={path}>
      <div className="diff-table-wrap">
        <table className={`diff-table${wrap ? "" : " nowrap"}`}>
          {view === "split" ? <SplitColgroup ratio={splitRatio} /> : <UnifiedColgroup />}
          <tbody>
            {view === "split" ? (
              <SplitRows file={file} language={language} active={active} />
            ) : (
              <UnifiedRows file={file} language={language} active={active} />
            )}
          </tbody>
        </table>
        {view === "split" && (
          <SplitResizeHandle
            ratio={splitRatio}
            onChange={setSplitRatio}
            onReset={() => setSplitRatio(50)}
          />
        )}
      </div>
    </FilePathContext.Provider>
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
  const dir = useUi((state) =>
    panelId ? (state.panels.panels.find((panel) => panel.id === panelId)?.dir ?? null) : state.dir,
  );
  const active = useUi((state) => (panelId ? state.panels.active === panelId : true));
  const view = useUi((state) => state.view);
  const context = useUi((state) => state.context);
  const booted = useUi((state) => state.booted);
  // In folder view the sections fetch their own diffs; this query only feeds
  // the single-file scroll gating below.
  const diff = useDiff(dir === null ? path : null);
  const container = useRef<HTMLDivElement>(null);
  const memoryKey = `${pr ? prTabKey(pr) : "none"}|${panelId ?? "main"}`;
  // Same mismatched-placeholder guard as FileDiffBody: keepPreviousData holds
  // the previous file's payload while a new file loads.
  const file =
    diff.data?.files.find((entry) => entry.displayPath === path) ??
    (diff.isPlaceholderData ? null : (diff.data?.files[0] ?? null));
  // What this pane is showing, as far as scroll position cares: the folder
  // document (section switches within it must NOT reset the scroll) or the
  // single file.
  const viewedKey = dir === null ? path : `dir:${dir}`;
  const hasContent = dir !== null || file !== null;

  // A new file/folder/scope/context/view starts reading from the top.
  const contentKey = `${scope} ${viewedKey} ${context} ${view} ${hasContent ? "y" : "n"}`;
  const [scrollKey, setScrollKey] = useState(contentKey);
  useEffect(() => {
    if (scrollKey === contentKey) return;
    setScrollKey(contentKey);
    if (container.current) container.current.scrollTop = 0;
  }, [scrollKey, contentKey]);

  // On (re)mount, once the same content is up, restore the remembered
  // scroll position — once, so the reset-to-top above wins afterwards.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !hasContent || !container.current) return;
    restored.current = true;
    const saved = scrollMemory.get(memoryKey);
    if (saved && saved.path === viewedKey) container.current.scrollTop = saved.top;
  }, [hasContent, viewedKey, memoryKey]);

  // Any "jump to a line" action (`jumpToLabel`, `jumpToPendingComment`,
  // `jumpToSearchResult`) sets `flashLine` after switching to this line's
  // file/scope; once that line's row has actually rendered, scroll it into
  // view. Only the active panel reacts — an inactive split showing the same
  // file must not steal the scroll. A search jump to a `context`/`repo`
  // result also widens the diff context first (see `jumpToSearchResult`) so
  // the row exists at all — an add/del row always does, regardless of context.
  const flashLine = useUi((state) => (active ? state.flashLine : null));
  useEffect(() => {
    if (!flashLine || !active || !file || !container.current) return;
    // The gutter cell carries its own key; a unified context row's LEFT side
    // has no gutter cell of its own (both gutter cells there anchor RIGHT —
    // GitHub's unified normalization), so its row-level fallback attributes
    // are checked too.
    const target = container.current.querySelector(
      `[data-line-key="${flashLine}"], [data-left-key="${flashLine}"], [data-right-key="${flashLine}"]`,
    );
    if (target) target.scrollIntoView({ block: "center" });
    else toast("Target line not visible");
  }, [flashLine, active, file]);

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
    if (dir !== null) return <FolderDiff dir={dir} active={active} panelId={panelId} />;
    if (!path) return <div className="empty">Select a file</div>;
    return <FileDiffBody path={path} active={active} />;
  };

  return (
    <div
      className="diff"
      ref={container}
      onScroll={(event) =>
        scrollMemory.set(memoryKey, { path: viewedKey, top: event.currentTarget.scrollTop })
      }
    >
      {body()}
    </div>
  );
};
