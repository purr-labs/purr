/**
 * DiffPane — Main diff viewer for single-file and folder views.
 *
 * NOTE FOR FUTURE AGENTS:
 * Scroll preservation, line focus alignment, and drag resize performance in this
 * component are governed by strict invariants documented in:
 * `docs/superpowers/specs/2026-09-16-diff-rendering-scroll-reconciliation-and-resize-performance.md`
 *
 * Key invariants that must never be broken:
 * 1. Intent-gated corrections: Never run scroll reconciliation without an active `correctionRef` session.
 * 2. Gestures always win: Direct user scroll gestures (`wheel`, `touch`, `pointerdown`) terminate active correction sessions immediately.
 * 3. Section-scoped focus: `SIDE:line` keys are not unique in folder view; lookups MUST be scoped to `focusSectionPath`.
 * 4. Self-sufficient imperative styles: Never assume React will re-render after an imperative style write (e.g. split drag release).
 * 5. Display pref pipeline: `context`, `view`, `wrap`, and `hideWhitespace` all participate in `contentKey` and pre-commit capture.
 */

import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEventHandler,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { Popover } from "../ui/Popover/Popover.tsx";
import { Check } from "lucide-react";
import type {
  BlameLine,
  AnnotationEvidencePayload,
  CheckAnnotationLevel,
  CodeMove,
  CommentMode,
  DiffFile,
  DiffLine,
  NotePayload,
  PrRefPayload,
  ReactionGroup,
  ReviewCommentPayload,
  ReviewThreadPayload,
  SessionPayload,
  Side,
} from "@purr/api-types";
import { commentModes } from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";

import {
  addCommentAt,
  commentAnchorQuery,
  commentRefusal,
  type CommentAnchor,
  addFileComment,
  closeBlame,
  createNote,
  deleteComment,
  deleteNote,
  jumpToChangesSince,
  jumpToOriginalCommit,
  openBlame,
  goToFileLine,
  openPr,
  openPrBackground,
  renameNote,
  replyToThread,
  retryThreadPlacement,
  setThreadResolved,
  toggleReaction,
  toggleHunkMark,
  toggleLineMark,
  switchScope,
  updateComment,
} from "../actions.ts";
import { highlight, languageFor } from "../highlight.ts";
import { AnnotationCard } from "./AnnotationCard.tsx";
import { BlamePanelContent } from "./BlamePanel.tsx";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { FolderDiff } from "./FolderDiff.tsx";
import { useMentionHovercards, UserHoverTrigger, type MentionHovercards } from "./Hovercard.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import {
  ImageDiffView,
  isImageFilename,
  isSvgFilename,
  SVG_VIEW_OPTIONS,
} from "./ImageDiffView.tsx";
import { Segmented } from "../ui/Segmented/Segmented.tsx";
import { originalExcerpt } from "../lib/inbox.ts";
import { CloudOffIcon } from "./OfflineIndicator.tsx";
import { MoveComparison } from "./MoveComparison.tsx";
import * as MoveUI from "./MoveMarkers.tsx";
import { KrakenLoadingLine } from "./KrakenLoader.tsx";
import { ButtonProgress, Spinner } from "./Spinner.tsx";
import {
  SuggestionAnchorProvider,
  SuggestionBody,
  useSuggestionAnchor,
  type SuggestionAnchor,
} from "./SuggestionDiff.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { markdown } from "../markdown.ts";
import { isPrAuthor } from "../lib/author.ts";
import { pairedLines, splitPairs } from "../lib/diff.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { fileInScope } from "../lib/files.ts";
import {
  anchorInRanges,
  buildChunks,
  collapseReason,
  diffLineCount,
  keyInRanges,
  renderPlain,
  renderWindowed,
  type ChunkRanges,
  type CollapseReason,
} from "../lib/largeDiff.ts";
import { OVERSCAN_PX, ROW_HEIGHT } from "../lib/sectionVirtualizer.ts";
import { renderPairHtml } from "../lib/pairHighlight.ts";
import {
  commentKey,
  createNoteKey,
  deleteCommentKey,
  editCommentKey,
  fileCommentKey,
  isInflight,
  noteKey,
  placementRetryKey,
  reactionKey,
  replyKey,
  resolveKey,
  useInflight,
} from "../lib/inflight.ts";
import { inSelection, selectionAnchor } from "../lib/lineSelection.ts";
import { useSplitSelectionIsolation } from "../lib/useSplitSelectionIsolation.ts";
import { REACTION_CONTENTS, REACTION_EMOJI } from "../lib/reactions.ts";
import { resolveCommentLink, type CommentLinkContext } from "../lib/commentLinkTarget.ts";
import { hasSuggestion, rangeText } from "../lib/suggestions.ts";
import { isThreadCollapsed } from "../lib/threadCollapse.ts";
import {
  commentSnippet,
  isLocalThread,
  sideLineLabel,
  threadLocationLabel,
} from "../lib/threads.ts";
import {
  diffSides,
  lineMapRequests,
  annotationLineMapRequests,
  contextRegions,
  lastTouchingCommit,
  MAX_CONTEXT_LINES,
  NO_ANNOTATION_PLACEMENTS,
  NO_PLACEMENTS,
  pathAtScope,
  pathAtScopeCached,
  placeAnnotations,
  placedRangeStart,
  placeThreads,
  presentRows,
  settleHidden,
  spliceContext,
  threadsAt,
  annotationsAt,
  type AnnotationPlacements,
  type PlacedAnnotationItem,
  type UnplacedAnnotation,
  type Placement,
  type ThreadPlacements,
  type UnplacedReason,
} from "../lib/threadPlacement.ts";
import { getMovesForFile, getMoveGroup } from "../lib/movedCode.ts";
import { useProgressiveMoves } from "../lib/moveContext.ts";
import { deriveMoveCoverage, type MoveCoverageInfo } from "../lib/moveReview.ts";
import { formatScope, parseScope, scopeChipLabel, scopeRevs } from "../lib/scope.ts";
import { exactTime, relativeTime, relativeTimeLong } from "../lib/time.ts";
import { activatePanel, setLocation, setActiveLocation } from "../lib/panels.ts";
import {
  asHtmlElement,
  cleanupGutterDrag,
  gutterGestureProps,
  isGutterCaptureElement,
  isGutterDragging,
  markGutterDragMoved,
  setGutterDragComposerOpener,
  startGutterDrag,
} from "../lib/gutterDrag.ts";
import {
  useBlobLines,
  useCheckAnnotations,
  useDiff,
  useFileBlame,
  useLineMaps,
  useCommentLinkContext,
  useCommentRepo,
  useImageUrlResolver,
  useMentionUrlResolver,
  useMarks,
  useMoves,
  useNotes,
  useReview,
  useSession,
  type BlobLinesRequest,
} from "../queries.ts";
import {
  beginLineSelection,
  closeFileComposer,
  closeNoteForm,
  dragLineSelection,
  editDraftKey,
  effectiveContext,
  fileDraftKey,
  focusOn,
  lineDraftKey,
  loadLargeDiff,
  openNoteForm,
  openLightbox,
  prTabKey,
  pruneThreadCollapse,
  registerEditing,
  replyDraftKey,
  saveDraft,
  saveDraftFor,
  setActivePanel,
  setHoveredBlameOid,
  setSvgMode,
  setThreadCollapsed,
  toast,
  unregisterEditing,
  useUi,
  type ComposerTarget,
  type NoteFormTarget,
  type SvgDiffViewMode,
} from "../store.ts";

/* ------------------------------------------------- comment primitives
 *
 * `CommentBody`, `CommentTime`, `Reactions`, `EditControls`, `CommentEditor`
 * and `LocalCommentChip` are the comment-card building blocks. They live here
 * with the thread views that were their first consumer, and are exported for
 * the two surfaces that render the same cards outside the diff:
 * `ConversationPane.tsx` (issue comments and timeline rows) and the review
 * inbox / review bar (pending-comment rows).
 */

/**
 * Sends a click on a GitHub link inside a comment body to the place purr can
 * show it, when there is one.
 *
 * The anchor keeps its real github.com href throughout — this only ever calls
 * `preventDefault` when `resolveCommentLink` returns a target it can honour.
 * Every other case (an unparseable URL, another repository, a revision outside
 * this PR, a file not in the diff, no routed PR at all) simply falls through
 * and the browser follows the link, which is why there is no failure path to
 * design for here.
 *
 * A modifier click is left alone entirely: ⌘/Ctrl/shift/middle-click mean
 * "open this elsewhere", and a reader who asks for a new browser tab should get
 * github.com — except for another PR, where purr has a real background-tab
 * equivalent and uses it.
 */
const handleCommentLinkClick = (
  event: React.MouseEvent<HTMLDivElement>,
  context: CommentLinkContext,
): void => {
  if (event.defaultPrevented || event.button !== 0) return;
  const anchor = event.target instanceof HTMLElement ? event.target.closest("a") : null;
  if (!anchor) return;

  const target = resolveCommentLink(anchor.getAttribute("href") ?? "", context);
  if (!target) return;

  const wantsNewTab = event.metaKey || event.ctrlKey || event.shiftKey;

  if (target.kind === "pr") {
    event.preventDefault();
    if (wantsNewTab) openPrBackground(target.ref);
    else openPr(target.ref);
    return;
  }

  if (target.kind === "file") {
    // A modifier click has no in-app "new tab for a file", so let the browser
    // honour what the reader actually asked for.
    if (wantsNewTab) return;
    event.preventDefault();
    goToFileLine(target.path, target.line);
    return;
  }

  // `conversation` — a link to the PR being read. purr has no action that
  // focuses the conversation, so rather than invent navigation this falls
  // through to github.com like any other link.
};

const handleMarkdownImageClick = (e: React.MouseEvent<HTMLDivElement>): void => {
  const target = e.target instanceof HTMLElement ? e.target : null;
  if (target instanceof HTMLImageElement && target.classList.contains("comment-image")) {
    if (target.closest("a")) return;
    if (target.src) {
      e.preventDefault();
      openLightbox({
        url: target.src,
        alt: target.alt || undefined,
        title: target.title || undefined,
      });
    }
  }
};

export interface MarksCoverageState {
  coveredNew: ReadonlySet<number>;
  coveredOld: ReadonlySet<number>;
  path: string;
}

export const MarksCoverageContext = createContext<MarksCoverageState>({
  coveredNew: new Set(),
  coveredOld: new Set(),
  path: "",
});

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
  const resolveMentionUrl = useMentionUrlResolver();
  const resolveImageUrl = useImageUrlResolver();
  const repo = useCommentRepo();
  const html = useMemo(
    () => ({ __html: markdown(text, resolveMentionUrl, resolveImageUrl, repo) }),
    [text, resolveMentionUrl, resolveImageUrl, repo],
  );

  const localRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = localRef.current;
    if (!el) return undefined;
    const handleError = (e: Event): void => {
      const target = e.target;
      if (target instanceof HTMLImageElement && target.classList.contains("comment-image")) {
        if (!target.dataset.hasError) {
          target.dataset.hasError = "true";
          const altText = target.alt ? ` "${target.alt}"` : "";
          const errorBox = document.createElement("div");
          errorBox.className = "comment-image-error-box";
          errorBox.innerHTML = `<span>⚠️ Failed to load image${altText}</span>`;
          target.parentNode?.insertBefore(errorBox, target.nextSibling);
          target.style.display = "none";
        }
      }
    };
    el.addEventListener("error", handleError, true);
    return () => el.removeEventListener("error", handleError, true);
  }, []);

  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node;
      if (containerRef) containerRef(node);
    },
    [containerRef],
  );

  const linkContext = useCommentLinkContext();

  // Marks the anchors purr will actually claim, so a reader can tell before
  // clicking. Done here rather than inside `markdown()` deliberately: whether a
  // link resolves depends on which commits and files this review covers, and
  // threading that into the renderer would make every comment body re-render
  // whenever the session refetches — and would mean widening the sanitizer's
  // class allowlist for a class the sanitizer never needs to see.
  //
  // Re-runs when the rendered HTML changes (React has replaced the nodes) or
  // when the context does (a link that could not resolve during loading may
  // resolve once the session arrives).
  useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    for (const anchor of el.querySelectorAll("a[href]")) {
      const target = resolveCommentLink(anchor.getAttribute("href") ?? "", linkContext);
      // `conversation` is resolvable but deliberately not acted on, so it must
      // not be advertised as in-app either.
      anchor.classList.toggle("in-purr-link", target !== null && target.kind !== "conversation");
    }
  }, [html, linkContext]);

  const onClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      handleCommentLinkClick(event, linkContext);
      handleMarkdownImageClick(event);
    },
    [linkContext],
  );

  return <div ref={setRefs} dangerouslySetInnerHTML={html} onClick={onClick} {...rest} />;
};

/**
 * Renders a comment body's markdown, plus a delegated hovercard for any
 * `a.mention-link` inside it (see `Hovercard.tsx`'s `useMentionHovercards` —
 * those anchors are raw HTML, so they need one container-level listener
 * rather than a per-mention React handler).
 */
export const CommentBody = ({
  text,
  url = null,
}: {
  text: string;
  url?: string | null;
}): ReactNode => {
  const { containerRef, hovercard } = useMentionHovercards();
  const anchor = useSuggestionAnchor();
  const suggested = useMemo(() => hasSuggestion(text), [text]);
  // A suggestion block only MEANS anything on a comment anchored to lines. In a
  // conversation comment (or a file-level thread) there is no range to replace
  // and github.com renders the fence as an ordinary code block — so purr does
  // too, via the normal markdown path below, instead of drawing a "Suggested
  // change" diff with an apply link pointing at a button that isn't there.
  if (suggested && anchor !== null) {
    return (
      <>
        <SuggestionBody
          text={text}
          removed={anchor.lines}
          firstLine={anchor.firstLine}
          url={url}
          containerRef={containerRef}
        />
        {hovercard}
      </>
    );
  }
  return (
    <>
      <RenderedMarkdown text={text} containerRef={containerRef} className="comment-body" />
      {hovercard}
    </>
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
export const copyCommentLink = (url: string): void => {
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
export const CommentTime = ({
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
 * One reaction chip: inert while its own emoji's toggle is in flight, so the
 * count can't be double-toggled (the optimistic flip already happened — a
 * second click would compute the opposite `remove` from the flipped cache).
 * Other emojis on the same comment stay live: they're separate keys.
 */
const ReactionChip = ({
  subjectId,
  group,
}: {
  subjectId: string;
  group: ReactionGroup;
}): ReactNode => {
  const busy = useInflight(reactionKey(subjectId, group.content));
  return (
    <Tooltip content={group.content.toLowerCase()}>
      <button
        className={`reaction-chip ${group.viewerHasReacted ? "mine" : ""}`}
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => void toggleReaction(subjectId, group.content)}
      >
        {REACTION_EMOJI[group.content]} {group.count}
      </button>
    </Tooltip>
  );
};

/**
 * One comment's reaction chips (groups with any weight) plus the picker
 * offering all eight; both toggle the viewer's reaction optimistically.
 */
export const Reactions = ({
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
        <ReactionChip key={group.content} subjectId={subjectId} group={group} />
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
 * disarms — same dismissal conventions as the note-chip popover.
 *
 * The confirming click is single-flight, but the guard is NOT local to this
 * button: `busyKey` names the delete in the shared in-flight registry
 * (`lib/inflight.ts`), and the underlying action refuses to issue a second
 * request for that key. This replaces the component-local `busyRef` this button
 * used to carry — the ref could only speak for one button instance, so the same
 * comment's Delete in another surface (the review bar's pending row and the
 * diff's own thread card render the same comment) had no idea a delete was
 * already running. `confirming` alone can't do the job either: a fast
 * double-click dispatches its second `click` before React has re-rendered the
 * button away. While busy every copy of the button is disabled and relabeled
 * "Deleting…", the same convention as the review bar's submit buttons.
 */
export const DeleteButton = ({
  onDelete,
  busyKey,
}: {
  onDelete: () => void | Promise<void>;
  /** The registry key of the delete this button issues (see `lib/inflight.ts`). */
  busyKey: string;
}): ReactNode => {
  const [confirming, setConfirming] = useState(false);
  const busy = useInflight(busyKey);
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
      <button
        className="btn btn-ghost"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => setConfirming(true)}
      >
        <ButtonProgress busy={busy} idleLabel="Delete" busyLabel="Deleting…" />
      </button>
    );
  }
  return (
    <>
      <button className="btn btn-ghost" onClick={() => setConfirming(false)} disabled={busy}>
        Cancel
      </button>
      <button
        className="btn btn-ghost delete-confirm"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => {
          // `confirming` stays true while busy — flipping it off immediately
          // would drop back to the plain "Delete" button mid-request instead
          // of showing "Deleting…". If the request fails (the comment is
          // still there), this resets to the unarmed state rather than
          // leaving a stale "Deleting…" behind. A duplicate click rides the
          // registry's existing promise, so this settles once per real request.
          void Promise.resolve(onDelete()).finally(() => setConfirming(false));
        }}
      >
        <ButtonProgress busy={busy} idleLabel="Delete?" busyLabel="Deleting…" />
      </button>
    </>
  );
};

/**
 * The Edit/Delete affordances shared by review and conversation comments —
 * shown wherever GitHub allows the action (`viewerCanUpdate`/`viewerCanDelete`
 * mirror github.com: own comments, plus whatever admin rights grant).
 */
export const EditControls = ({
  comment,
  editing,
  onEdit,
  onDelete,
}: {
  comment: {
    /** The comment's node id — what the in-flight registry keys edit/delete by. */
    id: string;
    viewerCanUpdate: boolean;
    viewerCanDelete: boolean;
    url: string | null;
    /** Pending review comments' `url` resolves for no one until submitted — see `CommentTime`. */
    pending?: boolean;
  };
  editing: boolean;
  onEdit: () => void;
  onDelete: () => void | Promise<void>;
}): ReactNode => {
  const url = comment.url;
  // The editor itself (both `ThreadComment`'s and `PendingCommentRow`'s —
  // they read the same key) shows its OWN "Saving…" state while ITS save is
  // in flight; this one covers the other case: THIS row is showing the read
  // view (not currently editing) while the SAME comment's edit is in flight
  // from the OTHER surface. Edit stays inert either way, rather than
  // offering a race against a body the server hasn't accepted yet.
  const saving = useInflight(editCommentKey(comment.id));
  return (
    <span className="row">
      {url && !comment.pending && !editing && (
        <button className="btn btn-ghost" onClick={() => copyCommentLink(url)}>
          Copy link
        </button>
      )}
      {comment.viewerCanUpdate && !editing && (
        <button
          className="btn btn-ghost"
          disabled={saving}
          aria-busy={saving || undefined}
          onClick={onEdit}
        >
          <ButtonProgress busy={saving} idleLabel="Edit" busyLabel="Saving…" />
        </button>
      )}
      {comment.viewerCanDelete && (
        <DeleteButton onDelete={onDelete} busyKey={deleteCommentKey(comment.id)} />
      )}
    </span>
  );
};

/**
 * The dock panel ID this DiffPane is rendered in (if part of a dockview layout).
 */
export const PanelIdContext = createContext<string | undefined>(undefined);

/**
 * The file whose diff body the current subtree renders under — null wherever
 * a comment card renders outside a diff (the Conversation pane's issue
 * comments have no file section to pin, nor do the inbox's excerpt rows).
 */
const FilePathContext = createContext<string | null>(null);

/**
 * The PARSED diff of that same file — how anything inside a diff body reads the
 * current text of a line range (a thread's anchor, the composer's target) for
 * suggestion blocks, without re-querying or threading the file through every
 * row component. Null outside a diff body — the Conversation pane, and the
 * inbox (whose own excerpt query supplies the file instead).
 */
const DiffFileContext = createContext<DiffFile | null>(null);

/**
 * The anchor a thread's suggestions replace: the CURRENT text of its line range
 * in the file on screen.
 */
const useThreadAnchor = (thread: ReviewThreadPayload): SuggestionAnchor | null => {
  const file = useContext(DiffFileContext);
  const placement = useContext(PlacementsContext).byId.get(thread.id);
  return useMemo(() => threadAnchor(file, thread, placement), [file, thread, placement]);
};

/**
 * `useThreadAnchor`'s pure core, shared with the inbox (which holds its own
 * excerpt `DiffFile` rather than a `DiffFileContext`).
 *
 * Null means "this comment is not anchored to lines at all" — a file-level
 * thread, same as a conversation comment — and suppresses suggestion rendering
 * entirely, because a proposal with no range to replace is not what GitHub
 * shows there (it shows a plain code block). A line-anchored thread always gets
 * an anchor object, even when purr cannot resolve the range's text; `lines` is
 * then empty and the mini diff shows the proposal alone. Two ways that happens:
 *  - the thread is NOT PLACED in this diff (`placement` null/undefined) —
 *    outdated, mapped away by a later commit, or simply not among the rows
 *    on screen (see lib/threadPlacement.ts) — so there is no current text
 *    of "what this removes" to show without lying;
 *  - coverage is PARTIAL — the range spans a gap the loaded diff doesn't hold
 *    (see `RangeText`), so the rows we have are a sample, not the range.
 *
 * `placement` is the thread's position IN `file`'s own coordinates (a commit
 * scope's numbering differs from head's) — never `thread.line` directly.
 */
export const threadAnchor = (
  file: DiffFile | null,
  thread: ReviewThreadPayload,
  placement: Placement | null | undefined,
): SuggestionAnchor | null => {
  // `subjectType`, not `line`, distinguishes a file-level thread from a
  // line-anchored one (GitHub reports a non-null `line` for some file-level
  // threads — see lib/threads.ts).
  if (thread.subjectType === "FILE") return null;
  const unresolved: SuggestionAnchor = { lines: [], firstLine: null };
  if (!placement) return unresolved;
  const { lines, complete } = rangeText(file, placement.side, placement.line, placement.startLine);
  if (!complete) return unresolved;
  return { lines, firstLine: placement.startLine ?? placement.line };
};

/** The inline comment editor: textarea prefilled with the body, save/cancel.
 * Exported for the review inbox drawer, which expands pending-comment rows
 * into the same editor rather than reimplementing it. */
export const CommentEditor = ({
  commentId,
  initial,
  onCancel,
  onSave,
  busy = false,
}: {
  /** The comment being edited: its unsent text is kept across an unmount (`editDraftKey`). */
  commentId: string;
  initial: string;
  onCancel: () => void;
  /** Resolves true once the edit is saved (or there was nothing to save): the draft is done. */
  onSave: (body: string) => Promise<boolean>;
  /**
   * Set by a caller that awaits `onSave`'s effect (e.g. the review bar drawer,
   * whose Save issues a real PATCH) to disable both buttons and relabel Save
   * "Saving…" for the duration — a plain click guard inside `onSave` isn't
   * enough on its own, since without this the button stays enabled and a
   * user can fire a second PATCH before the first one lands. Callers that
   * don't await anything (the diff view's own Save, today) omit it and get
   * the previous fire-and-forget behavior unchanged.
   */
  busy?: boolean;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  const anchor = useSuggestionAnchor();
  const draft = useComposerDraft(editDraftKey(commentId), mention.textareaRef);
  const save = (): void => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    draft.submitting(body);
    void onSave(body).then((saved) => {
      if (saved) draft.sent();
    });
  };
  const cancel = (): void => {
    draft.discard();
    onCancel();
  };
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
      <MarkdownEditor
        defaultValue={draft.initial || initial}
        onBlur={draft.onBlur}
        autoFocus
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        suggestion={anchor?.lines}
        onKeyDown={(event) => {
          // Mirrors each button's own `disabled` condition exactly, so the
          // keyboard path can never do something the button underneath it
          // currently can't. `preventDefault`/`stopPropagation` on BOTH keys
          // (not just the one that fires an action): without it, either key
          // still bubbles to the global keymap (`App.tsx`'s `useKeyboard`),
          // whose OWN ⌘↵/Escape handling runs before its `if (typing) return`
          // guard — so a plain ⌘↵ here would also pop open the review
          // drawer over whatever was just saved, and Escape would also reset
          // unrelated panels (Notes, Search, the inbox…) as a side effect of
          // backing out of an edit.
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            if (!busy && !attach.uploading) save();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) cancel();
          }
        }}
      />
      <div className="row">
        <button className="btn" onClick={cancel} disabled={busy}>
          Cancel
        </button>
        {/* Saving mid-upload would post the literal `![Uploading …]()`
            placeholder and then discard the real URL into an unmounting
            textarea — and the orphaned asset can never be deleted. GitHub
            disables submit while an attachment is uploading; so do we. The
            other five composers get this from the in-flight action registry,
            which does not reach this shared editor's own Save. */}
        <button
          className="btn btn-primary"
          disabled={busy || attach.uploading}
          aria-busy={busy || attach.uploading || undefined}
          onClick={save}
        >
          <ButtonProgress
            busy={busy || attach.uploading}
            idleLabel="Save"
            busyLabel={attach.uploading ? "Uploading…" : "Saving…"}
          />
        </button>
      </div>
    </>
  );
};

/**
 * The offline-outbox marker on a comment that only exists locally so far: a
 * cloud-off "pending sync" chip, or — when its replay failed with a real API
 * error — a "sync failed" chip carrying the error (the comment stays
 * editable and deletable, both of which operate on the outbox).
 */
export const LocalCommentChip = ({
  comment,
}: {
  comment: { local?: boolean; syncError?: string };
}): ReactNode => {
  if (!comment.local) return null;
  if (comment.syncError) {
    return (
      <Tooltip content={`Sync failed: ${comment.syncError}`}>
        <span className="chip local-chip sync-error-chip">
          <CloudOffIcon /> sync failed
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip content="Saved locally — will sync when back online">
      <span className="chip local-chip">
        <CloudOffIcon /> pending sync
      </span>
    </Tooltip>
  );
};

/** One comment inside a thread, editable/deletable where GitHub allows it.
 * Exported for the review inbox, which renders the same comment cards. */
export const ThreadComment = ({
  comment,
  isReply,
}: {
  comment: ReviewCommentPayload;
  isReply: boolean;
}): ReactNode => {
  const [editing, setEditing] = useEditing(comment.id);
  // The SAME pending comment can be mid-edit from this row's own editor AND
  // from the review bar drawer's `PendingCommentRow` at once (they share
  // `editCommentKey`) — reading the registry rather than a local ref/state is
  // what lets this instance disable/relabel correctly even when the OTHER
  // surface is the one with an in-flight PATCH.
  const saving = useInflight(editCommentKey(comment.id));
  const prAuthor = useSession().data?.pr.author;
  const save = async (body: string): Promise<boolean> => {
    if (!body || body === comment.body) {
      setEditing(false);
      return true;
    }
    // Only success closes the editor — a failed PATCH keeps the revised body
    // in place (same convention as every reply/composer box): `updateComment`
    // used to be void and this closed unconditionally, discarding the user's
    // edit the moment the request failed.
    const saved = await updateComment(comment.id, body);
    if (saved) setEditing(false);
    return saved;
  };
  return (
    <div className={`comment-card ${comment.pending ? "draft" : ""} ${isReply ? "reply" : ""}`}>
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
          {/* #15: the PR author's own comments carry an "Author" chip, right
              after the login and before `pending` — the one badge that
              changes how a comment reads (see `isPrAuthor`'s doc). */}
          {isPrAuthor(comment.author, prAuthor) && <span className="chip author-chip">Author</span>}
          {comment.pending && !comment.local && <span className="chip pending-chip">pending</span>}
          <LocalCommentChip comment={comment} />
          <CommentTime createdAt={comment.createdAt} url={comment.url} pending={comment.pending} />
        </span>
        <EditControls
          comment={comment}
          editing={editing}
          onEdit={() => setEditing(true)}
          onDelete={() => deleteComment(comment.id)}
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
          {/* A pending comment's `url` resolves to nothing until the review is
              submitted (see `CommentTime`), so no "apply on github.com" link
              for it — and a local (outbox) comment has no URL at all. */}
          <CommentBody text={comment.body} url={comment.pending ? null : comment.url} />
          {/* GitHub rejects reactions on pending comments, and a local
              (outbox) comment has no GitHub node id to react to — queued
              REPLIES synthesize pending: false, so both must be checked. */}
          {!comment.pending && !comment.local && (
            <Reactions subjectId={comment.id} reactions={comment.reactions} />
          )}
        </>
      )}
    </div>
  );
};

const ReplyBox = ({ threadId }: { threadId: string }): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  const anchor = useSuggestionAnchor();
  // The box stays open until the reply succeeds (a failure keeps the text), so
  // it is on screen for the whole request — the button carries the pending
  // state. An in-flight image upload blocks it too: the body still holds the
  // `![Uploading …]()` placeholder until the upload settles.
  const busy = useInflight(replyKey(threadId)) || attach.uploading;
  const draft = useComposerDraft(replyDraftKey(threadId), mention.textareaRef);
  const cancel = (): void => {
    draft.discard();
    closeReply();
  };
  const send = async (): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      cancel();
      return;
    }
    draft.submitting(body);
    if (await replyToThread(threadId, body)) draft.sent();
  };
  return (
    <div className="reply-box">
      <MarkdownEditor
        placeholder="Reply…"
        autoFocus
        defaultValue={draft.initial}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        suggestion={anchor?.lines}
        onKeyDown={(event) => {
          // See `CommentEditor`'s onKeyDown comment: without stopping both
          // keys here, ⌘↵ would also pop open the review drawer over this
          // reply, and Escape would also reset unrelated panels — neither
          // key should do anything beyond what its own button already does.
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) void send();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            // Cancel has no `disabled` state (unlike Reply) — Escape matches it.
            cancel();
          }
        }}
      />
      <div className="row">
        <button className="btn" onClick={cancel}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => void send()}
        >
          <ButtonProgress busy={busy} idleLabel="Reply" busyLabel="Replying…" />
        </button>
      </div>
    </div>
  );
};

/**
 * A thread card's location label. A thread placed in this diff is labelled
 * with the side and row it sits on here (`line L6`, `lines R4–R9`), which may
 * differ from GitHub's side and numbering (see lib/threadPlacement.ts); one
 * that is not placed, with GitHub's own. Null when there is no line to name.
 */
const cardLocationLabel = (
  thread: ReviewThreadPayload,
  placement: Placement | undefined,
): string | null =>
  placement
    ? sideLineLabel(placement.side, placement.line, placedRangeStart(placement))
    : threadLocationLabel(thread);

/**
 * One review thread: root comment plus nested replies, resolve control, and
 * outdated marker. Resolved threads collapse to an expandable summary row.
 */
const ThreadCard = ({ thread }: { thread: ReviewThreadPayload }): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const scroller = useContext(DiffScrollerContext);
  const cardRef = useRef<HTMLDivElement>(null);
  const collapsed = useUi((state) =>
    isThreadCollapsed(thread, state.commentsMode, state.collapsedThreads),
  );
  const replyTo = useUi((state) => state.replyTo);
  // Resolve and unresolve share one key (two directions of one toggle), so both
  // buttons — only one is ever rendered — read the same pending state.
  const resolving = useInflight(resolveKey(thread.id));
  // Resolve is OPTIMISTIC: the flag has already flipped while the request is in
  // flight, so the button on screen is the opposite direction's. Its pending
  // label must name the operation actually running, not the one it would start.
  const resolvingLabel = thread.isResolved ? "Resolving…" : "Unresolving…";
  const [root, ...replies] = thread.comments;
  // Every comment, editor, and reply box below renders suggestion blocks
  // against — and prefills them from — this thread's own anchored range.
  const anchor = useThreadAnchor(thread);
  const location = cardLocationLabel(thread, useContext(PlacementsContext).byId.get(thread.id));
  const body = (
    <SuggestionAnchorProvider value={anchor}>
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
          {/* A local (unsynced) thread has no GitHub node id to reply to yet. */}
          {!isLocalThread(thread) && (
            <button
              className="btn btn-ghost"
              onClick={() => {
                if (panelId && useUi.getState().panels.active !== panelId) {
                  setActivePanel(panelId);
                }
                useUi.setState({ replyTo: thread.id });
              }}
            >
              Reply
            </button>
          )}
          {thread.isResolved && thread.viewerCanUnresolve && (
            <button
              className="btn btn-ghost"
              disabled={resolving}
              aria-busy={resolving || undefined}
              onClick={() => void setThreadResolved(thread.id, false)}
            >
              <ButtonProgress busy={resolving} idleLabel="Unresolve" busyLabel={resolvingLabel} />
            </button>
          )}
          {!thread.isResolved && thread.viewerCanResolve && (
            <button
              className="btn btn-ghost"
              disabled={resolving}
              aria-busy={resolving || undefined}
              onClick={() => void setThreadResolved(thread.id, true)}
            >
              <ButtonProgress busy={resolving} idleLabel="Resolve" busyLabel={resolvingLabel} />
            </button>
          )}
        </div>
      )}
    </SuggestionAnchorProvider>
  );
  const badges = (
    <>
      {thread.isOutdated && (
        <Tooltip content="This comment refers to an earlier version of this line.">
          <span className="chip outdated-chip">Outdated</span>
        </Tooltip>
      )}
      {location !== null && <span className="chip thread-location">{location}</span>}
    </>
  );
  const toggle = (): void =>
    holdInView(cardRef.current, scroller?.current ?? null, () =>
      setThreadCollapsed(thread.id, !collapsed),
    );
  const resolvedChip = thread.isResolved && <span className="chip resolved-chip">Resolved</span>;
  if (collapsed) {
    const replyCount = replies.length;
    // Same element type and key as the expanded card, so the toggle keeps the
    // node `holdInView` measures.
    return (
      <div className="thread collapsed" data-thread-id={thread.id} ref={cardRef}>
        <button type="button" className="thread-summary" aria-expanded={false} onClick={toggle}>
          <span className="thread-disclosure" aria-hidden="true">
            ▸
          </span>
          <span className="thread-summary-text">
            <strong>{root?.author ?? ""}</strong>: {commentSnippet(root?.body ?? "")}
          </span>
          {replyCount > 0 && (
            <span className="thread-summary-replies">
              · {replyCount} {replyCount === 1 ? "reply" : "replies"}
            </span>
          )}
          {thread.isOutdated && <span className="chip outdated-chip">Outdated</span>}
          {location !== null && <span className="chip thread-location">{location}</span>}
          {resolvedChip}
        </button>
      </div>
    );
  }
  return (
    <div className="thread" data-thread-id={thread.id} ref={cardRef}>
      <div className="thread-head">
        <button
          type="button"
          className="thread-disclosure"
          aria-label="Collapse thread"
          aria-expanded={true}
          onClick={toggle}
        >
          ▾
        </button>
        {badges}
        {resolvedChip}
      </div>
      {body}
    </div>
  );
};

/**
 * Commits `change` synchronously and keeps `element`'s top edge where it was
 * on screen, so a collapse or expand leaves the clicked card under the pointer.
 * One read before, one after, one write: an explicit intent of its own, not a
 * correction session (see the collapsible-threads spec's scroll section).
 */
const holdInView = (
  element: HTMLElement | null,
  scroller: HTMLElement | null,
  change: () => void,
): void => {
  if (!element || !scroller) {
    change();
    return;
  }
  const before = element.getBoundingClientRect().top;
  flushSync(change);
  const moved = element.getBoundingClientRect().top - before;
  if (moved !== 0) scroller.scrollTop += moved;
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

/**
 * Split view's comment row under one pair: each side's composer, note form and
 * threads (in that order, as unified view stacks its rows) in that side's half,
 * spanning the columns `splitColumnLayout` gives it. A thread's side is the one
 * it was PLACED on in this diff, which the caller's per-side lists already are;
 * GitHub's `thread.side` can differ (a RIGHT thread on a deleted row).
 *
 * Both sides share the one row. A half with nothing in it is left empty: plain
 * over a line, and with the placeholder cells' sunken fill over a side with no
 * line, as split move markers do. Every card is a direct child of its cell,
 * which the resize-handle elevation in diff.css depends on.
 */
const SplitCommentRow = ({
  left,
  right,
  composer,
  noteForm,
  leftThreads,
  rightThreads,
  leftColumns,
  rightColumns,
}: {
  left: DiffLine | null;
  right: DiffLine | null;
  composer: ComposerTarget | null;
  noteForm: NoteFormTarget | null;
  leftThreads: ReviewThreadPayload[];
  rightThreads: ReviewThreadPayload[];
  leftColumns: number;
  rightColumns: number;
}): ReactNode => {
  if (!composer && !noteForm && leftThreads.length === 0 && rightThreads.length === 0) return null;
  const half = (
    side: Side,
    line: DiffLine | null,
    threads: ReviewThreadPayload[],
    columns: number,
  ): ReactNode => {
    const composerHere = composer?.side === side ? composer : null;
    const noteFormHere = noteForm?.side === side ? noteForm : null;
    if (!composerHere && !noteFormHere && threads.length === 0) {
      return (
        <td
          colSpan={columns}
          data-comment-side={side}
          className={line ? "comment-half-empty" : "comment-half-empty comment-half-empty-bare"}
        />
      );
    }
    return (
      <td colSpan={columns} data-comment-side={side}>
        {composerHere && <Composer target={composerHere} />}
        {noteFormHere && <NoteForm target={noteFormHere} />}
        {threads.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} />
        ))}
      </td>
    );
  };
  return (
    <tr className={`comment-row comment-row-split${composer || noteForm ? " composer" : ""}`}>
      {half("LEFT", left, leftThreads, leftColumns)}
      {half("RIGHT", right, rightThreads, rightColumns)}
    </tr>
  );
};

const AnnotationRows = ({
  annotations,
  columns,
}: {
  annotations: readonly PlacedAnnotationItem[];
  columns: number;
}): ReactNode =>
  annotations.length === 0 ? null : (
    <tr className="comment-row annotation-row">
      <td colSpan={columns}>
        {annotations.map(({ annotation, provenance, sourceRev }) => (
          <AnnotationCard
            key={annotation.id}
            annotation={annotation}
            provenance={provenance}
            sourceRev={sourceRev}
          />
        ))}
      </td>
    </tr>
  );

/* -------------------------------------------------------------- composer */

/**
 * Keeps one composer's unsent text alive across the unmount of its textarea.
 *
 * The body is an uncontrolled textarea (that is what keeps typing cheap), so
 * anything that stops rendering the composer — a scope switch, a jump out of the
 * inbox, `j` to the next file, stashing the tab — silently discarded it. The text
 * is written to the store on BLUR (so an action that follows a click already has
 * it) and again on unmount, and handed back as `defaultValue`.
 *
 * The draft outlives a submit until GitHub CONFIRMS it: `submitting(body)`
 * saves the text being sent (so closing the composer, switching files or
 * even PRs mid-post loses nothing), and only `sent()` — the post went up —
 * drops it, so it does not reappear the next time that anchor is opened. A
 * refused or failed post needs no restoring; it simply never called `sent()`.
 * An explicit dismissal calls `discard()`. Every write goes to the composer's
 * OWN PR's tab (`saveDraftFor`), which may no longer be the active one.
 */
export const useComposerDraft = (
  key: string,
  textareaRef: { current: HTMLTextAreaElement | null },
): {
  initial: string;
  onBlur: () => void;
  submitting: (body: string) => void;
  sent: () => void;
  discard: () => void;
} => {
  // Read once: this is the textarea's `defaultValue`, and re-reading it while
  // the user types would fight the uncontrolled input.
  const initialRef = useRef(useUi.getState().drafts[key] ?? "");
  const prRef = useRef(useUi.getState().pr);
  const done = useRef(false);
  const saveText = (text: string): void => {
    if (prRef.current) saveDraftFor(prRef.current, key, text);
    else saveDraft(key, text);
  };
  const save = (): void => {
    // No textarea to read (already detached) says nothing about the text:
    // leave the saved draft as it is rather than overwrite it with "".
    const textarea = textareaRef.current;
    if (done.current || !textarea) return;
    saveText(textarea.value);
  };
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => () => saveRef.current(), []);
  const finish = (): void => {
    done.current = true;
    saveText("");
  };
  return {
    initial: initialRef.current,
    onBlur: save,
    submitting: saveText,
    sent: finish,
    discard: finish,
  };
};

/**
 * Where a composer target will be posted: synchronous in the head scope,
 * otherwise the shared `commentAnchorQuery` — resolved once, and read again
 * by the submit. Undefined while resolving (or after a failed line map).
 */
const useCommentAnchor = (
  pr: PrRefPayload | null,
  scope: string,
  file: Pick<DiffFile, "path" | "oldPath" | "displayPath">,
  target: ComposerTarget,
): CommentAnchor | null | undefined => {
  const isHead = scope === "head";
  const query = useQuery({
    ...commentAnchorQuery(pr ?? NO_PR, scope, file, target),
    enabled: pr !== null && !isHead,
  });
  if (!isHead) return query.data;
  return {
    path: file.displayPath ?? "",
    side: target.side,
    line: target.line,
    ...(target.startLine === undefined ? {} : { startLine: target.startLine }),
  };
};

/**
 * Whether a comment's editor is open, starting open when an edit draft exists:
 * an editor that unmounted mid-edit (its thread collapsed, its row scrolled out
 * of a virtualized diff) comes back as it was left. `CommentEditor` keeps the
 * draft itself.
 */
export const useEditing = (commentId: string): [boolean, (editing: boolean) => void] =>
  useState(() => Boolean(useUi.getState().drafts[editDraftKey(commentId)]));

/** `useCommentAnchor`'s stand-in ref while no PR is routed (its query is disabled then). */
const NO_PR: PrRefPayload = { owner: "", repo: "", number: 0 };

/** The line composer's full-width row (unified view; split view uses `SplitCommentRow`). */
const ComposerRow = ({
  target,
  columns,
}: {
  target: ComposerTarget;
  columns: number;
}): ReactNode => (
  <tr className="comment-row composer">
    <td colSpan={columns}>
      <Composer target={target} />
    </td>
  </tr>
);

/** The line composer's card, for a comment row's cell. */
const Composer = ({ target }: { target: ComposerTarget }): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  const hasPendingReview = useReview().data?.pending != null;
  // Single-flight through the shared registry instead of a per-composer
  // `submittingRef`: the key is the ACTIVE panel's file (what `addComment`
  // posts) plus this anchor, so the guard survives a re-mount of this row and
  // covers every path into the same anchor — the ⌘↵ handler below needs no
  // keyboard-specific code. The key spans BOTH modes on purpose (see
  // `addComment`): one draft, one comment, whichever button was clicked.
  const pr = useUi((state) => state.pr);
  const path = target.path;
  const anchorKey = pr ? commentKey(pr, path ?? "", target.side, target.line) : null;
  const posting = useInflight(anchorKey);
  /** WHICH button is posting — purely for the label, like the review bar's `submitting`. */
  const [mode, setMode] = useState<CommentMode | null>(null);
  // An in-flight image upload blocks submission too: the body still holds the
  // upload's `![Uploading …]()` placeholder until it settles.
  const busy = posting || attach.uploading;
  // The diff this composer sits in: its rows are numbered in the SCOPE's
  // blobs, and the comment posts at the PR head's line — or, for content head
  // no longer has, at an earlier PR commit that has it (`resolveCommentAnchor`).
  // Resolved once, up front, so the buttons show what will actually happen:
  // `commentRefusal` (the shared `commentModes` rules) withholds a button with
  // its reason instead of letting it fail on click.
  const diffFile = useContext(DiffFileContext);
  const scope = useUi((state) => state.scope);
  const commentAnchor = useCommentAnchor(
    pr,
    scope,
    diffFile ?? { path, oldPath: path, displayPath: path },
    target,
  );
  const reviewRefusal = commentRefusal(commentAnchor, "review", hasPendingReview);
  const singleRefusal = commentRefusal(commentAnchor, "single", hasPendingReview);
  /** Why the last submit didn't post — shown where the text is, until the next try. */
  const [failure, setFailure] = useState<string | null>(null);
  const draft = useComposerDraft(
    lineDraftKey(target.path, target.side, target.line, target.startLine),
    mention.textareaRef,
  );
  const save = async (chosen: CommentMode): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      closeComposer();
      return;
    }
    // A duplicate click landing before React has re-rendered the disabled
    // buttons is dropped by the registry — but it must not repaint the pending
    // label onto the OTHER mode's button on its way out.
    if (anchorKey !== null && isInflight(anchorKey)) return;
    setMode(chosen);
    setFailure(null);
    try {
      draft.submitting(body);
      const outcome = await addCommentAt(diffFile, target, body, chosen);
      if (outcome.posted) draft.sent();
      else setFailure(outcome.reason);
    } finally {
      setMode(null);
    }
  };
  const location = sideLineLabel(target.side, target.line, target.startLine ?? null);
  // The composer's own target range — for a multi-line selection that's every
  // line in it, which is exactly what a suggestion has to replace. A range the
  // loaded diff covers only PARTIALLY (a gutter selection may span two hunks;
  // see `RangeText`) offers no suggestion at all: prefilling the handful of
  // lines purr happens to hold would propose replacing the whole range with
  // them, i.e. deleting everything in the gap. Refused, and said so — an
  // absent button with no explanation is its own kind of bug.
  const file = useContext(DiffFileContext);
  const coverage = useMemo(
    () => rangeText(file, target.side, target.line, target.startLine ?? null),
    [file, target],
  );
  const anchor = coverage.complete
    ? { lines: coverage.lines, firstLine: Math.min(target.startLine ?? target.line, target.line) }
    : null;
  const rangeGap = !coverage.complete && target.startLine !== undefined;
  return (
    <div className="comment-card draft">
      <header>
        <span>New comment on {location}</span>
      </header>
      <MarkdownEditor
        placeholder="Leave a comment…"
        autoFocus
        defaultValue={draft.initial}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        attachFiles={attach.attachFiles}
        suggestion={anchor?.lines}
        onKeyDown={(event) => {
          // Both keys stop here (not just the one that does something):
          // left unstopped, ⌘↵ ALSO pops open the review drawer (its
          // global, unscoped meaning — see `App.tsx`'s `useKeyboard`)
          // over whatever just posted, and Escape ALSO resets unrelated
          // panels — see `CommentEditor`'s onKeyDown for the same note.
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            if (!busy && reviewRefusal === null) void save("review");
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) {
              draft.discard();
              closeComposer();
            }
          }
        }}
      />
      {rangeGap && (
        <div className="composer-note">
          This range isn't shown as one continuous block here, so purr can't offer a suggestion for
          it — a suggestion replaces every line of the range, including the ones off screen.
        </div>
      )}
      {reviewRefusal !== null && <div className="composer-note">{reviewRefusal}</div>}
      {failure !== null && (
        <div className="composer-error" role="alert">
          {failure} Your comment is still here as a draft.
        </div>
      )}
      <div className="row">
        <button className="btn" onClick={closeComposer} disabled={busy}>
          Cancel
        </button>
        <Tooltip content={singleRefusal} suppressed={singleRefusal === null}>
          <button
            className="btn"
            onClick={() => void save("single")}
            disabled={busy || singleRefusal !== null}
            aria-busy={busy || undefined}
          >
            <ButtonProgress
              busy={mode === "single"}
              idleLabel="Add single comment"
              busyLabel="Posting…"
            />
          </button>
        </Tooltip>
        <Tooltip content="⌘↵">
          <button
            className="btn btn-primary"
            onClick={() => void save("review")}
            disabled={busy || reviewRefusal !== null}
            aria-busy={busy || undefined}
          >
            <ButtonProgress
              busy={mode === "review"}
              idleLabel={hasPendingReview ? "Add review comment" : "Start a review"}
              busyLabel="Posting…"
            />
          </button>
        </Tooltip>
      </div>
    </div>
  );
};

/* ---------------------------------------------------------- file comments */

/**
 * The whole-file comment composer — no line, no range, just the file. Mirrors
 * `ComposerRow`'s single/review mode choice and markdown editing/attachments
 * exactly (`MarkdownEditor` + `useAttachmentPaste`, two submit buttons), so a
 * file-level comment is a first-class citizen of the same composer UX, not a
 * stripped-down cousin — including its single-flight treatment: the guard is
 * `fileCommentKey(pr, path)` in the shared registry (`lib/inflight.ts`), which
 * replaced both this composer's own `submittingRef` and `addFileComment`'s
 * private per-path set. One draft, one comment: the key spans both submit modes
 * (see `addComment`), and it carries the PR ref, since a path is only unique
 * within one PR — two tabs on different PRs can comment on the same file at once.
 */
const FileComposer = ({ path }: { path: string }): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  const hasPendingReview = useReview().data?.pending != null;
  const pr = useUi((state) => state.pr);
  const composerKey = pr ? fileCommentKey(pr, path) : null;
  const posting = useInflight(composerKey);
  /** WHICH button is posting — for the label only, exactly like `ComposerRow`. */
  const [mode, setMode] = useState<CommentMode | null>(null);
  // An in-flight upload blocks submission: the body still holds its placeholder.
  const busy = posting || attach.uploading;
  const draft = useComposerDraft(fileDraftKey(path), mention.textareaRef);
  // A whole-file comment is always at head, on no range: only the
  // pending-review rule can refuse it.
  const singleRefusal = commentModes({
    atCommit: false,
    range: false,
    pendingReview: hasPendingReview,
  }).single;
  /** Why the last submit didn't post — see `ComposerRow`. */
  const [failure, setFailure] = useState<string | null>(null);
  const save = async (chosen: CommentMode): Promise<void> => {
    const body = mention.textareaRef.current?.value.trim() ?? "";
    if (!body) {
      draft.discard();
      closeFileComposer();
      return;
    }
    // The registry drops a duplicate click that lands before React re-renders
    // the disabled buttons; it must not repaint the label onto the other mode.
    if (composerKey !== null && isInflight(composerKey)) return;
    setMode(chosen);
    setFailure(null);
    try {
      draft.submitting(body);
      const outcome = await addFileComment(path, body, chosen);
      if (outcome.posted) {
        draft.sent();
        closeFileComposer();
      } else {
        setFailure(outcome.reason);
      }
    } finally {
      setMode(null);
    }
  };
  return (
    <div className="comment-card draft file-comment-composer">
      <header>
        <span>New comment on this file</span>
      </header>
      <MarkdownEditor
        placeholder="Leave a comment on the whole file…"
        autoFocus
        defaultValue={draft.initial}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        after={mention.popup}
        {...attach.handlers}
        onKeyDown={(event) => {
          // See `ComposerRow`'s onKeyDown for why both keys stop here.
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) void save("review");
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) {
              draft.discard();
              closeFileComposer();
            }
          }
        }}
      />
      {failure !== null && (
        <div className="composer-error" role="alert">
          {failure} Your comment is still here as a draft.
        </div>
      )}
      <div className="row">
        <button
          className="btn"
          onClick={() => {
            draft.discard();
            closeFileComposer();
          }}
          disabled={busy}
        >
          Cancel
        </button>
        <Tooltip content={singleRefusal} suppressed={singleRefusal === null}>
          <button
            className="btn"
            onClick={() => void save("single")}
            disabled={busy || singleRefusal !== null}
            aria-busy={busy || undefined}
          >
            <ButtonProgress
              busy={mode === "single"}
              idleLabel="Add single comment"
              busyLabel="Posting…"
            />
          </button>
        </Tooltip>
        <Tooltip content="⌘↵">
          <button
            className="btn btn-primary"
            onClick={() => void save("review")}
            disabled={busy}
            aria-busy={busy || undefined}
          >
            <ButtonProgress
              busy={mode === "review"}
              idleLabel={hasPendingReview ? "Add review comment" : "Start a review"}
              busyLabel="Posting…"
            />
          </button>
        </Tooltip>
      </div>
    </div>
  );
};

/**
 * The whole-file threads block: every FILE-level thread on `path`, plus the
 * open composer, if any — rendered ABOVE the first hunk (GitHub anchors
 * file-level comments at the file header, not inline with any line). Shared
 * by the single-file pane and every folder-view section via `FileDiffBody`.
 * Renders nothing when there's neither a thread nor an open composer, so an
 * untouched file's diff looks exactly as it did before this feature.
 */
export const FileThreadsBlock = ({ path }: { path: string }): ReactNode => {
  const review = useReview().data;
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  // Same scope-aware path match as `useThreadPlacements`: a file-level thread
  // on a later-renamed file belongs to the old-named section of an earlier scope.
  const threads = useMemo(
    () =>
      (review?.threads ?? []).filter(
        (thread) =>
          thread.subjectType === "FILE" &&
          (session ? pathAtScope(session, scope, thread.path) : thread.path) === path,
      ),
    [review, path, session, scope],
  );
  const composerOpen = useUi((state) => state.fileComposerPath === path);
  if (threads.length === 0 && !composerOpen) return null;
  return (
    <div className="file-threads-block">
      {threads.map((thread) => (
        <ThreadCard key={thread.id} thread={thread} />
      ))}
      {composerOpen && <FileComposer path={path} />}
    </div>
  );
};

/**
 * Where each of `file`'s LINE threads sits in THIS diff — the rendered
 * `DiffFile` of `scope` — per lib/threadPlacement.ts: exact when the
 * scope's side is the thread's own blob, via the server's blob-to-blob line
 * map otherwise, and in `unplaced` when its line is simply not a row here.
 * Shared by the diff panes (every view, every scope) and the inbox's excerpt
 * (`scope: "head"`), so the two can never disagree about a thread's row.
 */
export type PlacementFile = Pick<DiffFile, "path" | "oldPath" | "displayPath"> &
  Partial<Pick<DiffFile, "hunks" | "binary">>;

const NO_REGIONS: BlobLinesRequest[] = [];

export const useThreadPlacements = <F extends PlacementFile>(
  file: F,
  scope: string,
  /**
   * Expand context around placed-but-hidden threads (GitHub's behaviour for
   * a comment on an unchanged line): fetch ±`CONTEXT_RADIUS` rows of the
   * scope's blob and splice them in as synthetic hunks, returning the
   * expanded file. Off for the inbox, whose excerpt is already full-context.
   */
  expand = true,
): { placements: ThreadPlacements; file: F } => {
  const review = useReview().data;
  const session = useSession().data;
  const path = file.displayPath ?? "";
  const hunks = file.hunks;
  const present = useMemo(() => presentRows(hunks ?? []), [hunks]);
  // Matched by the thread's path AS OF THIS SCOPE: GitHub names a thread by
  // its HEAD path, and a file renamed in a later commit is on screen under
  // its old name in an earlier scope (see `pathAtScope`) — matching the
  // display path alone made such threads vanish there.
  const threads = useMemo(
    () =>
      (review?.threads ?? []).filter(
        (thread) =>
          thread.subjectType === "LINE" &&
          (session ? pathAtScope(session, scope, thread.path) : thread.path) === path,
      ),
    [review, path, session, scope],
  );
  const sides = useMemo(
    () => (session ? diffSides(session, scope, file) : null),
    [session, scope, file],
  );
  const requests = useMemo(
    () => (session && sides ? lineMapRequests(threads, session, sides) : []),
    [threads, session, sides],
  );
  const lookup = useLineMaps(requests);
  // First pass against the rows the diff actually has: what is placed, what
  // is unplaceable (with its reason), and what is placed but HIDDEN by the
  // context setting — the rows to go and fetch.
  const first = useMemo(
    () =>
      session && sides ? placeThreads(threads, session, sides, lookup, present) : NO_PLACEMENTS,
    [threads, session, sides, lookup, present],
  );
  // The scope's RIGHT blob is where context rows come from (an unchanged line
  // reads the same on both sides). No right side (a deleted file) means
  // every row is already a deletion row — nothing to expand. A BINARY file
  // has no line rows at all and its blob is not text: fetching a slice of it
  // would splice bytes in as rows (and, since the binary branch renders
  // static children, place the thread on a row nothing draws) — its threads
  // belong in the unplaced block, said plainly.
  const rightBlob = sides?.right ?? null;
  const binary = file.binary ?? false;
  const expandable = expand && !binary && hunks !== undefined && rightBlob !== null;
  const lineRequests = useMemo((): BlobLinesRequest[] => {
    if (!expandable || !hunks || !rightBlob || first.hidden.length === 0) return NO_REGIONS;
    return contextRegions(hunks, first.hidden).map((region) => ({
      rev: rightBlob.rev,
      path: rightBlob.path,
      from: region.from,
      to: region.to,
    }));
  }, [expandable, hunks, rightBlob, first.hidden]);
  const linesFor = useBlobLines(lineRequests);
  const shown = useMemo((): F => {
    if (lineRequests.length === 0 || !hunks) return file;
    const filled = lineRequests.flatMap((request) => {
      const state = linesFor(request);
      return state.status === "loaded"
        ? [{ from: state.payload.from, lines: state.payload.lines }]
        : [];
    });
    return filled.length === 0 ? file : spliceContext({ ...file, hunks }, filled);
  }, [file, hunks, lineRequests, linesFor]);
  // `shown` is `file` itself unless context actually got spliced in (no hidden
  // threads to expand -> nothing to splice), and `presentRows` is a walk over
  // EVERY row of the file. Reusing `present` in that case drops a second
  // full-file walk per mounted section on every `file` identity change — which
  // is every context switch, times every section the folder view has mounted.
  const shownPresent = useMemo(
    () => (shown === file ? present : presentRows(shown.hunks ?? [])),
    [shown, file, present],
  );
  // Why a thread the rule DID place still has no row after expansion — the
  // fate of the region that would have shown it, so the unplaced block's
  // sentence claims only what is actually known. A region still in flight is
  // "pending" (the thread reads as still locating); one whose request FAILED
  // must not be, or the thread waits forever (`retry: false`,
  // `staleTime: Infinity` — nothing ever resolves it).
  const expansionFate = useCallback(
    (placement: Placement): UnplacedReason | "pending" => {
      if (binary) return "binary-file";
      if (!expand || !hunks) return "no-row";
      if (!rightBlob) return "deleted-file";
      // This thread's OWN region, to find which (merged) request covers it.
      const region = contextRegions(hunks, [placement])[0];
      const request = region
        ? lineRequests.find((entry) => entry.from <= region.from && region.to <= entry.to)
        : undefined;
      // No region, or none requested: wider than the route serves at once.
      if (!request) return "expand-too-far";
      const state = linesFor(request);
      if (state.status === "loading") return "pending";
      // Loaded, and the row still isn't there: the blob has no such line.
      return state.status === "failed" ? "lines-failed" : "no-blob";
    },
    [binary, expand, hunks, rightBlob, lineRequests, linesFor],
  );
  const placements = useMemo(() => {
    if (!session || !sides || first.hidden.length === 0) return first;
    // Second pass against the expanded rows, then each still-hidden thread's
    // verdict from `expansionFate`.
    const second = placeThreads(threads, session, sides, lookup, shownPresent);
    return settleHidden(second, expansionFate);
  }, [first, threads, session, sides, lookup, shownPresent, expansionFate]);
  return { placements, file: shown };
};

/** Stable while the payload loads, so the memos below don't recompute every render. */
const NO_EVIDENCE: readonly AnnotationEvidencePayload[] = [];

export const useAnnotationPlacements = (
  file: PlacementFile,
  scope: string,
): AnnotationPlacements => {
  const session = useSession().data;
  const payload = useCheckAnnotations(scope).data;
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const path = file.displayPath ?? "";
  const hunks = file.hunks;
  const present = useMemo(() => presentRows(hunks ?? []), [hunks]);

  const items = payload?.items ?? NO_EVIDENCE;

  const fileItems = useMemo(() => {
    if (!showCiAnnotations || items.length === 0 || !session) return [];
    return items.filter((item) => {
      const filePath =
        item.sourceRev === session.head
          ? pathAtScopeCached(session, scope, item.annotation.path)
          : item.annotation.path;
      return filePath === path;
    });
  }, [showCiAnnotations, items, session, scope, path]);

  const sides = useMemo(
    () => (session ? diffSides(session, scope, file) : null),
    [session, scope, file],
  );

  const requests = useMemo(
    () =>
      session && sides && fileItems.length > 0 && showCiAnnotations
        ? annotationLineMapRequests(fileItems, session, sides)
        : [],
    [fileItems, session, sides, showCiAnnotations],
  );

  const lookup = useLineMaps(requests);

  return useMemo(() => {
    if (!showCiAnnotations || !session || !sides || fileItems.length === 0) {
      return NO_ANNOTATION_PLACEMENTS;
    }
    return placeAnnotations(fileItems, session, sides, lookup, present);
  }, [showCiAnnotations, session, sides, fileItems, lookup, present]);
};

/** Placements for CI check annotations on the active file. */
const AnnotationsContext = createContext<AnnotationPlacements>(NO_ANNOTATION_PLACEMENTS);

/** The active file's placements, for the thread cards' suggestion anchors (see `useThreadAnchor`). */
const PlacementsContext = createContext<ThreadPlacements>(NO_PLACEMENTS);

/** The pane's scroll container, for the few writes a thread card makes to keep its place. */
const DiffScrollerContext = createContext<RefObject<HTMLDivElement | null> | null>(null);

/**
 * Computes `file`'s thread placements for the tab's scope, provides them to
 * the rows (and thread cards) below, and renders the unplaced block above
 * them. One provider per `FileDiffBody`, so the folder view's many sections
 * each place their own file's threads.
 */
const PlacementsProvider = <F extends PlacementFile>({
  file,
  children,
}: {
  file: F;
  /** Static children, or a render prop receiving the file WITH its expanded context rows. */
  children: ReactNode | ((shown: F) => ReactNode);
}): ReactNode => {
  const scope = useUi((state) => state.scope);
  const { placements, file: shown } = useThreadPlacements(file, scope);
  const annotationPlacements = useAnnotationPlacements(shown, scope);
  return (
    <PlacementsContext.Provider value={placements}>
      <AnnotationsContext.Provider value={annotationPlacements}>
        <UnplacedThreadsBlock placements={placements} scope={scope} />
        <UnplacedAnnotationsBlock placements={annotationPlacements} scope={scope} />
        {typeof children === "function" ? children(shown) : children}
      </AnnotationsContext.Provider>
    </PlacementsContext.Provider>
  );
};

/** Where a scope's diff comes from, for the unplaced block's wording. */
const scopeNoun = (scope: string, session: SessionPayload | undefined): string => {
  if (scope === "head") return "the PR's current diff";
  const commit = session?.commits.find((entry) => entry.oid === scope);
  if (commit) return `commit ${commit.short}`;
  const chip = session ? scopeChipLabel(session.commits, scope) : null;
  return chip ? `this range (${chip})` : "this scope";
};

/**
 * Exactly why a thread has no row here — one sentence per `UnplacedReason`,
 * naming the commit or scope involved so the reader can tell "this code isn't
 * in commit X" from "the commit this was written against is gone". Each
 * sentence states only what that reason actually establishes: a failed fetch
 * is not "past the end of the file", a current comment is not "outdated",
 * and a binary or deleted file is neither.
 */
export const unplacedReasonText = (
  reason: UnplacedReason,
  thread: ReviewThreadPayload,
  scope: string,
  session: SessionPayload | undefined,
): string => {
  const where = scopeNoun(scope, session);
  const original = thread.originalCommit?.slice(0, 7) ?? "an earlier head";
  const texts: Record<UnplacedReason, string> = {
    "not-in-blob": `This line isn't in ${where} — the commented code was added or changed by a later commit.`,
    "outdated-elsewhere": (() => {
      const touching = lastTouchingCommit(session, thread.originalCommit, thread.path);
      const commitNote =
        touching && touching.oid !== thread.originalCommit
          ? `it renders in commit ${touching.short}.`
          : "it renders in that commit's own scope.";
      return `Outdated — written against ${original}, whose version of this file isn't the one shown here; ${commitNote}`;
    })(),
    "original-gone": `Outdated — the commit this was written against (${original}) was force-pushed away; only GitHub's snippet remains (see the inbox).`,
    "left-outdated":
      "Outdated — a comment on the old side of a diff whose base has since changed; its pre-image isn't part of this PR.",
    "left-no-line":
      "No line to place it on — GitHub reports this old-side (LEFT) comment without a line number, so there is no row it belongs to; the inbox shows its snippet.",
    "map-failed":
      "Couldn't be located — the line-map request failed; use Retry above, or refresh the PR.",
    "lines-failed": `Couldn't be shown — the request for the context rows around it failed, so ${where} has no row to hang it under yet; use Retry above, or refresh the PR.`,
    "expand-too-far": `Its line is in ${where}, but showing it would mean expanding more than ${MAX_CONTEXT_LINES} lines of context at once — set Context to "full file" to render every line instead.`,
    "no-blob": `Couldn't be shown — the context rows around it came back empty: ${where}'s version of this file ends before that line, or that version couldn't be read.`,
    "binary-file": `This file is binary in ${where}, so its diff has no lines to hang a comment on.`,
    "deleted-file": `${where[0]!.toUpperCase()}${where.slice(1)} deletes this file, so the rendered diff has no row for its line and there is no later version to expand context from.`,
    "no-row": `Its line is in ${where}, but this file's diff shows no rows here at all (no textual change, or the whitespace setting hid them), so there is nothing to expand around it.`,
  };
  return texts[reason];
};

/** The reasons a fetch could fix — the block offers a Retry for these. */
const RETRYABLE: ReadonlySet<UnplacedReason> = new Set<UnplacedReason>([
  "map-failed",
  "lines-failed",
]);

/**
 * The file's LINE threads that have no row in this diff: outdated, moved by
 * a later commit, on a line the context or whitespace setting hides, or
 * written against a commit a force-push removed. Rendered as a collapsed
 * block above the hunks, each card labelled with its head/original line —
 * never drawn on a same-numbered row whose content isn't the commented one.
 */
const plural = (n: number): string => (n === 1 ? "" : "s");

/**
 * The "a lookup failed" line, OUTSIDE the collapsed `<details>` and in a live
 * region: a failed line map or context-row fetch never retries on its own
 * (both are `staleTime: Infinity`, `retry: false`), so the way out must be
 * reachable — and announced — without first expanding a block whose summary
 * doesn't mention it. `useInflight` shares one truth with the action's own
 * single-flight key, so the button can't be double-fired.
 */
const UnplacedRetryLine = ({ failed }: { failed: number }): ReactNode => {
  const pr = useUi((state) => state.pr);
  const busy = useInflight(pr ? placementRetryKey(pr) : null);
  return (
    <div className="unplaced-failed" role="status" aria-live="polite">
      <span>
        {failed} comment thread{plural(failed)} couldn't be located — a lookup request failed.
      </span>
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() => void retryThreadPlacement()}
      >
        <ButtonProgress busy={busy} idleLabel="Retry" busyLabel="Retrying…" />
      </button>
    </div>
  );
};

const UnplacedThreadsBlock = ({
  placements,
  scope,
}: {
  placements: ThreadPlacements;
  scope: string;
}): ReactNode => {
  const session = useSession().data;
  const count = placements.unplaced.length;
  const pending = placements.pending.length;
  const failed = placements.unplaced.filter((thread) => {
    const reason = placements.reasons.get(thread.id);
    return reason !== undefined && RETRYABLE.has(reason);
  }).length;
  if (count === 0 && pending === 0) return null;

  return (
    <>
      {failed > 0 && <UnplacedRetryLine failed={failed} />}
      <details className="unplaced-threads">
        <summary>
          {count > 0 && `${count} comment thread${plural(count)} on lines not in this view`}
          {count > 0 && pending > 0 && " · "}
          {pending > 0 && (
            // A thread whose line map (or context rows) are still loading is in
            // neither the rows nor this list yet — say so rather than let it
            // look absent.
            <span className="unplaced-threads-pending" role="status" aria-live="polite">
              <Spinner size="sm" />
              {pending} thread{plural(pending)} still locating…
            </span>
          )}
        </summary>
        <p className="unplaced-threads-note">
          These threads' commented code is not part of {scopeNoun(scope, session)}, so there is no
          row to show them under — each says why. Line numbers are GitHub's (head, or the original
          commit for outdated threads); nothing is placed on a guessed row.
        </p>
        {placements.unplaced.map((thread) => {
          const original = originalExcerpt(thread);
          const commit = thread.originalCommit
            ? session?.commits.find((c) => c.oid === thread.originalCommit)
            : undefined;
          const short = commit?.short ?? thread.originalCommit?.slice(0, 7);
          const touchingCommit = lastTouchingCommit(session, thread.originalCommit, thread.path);
          const viewCommitShort = touchingCommit?.short ?? short;
          return (
            <div key={thread.id} className="unplaced-thread">
              <div className="unplaced-reason">
                {unplacedReasonText(
                  placements.reasons.get(thread.id) ?? "not-in-blob",
                  thread,
                  scope,
                  session,
                )}
              </div>
              {original && (
                <div className="unplaced-excerpt">
                  <ExcerptTable excerpt={original} />
                </div>
              )}
              {thread.originalCommit && commit && (
                <div className="unplaced-actions row">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => jumpToChangesSince(thread)}
                  >
                    Changes since {short}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => jumpToOriginalCommit(thread)}
                  >
                    View commit {viewCommitShort}
                  </button>
                </div>
              )}
              <ThreadCard thread={thread} />
            </div>
          );
        })}
      </details>
    </>
  );
};

const unplacedAnnotationReasonText = (
  reason: UnplacedReason,
  scope: string,
  session: SessionPayload | undefined,
): string => {
  const where = scopeNoun(scope, session);
  switch (reason) {
    case "not-in-blob":
      return `This line isn't in ${where} — the annotated code was added or changed by a later commit.`;
    case "no-row":
      return `Its line is in ${where}, but outside the rendered hunks in this view.`;
    case "map-failed":
      return "Couldn't be located — the line-map request failed.";
    case "binary-file":
      return `This file is binary in ${where}, so its diff has no lines to hang an annotation on.`;
    case "deleted-file":
      return `${where[0]!.toUpperCase()}${where.slice(1)} deletes this file, so the rendered diff has no row for its line.`;
    default:
      return `This line is not shown in ${where}.`;
  }
};

/**
 * Where an unplaced annotation sits, in words that name the coordinate space:
 * this view's line when the rule placed it here (the diff just has no row), or
 * the PR head's lines when it has no line in this view at all.
 */
const annotationLineLabel = ({ annotation, line, startLine }: UnplacedAnnotation): string => {
  if (line !== null) return startLine === null ? `Line ${line}` : `Lines ${startLine}–${line}`;
  return annotation.startLine === annotation.endLine
    ? `Line ${annotation.endLine} at the PR head`
    : `Lines ${annotation.startLine}–${annotation.endLine} at the PR head`;
};

/** Where an unplaced entry's range starts: this view's line, else the head's. */
const firstLine = (entry: UnplacedAnnotation): number =>
  entry.line === null ? entry.annotation.startLine : (entry.startLine ?? entry.line);

const UnplacedAnnotationsBlock = ({
  placements,
  scope,
}: {
  placements: AnnotationPlacements;
  scope: string;
}): ReactNode => {
  const session = useSession().data;
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  if (!showCiAnnotations) return null;
  const count = placements.unplaced.length;
  const pending = placements.pending.length;
  if (count === 0 && pending === 0) return null;
  // Lines in this view first, in file order (by where each range starts); then
  // the ones with no line here, numbered at the head, in head order.
  const sortedUnplaced = placements.unplaced.toSorted(
    (a, b) => Number(a.line === null) - Number(b.line === null) || firstLine(a) - firstLine(b),
  );

  return (
    <details className="unplaced-threads unplaced-annotations">
      <summary>
        {count > 0 && `${count} CI check annotation${plural(count)} on lines not in this view`}
        {count > 0 && pending > 0 && " · "}
        {pending > 0 && (
          <span className="unplaced-threads-pending" role="status" aria-live="polite">
            <Spinner size="sm" />
            {pending} annotation{plural(pending)} still locating…
          </span>
        )}
      </summary>
      <p className="unplaced-threads-note">
        These annotations are on lines not shown in {scopeNoun(scope, session)} (outside rendered
        hunks or added in other commits).
      </p>
      {sortedUnplaced.map((entry) => (
        <div key={entry.annotation.id} className="unplaced-thread unplaced-annotation">
          <div className="unplaced-reason">
            {annotationLineLabel(entry)}:{" "}
            {unplacedAnnotationReasonText(entry.reason, scope, session)}
          </div>
          <AnnotationCard
            annotation={entry.annotation}
            provenance={entry.provenance}
            sourceRev={entry.sourceRev}
          />
        </div>
      ))}
    </details>
  );
};

/**
 * Opens the composer at a line of the file. A gutter range selection
 * covering that side+line — in the SAME file — turns it into a multi-line
 * comment for the selected range; a leftover selection from another file is
 * ignored (comments post to the active file's path).
 *
 * If targetPath or panelId are provided, the panel is activated so split
 * panels (including inactive / left panes) can open composers directly.
 */
export const openComposer = (
  side: Side,
  line: number,
  targetPath?: string,
  panelId?: string,
): void => {
  useUi.setState((state) => {
    let panels = state.panels;
    let path = targetPath ?? state.path;
    let dir = state.dir;

    let lineSelection = state.lineSelection;

    if (panelId && state.panels.active !== panelId) {
      panels = activatePanel(panels, panelId);
      const panel = panels.panels.find((p) => p.id === panelId);
      if (panel) {
        if (targetPath && panel.dir !== null && panel.path !== targetPath) {
          panels = setLocation(panels, panelId, targetPath, panel.dir);
        }
        path = targetPath ?? panel.path;
        dir = panel.dir;
      }
      lineSelection = null;
    } else if (targetPath && state.path !== targetPath) {
      if (state.dir !== null) {
        panels = setActiveLocation(panels, targetPath, state.dir);
        path = targetPath;
      }
    }

    const target: ComposerTarget =
      lineSelection && path !== null && inSelection(lineSelection, path, side, line)
        ? { path, ...selectionAnchor(lineSelection) }
        : { path: path ?? "", side, line };

    return {
      panels,
      path,
      dir,
      focusLine: `${side}:${line}`,
      composer: target,
      lineSelection:
        lineSelection && path !== null && inSelection(lineSelection, path, side, line)
          ? lineSelection
          : null,
      noteForm: null,
    };
  });
};
setGutterDragComposerOpener(openComposer);

const MarkButton = ({
  path,
  side,
  line,
}: {
  path: string;
  side: Side;
  line: number;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const { coveredNew, coveredOld } = useContext(MarksCoverageContext);
  const isCovered = side === "RIGHT" ? coveredNew.has(line) : coveredOld.has(line);
  const lineSelection = useUi((state) => state.lineSelection);
  const isSelected = Boolean(lineSelection && inSelection(lineSelection, path, side, line));

  return (
    <Tooltip
      content={
        isSelected
          ? "Toggle selected lines reviewed"
          : isCovered
            ? "Unmark line reviewed"
            : "Mark line reviewed"
      }
    >
      <button
        type="button"
        className={`comment-button mark-button${isCovered ? " covered reviewed" : ""}${isSelected ? " selected" : ""}`}
        aria-label={
          isSelected
            ? "Toggle selected lines reviewed"
            : isCovered
              ? "Unmark line reviewed"
              : "Mark line reviewed"
        }
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          const isPanelSwitch = Boolean(panelId && useUi.getState().panels.active !== panelId);
          const activeSel = isPanelSwitch ? null : useUi.getState().lineSelection;
          const isCoveredBySelection = Boolean(
            activeSel &&
            !event.shiftKey &&
            activeSel.path === path &&
            activeSel.side === side &&
            inSelection(activeSel, path, side, line),
          );
          startGutterDrag("mark", !isCovered, event.pointerId, asHtmlElement(event.currentTarget));
          if (!isCoveredBySelection) {
            beginLineSelection(path, side, line, event.shiftKey, panelId);
          }
        }}
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          const isPanelSwitch = Boolean(panelId && useUi.getState().panels.active !== panelId);
          const activeSel = isPanelSwitch ? null : useUi.getState().lineSelection;
          const isCoveredBySelection = Boolean(
            activeSel &&
            !event.shiftKey &&
            activeSel.path === path &&
            activeSel.side === side &&
            inSelection(activeSel, path, side, line),
          );
          startGutterDrag("mark", !isCovered, null, asHtmlElement(event.currentTarget));
          if (!isCoveredBySelection) {
            beginLineSelection(path, side, line, event.shiftKey, panelId);
          }
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (panelId && useUi.getState().panels.active !== panelId) {
            setActivePanel(panelId);
          }
          void toggleLineMark(path, side, line, event.shiftKey, panelId);
        }}
      >
        <Check size={11} strokeWidth={2.6} aria-hidden="true" />
      </button>
    </Tooltip>
  );
};

const CommentButton = ({
  path,
  side,
  line,
}: {
  path: string;
  side: Side;
  line: number;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  return (
    <Tooltip content="Comment on this line (c)">
      <button
        className="comment-button"
        aria-label="Comment on this line"
        onClick={(event) => {
          event.stopPropagation();
          openComposer(side, line, path, panelId);
        }}
      >
        +
      </button>
    </Tooltip>
  );
};

const NoteAddButton = ({
  path,
  side,
  line,
}: {
  path: string;
  side: Side;
  line: number;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  return (
    <Tooltip content="Note this line (l)">
      <button
        className="comment-button note-add-button"
        aria-label="Note this line"
        onClick={(event) => {
          event.stopPropagation();
          openNoteForm(side, line, path, panelId);
        }}
      >
        N
      </button>
    </Tooltip>
  );
};

/**
 * The third gutter affordance beside Comment (+) and Note (N): opens the
 * Blame panel on this line — who wrote it, and the file's history. No
 * keyboard binding claimed (every free single key is already spoken for —
 * see the design doc); this is gutter/header-only, like the Note button
 * for a while before `l` was free.
 *
 * `path` is the file's CURRENT (post-image) path; `oldPath` is its
 * pre-image path (same as `path` for anything that isn't a rename). A LEFT
 * line's content only exists at the scope's BASE rev — for a renamed file
 * that's under `oldPath`, not `path` — so blaming a LEFT line under `path`
 * would 400 (that path doesn't exist yet at the base rev). RIGHT/context
 * lines always blame under the current `path`.
 */
const BlameButton = ({
  path,
  oldPath,
  side,
  line,
}: {
  path: string;
  oldPath: string;
  side: Side;
  line: number;
}): ReactNode => {
  const targetPath = side === "LEFT" ? oldPath : path;
  const blamePanelOpen = useUi((state) => state.blamePanelOpen);
  const blameTarget = useUi((state) => state.blameTarget);
  const isOpen =
    blamePanelOpen &&
    blameTarget?.path === targetPath &&
    blameTarget?.side === side &&
    blameTarget?.line === line;

  return (
    <Popover.Root
      open={isOpen}
      onOpenChange={(next) => {
        if (next) openBlame(targetPath, side, line);
        else closeBlame();
      }}
    >
      <Tooltip content="Who wrote this line, and its history">
        <Popover.Trigger
          className="comment-button blame-button"
          aria-label="Blame this line"
          data-blame-open={isOpen || undefined}
          onClick={(event) => {
            event.stopPropagation();
            openBlame(targetPath, side, line);
          }}
        >
          B
        </Popover.Trigger>
      </Tooltip>
      {isOpen && (
        <Popover.Portal>
          <Popover.Positioner side="right" align="start" sideOffset={8}>
            <Popover.Popup className="blame-popover" role="dialog" aria-label="Blame">
              <BlamePanelContent path={targetPath} side={side} line={line} onClose={closeBlame} />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
};

/* ----------------------------------------------------------------- notes */

/**
 * The PR's notes that apply to `path` as CURRENTLY rendered, grouped by
 * `side:line`. Matched by blob, not by `resolved.scope`: a note's identity
 * is its blob, and the same blob can legitimately be on screen under more
 * than one scope (e.g. a file untouched between the commit it was noted at
 * and head) — `resolved` only picks ONE canonical scope (preferring head),
 * so keying chip visibility off it would make the note vanish from every
 * other scope showing that same blob.
 */
const useNoteGroups = (path: string): Map<string, NotePayload[]> => {
  const notes = useNotes().data?.notes;
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const blob = useMemo(() => {
    if (!session) return null;
    return fileInScope(session, scope, path)?.blob ?? null;
  }, [session, scope, path]);
  return useMemo(() => {
    const groups = new Map<string, NotePayload[]>();
    if (!blob) return groups;
    for (const note of notes ?? []) {
      if (note.blobSha !== blob) continue;
      const key = `${note.side}:${note.line}`;
      const group = groups.get(key) ?? [];
      group.push(note);
      groups.set(key, group);
    }
    return groups;
  }, [notes, blob]);
};

const notesAt = (groups: Map<string, NotePayload[]>, side: Side, line: number): NotePayload[] =>
  groups.get(`${side}:${line}`) ?? [];

/** One note chip: click opens a small popover to rename, add/edit a note, or delete it. */
const NoteChip = ({ note }: { note: NotePayload }): ReactNode => {
  const [open, setOpen] = useState(false);
  // Rename and delete of one note share a key, and the popover closes on
  // either — so "Working…" covers whichever of the two is running.
  const busy = useInflight(noteKey(note.id));
  const wrap = useRef<HTMLSpanElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const noteInput = useRef<HTMLInputElement>(null);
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
  const save = async (): Promise<void> => {
    const nextName = name.current?.value.trim() ?? "";
    const nextNote = noteInput.current?.value.trim() ?? "";
    // No valid name to save at all — same as clicking Cancel, not a mutation
    // failure, so this closes unconditionally (nothing was submitted).
    if (!nextName) {
      setOpen(false);
      return;
    }
    const patch: { name?: string; note?: string } = {};
    if (nextName !== note.name) patch.name = nextName;
    if (nextNote !== (note.note ?? "")) patch.note = nextNote;
    if (Object.keys(patch).length === 0) {
      setOpen(false);
      return;
    }
    // Only success closes the popover — a failed rename keeps the typed
    // name/note in the (still-mounted) inputs: `renameNote` used to be void
    // and this closed unconditionally, discarding the edit on failure.
    if (await renameNote(note.id, patch)) setOpen(false);
  };
  return (
    <span className="note-chip-wrap" ref={wrap}>
      <Tooltip content={note.note ? `${note.name} — ${note.note}` : note.name}>
        <button
          className="chip note-chip"
          onClick={(event) => {
            event.stopPropagation();
            setOpen((value) => !value);
          }}
        >
          📝 {note.name}
        </button>
      </Tooltip>
      {open && (
        <span className="note-popover" onClick={(event) => event.stopPropagation()}>
          <input ref={name} defaultValue={note.name} maxLength={50} placeholder="Name" />
          <input ref={noteInput} defaultValue={note.note ?? ""} placeholder="Note (optional)" />
          <span className="row">
            <button className="btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-ghost"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => {
                setOpen(false);
                void deleteNote(note.id);
              }}
            >
              <ButtonProgress busy={busy} idleLabel="Delete" busyLabel="Working…" />
            </button>
            <button
              className="btn btn-primary"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={save}
            >
              <ButtonProgress busy={busy} idleLabel="Save" busyLabel="Saving…" />
            </button>
          </span>
        </span>
      )}
    </span>
  );
};

const NoteChips = ({ notes }: { notes: NotePayload[] }): ReactNode =>
  notes.length === 0 ? null : (
    <span className="chip-cluster">
      {notes.map((note) => (
        <NoteChip key={note.id} note={note} />
      ))}
    </span>
  );

/** The "new note" form's full-width row (unified view; split view uses `SplitCommentRow`). */
const NoteFormRow = ({
  target,
  columns,
}: {
  target: NoteFormTarget;
  columns: number;
}): ReactNode => (
  <tr className="comment-row composer">
    <td colSpan={columns}>
      <NoteForm target={target} />
    </td>
  </tr>
);

/** The inline "new note" form, opened from the gutter's note button or the `l` shortcut. */
const NoteForm = ({ target }: { target: NoteFormTarget }): ReactNode => {
  const name = useRef<HTMLInputElement>(null);
  const note = useRef<HTMLInputElement>(null);
  // The form stays open until the note is created (`createNote` closes it on
  // success), so the Add button is the pending surface — and Enter in either
  // input rides the same key, no keyboard-specific guard needed.
  const pr = useUi((state) => state.pr);
  const busy = useInflight(pr ? createNoteKey(pr, target.side, target.line) : null);
  const save = (): void => {
    const text = name.current?.value.trim() ?? "";
    if (!text) {
      closeNoteForm();
      return;
    }
    void createNote(target.side, target.line, text, note.current?.value.trim() || undefined);
  };
  return (
    <div className="comment-card draft note-form">
      <header>
        <span>New note on line {target.line}</span>
      </header>
      <input
        placeholder="Name (required)"
        autoFocus
        ref={name}
        maxLength={50}
        onKeyDown={(event) => {
          if (event.key === "Enter") save();
          if (event.key === "Escape") closeNoteForm();
        }}
      />
      <input
        placeholder="Note (optional)"
        ref={note}
        onKeyDown={(event) => {
          if (event.key === "Enter") save();
          if (event.key === "Escape") closeNoteForm();
        }}
      />
      <div className="row">
        <button className="btn" onClick={closeNoteForm}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={save}
        >
          <ButtonProgress busy={busy} idleLabel="Add note" busyLabel="Adding…" />
        </button>
      </div>
    </div>
  );
};

/**
 * The gutter range gesture: mousedown starts a selection (shift extends it),
 * and entering another line with the button still held drags the range over
 * it.
 *
 * This lives in a helper rather than inline on the line-number cell because
 * the cell is NOT the only thing a real pointer can land on over the gutter:
 * `.line-actions` (the hover-revealed "+"/"N" strip) is absolutely positioned
 * out of the code cell and translated back over the line numbers, so a press
 * aimed at the digits hit-tests to those buttons — which live in a DIFFERENT
 * `<td>`, so the press never reached the gutter cell at all and no selection
 * ever started (drag AND shift-click both silently did nothing; live-verified
 * with real mouse input, where mousedown's target was `button.comment-button`
 * rather than `td.num`). The strip cannot simply be moved: two 18px buttons
 * plus their gap do not fit beside a line number in the gutter's width, and
 * `pointer-events: none` would break the buttons themselves. So the strip
 * carries the SAME gesture as the cell underneath it: pressing it begins the
 * selection, dragging off it extends, and a release without movement still
 * fires the button's own click (mousedown `preventDefault` blocks focus and
 * text selection, not the click) — so a plain "+" click opens the same
 * single-line composer as before, while shift-clicking it now extends the
 * range the way pressing the bare number is supposed to.
 *
 * `keepCoveringSelection` is what makes that safe on the strip: pressing "+"
 * to turn a range you just dragged INTO a comment must not first collapse
 * that range onto the line you pressed (which would silently post a
 * single-line comment instead — caught in live verification). So on the strip,
 * an unshifted press on a line the current selection already covers leaves the
 * selection alone; a drag started there still extends it via `onMouseEnter`,
 * and a press anywhere outside the range starts a fresh one as usual. The bare
 * line-number cell keeps the plain "press restarts" behavior.
 */
export { cleanupGutterDrag };

/**
 * A gutter line-number cell. Mousedown starts a range selection (shift
 * extends), dragging across cells with the button held grows it, and the
 * highlight class shows the in-progress range.
 */
/**
 * The hover action strip (comment / note / blame) hosted by a gutter number
 * cell. The strip keeps its own target props and its own
 * `keepCoveringSelection` gesture handling; its mousedown never reaches the
 * host cell's bare-number handler (which would collapse a covering selection
 * or double-handle the press), while mouse-enter still extends a drag exactly
 * as if it had started on the numbers.
 */
const LineActionsStrip = ({
  path,
  oldPath,
  side,
  line,
  isChanged = true,
  onMouseEnter: customOnMouseEnter,
}: {
  path: string;
  oldPath: string;
  side: Side;
  line: number;
  isChanged?: boolean;
  onMouseEnter?: MouseEventHandler;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const { onPointerDown, onMouseDown, onMouseEnter } = gutterGestureProps(path, side, line, {
    keepCoveringSelection: true,
    panelId,
  });
  return (
    <span
      className="line-actions"
      onPointerDown={(event) => {
        event.stopPropagation();
        onPointerDown(event);
      }}
      onMouseDown={(event) => {
        event.stopPropagation();
        onMouseDown(event);
      }}
      onMouseEnter={customOnMouseEnter ?? onMouseEnter}
    >
      <CommentButton path={path} side={side} line={line} />
      {isChanged && <MarkButton path={path} side={side} line={line} />}
      <NoteAddButton path={path} side={side} line={line} />
      <BlameButton path={path} oldPath={oldPath} side={side} line={line} />
    </span>
  );
};

export const blameAgeBucket = (authorTime: string): 0 | 1 | 2 | 3 | 4 => {
  const ageMs = Math.max(0, Date.now() - new Date(authorTime).getTime());
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  if (ageDays < 1) return 0;
  if (ageDays < 7) return 1;
  if (ageDays < 30) return 2;
  if (ageDays < 180) return 3;
  return 4;
};

export interface BlameGutterState {
  blameMap: Map<number, BlameLine> | null;
  active: boolean;
}

export const BlameGutterContext = createContext<BlameGutterState>({
  blameMap: null,
  active: false,
});

export const BlameGutterCell = ({
  path,
  side,
  line,
  prevLine,
}: {
  path: string;
  side: Side;
  line: number | null;
  prevLine?: number | null;
}): ReactNode => {
  const { blameMap, active: blameGutterOpen } = useContext(BlameGutterContext);
  const hoveredBlameOid = useUi((state) => state.hoveredBlameOid);
  if (!blameGutterOpen) return null;
  if (line === null) {
    return <td className="blame-col empty" data-side={side} />;
  }
  const blameLine = blameMap?.get(line);
  if (!blameLine) {
    return <td className="blame-col empty" data-side={side} />;
  }
  const prevBlame = prevLine ? blameMap?.get(prevLine) : undefined;
  const isFirstInRun = !prevBlame || prevBlame.oid !== blameLine.oid;
  const isHovered = Boolean(hoveredBlameOid && blameLine.oid === hoveredBlameOid);
  const bucket = blameAgeBucket(blameLine.authorTime);

  return (
    <td
      className={`blame-col${isHovered ? " blame-commit-match" : ""}`}
      data-side={side}
      title={`${blameLine.short} · ${blameLine.author} · ${relativeTimeLong(blameLine.authorTime)}: ${blameLine.summary}`}
      onMouseEnter={() => setHoveredBlameOid(blameLine.oid)}
      onMouseLeave={() => setHoveredBlameOid(null)}
      onClick={() => openBlame(path, side, line)}
    >
      <span
        className={`blame-gutter-stripe blame-age-${bucket}${isHovered ? " blame-highlight" : ""}`}
      />
      {isFirstInRun && (
        <div className="blame-col-content">
          <span className="blame-col-author" title={blameLine.author}>
            {blameLine.author}
          </span>
          <span className="blame-col-date">{relativeTime(blameLine.authorTime)}</span>
          <span className="blame-col-sha">{blameLine.short}</span>
        </div>
      )}
    </td>
  );
};

const GutterCell = ({
  path,
  side,
  line,
  display = line,
  tone = "",
  className = "",
  actions,
}: {
  path: string;
  side: Side;
  /** The comment anchor this cell stands for. */
  line: number | null;
  /** What the cell shows; defaults to the anchor line. */
  display?: number | null;
  /** Diff coloring for this cell: "add", "del", or "" (split view colors per cell). */
  tone?: string;
  /** Optional extra class names. */
  className?: string;
  /** Optional action strip hosted by this cell (see LineActionsStrip). The
      actions keep their own target props — physical placement never redefines
      the target — and a blank-number host carries actions without gaining a
      bogus selection target. */
  actions?: ReactNode;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const selected = useUi(
    (state) => line !== null && inSelection(state.lineSelection, path, side, line),
  );
  const { blameMap, active: blameGutterOpen } = useContext(BlameGutterContext);
  const hoveredBlameOid = useUi((state) => state.hoveredBlameOid);
  const blameLine = blameGutterOpen && line !== null ? blameMap?.get(line) : undefined;
  const isHoveredCommit = Boolean(
    blameLine && hoveredBlameOid && blameLine.oid === hoveredBlameOid,
  );

  const stripe = blameLine ? (
    <span
      className={`blame-gutter-stripe blame-age-${blameAgeBucket(blameLine.authorTime)}${isHoveredCommit ? " blame-highlight" : ""}`}
      title={`${blameLine.short} · ${blameLine.author} · ${relativeTimeLong(blameLine.authorTime)}: ${blameLine.summary}`}
      onMouseEnter={() => setHoveredBlameOid(blameLine.oid)}
      onMouseLeave={() => setHoveredBlameOid(null)}
      onClick={(e) => {
        e.stopPropagation();
        if (line !== null) openBlame(path, side, line);
      }}
    />
  ) : null;

  if (line === null || display === null) {
    return (
      <td className={`num ${tone}${className}`} data-side={side}>
        {actions}
      </td>
    );
  }
  return (
    <td
      className={`num ${tone} ${selected ? "range-selected" : ""} ${isHoveredCommit ? "blame-commit-match" : ""}${className}`}
      data-side={side}
      // A Notes-panel jump scrolls to whichever gutter cell carries the
      // target's side+line — both unified's two per-row cells and split's
      // one-per-side cell expose the same key, so one selector covers both.
      data-line-key={`${side}:${line}`}
      {...gutterGestureProps(path, side, line, { panelId })}
    >
      {stripe}
      {actions}
      {display}
    </td>
  );
};

const HunkHead = ({
  hunk,
  columns,
  path,
}: {
  hunk: DiffFile["hunks"][number];
  columns: number;
  path: string;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const { coveredNew, coveredOld } = useContext(MarksCoverageContext);

  let totalChanged = 0;
  let totalCovered = 0;
  for (const l of hunk.lines) {
    if (l.type === "add" && l.newNumber !== null) {
      totalChanged++;
      if (coveredNew.has(l.newNumber)) totalCovered++;
    } else if (l.type === "del" && l.oldNumber !== null) {
      totalChanged++;
      if (coveredOld.has(l.oldNumber)) totalCovered++;
    }
  }

  const isAllCovered = totalChanged > 0 && totalCovered === totalChanged;
  const isPartiallyCovered = totalCovered > 0 && totalCovered < totalChanged;

  return (
    <tr className={`hunk-head${hunk.synthetic ? " synthetic" : ""}`}>
      <td colSpan={columns}>
        {totalChanged > 0 && (
          <input
            type="checkbox"
            className="hunk-check"
            aria-label={isAllCovered ? "Unmark hunk reviewed" : "Mark hunk reviewed"}
            title={isAllCovered ? "Unmark hunk reviewed" : "Mark hunk reviewed"}
            checked={isAllCovered}
            ref={(el) => {
              if (el) el.indeterminate = isPartiallyCovered;
            }}
            onClick={(event) => {
              event.stopPropagation();
              if (panelId && useUi.getState().panels.active !== panelId) {
                setActivePanel(panelId);
              }
            }}
            onChange={() => void toggleHunkMark(path, hunk)}
          />
        )}
        @@ -{hunk.oldStart} +{hunk.newStart} @@ {hunk.header}
        {hunk.expanded && (
          // Rows git's diff did not include, shown because a comment sits on
          // one of them (see lib/threadPlacement.ts `spliceContext`) — including
          // when they were merged INTO this real hunk, which drops `synthetic`
          // but keeps `expanded`.
          <span className="hunk-head-note">context expanded around a comment</span>
        )}
      </td>
    </tr>
  );
};

/**
 * One unified-view diff row (plus its adjacent composer/note-form/threads
 * rows). Memoized, with the focus/flash/composer/note-form store lookups
 * subscribed HERE as per-row booleans (or the one matching target) rather
 * than in the parent: a large diff renders thousands of these, and a parent
 * subscription to `focusLine`/`composer` re-rendered every row on every
 * focus click — measured at ~9.6s for a 20k-line diff (4x CPU throttle).
 * With per-row selectors, a store change re-renders only the rows whose
 * derived value actually changed (the row losing focus and the one gaining
 * it); the rest are a cheap selector call each.
 */
const UnifiedRow = memo(function UnifiedRow({
  path,
  oldPath,
  line,
  prevLine,
  partner,
  language,
  active,
  placements,
  annotationPlacements,
  noteGroups,
}: {
  path: string;
  /** The file's pre-image path (see `BlameButton`'s doc) — same as `path` unless renamed. */
  oldPath: string;
  line: DiffLine;
  prevLine?: DiffLine;
  /** The line's intraline pair on the other side, when it has exactly one. */
  partner: DiffLine | undefined;
  language: string | null;
  active: boolean;
  placements: ThreadPlacements;
  annotationPlacements: AnnotationPlacements;
  noteGroups: Map<string, NotePayload[]>;
}): ReactNode {
  const panelId = useContext(PanelIdContext);
  const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
  const number = line.type === "del" ? line.oldNumber : line.newNumber;
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const totalCols = 3 + (blameGutterOpen ? 1 : 0);
  const marker = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
  // A unified context row stands for BOTH sides of the line: existing
  // LEFT-side threads (and notes) must render here — they have no
  // other home in unified view — and the composer matches whichever
  // side it targets. NEW comments from a context row are normalized to
  // RIGHT — both gutter cells anchor RIGHT:newNumber (GitHub's unified
  // behavior) — but a LEFT-side note already resolved to this row's
  // old number still needs its OWN scroll/flash anchor, since nothing
  // else on the row carries a LEFT key.
  const leftAnchor = line.oldNumber !== null && line.type !== "add" ? line.oldNumber : null;
  const rightAnchor = line.newNumber;
  const leftKey = leftAnchor === null ? null : `LEFT:${leftAnchor}`;
  const rightKey = rightAnchor === null ? null : `RIGHT:${rightAnchor}`;
  // Line focus and the composer belong to the ACTIVE panel; an inactive
  // panel showing the same file must not mirror them.
  const focused = useUi(
    (state) => active && number !== null && state.focusLine === `${side}:${number}`,
  );
  const flashed = useUi(
    (state) =>
      active &&
      state.flashLine !== null &&
      (state.flashLine === leftKey || state.flashLine === rightKey),
  );
  // Returns the (reference-stable) target only to the row it anchors to, so
  // opening/closing the composer re-renders just that row.
  const composer = useUi((state) => {
    if (!active || state.composer === null) return null;
    const target = state.composer;
    const anchored =
      (rightAnchor !== null && target.side === "RIGHT" && target.line === rightAnchor) ||
      (leftAnchor !== null && target.side === "LEFT" && target.line === leftAnchor);
    return anchored ? target : null;
  });
  const noteFormOpen = useUi(
    (state) =>
      active &&
      state.noteForm !== null &&
      number !== null &&
      state.noteForm.side === side &&
      state.noteForm.line === number,
  );
  const threads = [
    ...(leftAnchor === null ? [] : threadsAt(placements.groups, "LEFT", leftAnchor)),
    ...(rightAnchor === null ? [] : threadsAt(placements.groups, "RIGHT", rightAnchor)),
  ];
  const rowAnnotations = annotationsAt(annotationPlacements, leftAnchor, rightAnchor);
  // Inside a placed multi-line thread's range (GitHub shades every line of it).
  const inRange =
    (leftKey !== null && placements.ranges.has(leftKey)) ||
    (rightKey !== null && placements.ranges.has(rightKey));
  const lineNotes = [
    ...(leftAnchor === null ? [] : notesAt(noteGroups, "LEFT", leftAnchor)),
    ...(rightAnchor === null ? [] : notesAt(noteGroups, "RIGHT", rightAnchor)),
  ];
  const html =
    partner && line.type === "del"
      ? renderPairHtml(line.text, partner.text, language).oldHtml
      : partner && line.type === "add"
        ? renderPairHtml(partner.text, line.text, language).newHtml
        : highlight(line.text, language);
  const rowSelected = useUi((state) => {
    const sel = state.lineSelection;
    if (!sel || sel.path !== path) return false;
    if (line.type === "del") {
      return line.oldNumber !== null && inSelection(sel, path, "LEFT", line.oldNumber);
    }
    if (line.type === "add") {
      return line.newNumber !== null && inSelection(sel, path, "RIGHT", line.newNumber);
    }
    if (sel.side === "LEFT") {
      return line.oldNumber !== null && inSelection(sel, path, "LEFT", line.oldNumber);
    }
    return line.newNumber !== null && inSelection(sel, path, "RIGHT", line.newNumber);
  });

  const gutterLineKey = useUi((state) => {
    if (line.type === "del") return line.oldNumber !== null ? `LEFT:${line.oldNumber}` : null;
    if (line.type === "add") return line.newNumber !== null ? `RIGHT:${line.newNumber}` : null;
    return state.lineSelection?.side === "LEFT"
      ? line.oldNumber !== null
        ? `LEFT:${line.oldNumber}`
        : null
      : line.newNumber !== null
        ? `RIGHT:${line.newNumber}`
        : null;
  });

  const tone = line.type === "del" ? "del" : line.type === "add" ? "add" : "";
  const moveClass = MoveUI.useMoveRowClass(line);

  const onUnifiedGutterEnter = (event: React.MouseEvent): void => {
    if (isGutterCaptureElement(event.currentTarget) || isGutterCaptureElement(event.target)) {
      return;
    }
    if (event.buttons === 1) {
      if (!isGutterDragging())
        startGutterDrag("comment", true, null, asHtmlElement(event.currentTarget));
      markGutterDragMoved();
      const sel = useUi.getState().lineSelection;
      if (line.type === "del") {
        if (line.oldNumber !== null) dragLineSelection(path, "LEFT", line.oldNumber);
      } else if (line.type === "add") {
        if (line.newNumber !== null) dragLineSelection(path, "RIGHT", line.newNumber);
      } else {
        if (sel?.side === "LEFT") {
          if (line.oldNumber !== null) dragLineSelection(path, "LEFT", line.oldNumber);
        } else {
          if (line.newNumber !== null) dragLineSelection(path, "RIGHT", line.newNumber);
        }
      }
    }
  };

  const handleUnifiedGutterPress = (colSide: Side, shiftKey: boolean): void => {
    if (line.type === "del") {
      if (line.oldNumber !== null)
        beginLineSelection(path, "LEFT", line.oldNumber, shiftKey, panelId);
    } else if (line.type === "add") {
      if (line.newNumber !== null)
        beginLineSelection(path, "RIGHT", line.newNumber, shiftKey, panelId);
    } else {
      const sel = useUi.getState().lineSelection;
      if (shiftKey && sel?.side === "LEFT") {
        if (line.oldNumber !== null)
          beginLineSelection(path, "LEFT", line.oldNumber, true, panelId);
      } else if (shiftKey && sel?.side === "RIGHT") {
        if (line.newNumber !== null)
          beginLineSelection(path, "RIGHT", line.newNumber, true, panelId);
      } else if (!shiftKey && colSide === "LEFT" && sel?.side === "LEFT") {
        if (line.oldNumber !== null)
          beginLineSelection(path, "LEFT", line.oldNumber, false, panelId);
      } else {
        if (line.newNumber !== null)
          beginLineSelection(path, "RIGHT", line.newNumber, false, panelId);
      }
    }
  };

  const onUnifiedGutterPointerDown = (event: React.PointerEvent, colSide: Side): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    startGutterDrag("comment", true, event.pointerId, asHtmlElement(event.currentTarget));
    handleUnifiedGutterPress(colSide, event.shiftKey);
  };

  const onUnifiedGutterMouseDown = (event: React.MouseEvent, colSide: Side): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    startGutterDrag("comment", true, null, asHtmlElement(event.currentTarget));
    handleUnifiedGutterPress(colSide, event.shiftKey);
  };

  const { coveredNew, coveredOld } = useContext(MarksCoverageContext);
  const isCovered =
    (line.type === "add" && line.newNumber !== null && coveredNew.has(line.newNumber)) ||
    (line.type === "del" && line.oldNumber !== null && coveredOld.has(line.oldNumber));

  return (
    <>
      <MoveUI.UnifiedMoveMarkers line={line} columns={totalCols} />
      <tr
        className={`${line.type}${moveClass} ${rowSelected ? "range-selected" : ""} ${focused ? "focus" : ""} ${flashed ? "note-flash" : ""} ${inRange ? "thread-range" : ""}`}
        data-left-key={leftKey ?? undefined}
        data-right-key={rightKey ?? undefined}
        data-reviewed={isCovered ? "true" : undefined}
        onClick={() => {
          if (number !== null) focusOn(side, number, path, panelId);
        }}
        onMouseEnter={(event) => {
          if (isGutterCaptureElement(event.currentTarget) || isGutterCaptureElement(event.target)) {
            return;
          }
          if (event.buttons === 1) {
            onUnifiedGutterEnter(event);
          }
        }}
      >
        <BlameGutterCell
          path={path}
          side={side}
          line={number}
          prevLine={
            prevLine ? (prevLine.type === "del" ? prevLine.oldNumber : prevLine.newNumber) : null
          }
        />
        <td
          className={`num ${tone} ${rowSelected ? "range-selected" : ""}`}
          data-side="LEFT"
          data-line-key={gutterLineKey ?? undefined}
          onPointerDown={(e) => onUnifiedGutterPointerDown(e, "LEFT")}
          onMouseDown={(e) => onUnifiedGutterMouseDown(e, "LEFT")}
          onMouseEnter={onUnifiedGutterEnter}
        >
          {line.oldNumber}
        </td>
        <td
          className={`num ${tone} ${rowSelected ? "range-selected" : ""}`}
          data-side="RIGHT"
          data-line-key={gutterLineKey ?? undefined}
          onPointerDown={(e) => onUnifiedGutterPointerDown(e, "RIGHT")}
          onMouseDown={(e) => onUnifiedGutterMouseDown(e, "RIGHT")}
          onMouseEnter={onUnifiedGutterEnter}
        >
          {number !== null ? (
            <LineActionsStrip
              path={path}
              oldPath={oldPath}
              side={side}
              line={number}
              isChanged={line.type === "add" || line.type === "del"}
              onMouseEnter={onUnifiedGutterEnter}
            />
          ) : undefined}
          {line.newNumber}
        </td>
        <td
          className={`code${
            rowAnnotations.strongest
              ? ` annotation-range-${rowAnnotations.strongest.toLowerCase()}`
              : ""
          }`}
        >
          {/* Nowrap's horizontal scrollbox lives on THIS inner wrapper, not
              the cell — the gutter-hosted `.line-actions` sits outside it, so
              it's never clipped by the scrollport. */}
          <div className="code-body">
            <span className="marker">{marker}</span>
            <span dangerouslySetInnerHTML={{ __html: html }} />
            <NoteChips notes={lineNotes} />
          </div>
        </td>
      </tr>
      {composer && <ComposerRow target={composer} columns={totalCols} />}
      {noteFormOpen && number !== null && (
        <NoteFormRow target={{ side, line: number }} columns={totalCols} />
      )}
      <ThreadsRow threads={threads} columns={totalCols} />
      <AnnotationRows annotations={rowAnnotations.items} columns={totalCols} />
    </>
  );
});

/** Consecutive frames needing no meaningful scroll correction before the
 * anchor reconciler considers the geometry settled and stands down. Two rather
 * than one so a single quiet frame in the middle of an avalanche of mounting
 * sections does not end the loop early. */
const RECONCILE_QUIET_FRAMES = 2;

/** `performance.now()` where available (monotonic), else the wall clock. */
const now = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

/**
 * How long a context/view cycle keeps correcting for late geometry. Folder
 * sections fetch and mount over seconds, and each arrival moves content above
 * the anchor, so the window has to outlast them. A user scroll gesture closes
 * the session well before this.
 */
const CONTEXT_CORRECTION_MS = 4000;

/** A pane toggle or resize relays out within a frame or two; it needs only
 * enough window to cover the re-wrap that follows. */
const LAYOUT_CORRECTION_MS = 600;

/** How far down (px) chunks start out mounted before any IntersectionObserver
 * has fired: the estimated first viewport plus the shared section overscan. */
const chunkSeedPx = (): number =>
  (typeof window === "undefined" ? 800 : window.innerHeight) + OVERSCAN_PX;

/**
 * One windowed chunk of diff rows, as its own `<tbody>` — huge diffs (see
 * `lib/largeDiff.ts`'s windowing note) render rows in these instead of one
 * flat run, so only chunks near the viewport hold real DOM. Until mounted, a
 * chunk is a single placeholder row sized by its row count; an
 * IntersectionObserver (rooted at the `.diff` scroll pane, same overscan as
 * FolderDiff's section virtualizer) mounts it as it approaches. A chunk also
 * force-mounts when a focus/flash/composer/note-form target lands inside its
 * line ranges — that keeps jump-to-line (notes panel, search, pending
 * comments) and the keyboard composer working inside windowed diffs. Once
 * mounted, a chunk stays mounted: composer/editor drafts are uncontrolled
 * textareas inside it, and unmounting would silently discard them.
 */
const RowChunk = ({
  columns,
  rowCount,
  ranges,
  active,
  initiallyMounted,
  targetAnchor,
  render,
}: {
  columns: number;
  /** Rows (incl. any hunk-head row) the placeholder stands in for. */
  rowCount: number;
  ranges: ChunkRanges;
  active: boolean;
  initiallyMounted: boolean;
  targetAnchor?: string | null;
  /** The chunk's real rows — a callback so unmounted chunks never even build elements. */
  render: () => ReactNode;
}): ReactNode => {
  const isTarget = targetAnchor ? keyInRanges(targetAnchor, ranges) : false;
  // jsdom has no IntersectionObserver; everything mounts (tests see all rows).
  const [mounted, setMounted] = useState(
    initiallyMounted || isTarget || typeof IntersectionObserver === "undefined",
  );
  const ref = useRef<HTMLTableSectionElement>(null);
  const mustMount = useUi((state) => {
    if (!active || mounted) return false;
    if (isTarget) return true;
    if (keyInRanges(state.focusLine, ranges) || keyInRanges(state.flashLine, ranges)) return true;
    if (state.composer !== null && anchorInRanges(state.composer.side, state.composer.line, ranges))
      return true;
    return (
      state.noteForm !== null && anchorInRanges(state.noteForm.side, state.noteForm.line, ranges)
    );
  });
  // Render-phase upgrade (React's sanctioned setState-during-render pattern):
  // the jump that set flashLine must find this chunk's rows in the SAME
  // render pass its scroll-into-view effect runs after.
  if ((mustMount || isTarget) && !mounted) setMounted(true);
  useEffect(() => {
    if (mounted) return undefined;
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return undefined;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setMounted(true);
      },
      { root: element.closest(".diff"), rootMargin: `${OVERSCAN_PX}px 0px` },
    );
    io.observe(element);
    return () => io.disconnect();
  }, [mounted]);
  return (
    <tbody ref={ref} className={mounted || mustMount ? undefined : "row-chunk-placeholder"}>
      {mounted || mustMount ? (
        render()
      ) : (
        <tr aria-hidden="true" style={{ height: rowCount * ROW_HEIGHT }}>
          <td colSpan={columns} />
        </tr>
      )}
    </tbody>
  );
};

const UnifiedRows = memo(function UnifiedRows({
  file,
  language,
  plain,
  windowed,
  active,
  targetAnchor,
}: {
  file: DiffFile;
  language: string | null;
  /** Skip intraline pairing entirely (huge diffs render plain — see lib/largeDiff). */
  plain: boolean;
  /** Render rows in IntersectionObserver-mounted chunks (huge diffs). */
  windowed: boolean;
  active: boolean;
  targetAnchor?: string | null;
}): ReactNode {
  const path = file.displayPath ?? "";
  const oldPath = file.oldPath ?? path;
  const placements = useContext(PlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);
  const noteGroups = useNoteGroups(path);
  // Intraline marks apply only to a del/add line that has exactly one
  // paired partner on the other side — same pairing `splitPairs` (and thus
  // split view) uses, so both views agree on which lines get marks. Memoized
  // per file so re-renders hand every row its previous `partner` reference
  // (the rows' memo props must stay stable).
  const partnersByHunk = useMemo(
    () => (plain ? null : file.hunks.map((hunk) => pairedLines(hunk.lines))),
    [file, plain],
  );
  const chunks = useMemo(() => {
    if (!windowed) return null;
    const built = buildChunks(
      file.hunks.map((hunk) => hunk.lines),
      (line) => ({
        left: line.oldNumber !== null && line.type !== "add" ? line.oldNumber : null,
        right: line.newNumber,
      }),
    );
    for (const chunk of built) {
      if (chunk.rows[0] === file.hunks[chunk.hunkIndex]?.lines[0]) {
        chunk.head = file.hunks[chunk.hunkIndex] ?? null;
      }
    }
    return built;
  }, [file, windowed]);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const totalCols = 3 + (blameGutterOpen ? 1 : 0);
  const row = (line: DiffLine, hunkIndex: number, key: number, prevLine?: DiffLine): ReactNode => (
    <UnifiedRow
      key={key}
      path={path}
      oldPath={oldPath}
      line={line}
      prevLine={prevLine}
      partner={partnersByHunk?.[hunkIndex]?.get(line)}
      language={language}
      active={active}
      placements={placements}
      annotationPlacements={annotationPlacements}
      noteGroups={noteGroups}
    />
  );
  if (chunks) {
    const seedPx = chunkSeedPx();
    return chunks.map((chunk, chunkIndex) => (
      <RowChunk
        key={chunkIndex}
        columns={totalCols}
        rowCount={chunk.rows.length + (chunk.head ? 1 : 0)}
        ranges={chunk.ranges}
        active={active}
        initiallyMounted={chunk.startRow * ROW_HEIGHT < seedPx}
        targetAnchor={targetAnchor}
        render={() => (
          <>
            {chunk.head && <HunkHead hunk={chunk.head} columns={totalCols} path={path} />}
            {chunk.rows.map((line, lineIndex) =>
              row(
                line,
                chunk.hunkIndex,
                lineIndex,
                lineIndex > 0 ? chunk.rows[lineIndex - 1] : undefined,
              ),
            )}
          </>
        )}
      />
    ));
  }
  return (
    <tbody>
      {file.hunks.map((hunk, hunkIndex) => (
        <Fragment key={hunkIndex}>
          <HunkHead hunk={hunk} columns={totalCols} path={path} />
          {hunk.lines.map((line, lineIndex) =>
            row(line, hunkIndex, lineIndex, lineIndex > 0 ? hunk.lines[lineIndex - 1] : undefined),
          )}
        </Fragment>
      ))}
    </tbody>
  );
});

const SplitCell = ({
  path,
  oldPath,
  line,
  prevLine,
  language,
  side,
  notes,
  html,
  annotationLevel,
}: {
  path: string;
  /** The file's pre-image path (see `BlameButton`'s doc) — same as `path` unless renamed. */
  oldPath: string;
  line: DiffLine | null;
  prevLine?: DiffLine | null;
  language: string | null;
  side: Side;
  notes: NotePayload[];
  /** Precomputed highlighted (+ intraline-marked, if paired) HTML for `line`. */
  html: string | null;
  annotationLevel?: CheckAnnotationLevel;
}): ReactNode => {
  const panelId = useContext(PanelIdContext);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  // Split view colors diff state per CELL, not per row: a del/add pair shares
  // one row (red left, green right), and the missing side of a one-sided
  // change must stay neutral — a row-level add/del class would paint both.
  if (!line) {
    return (
      <>
        {side === "RIGHT" && blameGutterOpen && <td className="blame-col empty" data-side={side} />}
        <td className={`num empty ${side === "LEFT" ? "left" : "right"}`} data-side={side} />
        <td className={`code empty ${side === "LEFT" ? "left" : "right"}`} data-side={side} />
      </>
    );
  }
  const number = side === "LEFT" ? line.oldNumber : line.newNumber;
  const tone =
    side === "LEFT" ? (line.type === "del" ? "del" : "") : line.type === "add" ? "add" : "";
  const moveClass = MoveUI.useMoveRowClass(line);
  const { coveredNew, coveredOld } = useContext(MarksCoverageContext);
  const isCovered =
    number !== null &&
    (side === "RIGHT"
      ? line.type === "add" && coveredNew.has(number)
      : line.type === "del" && coveredOld.has(number));
  return (
    <>
      {side === "RIGHT" && (
        <BlameGutterCell
          path={path}
          side="RIGHT"
          line={number}
          prevLine={prevLine ? prevLine.newNumber : null}
        />
      )}
      <GutterCell
        path={path}
        side={side}
        line={number}
        tone={tone}
        className={moveClass}
        actions={
          number !== null ? (
            <LineActionsStrip
              path={path}
              oldPath={oldPath}
              side={side}
              line={number}
              isChanged={line.type === "add" || line.type === "del"}
            />
          ) : undefined
        }
      />
      <td
        className={`code ${tone} ${side === "LEFT" ? "left" : "right"}${moveClass}${
          annotationLevel ? ` annotation-range-${annotationLevel.toLowerCase()}` : ""
        }`}
        data-side={side}
        data-reviewed={isCovered ? "true" : undefined}
        onClick={(e) => {
          if (number !== null) {
            e.stopPropagation();
            focusOn(side, number, path, panelId);
          }
        }}
      >
        {/* See UnifiedRows' comment: nowrap scrolls this wrapper, not the cell. */}
        <div className="code-body">
          <span dangerouslySetInnerHTML={{ __html: html ?? highlight(line.text, language) }} />
          <NoteChips notes={notes} />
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

/** Which side+line the open "new note" form anchors to within a split pair, if either. */
const noteFormInPair = (
  noteForm: NoteFormTarget | null,
  left: DiffLine | null,
  right: DiffLine | null,
): NoteFormTarget | null => {
  if (!noteForm) return null;
  const anchored =
    noteForm.side === "LEFT"
      ? left?.oldNumber === noteForm.line
      : right?.newNumber === noteForm.line;
  return anchored ? noteForm : null;
};

/**
 * One split-view pair row (plus its adjacent composer/note-form/threads
 * rows). Memoized with per-row store subscriptions for the same reason as
 * `UnifiedRow` — see its comment.
 */
const SplitRow = memo(function SplitRow({
  path,
  oldPath,
  left,
  right,
  prevRight,
  plain,
  language,
  active,
  placements,
  annotationPlacements,
  noteGroups,
}: {
  path: string;
  /** The file's pre-image path (see `BlameButton`'s doc) — same as `path` unless renamed. */
  oldPath: string;
  left: DiffLine | null;
  right: DiffLine | null;
  prevRight?: DiffLine | null;
  /** Skip intraline pairing entirely (huge diffs render plain — see lib/largeDiff). */
  plain: boolean;
  language: string | null;
  active: boolean;
  placements: ThreadPlacements;
  annotationPlacements: AnnotationPlacements;
  noteGroups: Map<string, NotePayload[]>;
}): ReactNode {
  const panelId = useContext(PanelIdContext);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const layout = splitColumnLayout(blameGutterOpen);
  // No add/del class on the ROW: `tr.add td.code` (unified's coloring)
  // would paint BOTH columns, empty placeholder included. SplitCell
  // tones each cell instead.
  const anchor = right?.newNumber ?? null;
  const leftAnchor = left?.oldNumber ?? null;
  const focused = useUi(
    (state) =>
      active &&
      ((anchor !== null && state.focusLine === `RIGHT:${anchor}`) ||
        (leftAnchor !== null && state.focusLine === `LEFT:${leftAnchor}`)),
  );
  const flashed = useUi(
    (state) =>
      active &&
      state.flashLine !== null &&
      ((anchor !== null && state.flashLine === `RIGHT:${anchor}`) ||
        (leftAnchor !== null && state.flashLine === `LEFT:${leftAnchor}`)),
  );
  const open = useUi((state) => (active ? composerInPair(state.composer, left, right) : null));
  const noteFormTarget = useUi((state) =>
    active ? noteFormInPair(state.noteForm, left, right) : null,
  );
  // Per PLACED side, never `thread.side` (see `SplitCommentRow`).
  const leftThreads = leftAnchor === null ? [] : threadsAt(placements.groups, "LEFT", leftAnchor);
  const rightThreads = anchor === null ? [] : threadsAt(placements.groups, "RIGHT", anchor);
  const rowAnnotations = annotationsAt(annotationPlacements, leftAnchor, anchor);
  // Inside a placed multi-line thread's range (GitHub shades every line of it).
  const inRange =
    (leftAnchor !== null && placements.ranges.has(`LEFT:${leftAnchor}`)) ||
    (anchor !== null && placements.ranges.has(`RIGHT:${anchor}`));
  // Both sides of the pair are already in hand here — no lookup needed
  // (unified view's `pairedLines` map exists because it renders each
  // side on its own row and has to find the partner itself). Calling
  // `renderPairHtml` twice below (once per side) is a cache hit on
  // the second call, not a recompute. Plain mode (huge diffs) skips the
  // pairing — and so the intraline LCS — outright.
  const leftHtml = left
    ? right && !plain
      ? renderPairHtml(left.text, right.text, language).oldHtml
      : highlight(left.text, language)
    : null;
  const rightHtml = right
    ? left && !plain
      ? renderPairHtml(left.text, right.text, language).newHtml
      : highlight(right.text, language)
    : null;

  return (
    <>
      <MoveUI.SplitMoveMarkers
        left={left}
        right={right}
        leftColumns={layout.left.length}
        rightColumns={layout.right.length}
      />
      <tr
        className={`${focused ? "focus" : ""} ${flashed ? "note-flash" : ""} ${inRange ? "thread-range" : ""}`}
        data-left-key={leftAnchor === null ? undefined : `LEFT:${leftAnchor}`}
        data-right-key={anchor === null ? undefined : `RIGHT:${anchor}`}
        onClick={() => {
          if (anchor !== null) focusOn("RIGHT", anchor, path, panelId);
          else if (leftAnchor !== null) focusOn("LEFT", leftAnchor, path, panelId);
        }}
      >
        <SplitCell
          path={path}
          oldPath={oldPath}
          line={left}
          language={language}
          side="LEFT"
          notes={leftAnchor === null ? [] : notesAt(noteGroups, "LEFT", leftAnchor)}
          html={leftHtml}
          annotationLevel={rowAnnotations.left}
        />
        <SplitCell
          path={path}
          oldPath={oldPath}
          line={right}
          prevLine={prevRight}
          language={language}
          side="RIGHT"
          notes={anchor === null ? [] : notesAt(noteGroups, "RIGHT", anchor)}
          html={rightHtml}
          annotationLevel={rowAnnotations.right}
        />
      </tr>
      <SplitCommentRow
        left={left}
        right={right}
        composer={open}
        noteForm={noteFormTarget}
        leftThreads={leftThreads}
        rightThreads={rightThreads}
        leftColumns={layout.left.length}
        rightColumns={layout.right.length}
      />
      <AnnotationRows
        annotations={rowAnnotations.items}
        columns={layout.left.length + layout.right.length}
      />
    </>
  );
});

const SplitRows = memo(function SplitRows({
  file,
  language,
  plain,
  windowed,
  active,
  targetAnchor,
}: {
  file: DiffFile;
  language: string | null;
  /** See `UnifiedRows`. */
  plain: boolean;
  /** See `UnifiedRows`. */
  windowed: boolean;
  active: boolean;
  targetAnchor?: string | null;
}): ReactNode {
  const path = file.displayPath ?? "";
  const oldPath = file.oldPath ?? path;
  const placements = useContext(PlacementsContext);
  const annotationPlacements = useContext(AnnotationsContext);
  const noteGroups = useNoteGroups(path);
  const { active: blameGutterOpen } = useContext(BlameGutterContext);
  const layout = splitColumnLayout(blameGutterOpen);
  const totalCols = layout.left.length + layout.right.length;
  // Memoized per file so re-renders hand every row its previous left/right
  // references (the rows' memo props must stay stable).
  const pairsByHunk = useMemo(() => file.hunks.map((hunk) => splitPairs(hunk.lines)), [file]);
  const chunks = useMemo(() => {
    if (!windowed) return null;
    const built = buildChunks(pairsByHunk, (pair) => ({
      left: pair.left?.oldNumber ?? null,
      right: pair.right?.newNumber ?? null,
    }));
    for (const chunk of built) {
      if (chunk.rows[0] === pairsByHunk[chunk.hunkIndex]?.[0]) {
        chunk.head = file.hunks[chunk.hunkIndex] ?? null;
      }
    }
    return built;
  }, [file, pairsByHunk, windowed]);
  const row = (
    { left, right }: { left: DiffLine | null; right: DiffLine | null },
    key: number,
    prevRight?: DiffLine | null,
  ): ReactNode => (
    <SplitRow
      key={key}
      path={path}
      oldPath={oldPath}
      left={left}
      right={right}
      prevRight={prevRight}
      plain={plain}
      language={language}
      active={active}
      placements={placements}
      annotationPlacements={annotationPlacements}
      noteGroups={noteGroups}
    />
  );
  if (chunks) {
    const seedPx = chunkSeedPx();
    return chunks.map((chunk, chunkIndex) => (
      <RowChunk
        key={chunkIndex}
        columns={totalCols}
        rowCount={chunk.rows.length + (chunk.head ? 1 : 0)}
        ranges={chunk.ranges}
        active={active}
        initiallyMounted={chunk.startRow * ROW_HEIGHT < seedPx}
        targetAnchor={targetAnchor}
        render={() => (
          <>
            {chunk.head && <HunkHead hunk={chunk.head} columns={totalCols} path={path} />}
            {chunk.rows.map((pair, pairIndex) =>
              row(pair, pairIndex, pairIndex > 0 ? chunk.rows[pairIndex - 1]?.right : undefined),
            )}
          </>
        )}
      />
    ));
  }
  return (
    <tbody>
      {pairsByHunk.map((pairs, hunkIndex) => {
        const hunk = file.hunks[hunkIndex];
        return (
          <Fragment key={hunkIndex}>
            {hunk && <HunkHead hunk={hunk} columns={totalCols} path={path} />}
            {pairs.map((pair, pairIndex) =>
              row(pair, pairIndex, pairIndex > 0 ? pairs[pairIndex - 1]?.right : undefined),
            )}
          </Fragment>
        );
      })}
    </tbody>
  );
});

/**
 * Fixed width of every gutter (line-number) column, in px — wide enough for
 * five-digit line numbers with the existing padding. `table-layout: fixed`
 * needs an explicit width on every column (see `SplitColgroup`/
 * `UnifiedColgroup`), so this also has to match (or exceed) `.diff-table
 * td.num`'s CSS width.
 */
const GUTTER_WIDTH = 56;

/** The blame gutter's own column, when it is open (`blameGutterOpen`). */
const BLAME_GUTTER_WIDTH = 200;

/** How many of the longest-by-character-count code cells per side get their
 * width measured for real — see the scan in `FileDiffBody`. */
const WIDEST_LINE_SAMPLE = 3;

/** One split code column's width: its share of whatever's left after both gutters. */
const splitCodeWidth = (percent: number): string =>
  `calc((100% - ${2 * GUTTER_WIDTH}px) * ${percent / 100})`;

/**
 * Tracks the width available to a split table via `ResizeObserver`, and hands
 * back a callback ref to plant on the table's block-level wrapper
 * (`.diff-table-wrap`) — deliberately NOT on the `<table>` itself.
 *
 * Why this exists: `SplitColgroup` used to size the two code `<col>`s with a
 * `calc()` string alone (recomputed from `ratio` on every drag frame). That
 * works for the FIRST paint, but real browsers (confirmed in Chrome) do not
 * re-run the fixed-table-layout column-width algorithm when an existing
 * `<col>`'s `width` is reassigned to a NEW `calc()` value — the column
 * silently keeps its previously resolved width. Reassigning to a plain
 * length (`px` or bare `%`) DOES re-trigger it. That's the actual "the
 * divider moved but the columns didn't resize" bug: the handle's own `left`
 * is a plain `calc()` on a normal block element (unaffected — this quirk is
 * specific to table column sizing), so IT visibly tracked the drag, while the
 * colgroup silently didn't. Once this hook has measured for real,
 * `SplitColgroup` switches to plain `px` widths computed from that measurement
 * — every later ratio change is then a plain-px reassignment, which browsers
 * do relayout. Until the first measurement lands (an async `ResizeObserver`
 * callback), it falls back to the original `calc()` string; that fallback is
 * only ever a STATIC first paint, never a later reassignment, so it isn't
 * exposed to the bug.
 *
 * Why the wrapper and not the table: with `table-layout: fixed`, a table's
 * used width is the LARGER of its `width` property (100% here) and the sum of
 * its column widths. Once the colgroup is in plain px, the columns themselves
 * pin the table's width — so when the containing panel shrinks (say a new
 * dockview split panel opens), the table does NOT shrink with it, an observer
 * planted on the table never fires, and the stale px columns keep the table
 * overflowing its panel forever (the old "half the pane slides under its
 * neighbour" bug). The wrapper is a plain block element whose width always
 * tracks the panel, so observing IT breaks that feedback loop: panel resize →
 * wrapper resize → fresh measurement → columns recomputed at the SAME ratio →
 * table matches its panel again.
 *
 * No `typeof ResizeObserver === "undefined"` fallback: every real browser
 * this app targets has had it for years, and `test/setup.ts` installs a
 * no-op stand-in for jsdom unconditionally (every test file gets it via
 * `setupFiles`) — a branch for its absence is unreachable in both, and if it
 * WERE ever reached, `node.getBoundingClientRect().width` is always exactly
 * `0` in jsdom, which would zero out `tableWidthPx` and, via `SplitColgroup`,
 * the code columns themselves.
 */
/**
 * How long the width has to hold still before React is told about it. A drag
 * produces one `ResizeObserver` callback per frame; each one paints
 * imperatively via `apply`, and only the last one of a gesture commits to
 * state. See the note on `apply` for why that split exists.
 */
const WIDTH_SETTLE_MS = 100;

const useSplitTableWidth = (
  /**
   * Paints a new width straight to the DOM, synchronously, inside the
   * `ResizeObserver` callback.
   *
   * This is the whole point of the hook's shape. A folder document mounts one
   * of these per section, and a sidebar or dockview drag changes every one of
   * their wrappers on every frame — so a `setState` per callback was N React
   * renders per frame, each re-reconciling a whole diff table, plus (until this
   * refactor) N forced layout reads and N scroll corrections on top. Those
   * renders are SELF-originated, so no amount of memoizing the tree above
   * removes them; the width has to stop being React state on the hot path.
   *
   * Writing plain px from here is also the spec-compliant path for the
   * documented Chromium quirk below: a reassignment to a plain length is
   * exactly what re-triggers fixed-table column layout.
   */
  apply: (widthPx: number) => void,
): {
  wrapRef: (node: HTMLDivElement | null) => void;
  tableWidthPx: number | null;
} => {
  const [tableWidthPx, setTableWidthPx] = useState<number | null>(null);
  const wrapNodeRef = useRef<HTMLDivElement | null>(null);
  const stopObserving = useRef<(() => void) | null>(null);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  // The last width actually painted, and the committed one, both readable from
  // inside the observer callback without re-subscribing it.
  const painted = useRef<number | null>(null);
  const committed = useRef<number | null>(tableWidthPx);
  committed.current = tableWidthPx;
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);

  const measure = useCallback((width: number): void => {
    if (width <= 0 || width === painted.current) return;
    painted.current = width;
    // Paint first, always synchronously: the DOM is the authority mid-gesture.
    applyRef.current(width);
    if (committed.current === null) {
      // The FIRST measurement must reach React right away — it is what flips
      // `SplitColgroup` out of its `calc()` fallback and into the px path, and
      // until it lands a re-render would overwrite the px we just painted.
      setTableWidthPx(width);
      return;
    }
    // Afterwards, coalesce. A render that slips in mid-gesture renders a width
    // at most one settle-window stale, and the next observer callback repaints
    // over it, so this is self-healing rather than a source of drift.
    if (settle.current) clearTimeout(settle.current);
    settle.current = setTimeout(() => {
      settle.current = null;
      setTableWidthPx(painted.current);
    }, WIDTH_SETTLE_MS);
  }, []);

  // First measurement only. This used to run on EVERY render with no dependency
  // array — a forced layout read per render, per mounted section, and in
  // unified view too, where the result is never read. Its actual job (from
  // `57505e6`) is to get a synchronous, pre-paint first width so the initial
  // frame is not laid out with the `calc()` fallback and then corrected; once a
  // width exists, the ResizeObserver owns every later change.
  useLayoutEffect(() => {
    if (tableWidthPx !== null) return;
    const node = wrapNodeRef.current;
    if (!node) return;
    measure(node.getBoundingClientRect().width);
  }, [tableWidthPx, measure]);

  const wrapRef = useMemo(
    () => (node: HTMLDivElement | null) => {
      wrapNodeRef.current = node;
      stopObserving.current?.();
      stopObserving.current = null;
      if (!node) return;
      measure(node.getBoundingClientRect().width);
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width;
        if (width !== undefined) measure(width);
      });
      observer.observe(node);
      stopObserving.current = () => observer.disconnect();
    },
    [measure],
  );
  useEffect(
    () => () => {
      stopObserving.current?.();
      if (settle.current) clearTimeout(settle.current);
    },
    [],
  );
  return { wrapRef, tableWidthPx };
};

type SplitColumn = "gutter" | "code" | "blame";

/**
 * Split view's columns on each side of the divider, in table order — the single
 * definition of the split layout. `SplitColgroup` renders it; rows that span a
 * side (move markers) or the whole table count from it. `SplitCell` emits its
 * cells in the same order.
 */
const splitColumnLayout = (
  blameOpen: boolean,
): { left: readonly SplitColumn[]; right: readonly SplitColumn[] } => ({
  left: ["gutter", "code"],
  right: blameOpen ? ["blame", "gutter", "code"] : ["gutter", "code"],
});

/**
 * Split view's four columns — two fixed-width gutters and two code columns
 * sized by `ratio` (left's share, 0–100; right gets the remainder) — so the
 * two halves are equal by default and stay put regardless of how long an
 * unbreakable line on either side is. Without this, table-layout's default
 * `auto` sizing lets one long line balloon its whole column (and, because the
 * OTHER column then starves for width, wraps its own lines far taller).
 *
 * Once the table's real width has been measured (`tableWidthPx`, from
 * `useSplitTableWidth`), the code columns are sized in plain px derived from
 * it instead of a `calc()` string — see that hook's comment for why a later
 * `calc()` reassignment alone doesn't reliably resize a fixed-layout table's
 * columns in real browsers.
 *
 * Renders `splitColumnLayout`, so the columns and the counts rows span by
 * come from one definition.
 */
const SplitColgroup = ({
  ratio,
  tableWidthPx,
  blameOpen,
  colgroupRef,
}: {
  ratio: number;
  tableWidthPx: number | null;
  blameOpen?: boolean;
  /** Handed to `paintSplitWidth`, which rewrites these same `<col>` widths in
   * plain px on every resize frame without going through React. */
  colgroupRef?: RefObject<HTMLTableColElement | null>;
}): ReactNode => {
  const blameExtra = blameOpen ? BLAME_GUTTER_WIDTH : 0;
  let leftCode: number | string;
  let rightCode: number | string;
  if (tableWidthPx !== null) {
    const codeTotal = Math.max(0, tableWidthPx - 2 * GUTTER_WIDTH - blameExtra);
    leftCode = codeTotal * (ratio / 100);
    rightCode = codeTotal - leftCode;
  } else {
    leftCode = splitCodeWidth(ratio);
    rightCode = splitCodeWidth(100 - ratio);
  }
  const layout = splitColumnLayout(Boolean(blameOpen));
  const width = (column: SplitColumn, code: number | string): number | string =>
    column === "gutter" ? GUTTER_WIDTH : column === "blame" ? BLAME_GUTTER_WIDTH : code;
  return (
    <colgroup ref={colgroupRef}>
      {layout.left.map((column) => (
        <col key={`left-${column}`} style={{ width: width(column, leftCode) }} />
      ))}
      {layout.right.map((column) => (
        <col key={`right-${column}`} style={{ width: width(column, rightCode) }} />
      ))}
    </colgroup>
  );
};

/** Unified view's columns — two fixed gutters, optional blame gutter, one flexible code column. */
const UnifiedColgroup = ({ blameOpen }: { blameOpen?: boolean }): ReactNode => (
  <colgroup>
    {blameOpen && <col style={{ width: BLAME_GUTTER_WIDTH }} />}
    <col style={{ width: GUTTER_WIDTH }} />
    <col style={{ width: GUTTER_WIDTH }} />
    <col style={{ width: `calc(100% - ${2 * GUTTER_WIDTH + (blameOpen ? 200 : 0)}px)` }} />
  </colgroup>
);

/**
 * The drag handle on the split boundary. Dragging rebalances the two code
 * columns (clamped to 10/90 so neither can vanish); double-click resets to
 * 50/50. Ratio state is local to the hosting `FileDiffBody` — a per-pane,
 * per-file session preference, not persisted.
 */
/**
 * The handle's resting offset: the split boundary, as a percentage `calc()` so
 * it keeps tracking the table's width without JS.
 *
 * Shared by the render and by the end of a drag on purpose — the drag writes a
 * plain px offset while the pointer is down, and has to hand back exactly the
 * string React would have rendered, or the two disagree about where the handle
 * lives.
 */
const splitHandleLeft = (ratio: number): string =>
  `calc(${GUTTER_WIDTH}px + (100% - ${2 * GUTTER_WIDTH}px) * ${ratio / 100})`;

const SplitResizeHandle = ({
  ratio,
  onLiveRatio,
  onChange,
  onReset,
}: {
  ratio: number;
  /**
   * Paints a mid-drag ratio straight to the DOM (see `paintSplitRatio`).
   * Called at most once per animation frame.
   */
  onLiveRatio: (ratio: number) => void;
  /** Commits the gesture's final ratio to React state, once. */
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
    const self = event.currentTarget;
    /**
     * Measured ONCE for the whole gesture. The table's box cannot move while
     * its own columns are being rebalanced — the drag changes how the width is
     * divided, not the width itself — and reading it per `pointermove` meant
     * reading layout that the previous move had just dirtied: a forced
     * synchronous reflow on every pointer event, over a table that can be
     * thousands of rows tall.
     */
    const rect = table.getBoundingClientRect();
    const usable = rect.width - 2 * GUTTER_WIDTH;
    if (usable <= 0) return;
    const dragPointer = event.pointerId;
    let latest = ratio;
    let frame: number | null = null;
    /**
     * Whether the pointer actually moved the divider.
     *
     * A press with no movement is a CLICK — every click, and so both halves of
     * a double-click — and must leave the handle completely alone. The release
     * path used to run regardless, which is what broke the divider (see `end`).
     *
     * Keyed off the MOVE, not off the rAF paint: a drag can be released in the
     * same frame it started (a quick flick), and gating on the paint would
     * silently discard it.
     */
    let moved = false;
    const canRaf = typeof requestAnimationFrame !== "undefined";
    const flush = (): void => {
      frame = null;
      onLiveRatio(latest);
      // A plain px offset while the pointer is down, so the handle tracks it
      // without a React render.
      self.style.left = `${GUTTER_WIDTH + usable * (latest / 100)}px`;
    };
    const move = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== dragPointer) return;
      const x = moveEvent.clientX - rect.left - GUTTER_WIDTH;
      const next = Math.min(90, Math.max(10, (x / usable) * 100));
      if (next === latest) return;
      latest = next;
      moved = true;
      if (!canRaf) {
        flush();
        return;
      }
      // One paint per frame: a high-rate pointer delivers several moves per
      // frame, and every paint past the first in a frame is invisible work.
      if (frame === null) frame = requestAnimationFrame(flush);
    };
    const end = (endEvent?: PointerEvent): void => {
      if (endEvent && endEvent.pointerId !== dragPointer) return;
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      endDrag.current = null;
      if (frame !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(frame);
        frame = null;
      }
      // Nothing moved: this was a click, not a drag. Leave both the DOM and
      // React state untouched — the double-click reset is what a click pair is
      // for.
      if (!moved) return;
      /**
       * Hand the inline offset back to the percentage form React renders,
       * rather than REMOVING it.
       *
       * Removing it looked equivalent and was not: React only writes a style
       * property when the rendered value changes, so after a release that
       * commits the ratio it already had, React never re-applied its
       * `style={{ left }}` and the handle was left with no `left` at all. It
       * then fell back to `auto` — computed `0px` — and sat at the far left
       * edge of the wrapper, hundreds of px from the divider, where it could
       * never be grabbed again. A single click was enough to trigger it, and
       * double-clicking could not recover because resetting to a ratio that is
       * already 50 is likewise a no-op for React.
       */
      self.style.left = splitHandleLeft(latest);
      onChange(latest);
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
  return (
    <Tooltip content="Drag to resize the split (double-click to reset to 50/50)">
      <div
        className="split-resize-handle"
        style={{ left: splitHandleLeft(ratio) }}
        aria-label="Drag to resize the split"
        onPointerDown={onPointerDown}
        onDoubleClick={onReset}
      />
    </Tooltip>
  );
};

/**
 * Whether `path`'s diff is currently gated behind a "Load diff" button:
 * large (by churn) or generated files collapse by default (see
 * `lib/largeDiff.ts`) until loaded for this tab's session. The classification
 * reads the scope's `FileView` churn, so no diff fetch is needed to decide.
 */
export const useLargeDiffGate = (
  path: string | null,
): { reason: CollapseReason; collapsed: boolean } => {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const loaded = useUi((state) => path !== null && state.loadedLargeDiffs.has(path));
  const reason = useMemo(() => {
    if (!session || path === null) return null;
    const file = fileInScope(session, scope, path);
    return file ? collapseReason(file) : null;
  }, [session, scope, path]);
  return { reason, collapsed: reason !== null && !loaded };
};

/**
 * The collapsed placeholder a large/generated diff shows instead of its
 * table — GitHub's "Large diffs are not rendered by default" bar. Loading is
 * per-file session state, so the diff stays rendered for the rest of the tab.
 */
const LargeDiffGate = ({
  path,
  reason,
}: {
  path: string;
  reason: Exclude<CollapseReason, null>;
}): ReactNode => (
  <div className="large-diff-gate">
    <span className="large-diff-note">
      {reason === "generated"
        ? "Generated file — not rendered by default."
        : "Large diffs are not rendered by default."}
    </span>
    <button type="button" className="btn" onClick={() => loadLargeDiff(path)}>
      Load diff
    </button>
  </div>
);

/**
 * `memo` + the cached `fileInScope` lookup are both load-bearing: this banner is
 * rendered by EVERY `FileDiffBody` return path, so in the folder view it exists
 * once per mounted section. It used to scan the whole scope's file list on every
 * render with no memo of any kind — O(sections x files) per render pass, and in
 * "View all" the list is the entire PR.
 */
const RevertedFileBanner = memo(function RevertedFileBanner({ path }: { path: string }): ReactNode {
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const file = session ? fileInScope(session, scope, path) : null;
  if (file?.survivesToHead !== false) return null;
  return (
    <div className="scope-context-banner reverted-file-banner" role="status">
      <span>
        ⚠️ <strong>This file was reverted or deleted in a later commit</strong> and will not be in
        the final PR.
      </span>
    </div>
  );
});

/**
 * One file's diff body: the empty/binary/whitespace states plus the actual
 * unified/split diff table — everything below a file's header. Reused by the
 * single-file pane and by every folder-view section, so threads, composers,
 * notes, and line selection behave identically in both. `path` is resolved
 * against the store's current scope by `useDiff`; only the pane whose section
 * is `active` mirrors line focus and the open composer.
 */
export const FileDiffBody = memo(function FileDiffBody({
  path,
  active,
  targetAnchor,
  loading = null,
  suppressMoveStatusBanner = false,
}: {
  path: string;
  active: boolean;
  targetAnchor?: string | null;
  /** Rendered while the diff is in flight (folder sections show a skeleton). */
  loading?: ReactNode;
  suppressMoveStatusBanner?: boolean;
}): ReactNode {
  const view = useUi((state) => state.view);
  const wrap = useUi((state) => state.wrap);
  const svgMode = useUi((state) => state.svgDiffMode[path] ?? "rendered");
  // Not persisted — a lightweight per-pane, per-file preference (see
  // `SplitResizeHandle`); resets to 50/50 whenever this body remounts.
  const [splitRatio, setSplitRatio] = useState(50);
  const splitTableRef = useRef<HTMLTableElement | null>(null);
  useSplitSelectionIsolation(splitTableRef, view === "split");
  // Called unconditionally (rules of hooks) even though the table itself is
  // reached by only some of the early returns below — the gated-then-loaded
  // path in particular remounts the table fresh once `loadLargeDiff` lifts
  // the gate, and this hook's callback ref re-measures it from scratch then.
  const wrapContainerRef = useRef<HTMLDivElement | null>(null);
  const leftScrollbarRef = useRef<HTMLDivElement | null>(null);
  const rightScrollbarRef = useRef<HTMLDivElement | null>(null);
  const colgroupRef = useRef<HTMLTableColElement | null>(null);
  const [splitContentWidths, setSplitContentWidths] = useState<{ left: number; right: number }>({
    left: 0,
    right: 0,
  });

  // Everything the imperative width paint needs that lives in React state, so
  // the paint can read the CURRENT values without the observer callback having
  // to be torn down and re-subscribed whenever one of them changes.
  const blameGutterOpen = useUi((state) => state.blameGutterOpen);
  const paintInputs = useRef({ blameOpen: blameGutterOpen, view });
  paintInputs.current = { blameOpen: blameGutterOpen, view };
  /**
   * The split ratio the DOM is currently painted at.
   *
   * Separate from `splitRatio` state because a divider drag paints through
   * this ref and commits to state only once, on pointerup — so mid-gesture the
   * ref leads and the state lags. It is re-synced from state whenever a drag
   * is NOT in progress, which covers the commit itself, a double-click reset,
   * and a remount.
   */
  const ratioRef = useRef(splitRatio);
  const draggingRatioRef = useRef(false);
  if (!draggingRatioRef.current) ratioRef.current = splitRatio;
  /** The last width `paintSplitWidth` painted, so a ratio-only change can
   * repaint without waiting for another measurement. */
  const lastPaintedWidthRef = useRef<number | null>(null);
  const contentWidthsRef = useRef(splitContentWidths);
  contentWidthsRef.current = splitContentWidths;

  /**
   * Writes a measured table width straight into the DOM — the two code `<col>`
   * widths and the two fake scrollbars — bypassing React entirely. Mirrors
   * exactly what `SplitColgroup`'s measured branch and the scrollbar styles
   * below render from state; see `useSplitTableWidth`'s `apply` for why the hot
   * path cannot go through state.
   */
  const paintSplitWidth = useCallback((widthPx: number): void => {
    const { blameOpen, view: currentView } = paintInputs.current;
    const ratio = ratioRef.current;
    if (currentView !== "split") return;
    lastPaintedWidthRef.current = widthPx;
    const blameExtra = blameOpen ? BLAME_GUTTER_WIDTH : 0;
    // Columns: blame-adjusted (mirrors `SplitColgroup`).
    const colTotal = Math.max(0, widthPx - 2 * GUTTER_WIDTH - blameExtra);
    const left = colTotal * (ratio / 100);
    const right = colTotal - left;
    // Scrollbars: NOT blame-adjusted (mirrors `codeTotal` below).
    const barTotal = Math.max(0, widthPx - 2 * GUTTER_WIDTH);
    const barLeft = barTotal * (ratio / 100);
    const barRight = barTotal - barLeft;
    const cols = colgroupRef.current?.children;
    if (cols) {
      // [gutter, leftCode, (blame), gutter, rightCode] — same order the
      // measured branch of `SplitColgroup` emits.
      const leftCol = cols[1];
      const rightCol = cols[blameOpen ? 4 : 3];
      if (leftCol instanceof HTMLElement) leftCol.style.width = `${left}px`;
      if (rightCol instanceof HTMLElement) rightCol.style.width = `${right}px`;
    }
    const leftBar = leftScrollbarRef.current;
    const rightBar = rightScrollbarRef.current;
    const content = contentWidthsRef.current;
    if (leftBar) {
      leftBar.style.width = `${GUTTER_WIDTH + barLeft}px`;
      const spacer = leftBar.firstElementChild;
      if (spacer instanceof HTMLElement) {
        spacer.style.width = `${Math.max(GUTTER_WIDTH + barLeft, GUTTER_WIDTH + content.left)}px`;
      }
    }
    if (rightBar) {
      rightBar.style.width = `${GUTTER_WIDTH + barRight}px`;
      const spacer = rightBar.firstElementChild;
      if (spacer instanceof HTMLElement) {
        spacer.style.width = `${Math.max(GUTTER_WIDTH + barRight, GUTTER_WIDTH + content.right)}px`;
      }
    }
  }, []);

  const { wrapRef, tableWidthPx } = useSplitTableWidth(paintSplitWidth);

  /**
   * Paints a mid-drag split ratio straight to the DOM — the two code `<col>`
   * widths and the two fake scrollbars — with no React render.
   *
   * The divider used to call `setSplitRatio` on every `pointermove`, so each
   * event re-rendered `FileDiffBody`: a fresh `SplitColgroup`, a walk over
   * every row element in the file (the memoized rows bail out, but React still
   * reconciles the tree), and `useThreadPlacements`/`useNoteGroups` re-running
   * their memo checks. Measured on a 2,000-row diff, that was a React commit
   * per pointer event. Only the two column widths actually change, so the
   * gesture paints those directly and tells React once, at the end.
   */
  const paintSplitRatio = useCallback(
    (ratio: number): void => {
      draggingRatioRef.current = true;
      ratioRef.current = ratio;
      const width = lastPaintedWidthRef.current;
      if (width !== null) paintSplitWidth(width);
    },
    [paintSplitWidth],
  );

  /**
   * Commit a ratio to React state, once — the end of a drag, or the
   * double-click reset.
   *
   * It paints first and sets state second, deliberately. Committing a ratio
   * React already holds (releasing a drag that ended where it began, or
   * resetting a split that is already 50/50) re-renders nothing, so state
   * alone cannot be relied on to bring the DOM into line. Painting makes the
   * columns match unconditionally.
   */
  const commitSplitRatio = useCallback(
    (ratio: number): void => {
      draggingRatioRef.current = false;
      ratioRef.current = ratio;
      const width = lastPaintedWidthRef.current;
      if (width !== null) paintSplitWidth(width);
      setSplitRatio(ratio);
    },
    [paintSplitWidth],
  );

  // NB: unlike `SplitColgroup`'s measured branch, this does not subtract the
  // blame gutter. That asymmetry is pre-existing — the fake scrollbars and the
  // real columns disagree by 200px while blame is open — and is left exactly as
  // it was: `paintSplitWidth` reproduces both formulas rather than unifying
  // them, so this refactor changes no rendered geometry.
  const codeTotal = Math.max(0, (tableWidthPx ?? 800) - 2 * GUTTER_WIDTH);
  const leftPx = codeTotal * (splitRatio / 100);
  const rightPx = codeTotal - leftPx;
  const leftColWidth = GUTTER_WIDTH + leftPx;
  const rightColWidth = GUTTER_WIDTH + rightPx;

  const setCombinedWrapRef = useCallback(
    (node: HTMLDivElement | null) => {
      wrapContainerRef.current = node;
      wrapRef(node);
    },
    [wrapRef],
  );
  // A gated (collapsed) file never even fetches its diff — the fetch, parse,
  // and render all wait for an explicit "Load diff" (or a jump into the file).
  const gate = useLargeDiffGate(path);
  const diff = useDiff(gate.collapsed ? null : path);
  const pr = useUi((state) => state.pr);
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const revs = session ? scopeRevs(session, scope) : null;
  const blameRev = revs?.head ?? null;
  const fileBlame = useFileBlame(path, blameRev, blameGutterOpen);
  const blameMap = useMemo(() => {
    if (!fileBlame.data?.lines) return null;
    return new Map(fileBlame.data.lines.map((l) => [l.line, l]));
  }, [fileBlame.data]);

  const movesQuery = useMoves({ enabled: !gate.collapsed });
  const [activeComparison, setActiveComparison] = useState<{
    move: CodeMove;
    opener: HTMLElement | null;
    head?: string;
    base?: string;
  } | null>(null);

  // Validate that the returned moves response actually matches current session scope revisions.
  // Stale data from a race with PR refresh must never decorate current rows.
  const isMovesDataCurrent = Boolean(movesQuery.data && revs && movesQuery.data.head === revs.head);
  const currentMoves = isMovesDataCurrent ? movesQuery.data : undefined;
  const appliedMoves = useProgressiveMoves({
    currentMoves,
    targetRef: wrapContainerRef,
    path: path,
  });

  const isOpenStale = Boolean(
    activeComparison &&
    (activeComparison.head !== (appliedMoves?.head ?? movesQuery.data?.head) ||
      activeComparison.base !== (appliedMoves?.base ?? movesQuery.data?.base)),
  );

  // Scope or PR refresh closes or invalidates old comparisons
  useEffect(() => {
    setActiveComparison(null);
  }, [scope, pr, appliedMoves?.head, appliedMoves?.base]);

  const handleCompare = useCallback(
    (move: CodeMove, opener: HTMLElement | null) => {
      setActiveComparison({
        move,
        opener,
        head: appliedMoves?.head ?? movesQuery.data?.head,
        base: appliedMoves?.base ?? movesQuery.data?.base,
      });
    },
    [appliedMoves?.head, appliedMoves?.base, movesQuery.data?.head, movesQuery.data?.base],
  );

  // While a new file's diff loads, `diff.data` is the previous file's
  // (keepPreviousData). Rendering that under the new file's header would show
  // the wrong hunks, so mismatched placeholder data never falls back to [0].
  const file =
    diff.data?.files.find((entry) => entry.displayPath === path) ??
    (diff.isPlaceholderData ? null : (diff.data?.files[0] ?? null));

  const fileMoves = useMemo(
    () =>
      getMovesForFile(
        appliedMoves?.moves,
        file?.path ?? path,
        file?.oldPath,
        file?.displayPath,
        file?.status,
      ),
    [appliedMoves?.moves, file?.path, file?.oldPath, file?.displayPath, file?.status, path],
  );

  const { data: marksPayload } = useMarks(scope ?? "head", { enabled: !gate.collapsed });
  const coverageCache = useMemo(
    () => new Map<string, MoveCoverageInfo>(),
    [session, marksPayload, scope],
  );

  const coverageFor = useCallback(
    (m: CodeMove): MoveCoverageInfo => {
      const cacheKey = getMoveGroup(m)?.groupId ?? m.id;
      let result = coverageCache.get(cacheKey);
      if (!result) {
        result = deriveMoveCoverage(m, session, marksPayload, scope ?? "head", appliedMoves?.moves);
        coverageCache.set(cacheKey, result);
      }
      return result;
    },
    [coverageCache, session, marksPayload, scope, appliedMoves?.moves],
  );

  const moveContextValue: MoveUI.MoveContextValue = useMemo(
    () => ({
      fileMoves,
      onCompare: handleCompare,
      base: appliedMoves?.base ?? revs?.base ?? "",
      head: appliedMoves?.head ?? revs?.head ?? "",
      coverageFor,
      allMoves: appliedMoves?.moves,
    }),
    [
      fileMoves,
      handleCompare,
      appliedMoves?.base,
      appliedMoves?.head,
      appliedMoves?.moves,
      revs?.base,
      revs?.head,
      coverageFor,
    ],
  );

  const moveStatusBanner = suppressMoveStatusBanner ? null : (
    <MoveUI.MoveIndexStatusBanner
      isLoading={movesQuery.isPending || (movesQuery.data !== undefined && !isMovesDataCurrent)}
      isError={movesQuery.isError}
      complete={currentMoves?.complete}
      limited={currentMoves?.limited}
      skippedFiles={currentMoves?.skippedFiles}
      skippedPaths={currentMoves?.skippedPaths}
      errorMessage={movesQuery.error?.message}
      onRetry={() => {
        void movesQuery.refetch();
      }}
    />
  );
  // Same guard as `file`: a stale placeholder's flag belongs to the previous
  // file, not this one.
  const whitespaceOnly = !diff.isPlaceholderData && (diff.data?.whitespaceOnly ?? false);
  // A file with no rows at all (no textual diff, whitespace-only hidden,
  // binary) still lists its LINE threads as unplaced — the placement hook
  // needs a file shape for that, and a stable one (it keys memos on it).
  const bareFile = useMemo(() => ({ path, oldPath: path, displayPath: path }), [path]);

  useLayoutEffect(() => {
    if (view !== "split" || wrap) return;
    const wrapEl = wrapContainerRef.current;
    if (!wrapEl) return;
    /**
     * The widest rendered line on one side, for that side's fake scrollbar.
     *
     * Only the few longest-by-CHARACTER-COUNT cells are measured. Character
     * count is a free (layout-free) proxy for rendered width in a monospace
     * cell, but only a proxy — tabs, and any proportional fallback glyph, break
     * it — so the shortlist is measured for real rather than estimated. An
     * UNDER-estimate here would make the end of the longest line unreachable,
     * which is why this stays a measurement.
     *
     * The previous version walked every cell on the side, short-circuiting on a
     * `len * 15` heuristic. The reads themselves were cheap (no interleaved
     * writes, so one forced layout and the rest cached), but the traversal was
     * proportional to the mounted rows of every section in the document.
     */
    const widestOf = (selector: string): number => {
      const bodies = wrapEl.querySelectorAll<HTMLElement>(selector);
      const longest: HTMLElement[] = [];
      let shortestKept = -1;
      for (const el of bodies) {
        const len = el.textContent?.length ?? 0;
        if (longest.length < WIDEST_LINE_SAMPLE) {
          longest.push(el);
          if (longest.length === WIDEST_LINE_SAMPLE) {
            longest.sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
            shortestKept = longest[WIDEST_LINE_SAMPLE - 1]?.textContent?.length ?? -1;
          }
          continue;
        }
        if (len <= shortestKept) continue;
        longest[WIDEST_LINE_SAMPLE - 1] = el;
        longest.sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0));
        shortestKept = longest[WIDEST_LINE_SAMPLE - 1]?.textContent?.length ?? -1;
      }
      let widest = 0;
      for (const el of longest) {
        const sw = el.scrollWidth;
        if (sw > widest) widest = sw;
      }
      return widest;
    };
    const maxLeft = widestOf("td.code.left .code-body, td.code[data-side='LEFT'] .code-body");
    const maxRight = widestOf("td.code.right .code-body, td.code[data-side='RIGHT'] .code-body");
    setSplitContentWidths((prev) =>
      prev.left === maxLeft && prev.right === maxRight ? prev : { left: maxLeft, right: maxRight },
    );
  }, [file, view, wrap]);

  const banner = <RevertedFileBanner path={path} />;
  if (gate.collapsed && gate.reason)
    return (
      <>
        {banner}
        <LargeDiffGate path={path} reason={gate.reason} />
      </>
    );
  if (diff.isPending || (diff.isPlaceholderData && !file)) return loading;
  if (!file) {
    return (
      <PlacementsProvider file={bareFile}>
        {banner}
        {moveStatusBanner}
        <FileThreadsBlock path={path} />
        <div className="empty">
          {whitespaceOnly ? "Only whitespace changes (hidden)" : "No textual diff for this file"}
        </div>
      </PlacementsProvider>
    );
  }
  const sessionFile = session ? fileInScope(session, scope, path) : null;
  const activeFile =
    sessionFile?.status === "renamed" && sessionFile.oldPath
      ? { ...file, status: "renamed" as const, oldPath: sessionFile.oldPath }
      : file;
  const filePath = activeFile.path ?? activeFile.oldPath ?? activeFile.displayPath;
  const isSvg = isSvgFilename(filePath);
  const canToggleRaw = isSvg && (!activeFile.binary || activeFile.hunks.length > 0);

  if (activeFile.status === "renamed" && !activeFile.binary && activeFile.hunks.length === 0) {
    if (isSvg && svgMode === "rendered") {
      return (
        <PlacementsProvider file={activeFile}>
          {banner}
          {moveStatusBanner}
          <FileThreadsBlock path={path} />
          <ImageDiffView
            file={activeFile}
            scope={scope}
            session={session}
            svgMode="rendered"
            onSvgModeChange={canToggleRaw ? (mode) => setSvgMode(path, mode) : undefined}
          />
        </PlacementsProvider>
      );
    }
    return (
      <PlacementsProvider file={activeFile}>
        {banner}
        {moveStatusBanner}
        <FileThreadsBlock path={path} />
        {isSvg && canToggleRaw && (
          <div className="svg-raw-toolbar" data-svg-raw-toolbar="">
            <Segmented<SvgDiffViewMode>
              value="raw"
              onValueChange={(mode) => setSvgMode(path, mode)}
              options={SVG_VIEW_OPTIONS}
              size="mini"
              aria-label="SVG diff view"
            />
          </div>
        )}
        <div className="empty renamed-without-changes" data-measurable-body="">
          File renamed without changes
        </div>
      </PlacementsProvider>
    );
  }
  if (isSvg && svgMode === "rendered") {
    return (
      <PlacementsProvider file={activeFile}>
        {banner}
        {moveStatusBanner}
        <FileThreadsBlock path={path} />
        <ImageDiffView
          file={activeFile}
          scope={scope}
          session={session}
          svgMode="rendered"
          onSvgModeChange={canToggleRaw ? (mode) => setSvgMode(path, mode) : undefined}
        />
      </PlacementsProvider>
    );
  }
  if (activeFile.binary) {
    if (isImageFilename(filePath)) {
      return (
        <PlacementsProvider file={activeFile}>
          {banner}
          {moveStatusBanner}
          <FileThreadsBlock path={path} />
          <ImageDiffView
            file={activeFile}
            scope={scope}
            session={session}
            svgMode={isSvg ? svgMode : undefined}
            onSvgModeChange={canToggleRaw ? (mode) => setSvgMode(path, mode) : undefined}
          />
        </PlacementsProvider>
      );
    }
    return (
      <PlacementsProvider file={activeFile}>
        {banner}
        {moveStatusBanner}
        <FileThreadsBlock path={path} />
        <div className="empty">Binary file</div>
      </PlacementsProvider>
    );
  }
  // Past the plain-render threshold, hljs and intraline marks are pure
  // per-line overhead (see lib/largeDiff.ts): render escaped text instead —
  // and the same huge-diff class renders its rows WINDOWED (RowChunk), so
  // the DOM holds only the chunks near the viewport. The rows components own
  // their <tbody> elements (one flat tbody, or one per chunk).
  const lineCount = diffLineCount(activeFile);
  const plain = renderPlain(lineCount);
  const windowed = renderWindowed(lineCount);
  const language = plain ? null : languageFor(path);
  return (
    <BlameGutterContext.Provider value={{ blameMap, active: blameGutterOpen }}>
      <FilePathContext.Provider value={path}>
        <PlacementsProvider file={activeFile}>
          {(shown) => (
            <DiffFileContext.Provider value={shown}>
              <MoveUI.MoveContext.Provider value={moveContextValue}>
                {banner}
                {moveStatusBanner}
                <FileThreadsBlock path={path} />
                {isSvg && canToggleRaw && (
                  <div className="svg-raw-toolbar" data-svg-raw-toolbar="">
                    <Segmented<SvgDiffViewMode>
                      value="raw"
                      onValueChange={(mode) => setSvgMode(path, mode)}
                      options={SVG_VIEW_OPTIONS}
                      size="mini"
                      aria-label="SVG diff view"
                    />
                  </div>
                )}
                <div
                  className="diff-table-wrap"
                  /* Marks a section body as a REAL rendered diff, so the folder
                     view's height cache records only genuine heights — never a
                     loading skeleton's, never a "Load diff" gate bar's. */
                  data-measurable-body=""
                  ref={setCombinedWrapRef}
                  onWheel={(event) => {
                    if (view !== "split" || wrap) return;
                    if (Math.abs(event.deltaX) === 0) return;
                    const target = event.target instanceof HTMLElement ? event.target : null;
                    const cell = target?.closest("td[data-side]");
                    const side =
                      cell?.getAttribute("data-side") ??
                      (event.clientX <
                      (wrapContainerRef.current?.getBoundingClientRect().left ?? 0) + leftColWidth
                        ? "LEFT"
                        : "RIGHT");
                    // Set ONLY the scrollbar position here; its onScroll owns the
                    // --split-scroll-* var. Writing the var here too invalidated
                    // the whole table subtree twice per wheel event.
                    if (side === "LEFT" && leftScrollbarRef.current) {
                      leftScrollbarRef.current.scrollLeft += event.deltaX;
                    } else if (side === "RIGHT" && rightScrollbarRef.current) {
                      rightScrollbarRef.current.scrollLeft += event.deltaX;
                    }
                  }}
                >
                  {plain && (
                    <div className="plain-render-note">
                      Syntax highlighting disabled for this large diff
                    </div>
                  )}
                  <DiffTableWithMarks shown={shown} scope={scope}>
                    <table
                      ref={splitTableRef}
                      className={`diff-table${wrap ? "" : " nowrap"}${view === "split" ? " split" : ""}`}
                    >
                      {view === "split" ? (
                        <SplitColgroup
                          ratio={splitRatio}
                          tableWidthPx={tableWidthPx}
                          blameOpen={blameGutterOpen}
                          colgroupRef={colgroupRef}
                        />
                      ) : (
                        <UnifiedColgroup blameOpen={blameGutterOpen} />
                      )}
                      {view === "split" ? (
                        <SplitRows
                          file={shown}
                          language={language}
                          plain={plain}
                          windowed={windowed}
                          active={active}
                          targetAnchor={targetAnchor}
                        />
                      ) : (
                        <UnifiedRows
                          file={shown}
                          language={language}
                          plain={plain}
                          windowed={windowed}
                          active={active}
                          targetAnchor={targetAnchor}
                        />
                      )}
                    </table>
                  </DiffTableWithMarks>
                  {view === "split" && (
                    <SplitResizeHandle
                      ratio={splitRatio}
                      onLiveRatio={paintSplitRatio}
                      onChange={commitSplitRatio}
                      onReset={() => commitSplitRatio(50)}
                    />
                  )}
                  {view === "split" && !wrap && (
                    <div className="split-scrollbars" data-testid="split-scrollbars">
                      <div
                        className="split-scrollbar left"
                        data-testid="split-scrollbar-left"
                        ref={leftScrollbarRef}
                        style={{ width: leftColWidth }}
                        onScroll={(e) => {
                          wrapContainerRef.current?.style.setProperty(
                            "--split-scroll-left",
                            `${e.currentTarget.scrollLeft}px`,
                          );
                        }}
                      >
                        <div
                          style={{
                            width: Math.max(leftColWidth, GUTTER_WIDTH + splitContentWidths.left),
                            height: 1,
                          }}
                        />
                      </div>
                      <div
                        className="split-scrollbar right"
                        data-testid="split-scrollbar-right"
                        ref={rightScrollbarRef}
                        style={{ width: rightColWidth }}
                        onScroll={(e) => {
                          wrapContainerRef.current?.style.setProperty(
                            "--split-scroll-right",
                            `${e.currentTarget.scrollLeft}px`,
                          );
                        }}
                      >
                        <div
                          style={{
                            width: Math.max(rightColWidth, GUTTER_WIDTH + splitContentWidths.right),
                            height: 1,
                          }}
                        />
                      </div>
                    </div>
                  )}
                </div>
                {activeComparison && !isOpenStale && (
                  <MoveComparison
                    move={activeComparison.move}
                    expectedBase={
                      activeComparison.base ?? appliedMoves?.base ?? movesQuery.data?.base ?? ""
                    }
                    expectedHead={
                      activeComparison.head ?? appliedMoves?.head ?? movesQuery.data?.head ?? ""
                    }
                    onClose={() => setActiveComparison(null)}
                    opener={activeComparison.opener}
                  />
                )}
              </MoveUI.MoveContext.Provider>
            </DiffFileContext.Provider>
          )}
        </PlacementsProvider>
      </FilePathContext.Provider>
    </BlameGutterContext.Provider>
  );
});

/**
 * Diff scroll positions keyed `<prTabKey>|<panelId>|<contentKey>` — so a tab
 * switch (which unmounts the whole PR view) comes back where it left off, AND
 * so does a scope switch: coming back to a commit restores not just the file
 * that scope was left on (`lib/scopeMemory.ts`) but the place in it. The
 * `contentKey` is what the pane is actually rendering (scope, file or folder,
 * context, view), so every one of those gets its own remembered position and
 * changing the context or the view honestly starts from the top of a diff the
 * reader has not seen laid out that way.
 *
 * Plain module state: it must survive unmounts but never needs to trigger
 * renders. Never persisted, so it cannot outlive the session.
 *
 * KNOWN GAP: `contentKey` does not include the head oid, so a Refresh that
 * rewrites the diff under an unchanged (scope, file, context, view) restores the
 * old offset onto new content — the reader lands near where they were rather
 * than exactly there. Keying by head oid would fix it and throw away every
 * position on every refresh, which is the worse trade for the common case (a
 * refresh that changes nothing about the file being read).
 */
import {
  captureContextAnchors,
  copyPanelScrollMemory,
  panelAnchors,
  scrollMemory,
  type CapturedContext,
} from "../lib/panels.ts";
export { copyPanelScrollMemory };

const cssEscape = (s: string): string =>
  typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(s)
    : s.replace(/"/g, '\\"');

const ScopeContextBanner = ({ scope }: { scope: string }): ReactNode => {
  const session = useSession().data;
  const parsed = parseScope(scope);
  const since = parsed?.kind === "since" ? parsed.oid : null;
  if (since !== null) {
    const commit = session?.commits.find((c) => c.oid === since);
    const short = commit?.short ?? since.slice(0, 7);
    return (
      <div className="scope-context-banner">
        <span>
          Showing changes since <strong>{short}</strong> → Latest (HEAD) · Earlier code on left,
          latest on right
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => switchScope("head")}>
          Back to All changes
        </button>
      </div>
    );
  }
  const commit = session?.commits.find((c) => c.oid === scope);
  if (commit && commit.oid !== session?.head) {
    return (
      <div className="scope-context-banner">
        <span>
          Viewing historical commit <strong>{commit.short}</strong>: {commit.subject}
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => switchScope(formatScope({ kind: "since", oid: commit.oid }))}
        >
          Compare with HEAD
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => switchScope("head")}>
          Back to All changes
        </button>
      </div>
    );
  }
  return null;
};

/**
 * One diff view. Inside a PR it is always hosted by a Dockview panel
 * (`panelId` names it, and its file comes from that panel's slot in the
 * store layout); without a `panelId` it follows the active panel — the
 * single-panel behavior, kept for tests.
 */
const DiffTableWithMarks = ({
  shown,
  scope,
  children,
}: {
  shown: DiffFile;
  scope: string;
  children: ReactNode;
}): ReactNode => {
  const { data: marksPayload } = useMarks(scope);
  const session = useSession().data;
  const targetPath = shown.path ?? shown.oldPath ?? "";
  const isReviewed = useMemo(() => {
    if (!session || !targetPath) return false;
    const file =
      fileInScope(session, scope, targetPath) ??
      (shown.oldPath ? fileInScope(session, scope, shown.oldPath) : null);
    return file?.reviewed ?? false;
  }, [session, targetPath, scope, shown.oldPath]);

  const fileCov =
    targetPath && marksPayload?.coverage ? marksPayload.coverage[targetPath] : undefined;

  const coveredNew = useMemo(() => {
    if (fileCov) {
      return new Set(fileCov.newLines);
    }
    if (isReviewed) {
      const adds = new Set<number>();
      for (const h of shown.hunks) {
        for (const l of h.lines) {
          if (l.type === "add" && l.newNumber !== null) adds.add(l.newNumber);
        }
      }
      return adds;
    }
    return new Set<number>();
  }, [isReviewed, shown.hunks, fileCov]);

  const coveredOld = useMemo(() => {
    if (fileCov) {
      return new Set(fileCov.oldLines);
    }
    if (isReviewed) {
      const dels = new Set<number>();
      for (const h of shown.hunks) {
        for (const l of h.lines) {
          if (l.type === "del" && l.oldNumber !== null) dels.add(l.oldNumber);
        }
      }
      return dels;
    }
    return new Set<number>();
  }, [isReviewed, shown.hunks, fileCov]);

  const marksCoverage = useMemo(
    () => ({ coveredNew, coveredOld, path: targetPath }),
    [coveredNew, coveredOld, targetPath],
  );

  return (
    <MarksCoverageContext.Provider value={marksCoverage}>{children}</MarksCoverageContext.Provider>
  );
};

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
  // The tab's collapse overrides stay bounded by the threads its review has.
  const reviewThreads = useReview().data?.threads;
  useEffect(() => {
    if (reviewThreads) pruneThreadCollapse(reviewThreads.map((thread) => thread.id));
  }, [reviewThreads]);
  const view = useUi((state) => state.view);
  const context = useUi(effectiveContext);
  // Subscribed here, not just inside `FileDiffBody`, because both are display
  // preferences that move the reader's content and so must open a scroll
  // correction — see `displayPrefsChanged`.
  const wrapEnabled = useUi((state) => state.wrap);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  // Collapse-all / expand-all changes every thread's height: a display
  // preference like `wrap`, with the same scroll handling.
  const commentsMode = useUi((state) => state.commentsMode);
  const booted = useUi((state) => state.booted);
  // In folder view the sections fetch their own diffs; this query only feeds
  // the single-file scroll gating below. A gated (collapsed) large diff is
  // not fetched here either — FileDiffBody shows its "Load diff" bar instead.
  const gate = useLargeDiffGate(dir === null ? path : null);
  const diff = useDiff(dir === null && !gate.collapsed ? path : null);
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
  const hasContent = dir !== null || file !== null || gate.collapsed;

  // What this pane is rendering right now — the scroll memory's key within the
  // panel. `hasContent` is part of it on purpose: the restore below can only
  // land once the rows exist, and the "n" → "y" flip when the diff arrives is
  // what re-runs it at that moment.
  const navKey = `${scope} ${viewedKey}`;
  const contentKey = `${scope} ${viewedKey} ${context} ${view} ${wrapEnabled ? "w" : "-"} ${
    hideWhitespace ? "s" : "-"
  } ${commentsMode} ${hasContent ? "y" : "n"}`;
  const scrollSlot = `${memoryKey}|${contentKey}`;

  const prevNavKeyRef = useRef(navKey);
  const prevContextRef = useRef(context);
  const prevViewRef = useRef(view);
  const prevWrapRef = useRef(wrapEnabled);
  const prevHideWhitespaceRef = useRef(hideWhitespace);
  const prevCommentsModeRef = useRef(commentsMode);

  /**
   * Whether a DISPLAY PREFERENCE changed — as opposed to the reader navigating
   * somewhere new. Every one of these keeps the same document on screen while
   * moving its content, so each has to hold the reader's place:
   *
   *  - `context`  — reveals or hides context lines (refetches).
   *  - `view`     — rebuilds the table as split or unified.
   *  - `wrap`     — re-wraps every line, so every row changes height.
   *  - `hideWhitespace` — whitespace-only hunks appear or vanish (refetches).
   *  - `commentsMode` — collapse-all / expand-all resizes every thread card.
   *
   * `wrap` and `hideWhitespace` were missing from all of this, and the effect
   * was exactly what you would predict: no anchor was captured before the
   * commit, no correction session opened, and the height observer had no
   * session to extend, so toggling either one simply dropped the reader
   * wherever the new layout happened to put them. Measured on a 900-row split
   * diff: -3,099px for wrap and -3,086px for whitespace.
   */
  const displayPrefsChanged =
    prevContextRef.current !== context ||
    prevViewRef.current !== view ||
    prevWrapRef.current !== wrapEnabled ||
    prevHideWhitespaceRef.current !== hideWhitespace ||
    prevCommentsModeRef.current !== commentsMode;

  /**
   * How long the correction session for the CURRENT cycle should stay open,
   * decided while the `prev*` refs still describe the old state.
   *
   * `context` and `hideWhitespace` both re-key the diff query, so their new
   * rows arrive over the network and in folder view keep arriving section by
   * section — that needs the long window. `view` rebuilds the whole table and
   * is given the same. A `wrap` toggle is a synchronous re-wrap: it is done by
   * the next frame, and a long window would only leave a correction armed
   * across a gesture the reader might start.
   */
  const correctionWindowForCycle = (): number =>
    prevContextRef.current !== context ||
    prevHideWhitespaceRef.current !== hideWhitespace ||
    prevViewRef.current !== view
      ? CONTEXT_CORRECTION_MS
      : LAYOUT_CORRECTION_MS;
  const pendingWindowRef = useRef(CONTEXT_CORRECTION_MS);
  const latestAnchorsRef = useRef<CapturedContext | null>(null);
  /**
   * The file a focused line belongs to, for scoping anchor lookups.
   *
   * In folder view `path` is the active SECTION's file (`activateSection`
   * writes it), which is exactly the file whose gutter the user clicked — and
   * `"SIDE:line"` keys repeat across a folder document, so without this the
   * focus line resolves to whichever mounted section happens to come first.
   */
  const focusSectionPath = path;

  const pendingDisplayPrefCycleRef = useRef<CapturedContext | null>(null);
  /**
   * The anchor the last display change aligned to, and the scroll position that
   * alignment left. A browser scrolls in whole pixels, so a correction that
   * needs a fractional scroll lands up to half a pixel off; capturing afresh
   * from there made every further toggle start from the rounded position, and
   * the error only ever grew (measured: 3px after six collapse-all toggles).
   * While the reader has neither scrolled nor moved the focus since, the next
   * change aims at this same anchor instead, so the error never compounds.
   */
  const carriedCycleRef = useRef<{ saved: CapturedContext; scrollTop: number } | null>(null);
  const lastCapturedScrollTopRef = useRef<number | null>(null);
  /** The scroll delta the last `alignTargetInView` pass had to apply. */
  const lastAlignDeltaRef = useRef(0);

  // Capture the lines in view BEFORE layout commits, whenever a display
  // preference changed on the same document (see `displayPrefsChanged`).
  if (displayPrefsChanged && prevNavKeyRef.current === navKey) {
    const carried = carriedCycleRef.current;
    if (
      !pendingDisplayPrefCycleRef.current &&
      carried !== null &&
      container.current !== null &&
      carried.scrollTop === container.current.scrollTop &&
      carried.saved.focusLine === (active ? useUi.getState().focusLine : null)
    ) {
      pendingWindowRef.current = correctionWindowForCycle();
      pendingDisplayPrefCycleRef.current = carried.saved;
    }
    if (!pendingDisplayPrefCycleRef.current) {
      pendingWindowRef.current = correctionWindowForCycle();
      // The remembered capture is PREFERRED, because the offset has to predate
      // whatever is about to change the geometry — that is the whole point of
      // an anchor, and by the time this render runs the DOM may already have
      // moved.
      //
      // But only if it actually names a row to aim at. Sections mount their
      // rows asynchronously, after the scroll that captured them, and mounting
      // fires no scroll event — so the remembered capture can describe a moment
      // when nothing on screen had rows yet. Reusing one of those left the
      // reconciler with no anchors, or with only a section box that cannot
      // move (an image diff, say); it measured no drift and concluded it was
      // finished, which is how a 192-file folder document ended up ~1000px out
      // on every context change. A bare `visibleSectionPath` is deliberately
      // NOT enough to count as usable, for exactly that reason.
      const remembered = latestAnchorsRef.current;
      const currentFocus = active ? useUi.getState().focusLine : null;
      const usable =
        remembered !== null &&
        // A remembered capture is only usable if it knows about the CURRENT
        // focus. Clicking a line sets `focusLine` and fires no scroll event, so
        // the last capture predates the click and carries `focusLine: null` —
        // reusing it skipped the "keep the focused line put" rule entirely and
        // fell back to preserving the topmost visible row instead. At a wider
        // context the rows between the two expand, so the line the user had
        // just clicked was thrown thousands of pixels down the document. This
        // is the case the user hit.
        remembered.focusLine === currentFocus &&
        (remembered.anchors.length > 0 ||
          (remembered.focusLine !== null &&
            remembered.focusedInView &&
            remembered.focusedOffsetTop !== null));
      pendingDisplayPrefCycleRef.current =
        usable || !container.current
          ? remembered
          : captureContextAnchors(
              container.current,
              active ? useUi.getState().focusLine : null,
              focusSectionPath,
            );
    }
  }

  // Content the reader has been at before comes back where they left it;
  // anything new starts at the top.
  const [scrollKey, setScrollKey] = useState(contentKey);
  useEffect(() => {
    if (scrollKey === contentKey) return;
    const prevNav = prevNavKeyRef.current;
    const prefsChanged = displayPrefsChanged;
    prevNavKeyRef.current = navKey;
    setScrollKey(contentKey);

    // A display-pref cycle on the same document must NOT reset the scroll to 0
    // or restore an old remembered offset — the correction keeps the reader's
    // current lines in view instead. `wrap` and `hideWhitespace` are part of
    // `contentKey` now, so without them here this effect would fire on those
    // toggles and hard-reset the scroll, which is worse than the drift it
    // replaces.
    if (prevNav === navKey && prefsChanged) {
      return;
    }
    // Somewhere new: the last change's anchor describes another document.
    carriedCycleRef.current = null;
    prevContextRef.current = context;
    prevViewRef.current = view;
    prevWrapRef.current = wrapEnabled;
    prevHideWhitespaceRef.current = hideWhitespace;
    prevCommentsModeRef.current = commentsMode;

    if (container.current) {
      container.current.scrollTop = scrollMemory.get(scrollSlot) ?? 0;
      const currentFocus = active ? useUi.getState().focusLine : null;
      if (currentFocus) {
        const target = container.current.querySelector<HTMLElement>(
          `[data-line-key="${currentFocus}"], [data-left-key="${currentFocus}"], [data-right-key="${currentFocus}"]`,
        );
        if (target) {
          target.scrollIntoView({ block: "center" });
        }
      }
    }
  }, [scrollKey, contentKey, scrollSlot, navKey, context, view]);

  // On (re)mount the state above starts equal to `contentKey`, so the effect
  // never fires — restore this slot once the content is up.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !hasContent || !container.current) return;
    restored.current = true;
    const remembered = scrollMemory.get(scrollSlot);
    if (remembered !== undefined) {
      container.current.scrollTop = remembered;
    }
    const currentFocus = active ? useUi.getState().focusLine : null;
    if (currentFocus) {
      const target = container.current.querySelector<HTMLElement>(
        `[data-line-key="${currentFocus}"], [data-left-key="${currentFocus}"], [data-right-key="${currentFocus}"]`,
      );
      if (target) {
        target.scrollIntoView({ block: "center" });
      }
    }
  }, [hasContent, scrollSlot, active]);

  const alignTargetInView = useCallback(
    (saved: CapturedContext): boolean => {
      if (!container.current) return false;
      let targetEl: HTMLElement | null = null;
      let targetOffsetTop: number | null = null;
      let preserveExactOffset = false;

      // 1. Priority: line in focus ONLY IF IT WAS IN VIEW
      const focusTarget = (active ? useUi.getState().focusLine : null) ?? saved.focusLine;
      if (focusTarget && saved.focusedInView && saved.focusedOffsetTop !== null) {
        const selector = saved.focusedSectionPath
          ? `[data-section-path="${cssEscape(saved.focusedSectionPath)}"] [data-line-key="${focusTarget}"], [data-section-path="${cssEscape(saved.focusedSectionPath)}"] [data-left-key="${focusTarget}"], [data-section-path="${cssEscape(saved.focusedSectionPath)}"] [data-right-key="${focusTarget}"]`
          : `[data-line-key="${focusTarget}"], [data-left-key="${focusTarget}"], [data-right-key="${focusTarget}"]`;
        // No unscoped fallback. A `"SIDE:line"` key repeats across a folder
        // document, so widening the search to the whole container would find
        // the same line number in a different FILE and scroll there — the very
        // failure this anchor exists to prevent. If the row is not in its own
        // section yet (its chunk has not mounted), the reconciler simply tries
        // again on the next frame.
        targetEl = container.current.querySelector<HTMLElement>(selector);
        if (targetEl) {
          targetOffsetTop = saved.focusedOffsetTop;
          preserveExactOffset = true;
        }
      }

      // 2. Priority: the thread card the reader was in (see `ThreadAnchor`).
      // Held at its exact offset, unless the card has shrunk so far (a
      // collapse) that it would sit wholly above the viewport there: then its
      // top goes to the viewport top, so the summary is what the reader sees.
      if (!targetEl && saved.thread) {
        const inSection = saved.thread.sectionPath
          ? `[data-section-path="${cssEscape(saved.thread.sectionPath)}"] `
          : "";
        const card = container.current.querySelector<HTMLElement>(
          `${inSection}[data-thread-id="${cssEscape(saved.thread.id)}"]`,
        );
        if (card) {
          targetEl = card;
          const height = card.getBoundingClientRect().height;
          targetOffsetTop = saved.thread.offsetTop + height > 0 ? saved.thread.offsetTop : 0;
          preserveExactOffset = true;
        }
      }

      // 3. Priority: lines that were previously visible in view
      if (!targetEl && saved.anchors.length > 0) {
        for (const anchor of saved.anchors) {
          const selector = anchor.sectionPath
            ? `[data-section-path="${cssEscape(anchor.sectionPath)}"] [data-line-key="${anchor.key}"], [data-section-path="${cssEscape(anchor.sectionPath)}"] [data-left-key="${anchor.key}"], [data-section-path="${cssEscape(anchor.sectionPath)}"] [data-right-key="${anchor.key}"]`
            : `[data-line-key="${anchor.key}"], [data-left-key="${anchor.key}"], [data-right-key="${anchor.key}"]`;
          const candidate = container.current.querySelector<HTMLElement>(selector);
          if (candidate) {
            targetEl = candidate;
            targetOffsetTop = anchor.offsetTop;
            preserveExactOffset = true;
            break;
          }
        }
      }

      // 4. Priority: visible section in Folder View if no code row matched (e.g. section header/placeholder in view)
      if (!targetEl && saved.visibleSectionPath) {
        const sectionEl = container.current.querySelector<HTMLElement>(
          `[data-section-path="${cssEscape(saved.visibleSectionPath)}"]`,
        );
        if (sectionEl) {
          targetEl = sectionEl;
          if (saved.sectionOffsetTop !== null && saved.sectionOffsetTop !== undefined) {
            targetOffsetTop = saved.sectionOffsetTop;
            preserveExactOffset = true;
          }
        }
      }

      // 5. Fallback: line in focus even if previously out of view. Scoped to
      // its own file for the same reason as priority 1 — an unscoped match
      // here scrolled to a same-numbered line in a different file, which in a
      // folder document is a jump of thousands of pixels.
      if (!targetEl && focusTarget) {
        const selector = saved.focusedSectionPath
          ? `[data-section-path="${cssEscape(saved.focusedSectionPath)}"] [data-line-key="${focusTarget}"], [data-section-path="${cssEscape(saved.focusedSectionPath)}"] [data-left-key="${focusTarget}"], [data-section-path="${cssEscape(saved.focusedSectionPath)}"] [data-right-key="${focusTarget}"]`
          : `[data-line-key="${focusTarget}"], [data-left-key="${focusTarget}"], [data-right-key="${focusTarget}"]`;
        targetEl = container.current.querySelector<HTMLElement>(selector);
      }

      if (targetEl) {
        const containerRect = container.current.getBoundingClientRect();
        if (preserveExactOffset && targetOffsetTop !== null && containerRect.height > 0) {
          const newOffset = targetEl.getBoundingClientRect().top - containerRect.top;
          const delta = newOffset - targetOffsetTop;
          container.current.scrollTop += delta;
          // How far this pass had to move things. The reconciler reads it to
          // decide whether the geometry has settled; a residual near zero means
          // the anchor is where it was asked to be and the loop can stop.
          lastAlignDeltaRef.current = delta;
          const afterRect = targetEl.getBoundingClientRect();
          const cRect = container.current.getBoundingClientRect();
          if (afterRect.bottom <= cRect.top || afterRect.top >= cRect.bottom) {
            targetEl.scrollIntoView({ block: "center" });
            lastAlignDeltaRef.current = Infinity;
          }
        } else {
          // No usable geometry (jsdom, a zero-height pane) or no remembered
          // offset: centring is the only meaningful answer, and it is not a
          // measurable correction, so the reconciler must not treat it as
          // convergence evidence either way.
          targetEl.scrollIntoView({ block: "center" });
          lastAlignDeltaRef.current = 0;
        }
        scrollMemory.set(scrollSlot, container.current.scrollTop);
        // Our own write must not read back as a user scroll on the next scroll
        // event. Without this the handler re-captured the anchor from the
        // POST-correction position, so each pass re-based the target it was
        // converging on and repeated corrections drifted.
        lastCapturedScrollTopRef.current = container.current.scrollTop;
        return true;
      }
      lastAlignDeltaRef.current = 0;
      return false;
    },
    [active, scrollSlot],
  );

  // Keep current lines in view when cycling diff context or toggling view mode (split/unified)
  useLayoutEffect(() => {
    if (!container.current || !hasContent) return;

    const isDisplayPrefCycle =
      pendingDisplayPrefCycleRef.current !== null ||
      (displayPrefsChanged && prevNavKeyRef.current === navKey);

    if (isDisplayPrefCycle) {
      const saved = pendingDisplayPrefCycleRef.current ?? latestAnchorsRef.current;
      prevContextRef.current = context;
      prevViewRef.current = view;
      prevWrapRef.current = wrapEnabled;
      prevHideWhitespaceRef.current = hideWhitespace;
      prevCommentsModeRef.current = commentsMode;

      if (saved) {
        const aligned = alignTargetInView(saved);
        carriedCycleRef.current = { saved, scrollTop: container.current.scrollTop };
        if (aligned && dir === null && !diff.isPlaceholderData) {
          pendingDisplayPrefCycleRef.current = null;
        }
      }
    }

    const captured = captureContextAnchors(
      container.current,
      active ? useUi.getState().focusLine : null,
      focusSectionPath,
    );
    latestAnchorsRef.current = captured;
    panelAnchors.set(memoryKey, captured);
    lastCapturedScrollTopRef.current = container.current.scrollTop;
  }, [
    hasContent,
    diff.isPlaceholderData,
    context,
    view,
    active,
    navKey,
    dir,
    alignTargetInView,
    memoryKey,
  ]);

  /**
   * The pane's one scroll-anchor reconciler.
   *
   * Replaces a `MutationObserver` on the whole `.diff` subtree that re-ran
   * `alignTargetInView` on every mutation batch and switched itself off after
   * 400ms of quiet, capped at 2500ms. Two things were wrong with that shape:
   *
   *  - It stopped on a CLOCK, not on being finished. In a folder document at
   *    full context, sections and row chunks keep mounting well past 2.5s, so
   *    the observer disconnected while content above the anchor was still
   *    growing and left the final resting position simply wrong.
   *  - While it ran it was a non-contractive loop: align writes `scrollTop`,
   *    that moves the near set, the observer mounts sections, those are
   *    mutations, which align again — each pass re-deriving its target from a
   *    seconds-old captured offset.
   *
   * This version converges instead. Each pass applies the residual between
   * where the anchor is and where it was, and stops once two consecutive
   * frames need no meaningful correction. Geometry that keeps changing keeps it
   * armed for as long as that takes — which is the point.
   */
  const reconcileFrameRef = useRef<number | null>(null);
  /**
   * Whether a correction pass is already scheduled.
   *
   * Tracked separately from the frame handle because the handle is assigned
   * AFTER `requestAnimationFrame` returns — which, with a synchronous
   * scheduler, is after the callback has already run and cleared it. Keying
   * the "already scheduled" test off the handle therefore left it looking
   * permanently pending and silently dropped every later pass.
   */
  const scheduledRef = useRef(false);
  const quietFramesRef = useRef(0);
  /**
   * True while a correction loop is in flight.
   *
   * Anchor re-capture must be frozen for the duration. A correction writes
   * `scrollTop`, and content mounting under it fires more scroll events, so the
   * scroll handler would re-capture the anchor from the half-corrected position
   * and the loop would then faithfully converge on that — measurably: the
   * focused line was restored correctly, then drifted ~300px and settled there.
   * `alignTargetInView` suppressing its own single write was not enough,
   * because the events that matter arrive on later frames.
   */
  const reconcilingRef = useRef(false);

  /**
   * The open correction SESSION, if any: `until` is when it lapses.
   *
   * Corrections are only ever allowed inside one of these, and only an explicit
   * intent opens one — a context/view cycle, a sidebar/inspector toggle, a pane
   * resize. This gate is the whole reason the session exists.
   *
   * Without it, the content-height observer opened a correction on ANY height
   * change. In folder view, scrolling is itself a height change: the near-set
   * observer mounts and unmounts sections as they pass the viewport. So a fast
   * scroll fed itself — height changes, a correction runs, it writes
   * `scrollTop` back toward an anchor the reader has already left, that moves
   * the near set, more sections mount, the height changes again. The view
   * shook and dragged itself backwards against the scroll; measured, 48 of 50
   * scroll steps were pulled back, by up to 600px.
   *
   * Free scrolling now performs no corrections at all. The observer may only
   * EXTEND a session that an intent already opened, which is what keeps late
   * content (sections still arriving seconds after a context switch) correct.
   */
  const correctionRef = useRef<{ until: number } | null>(null);

  /** Abandon any correction in flight and re-arm normal anchor tracking. */
  const endCorrection = useCallback(() => {
    correctionRef.current = null;
    reconcilingRef.current = false;
    scheduledRef.current = false;
    quietFramesRef.current = 0;
    pendingDisplayPrefCycleRef.current = null;
    if (reconcileFrameRef.current !== null && typeof cancelAnimationFrame !== "undefined") {
      cancelAnimationFrame(reconcileFrameRef.current);
    }
    reconcileFrameRef.current = null;
  }, []);

  const reconcile = useCallback(() => {
    scheduledRef.current = false;
    reconcileFrameRef.current = null;
    const correction = correctionRef.current;
    // The session may have been closed under us by a user scroll, or lapsed.
    if (!correction || now() > correction.until) {
      endCorrection();
      return;
    }
    const saved = pendingDisplayPrefCycleRef.current ?? latestAnchorsRef.current;
    if (!saved || !container.current) {
      endCorrection();
      return;
    }
    const before = container.current.scrollTop;
    alignTargetInView(saved);
    carriedCycleRef.current = { saved, scrollTop: container.current.scrollTop };
    const moved = Math.abs(container.current.scrollTop - before);
    // `Infinity` means the pass gave up on offset preservation and centred the
    // target instead; that is a deliberate jump, not a residual to chase.
    const settled = moved < 1 || lastAlignDeltaRef.current === Infinity;
    quietFramesRef.current = settled ? quietFramesRef.current + 1 : 0;
    if (quietFramesRef.current >= RECONCILE_QUIET_FRAMES) {
      // The loop stops, but the session stays open until it lapses, so a later
      // burst of content — a folder section whose fetch lands seconds after the
      // context switch — can still be corrected for. Re-capture stays frozen
      // meanwhile, so the anchor cannot be re-based onto corrected geometry.
      reconcilingRef.current = false;
      if (reconcileFrameRef.current !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(reconcileFrameRef.current);
      }
      reconcileFrameRef.current = null;
      scheduledRef.current = false;
      return;
    }
    if (typeof requestAnimationFrame !== "undefined") {
      scheduledRef.current = true;
      reconcileFrameRef.current = requestAnimationFrame(reconcile);
    }
  }, [alignTargetInView, endCorrection]);

  /** Schedule a correction pass inside the OPEN session. Coalesced per frame. */
  const runCorrection = useCallback(() => {
    if (!hasContent || !correctionRef.current) return;
    quietFramesRef.current = 0;
    reconcilingRef.current = true;
    if (scheduledRef.current) return;
    if (typeof requestAnimationFrame === "undefined") {
      reconcile();
      return;
    }
    scheduledRef.current = true;
    reconcileFrameRef.current = requestAnimationFrame(reconcile);
  }, [hasContent, reconcile]);

  /**
   * Open a correction session and start correcting.
   *
   * `windowMs` is how long late geometry changes may still be corrected for.
   * A context cycle needs seconds, because folder sections fetch and mount
   * over that long; a pane toggle or resize settles within a frame or two, so
   * its window is short. A user scroll gesture closes the session early
   * regardless — see the cancel handlers on the scroll container.
   */
  const beginCorrection = useCallback(
    (windowMs: number) => {
      if (!hasContent) return;
      correctionRef.current = { until: now() + windowMs };
      runCorrection();
    },
    [hasContent, runCorrection],
  );

  useEffect(
    () => () => {
      if (reconcileFrameRef.current !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(reconcileFrameRef.current);
      }
    },
    [],
  );

  /**
   * `armReconcile` behind a ref, so the observers that drive it install ONCE.
   *
   * `alignTargetInView` depends on `scrollSlot`, which contains `context` — so
   * `armReconcile`'s identity changes on exactly the events the reconciler
   * exists to handle. With the callback in a dependency list, each of those
   * events tore its observers down and rebuilt them, and a rebuilt observer
   * takes the CURRENT size as its baseline. When that re-subscribe landed after
   * the new content had already grown, the growth was folded into the baseline
   * and never reported: the anchor sat ~1000px out with no further correction
   * pass. Caught by driving a 192-file PR in a real browser — whether the
   * correction happened at all came down to the timing of that re-subscribe.
   */
  const armRef = useRef(runCorrection);
  armRef.current = runCorrection;
  const beginRef = useRef(beginCorrection);
  beginRef.current = beginCorrection;
  const endRef = useRef(endCorrection);
  endRef.current = endCorrection;

  // A display-pref cycle (context / view) changes every row in the document,
  // and in folder view the replacement arrives section by section over as long
  // as the fetches take. Arm the reconciler and let it converge.
  useEffect(() => {
    if (!pendingDisplayPrefCycleRef.current) return;
    // The window was chosen when the cycle was captured, while the `prev*`
    // refs still described the old state — a `wrap` toggle settles in a frame,
    // a context or whitespace change keeps arriving over the network.
    beginCorrection(pendingWindowRef.current);
  }, [context, view, wrapEnabled, hideWhitespace, commentsMode, beginCorrection]);

  /**
   * Content-height changes: sections mounting, row chunks mounting, threads
   * expanding, placeholders swapping for real bodies. Any of those can change
   * the height ABOVE the anchor and slide it.
   *
   * A `ResizeObserver` on the document wrapper answers this for a fraction of
   * the cost of the `MutationObserver` it replaces — no `childList`/`subtree`
   * traversal, one coalesced callback per frame — and it catches height changes
   * that are not DOM mutations at all (a re-wrap, an image loading).
   */
  const contentHeightRef = useRef<number | null>(null);
  useEffect(() => {
    const node = container.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      // The container's own `scrollHeight` IS the content height, so read that
      // rather than trusting any one child's box. Observing only
      // `firstElementChild` was wrong: that child is the scope banner whenever
      // one renders (a commit or range scope), in which case the document's
      // growth was never observed at all and late-arriving content could
      // strand the anchor with no correction.
      const next = node.scrollHeight;
      if (contentHeightRef.current === next) return;
      // Baseline in a ref, not a closure variable, so it survives the
      // re-subscribes this effect does — see `armRef`.
      contentHeightRef.current = next;
      // Extend an open session only. A height change on its own is NOT a
      // reason to move the reader: in folder view, scrolling changes the
      // height continuously as sections mount and unmount, and correcting
      // for that fought the scroll (see `correctionRef`).
      if (!correctionRef.current) return;
      armRef.current();
    });
    // Every element child, so the content is covered whatever the pane is
    // rendering — folder document, single-file body, banner above either.
    for (const child of node.children) observer.observe(child);
    return () => observer.disconnect();
  }, [hasContent, dir, path]);

  const panelCount = useUi((state) => state.panels.panels.length);
  const sidebarOpen = useUi((state) => state.sidebarOpen);
  const inspectorOpen = useUi((state) => state.inspector.open);
  const layoutSig = `${panelCount}|${sidebarOpen}|${inspectorOpen}`;
  const prevLayoutSigRef = useRef(layoutSig);

  /**
   * Panel count, sidebar, inspector: a discrete layout change that resizes this
   * pane. Align immediately (the width is already in the DOM by the time a
   * layout effect runs, so this pass is correct for the frame), THEN arm the
   * reconciler.
   *
   * The arming is the fix for the folder-view case. This effect used to be the
   * whole story, and it fires before the near-set observer has recomputed for
   * the new viewport — so milliseconds later the observer swapped sections
   * above the anchor between placeholders and real bodies, the content above
   * changed height, and the anchor slid. Nothing corrected it, because the
   * mutation-chasing loop was armed only for context/view cycles, never for a
   * pane toggle. That is exactly the reported "positioning doesn't work when
   * opening/closing panes".
   */
  useLayoutEffect(() => {
    if (!container.current || !hasContent) return;
    if (prevLayoutSigRef.current === layoutSig) return;
    prevLayoutSigRef.current = layoutSig;
    const saved = latestAnchorsRef.current;
    if (saved) {
      alignTargetInView(saved);
      beginCorrection(LAYOUT_CORRECTION_MS);
    } else {
      const currentFocus = active ? useUi.getState().focusLine : null;
      if (currentFocus) {
        const target = container.current.querySelector<HTMLElement>(
          `[data-line-key="${currentFocus}"], [data-left-key="${currentFocus}"], [data-right-key="${currentFocus}"]`,
        );
        if (target) {
          target.scrollIntoView({ block: "center" });
        }
      }
    }
  }, [layoutSig, hasContent, active, alignTargetInView, beginCorrection]);

  // When active single-file diff content renders, if a focusLine is set, keep it centered in view
  useEffect(() => {
    if (!active || !file || !container.current || dir !== null) return;
    const currentFocus = useUi.getState().focusLine;
    if (!currentFocus) return;
    const target = container.current.querySelector<HTMLElement>(
      `[data-line-key="${currentFocus}"], [data-left-key="${currentFocus}"], [data-right-key="${currentFocus}"]`,
    );
    if (target) {
      target.scrollIntoView({ block: "center" });
    }
  }, [active, file, dir]);

  // Any "jump to a line" action (`jumpToNote`, `jumpToPendingComment`,
  // `jumpToSearchResult`) sets `flashLine` after switching to this line's
  // file/scope; once that line's row has actually rendered, scroll it into
  // view. Only the active panel reacts — an inactive split showing the same
  // file must not steal the scroll. A search jump to a `context`/`repo`
  // result also widens the diff context first (see `jumpToSearchResult`) so
  // the row exists at all — an add/del row always does, regardless of context.
  /**
   * Re-capture the scroll anchor whenever the focused line changes.
   *
   * Clicking a gutter number sets `focusLine` (`beginLineSelection`) and fires
   * no scroll event, so the last capture — taken on the previous scroll — knows
   * nothing about it. Everything that later tries to hold the reader's place
   * reads that capture: the context-cycle path and the sidebar/inspector
   * `layoutSig` path both did, so both fell back to preserving the topmost
   * visible ROW instead of the clicked line. At a wider context the rows
   * between the two expand, and the line the user had just clicked ended up
   * ~1000-3500px away. Refreshing here means the anchor always knows the
   * current focus, and it is captured while the geometry is still the
   * pre-change one, which is what an anchor has to be.
   */
  const focusedLine = useUi((state) => (active ? state.focusLine : null));
  useEffect(() => {
    if (!container.current || !hasContent) return;
    const captured = captureContextAnchors(container.current, focusedLine, focusSectionPath);
    latestAnchorsRef.current = captured;
    panelAnchors.set(memoryKey, captured);
  }, [focusedLine, focusSectionPath, hasContent, memoryKey]);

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
    if (target) {
      target.scrollIntoView({ block: "center" });
    } else toast("Target line not visible");
  }, [flashLine, active, file]);

  useEffect(() => {
    return () => {
      cleanupGutterDrag();
    };
  }, []);

  const targetAnchor =
    (active ? useUi.getState().focusLine : null) ??
    pendingDisplayPrefCycleRef.current?.focusLine ??
    pendingDisplayPrefCycleRef.current?.anchors[0]?.key ??
    latestAnchorsRef.current?.focusLine ??
    latestAnchorsRef.current?.anchors[0]?.key ??
    null;

  const onAlign = useCallback(() => {
    const saved = latestAnchorsRef.current;
    if (saved) {
      alignTargetInView(saved);
    } else {
      const currentFocus = active ? useUi.getState().focusLine : null;
      if (currentFocus && container.current) {
        const target = container.current.querySelector<HTMLElement>(
          `[data-line-key="${currentFocus}"], [data-left-key="${currentFocus}"], [data-right-key="${currentFocus}"]`,
        );
        if (target) {
          target.scrollIntoView({ block: "center" });
        }
      }
    }
  }, [active, alignTargetInView]);

  /**
   * Width-driven realignment, for the whole pane, once per resize.
   *
   * This replaces a per-section effect that fired `onAlign` from inside every
   * mounted `FileDiffBody` whenever its own measured table width changed. In a
   * folder document that meant N `alignTargetInView` passes per resize frame —
   * N whole-document `querySelector` sweeps and N `scrollTop` writes competing
   * inside a single frame, each one invalidating the layout the next was about
   * to read. One observer on the scroll container answers the same question
   * once, and it also covers the cases the per-section version missed: unified
   * view (which has no measured width at all) and a pane that resizes without
   * any section remeasuring.
   *
   * Width matters here even in unified view because `wrap` defaults to on
   * (`store.ts`), so a narrower pane genuinely re-wraps — and re-heights — every
   * line above the viewport. That is why this cannot be dropped once section
   * heights are honest: the correction is permanent infrastructure, not a
   * transitional patch.
   */
  const paneWidthRef = useRef<number | null>(null);
  const onAlignRef = useRef(onAlign);
  onAlignRef.current = onAlign;
  useEffect(() => {
    const node = container.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      // Height-only changes are the document growing under us as sections and
      // chunks mount; those are the scroll-anchor reconciler's business, not a
      // relayout of the lines themselves.
      if (next === undefined || paneWidthRef.current === next) return;
      const first = paneWidthRef.current === null;
      paneWidthRef.current = next;
      // The first measurement is just this pane learning its own size; there
      // is nothing to hold in place yet, and opening a session for it would
      // correct against an anchor captured before anything rendered.
      if (first) return;
      onAlignRef.current();
      // A width change is a real intent (a drag, a dock split, a window
      // resize): it re-wraps every line, so the reader's place must be held.
      beginRef.current(LAYOUT_CORRECTION_MS);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const body = (): ReactNode => {
    if (session.isError) {
      return (
        <div className="empty">
          {session.error instanceof Error ? session.error.message : String(session.error)}
        </div>
      );
    }
    if (!booted) return null;
    if (dir !== null) {
      return (
        <>
          <ScopeContextBanner scope={scope} />
          <FolderDiff dir={dir} active={active} panelId={panelId} />
        </>
      );
    }
    if (!path) return <div className="empty">Select a file</div>;
    return (
      <>
        <ScopeContextBanner scope={scope} />
        <FileDiffBody
          path={path}
          active={active}
          targetAnchor={targetAnchor}
          loading={<KrakenLoadingLine text="Loading diff…" className="empty" />}
        />
      </>
    );
  };

  return (
    <PanelIdContext.Provider value={panelId}>
      <div
        className="diff"
        ref={container}
        /**
         * A scroll GESTURE always wins over a correction in flight.
         *
         * These are the inputs that mean "I am driving the scroll now": the
         * wheel, a touch drag, a scrollbar/middle-click press. Without this, a
         * correction session opened by a context switch could still be settling
         * when the reader starts scrolling, and it would drag them back toward
         * an anchor they had deliberately left. `onScroll` is deliberately NOT
         * one of these — a correction writes `scrollTop` and so fires it too,
         * which would cancel the very session doing the work.
         */
        onWheelCapture={() => endRef.current()}
        onTouchStartCapture={() => endRef.current()}
        onPointerDownCapture={() => {
          endRef.current();
          if (panelId && useUi.getState().panels.active !== panelId && dir === null) {
            setActivePanel(panelId);
          }
        }}
        onClickCapture={() => {
          if (panelId && useUi.getState().panels.active !== panelId && dir === null) {
            setActivePanel(panelId);
          }
        }}
        onScroll={(event) => {
          const scrollTop = event.currentTarget.scrollTop;
          scrollMemory.set(scrollSlot, scrollTop);
          // A scroll once the correction session has lapsed is the reader's
          // own, even without a wheel/touch/pointer gesture (the keyboard, a
          // find-in-page jump). A folder document keeps the last cycle's
          // capture until a later pass notices the lapse, and a capture left
          // behind here would pin the NEXT display change to where the reader
          // used to be: measured, a wrap toggle after a keyboard scroll threw
          // the reader 3,254px back. End the session so this scroll re-captures.
          const correction = correctionRef.current;
          if (pendingDisplayPrefCycleRef.current && (!correction || now() > correction.until)) {
            endRef.current();
          }
          if (
            container.current &&
            !pendingDisplayPrefCycleRef.current &&
            // Never re-baseline the anchor from a position the reconciler is
            // still in the middle of correcting — see `reconcilingRef`.
            !reconcilingRef.current &&
            lastCapturedScrollTopRef.current !== scrollTop
          ) {
            lastCapturedScrollTopRef.current = scrollTop;
            const captured = captureContextAnchors(
              container.current,
              active ? useUi.getState().focusLine : null,
              focusSectionPath,
            );
            latestAnchorsRef.current = captured;
            panelAnchors.set(memoryKey, captured);
          }
        }}
      >
        <DiffScrollerContext.Provider value={container}>{body()}</DiffScrollerContext.Provider>
      </div>
    </PanelIdContext.Provider>
  );
};
