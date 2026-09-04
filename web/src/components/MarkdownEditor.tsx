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
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";

import { markdown } from "../markdown.ts";
import { applyLink, prefixLines, wrapSelection } from "../lib/markdownEditing.ts";
import { hasSuggestion, insertSuggestion } from "../lib/suggestions.ts";
import { SuggestionBody } from "./SuggestionDiff.tsx";
import { Tooltip } from "./Tooltip.tsx";

type Tab = "write" | "preview";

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
  label: string;
  title: string;
  /** ⌘/Ctrl + this key also fires the action, scoped to this textarea's own
   * keydown handler (never a document-level listener) — pressing it anywhere
   * else in the app does nothing. */
  shortcutKey?: string;
  apply: (
    value: string,
    start: number,
    end: number,
  ) => { value: string; selectionStart: number; selectionEnd: number };
}

const TOOLBAR_ACTIONS: ToolbarAction[] = [
  {
    label: "B",
    title: "Bold (⌘B)",
    shortcutKey: "b",
    apply: (value, start, end) => wrapSelection(value, start, end, "**", "**", "bold text"),
  },
  {
    label: "I",
    title: "Italic (⌘I)",
    shortcutKey: "i",
    apply: (value, start, end) => wrapSelection(value, start, end, "_", "_", "italic text"),
  },
  {
    label: "</>",
    title: "Code",
    apply: (value, start, end) => wrapSelection(value, start, end, "`", "`", "code"),
  },
  {
    label: "🔗",
    title: "Link (⌘K)",
    shortcutKey: "k",
    apply: (value, start, end) => applyLink(value, start, end),
  },
  {
    label: "❝",
    title: "Quote",
    apply: (value, start, end) => prefixLines(value, start, end, "> "),
  },
  {
    label: "•",
    title: "Bullet list",
    apply: (value, start, end) => prefixLines(value, start, end, "- "),
  },
];

/** The "Suggest a change" toolbar button, present only when the composer knows
 * which line range it is commenting on (see `SuggestionAnchor` in
 * `SuggestionDiff.tsx`) — GitHub offers it in exactly the same places. */
const suggestAction = (lines: readonly string[]): ToolbarAction => ({
  label: "±",
  title: "Suggest a change",
  apply: (value, start, end) => insertSuggestion(value, start, end, lines),
});

export interface MarkdownEditorProps {
  /** Uncontrolled initial content — same convention as the plain textareas this replaces. */
  defaultValue?: string;
  placeholder?: string;
  autoFocus?: boolean;
  /** Composed onto the textarea alongside this component's own ref — pass a mention hook's `ref` here. */
  mentionRef?: (node: HTMLTextAreaElement | null) => void;
  /** Rendered right after the textarea, e.g. the mention hook's `popup` (fixed-positioned, so placement here doesn't matter). */
  after?: ReactNode;
  /** Forwarded to the textarea; called after this editor's own shortcut handling, so a caller's Escape/⌘↵ keeps working untouched. */
  onKeyDown?: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  onBlur?: (event: ReactFocusEvent<HTMLTextAreaElement>) => void;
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
  /**
   * The CURRENT text of the line range this composer comments on. Given (and
   * non-empty), the toolbar grows a "Suggest a change" button that inserts a
   * ```suggestion fence prefilled with these exact lines, and Preview renders
   * any suggestion block as the same mini diff a posted comment shows — with
   * these lines as its removed side.
   */
  suggestion?: readonly string[];
  "aria-label"?: string;
}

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
  mentionRef,
  after,
  onKeyDown,
  onBlur,
  onPaste,
  onDrop,
  onDragOver,
  suggestion,
  "aria-label": ariaLabel,
}: MarkdownEditorProps): ReactNode => {
  const [tab, setTab] = useState<Tab>("write");
  // Mirrors the (uncontrolled) textarea's value, kept in sync via `onChange`
  // — needed only to render Preview and to gate its "nothing to preview"
  // placeholder; the textarea itself is never a controlled input (its
  // `value` prop is never set), so typing performance and caret/undo
  // behavior stay exactly what they were before this component existed.
  const [text, setText] = useState(defaultValue);
  const nodeRef = useRef<HTMLTextAreaElement | null>(null);
  const actions =
    suggestion && suggestion.length > 0
      ? [...TOOLBAR_ACTIONS, suggestAction(suggestion)]
      : TOOLBAR_ACTIONS;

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
    setText(result.value);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.metaKey || event.ctrlKey) {
      const action = TOOLBAR_ACTIONS.find(
        (candidate) => candidate.shortcutKey === event.key.toLowerCase(),
      );
      if (action) {
        event.preventDefault();
        applyToolbar(action);
        return;
      }
    }
    onKeyDown?.(event);
  };

  return (
    <div className="md-editor">
      <div className="md-editor-tabs" role="group" aria-label="Write or preview">
        <button
          type="button"
          className="btn btn-toggle md-editor-tab"
          aria-pressed={tab === "write"}
          onClick={() => setTab("write")}
        >
          Write
        </button>
        <button
          type="button"
          className="btn btn-toggle md-editor-tab"
          aria-pressed={tab === "preview"}
          onClick={() => {
            // Re-syncs from the textarea's live value rather than trusting
            // the mirrored `text` state alone: the mention hook's `accept`
            // (picking a suggestion) writes `node.value` directly without
            // dispatching an `input`/`change` event, so `text` can lag one
            // pick behind right up until the next real keystroke — this
            // catches it the moment Preview is actually opened.
            if (nodeRef.current) setText(nodeRef.current.value);
            setTab("preview");
          }}
        >
          Preview
        </button>
      </div>
      {tab === "write" && (
        <div className="md-editor-toolbar" role="toolbar" aria-label="Formatting">
          {actions.map((action) => (
            <Tooltip key={action.label} content={action.title}>
              <button
                type="button"
                className="btn md-editor-toolbar-btn"
                aria-label={action.title}
                onClick={() => applyToolbar(action)}
              >
                {action.label}
              </button>
            </Tooltip>
          ))}
        </div>
      )}
      <div className="md-editor-body">
        <textarea
          className={tab === "preview" ? "md-editor-hidden" : undefined}
          defaultValue={defaultValue}
          placeholder={placeholder}
          autoFocus={autoFocus}
          aria-label={ariaLabel}
          ref={composeRefs(mentionRef, (node) => {
            nodeRef.current = node;
          })}
          onChange={(event: ReactChangeEvent<HTMLTextAreaElement>) => setText(event.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={onBlur}
          onPaste={onPaste}
          onDrop={onDrop}
          onDragOver={onDragOver}
        />
        {tab === "preview" &&
          (text.trim() ? (
            hasSuggestion(text) ? (
              // A draft containing a ```suggestion fence previews as the same
              // mini diff the posted comment will render (`SuggestionBody` runs
              // the prose through the very same `markdown()`), so "what you see
              // is what you get" holds for suggestions too. No `url`: there is
              // nothing to apply on github.com until it's posted.
              <SuggestionBody
                text={text}
                removed={suggestion ?? []}
                className="md-editor-preview comment-body"
              />
            ) : (
              <div
                className="md-editor-preview comment-body"
                // See the module doc above: `markdown()` is the same pipeline
                // every posted comment renders through — no new sink.
                dangerouslySetInnerHTML={{ __html: markdown(text) }}
              />
            )
          ) : (
            <div className="md-editor-preview md-editor-preview-empty">Nothing to preview</div>
          ))}
        {after}
      </div>
    </div>
  );
};
