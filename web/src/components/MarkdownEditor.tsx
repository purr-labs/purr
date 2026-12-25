// The shared Write/Preview markdown editor — GitHub's own comment-box
// pattern, reused verbatim by every composer in the app (the diff view's new
// comment, reply, and edit boxes; the conversation reply; the review bar's
// overall comment; and the inbox's reply box). See the module doc in
// `MentionAutocomplete.tsx` for why THAT hook owns its own textarea ref
// rather than accepting one — this component follows the same shape: it
// renders the actual `<textarea>` itself (so its own ref, the toolbar's
// selection surgery, and the mention hook's native listeners all target the
// exact same node) and takes the caller's ref as `mentionRef` to compose in.
//
// Preview renders through the EXACT SAME `markdown()` pipeline every posted
// comment goes through (see `../markdown.ts`) — not a second parser, not a
// different escaping path. That's the whole point: what you see in Preview
// is byte-for-byte what you'd see after posting. It also inherits that
// pipeline's XSS safety for free — there is no new `dangerouslySetInnerHTML`
// sink here, just the one `RenderedMarkdown`-style leaf already proven safe
// by every rendered comment.
//
// Mention hovercards (`useMentionHovercards` in `Hovercard.tsx`) are
// deliberately NOT wired into the preview: that delegation attaches a
// container-level pointer/focus listener and does its own profile
// prefetch-on-hover bookkeeping — real cost for a box that's live-editing
// (every keystroke re-renders the preview) and gets discarded the moment the
// tab flips back to Write or the draft is sent. `CommentBody` (the posted
// comment renderer) is the right place for that; a draft preview isn't.

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Bold, Code, Diff, ImagePlus, Italic, Link, List, Quote } from "lucide-react";
import { cx, sva } from "styled-system/css";

import { IconButton, Segmented, Tooltip } from "@/ui";
import { markdownBlock, type MarkdownFence } from "../markdown.ts";
import { useFootnoteBlock } from "../lib/useFootnoteBlock.ts";
import { useFenceHighlight } from "../lib/useFenceHighlight.ts";
import { registerWriteTab } from "../lib/editorFocus.ts";
import { applyLink, prefixLines, wrapCode, wrapSelection } from "../lib/markdownEditing.ts";
import { hasSuggestion, insertSuggestion } from "../lib/suggestions.ts";
import { useCommentRepo, useMentionUrlResolver } from "../queries.ts";
import { useMintedRender } from "../queries/assetUrls.ts";
import { useMarkdownImages } from "./MarkdownImages.tsx";
import { usePrIncarnation } from "../queries/acting.ts";
import { useReadScope } from "../lib/readScope.tsx";
import { openLightbox } from "../store.ts";
import { SuggestionBody, useSuggestionAnchor } from "./SuggestionDiff.tsx";
import { matchesShortcut, withShortcut, type ShortcutId } from "../lib/shortcuts.ts";
import { useWebUrl } from "../queries/auth.ts";

type Tab = "write" | "preview";

const PREVIEW_HIGHLIGHT_DELAY_MS = 500;
const EMPTY_FENCES: readonly MarkdownFence[] = [];

const mdEditorRecipe = sva({
  slots: [
    "root",
    "toolbarRow",
    "toolbar",
    "body",
    "textarea",
    "preview",
    "previewEmpty",
    "hiddenInput",
  ],
  base: {
    root: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    toolbarRow: {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      justifyContent: "space-between",
      rowGap: "2",
      columnGap: "4",
    },
    toolbar: {
      display: "flex",
      flexWrap: "wrap",
      gap: "1",
    },
    body: {
      display: "block",
    },
    textarea: {
      width: "full",
      minHeight: "[68px]",
      font: "[inherit]",
      borderRadius: "control",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      background: "bg",
      color: "text",
      paddingBlock: "3",
      paddingInline: "4",
      resize: "vertical",
    },
    preview: {
      width: "full",
      boxSizing: "border-box",
      borderRadius: "control",
      minHeight: "[68px]",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      background: "bg",
      color: "text",
      paddingBlock: "3",
      paddingInline: "4",
      overflow: "auto",
    },
    previewEmpty: {
      color: "text.muted",
      fontStyle: "italic",
    },
    hiddenInput: {
      display: "none",
    },
  },
  variants: {
    editorSize: {
      compact: {
        textarea: { minHeight: "[60px]" },
        preview: { minHeight: "[60px]" },
      },
      default: {},
      tall: {
        textarea: { minHeight: "[160px]" },
        preview: { minHeight: "[160px]" },
      },
    },
    previewing: {
      true: {
        textarea: { display: "none" },
      },
      false: {},
    },
  },
  defaultVariants: {
    editorSize: "default",
    previewing: false,
  },
});

/** Composes any number of refs (callback or object) onto one node — same
 * pattern as `Tooltip.tsx`'s `composeRefs`, duplicated locally rather than
 * exported from there since that one is typed for generic elements and this
 * one only ever needs to compose textarea refs. */
const composeRefs =
  (...refs: ReadonlyArray<Ref<HTMLTextAreaElement> | undefined>) =>
  (node: HTMLTextAreaElement | null): void => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === "function") ref(node);
      else ref.current = node;
    }
  };

interface ToolbarAction {
  /** The button's icon; `title` is its accessible name and tooltip. */
  icon: ReactNode;
  title: string;
  /** Canonical shortcut ID (`lib/shortcuts.ts`), scoped to this editor in Write mode. */
  shortcutId?: ShortcutId;
  apply: (
    value: string,
    start: number,
    end: number,
  ) => { value: string; selectionStart: number; selectionEnd: number };
}

const getToolbarActions = (): ToolbarAction[] => [
  {
    icon: <Bold size={14} aria-hidden="true" />,
    title: withShortcut("Bold", "editor.bold"),
    shortcutId: "editor.bold",
    apply: (value, start, end) => wrapSelection(value, start, end, "**", "**", "bold text"),
  },
  {
    icon: <Italic size={14} aria-hidden="true" />,
    title: withShortcut("Italic", "editor.italic"),
    shortcutId: "editor.italic",
    apply: (value, start, end) => wrapSelection(value, start, end, "_", "_", "italic text"),
  },
  {
    icon: <Code size={14} aria-hidden="true" />,
    title: "Code",
    apply: (value, start, end) => wrapCode(value, start, end),
  },
  {
    icon: <Link size={14} aria-hidden="true" />,
    title: "Link",
    apply: (value, start, end) => applyLink(value, start, end),
  },
  {
    icon: <Quote size={14} aria-hidden="true" />,
    title: "Quote",
    apply: (value, start, end) => prefixLines(value, start, end, "> "),
  },
  {
    icon: <List size={14} aria-hidden="true" />,
    title: "Bullet list",
    apply: (value, start, end) => prefixLines(value, start, end, "- "),
  },
];

/** The "Suggest a change" toolbar button, present only when the composer knows
 * which line range it is commenting on (see `SuggestionAnchor` in
 * `SuggestionDiff.tsx`) — GitHub offers it in exactly the same places. */
const SUGGEST_ICON = <Diff size={14} aria-hidden="true" />;

const suggestAction = (lines: readonly string[]): ToolbarAction => ({
  icon: SUGGEST_ICON,
  title: "Suggest a change",
  apply: (value, start, end) => insertSuggestion(value, start, end, lines),
});

export interface MarkdownEditorProps {
  /** Uncontrolled initial content — same convention as the plain textareas this replaces. */
  defaultValue?: string;
  placeholder?: string;
  autoFocus?: boolean;
  /** Locks the textarea, disables toolbar/tab buttons, and ignores paste/drop while posting. */
  readOnly?: boolean;
  /** Composed onto the textarea alongside this component's own ref — pass a mention hook's `ref` here. */
  mentionRef?: (node: HTMLTextAreaElement | null) => void;
  /** Rendered right after the textarea, e.g. the mention hook's `popup` (fixed-positioned, so placement here doesn't matter). */
  after?: ReactNode;
  /**
   * Attached to the whole editor (tabs + toolbar + textarea/preview), not
   * just the textarea: clicking Preview moves focus onto that tab button, so
   * a handler scoped to the textarea alone would go dead the moment Preview
   * opens — every composer's ⌘↵-submit and Escape-cancel needs to keep
   * working whichever tab is showing. Called after this editor's own
   * shortcut handling (⌘B/⌘I/⌘K, write mode only), so a caller's Escape/⌘↵
   * still fires exactly as before.
   */
  /** Canonical `⌘↵` / `Ctrl+Enter` submit callback (`editor.submit` in `lib/shortcuts.ts`). */
  onSubmit?: () => void;
  /** Canonical `Escape` cancel/dismiss callback, run across both Write and Preview tabs. */
  onCancel?: () => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onBlur?: (event: ReactFocusEvent<HTMLTextAreaElement>) => void;
  /** Called on each edit typed into the textarea, not on the toolbar's own. */
  onInput?: () => void;
  onPaste?: (event: ReactClipboardEvent<HTMLTextAreaElement>) => void;
  /**
   * Forwarded to the textarea alongside `onPaste` — together these three are
   * the attachment hook's surface (`useAttachmentPaste`), which needs the drop
   * pair as well as the paste to catch dragged-in images. `onDragOver` must
   * reach the real textarea for the drop to fire at all, which is why these
   * are plumbed through rather than attached to a wrapper.
   */
  onDrop?: (event: ReactDragEvent<HTMLTextAreaElement>) => void;
  onDragOver?: (event: ReactDragEvent<HTMLTextAreaElement>) => void;
  "aria-label"?: string;
  /** Callback to attach files when user clicks the image/attach button or drops files. */
  attachFiles?: (files: File[] | FileList) => void;
  /** Minimum height preset for the textarea and preview box. */
  editorSize?: "compact" | "default" | "tall";
}

const handlePreviewClick = (e: React.MouseEvent<HTMLDivElement>): void => {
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

/**
 * GitHub-style Write/Preview comment editor: a segmented tab pair, a compact
 * formatting toolbar (selection-aware, cursor restored after each action),
 * and a Preview pane rendered through the app's one real markdown pipeline.
 * The textarea stays mounted (just hidden, not unmounted) while Preview is
 * showing — an uncontrolled composer's draft lives entirely in the DOM node,
 * and unmounting it would discard whatever wasn't yet reflected in state.
 */
export const MarkdownEditor = ({
  defaultValue = "",
  placeholder,
  autoFocus,
  readOnly = false,
  mentionRef,
  after,
  onSubmit,
  onCancel,
  onKeyDown,
  onBlur,
  onInput,
  onPaste,
  onDrop,
  onDragOver,
  "aria-label": ariaLabel,
  attachFiles,
  editorSize = "default",
}: MarkdownEditorProps): ReactNode => {
  const resolveMentionUrl = useMentionUrlResolver();
  const repo = useCommentRepo();
  const webUrl = useWebUrl();
  const anchor = useSuggestionAnchor();
  // A draft was read from no answer: its images mint under the PR's current incarnation,
  // which only the PR's acting answer moves.
  const scope = useReadScope();
  const incarnation = usePrIncarnation(scope.kind === "pr" ? scope.pr : null);
  const [tab, setTab] = useState<Tab>("write");
  const classes = mdEditorRecipe({ editorSize, previewing: tab === "preview" });
  // A plain counter, not a value mirror: bumping it just forces a re-render,
  // so Preview always reads `nodeRef.current.value` FRESH at render time
  // rather than trusting a cached copy that could go stale. The textarea is
  // uncontrolled and several things mutate `node.value` directly without any
  // React event at all (the mention hook's `accept`, the attachment hook's
  // upload-settled swap) — a one-way mirror kept in sync only at specific
  // event callbacks (`onChange`, a "resync on Preview click" special case)
  // is exactly the kind of thing that keeps re-going stale as more direct-
  // mutation paths get added later; reading the node itself has no such
  // second source of truth to drift from.
  const [, bumpRevision] = useState(0);
  const nodeRef = useRef<HTMLTextAreaElement | null>(null);
  const didPlaceInitialCaretRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (didPlaceInitialCaretRef.current) return;
    didPlaceInitialCaretRef.current = true;
    const node = nodeRef.current;
    if (!node || !autoFocus) return;
    node.focus();
    const end = node.value.length;
    if (end > 0) {
      node.setSelectionRange(end, end);
    }
  }, [autoFocus]);
  const toolbarActions = getToolbarActions();
  const actions =
    anchor && anchor.lines.length > 0
      ? [...toolbarActions, suggestAction(anchor.lines)]
      : toolbarActions;
  const liveText = nodeRef.current?.value ?? defaultValue;
  const isPlainPreview = tab === "preview" && Boolean(liveText.trim()) && !hasSuggestion(liveText);
  const { footnoteDocId, followFootnote } = useFootnoteBlock();
  const mintedPreview = useMintedRender(
    (resolveImageUrl) =>
      isPlainPreview
        ? markdownBlock(liveText, footnoteDocId, resolveMentionUrl, resolveImageUrl, repo, webUrl)
        : { html: "", fences: EMPTY_FENCES },
    [isPlainPreview, liveText, footnoteDocId, resolveMentionUrl, repo, webUrl],
    incarnation,
    // A draft: never sent to GitHub to render.
    "unpublished",
  );
  const renderedPreview = mintedPreview.rendered;
  const previewHtml = useMemo(() => ({ __html: renderedPreview.html }), [renderedPreview.html]);
  const fenceHighlighters = useFenceHighlight(previewRef, renderedPreview.fences, previewHtml, {
    delayMs: PREVIEW_HIGHLIGHT_DELAY_MS,
  });
  const imageNotices = useMarkdownImages(previewRef, previewHtml, mintedPreview);

  const applyToolbar = (action: ToolbarAction): void => {
    const node = nodeRef.current;
    if (!node) return;
    const start = node.selectionStart ?? node.value.length;
    const end = node.selectionEnd ?? node.value.length;
    const result = action.apply(node.value, start, end);
    node.value = result.value;
    node.selectionStart = result.selectionStart;
    node.selectionEnd = result.selectionEnd;
    node.focus();
    bumpRevision((tick) => tick + 1);
  };

  // Attached to the OUTER container, not the textarea: Preview moves focus
  // onto the Preview tab button, and the textarea itself is unfocusable
  // (`display: none`) while it's showing — a handler scoped to the textarea
  // alone would never see a keydown fired from there, silently dropping
  // every composer's ⌘↵-submit and Escape-cancel the instant Preview opens.
  // Attaching here instead means it fires no matter which descendant
  // (textarea, a toolbar button, a tab button) currently has focus, via
  // ordinary DOM bubbling — the mention popup's own native listener (see
  // `MentionAutocomplete.tsx`) still pre-empts it exactly as before, since
  // that listener sits on the textarea node itself and calls
  // `stopPropagation` before the event ever bubbles this far up.
  const handleContainerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!readOnly && tab === "write") {
      const action = toolbarActions.find(
        (candidate) =>
          candidate.shortcutId !== undefined && matchesShortcut(event, candidate.shortcutId),
      );
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        applyToolbar(action);
        return;
      }
    }
    if (onSubmit && matchesShortcut(event, "editor.submit")) {
      event.preventDefault();
      event.stopPropagation();
      onSubmit();
      return;
    }
    if (onCancel && event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    onKeyDown?.(event);
  };

  return (
    <div data-md-editor="" className={classes.root} onKeyDown={handleContainerKeyDown}>
      <div data-md-editor-toolbar-row="" className={classes.toolbarRow}>
        <Segmented<Tab>
          value={tab}
          onValueChange={setTab}
          aria-label="Write or preview"
          itemRole="button"
          options={[
            { value: "write", label: "Write", disabled: readOnly },
            { value: "preview", label: "Preview", disabled: readOnly },
          ]}
        />
        {tab === "write" && (
          <div className={classes.toolbar} role="toolbar" aria-label="Formatting">
            {actions.map((action) => (
              <Tooltip key={action.title} content={action.title}>
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon={action.icon}
                  aria-label={action.title}
                  disabled={readOnly}
                  onClick={() => applyToolbar(action)}
                />
              </Tooltip>
            ))}
            {attachFiles && (
              <>
                <Tooltip content="Attach an image or file">
                  <IconButton
                    variant="ghost"
                    size="sm"
                    icon={<ImagePlus size={14} aria-hidden="true" />}
                    aria-label="Attach an image or file"
                    disabled={readOnly}
                    onClick={() => {
                      if (!readOnly) fileInputRef.current?.click();
                    }}
                  />
                </Tooltip>
                <input
                  type="file"
                  ref={fileInputRef}
                  multiple
                  accept="image/*,application/pdf,.zip,.csv,.txt"
                  className={classes.hiddenInput}
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      attachFiles(e.target.files);
                      e.target.value = "";
                    }
                  }}
                />
              </>
            )}
          </div>
        )}
      </div>
      <div className={classes.body}>
        <textarea
          className={classes.textarea}
          defaultValue={defaultValue}
          placeholder={placeholder}
          autoFocus={autoFocus}
          readOnly={readOnly}
          aria-label={ariaLabel}
          ref={composeRefs(mentionRef, (node) => {
            nodeRef.current = node;
            if (node) registerWriteTab(node, () => setTab("write"));
          })}
          onChange={() => bumpRevision((tick) => tick + 1)}
          onBlur={onBlur}
          onInput={onInput}
          onPaste={readOnly ? undefined : onPaste}
          onDrop={readOnly ? undefined : onDrop}
          onDragOver={readOnly ? undefined : onDragOver}
        />
        {tab === "preview" &&
          (liveText.trim() ? (
            hasSuggestion(liveText) ? (
              // A draft containing a ```suggestion fence previews as the same
              // mini diff the posted comment will render (`SuggestionBody` runs
              // the prose through the very same `markdown()`), so "what you see
              // is what you get" holds for suggestions too. No `url`: there is
              // nothing to apply on github.com until it's posted.
              <div data-md-editor-preview="" className={classes.preview}>
                <SuggestionBody
                  text={liveText}
                  incarnation={incarnation}
                  source="unpublished"
                  anchor={anchor}
                  className="comment-body"
                  delayMs={PREVIEW_HIGHLIGHT_DELAY_MS}
                />
              </div>
            ) : (
              <>
                <div
                  ref={previewRef}
                  data-md-editor-preview=""
                  className={cx(classes.preview, "comment-body")}
                  // See the module doc above: `markdown()` is the same pipeline
                  // every posted comment renders through — no new sink.
                  dangerouslySetInnerHTML={previewHtml}
                  onClick={(event) => {
                    if (!followFootnote(event, previewRef.current)) handlePreviewClick(event);
                  }}
                />
                {fenceHighlighters}
                {imageNotices}
              </>
            )
          ) : (
            <div data-md-editor-preview="" className={cx(classes.preview, classes.previewEmpty)}>
              Nothing to preview
            </div>
          ))}
        {after}
      </div>
    </div>
  );
};
