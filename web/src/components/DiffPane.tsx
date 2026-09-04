import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { DiffFile, DiffLine, Draft, ReviewComment, Side } from "@purr/api-types";

import { addDraft, deleteDraft, reply } from "../actions.ts";
import { highlight, languageFor } from "../highlight.ts";
import { markdown } from "../markdown.ts";
import { splitPairs } from "../lib/diff.ts";
import { useComments, useDiff, useSession } from "../queries.ts";
import { prTabKey, useUi, type ComposerTarget } from "../store.ts";

type PublishedComment = ReviewComment & { isDraft?: false };
type DraftComment = Draft & { isDraft: true };
type DisplayComment = PublishedComment | DraftComment;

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
const closeComposer = (): void => useUi.setState({ composer: null });

const ReplyBox = ({ commentId }: { commentId: number }): ReactNode => {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const send = (): void => {
    const body = textarea.current?.value.trim() ?? "";
    if (!body) {
      closeReply();
      return;
    }
    void reply(commentId, body);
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

const CommentCard = ({ comment }: { comment: DisplayComment }): ReactNode => {
  const replyTo = useUi((state) => state.replyTo);
  return (
    <div className={`comment-card ${comment.isDraft ? "draft" : ""}`}>
      <header>
        <span>{comment.isDraft ? "Pending draft" : (comment.author ?? "")}</span>
        {comment.isDraft ? (
          <button className="btn btn-ghost" onClick={() => void deleteDraft(comment.id)}>
            Discard
          </button>
        ) : (
          <button className="btn btn-ghost" onClick={() => useUi.setState({ replyTo: comment.id })}>
            Reply
          </button>
        )}
      </header>
      <CommentBody text={comment.body} />
      {!comment.isDraft && replyTo === comment.id && <ReplyBox commentId={comment.id} />}
    </div>
  );
};

const CommentRow = ({
  comments,
  columns,
}: {
  comments: DisplayComment[];
  columns: number;
}): ReactNode =>
  comments.length === 0 ? null : (
    <tr className="comment-row">
      <td colSpan={columns}>
        {comments.map((comment) => (
          <CommentCard
            key={`${comment.isDraft ? "draft" : "published"}:${comment.id}`}
            comment={comment}
          />
        ))}
      </td>
    </tr>
  );

const ComposerRow = ({
  side,
  line,
  columns,
}: {
  side: Side;
  line: number;
  columns: number;
}): ReactNode => {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const save = (): void => {
    const body = textarea.current?.value.trim() ?? "";
    if (!body) {
      closeComposer();
      return;
    }
    void addDraft({ side, line, body });
  };
  return (
    <tr className="comment-row composer">
      <td colSpan={columns}>
        <div className="comment-card draft">
          <header>
            <span>New comment on line {line}</span>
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
              Add draft
            </button>
          </div>
        </div>
      </td>
    </tr>
  );
};

/** All comments (published + drafts) anchored to one side+line of a file. */
const useCommentsFor = (path: string): ((side: Side, line: number) => DisplayComment[]) => {
  const session = useSession().data;
  const comments = useComments().data;
  const published: PublishedComment[] = (comments?.review ?? []).filter(
    (comment) => comment.path === path,
  );
  const drafts: DraftComment[] = (session?.drafts ?? [])
    .filter((draft) => draft.path === path)
    .map((draft) => ({ ...draft, isDraft: true as const }));
  const all = [...published, ...drafts];
  return (side, line) =>
    all.filter((comment) => (comment.side ?? "RIGHT") === side && comment.line === line);
};

const focusOn = (side: Side, line: number): void =>
  useUi.setState({ focusLine: `${side}:${line}` });

const openComposer = (side: Side, line: number): void =>
  useUi.setState({ composer: { side, line } });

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
  const commentsFor = useCommentsFor(file.displayPath ?? "");
  return file.hunks.map((hunk, hunkIndex) => (
    <Fragment key={hunkIndex}>
      <HunkHead hunk={hunk} columns={3} />
      {hunk.lines.map((line, lineIndex) => {
        const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
        const number = line.type === "del" ? line.oldNumber : line.newNumber;
        const marker = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
        const focused = number !== null && focusLine === `${side}:${number}`;
        return (
          <Fragment key={lineIndex}>
            <tr
              className={`${line.type} ${focused ? "focus" : ""}`}
              onClick={() => {
                if (number !== null) focusOn(side, number);
              }}
            >
              <td className="num">{line.oldNumber ?? ""}</td>
              <td className="num">{line.newNumber ?? ""}</td>
              <td className="code">
                {number !== null && <CommentButton side={side} line={number} />}
                <span className="marker">{marker}</span>
                <span dangerouslySetInnerHTML={{ __html: highlight(line.text, language) }} />
              </td>
            </tr>
            {number !== null && composer?.side === side && composer.line === number && (
              <ComposerRow side={side} line={number} columns={3} />
            )}
            {number !== null && <CommentRow comments={commentsFor(side, number)} columns={3} />}
          </Fragment>
        );
      })}
    </Fragment>
  ));
};

const SplitCell = ({
  line,
  language,
  side,
}: {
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
      <td className="num">{number ?? ""}</td>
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
  const commentsFor = useCommentsFor(file.displayPath ?? "");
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
        const focused = anchor !== null && focusLine === `RIGHT:${anchor}`;
        const open = composerInPair(composer, left, right);
        return (
          <Fragment key={pairIndex}>
            <tr
              className={`${rowClass} ${focused ? "focus" : ""}`}
              onClick={() => {
                if (anchor !== null) focusOn("RIGHT", anchor);
              }}
            >
              <SplitCell line={left} language={language} side="LEFT" />
              <SplitCell line={right} language={language} side="RIGHT" />
            </tr>
            {open && <ComposerRow side={open.side} line={open.line} columns={4} />}
            {anchor !== null && <CommentRow comments={commentsFor("RIGHT", anchor)} columns={4} />}
          </Fragment>
        );
      })}
    </Fragment>
  ));
};

const Overview = (): ReactNode => {
  const session = useSession().data;
  const comments = useComments().data;
  if (!session) return null;
  return (
    <div className="overview">
      <h2>{session.pr.title}</h2>
      <div
        className="comment-body"
        dangerouslySetInnerHTML={{ __html: markdown(session.pr.body ?? "") }}
      />
      <hr />
      {(comments?.issue ?? []).map((comment) => (
        <div className="comment-card" key={comment.id}>
          <header>
            <span>{comment.author ?? ""}</span>
          </header>
          <CommentBody text={comment.body} />
        </div>
      ))}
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
  const contentKey = `${scope} ${path} ${context} ${view} ${file ? "y" : "n"}`;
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
