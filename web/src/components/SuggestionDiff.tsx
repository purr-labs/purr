// Renders GitHub's ```suggestion blocks: the mini diff (the anchored range's
// current text as removed rows, the block's content as added rows) and the
// comment-body wrapper that interleaves those blocks with the prose around
// them. Parsing lives in `../lib/suggestions.ts`.
//
// ── Why its own table instead of the inbox's excerpt renderer ──────────────
// `InboxPanel.tsx`'s `ExcerptView` looked like the natural reuse, but it is a
// query-bound component, not a table: it takes a THREAD, fires
// `useExcerptDiff`, resolves the file, slices a window around the anchor, and
// renders `DiffLine`s that each carry an old AND a new number. A suggestion's
// added rows are not `DiffLine`s and have no line numbers at all (they don't
// exist in any revision yet), and the rows shown are the exact anchored range,
// not a ±3-line window — so there was no seam to reuse without turning
// `ExcerptView` into a props-heavy renderer for a second, differently-shaped
// caller. What IS shared is the visual language: this table reuses the
// excerpt's own CSS (`.inbox-excerpt` and its `excerpt-*` cell/row classes,
// extended to `.suggestion-diff` in styles.css), so the two read as one
// system and stay in sync through the same theme tokens as the diff table.
//
// ── XSS ───────────────────────────────────────────────────────────────────
// A suggestion's lines are code, never markdown. Escaped text (`escapeHtml`)
// renders first; when server syntax highlighting arrives — removed rows from
// the file's per-blob highlight query (`useBlobHighlight`), added rows from the
// snippets route (`useSnippetHighlight`) in the file's language (`languageFor`)
// — the highlighted HTML replaces it. Every line's HTML, escaped fallback and
// server `<span class="hl-*">` markup alike, passes through `sanitizeHtml`
// (`../lib/sanitizeHtml.ts`) before `dangerouslySetInnerHTML`, alongside the
// prose segments' `markdown()` output.
//
// ── The missing "Commit suggestion" button ─────────────────────────────────
// Deliberate: see the module doc in `../lib/suggestions.ts`. Applying a
// suggestion has no public GitHub API, so purr would have to push to the PR's
// head branch — deferred. Instead of a dead button, the block's footer links
// the comment on GitHub (where the real button lives) with a tooltip
// saying so, and says nothing at all when the comment has no URL yet (a
// pending or offline-outbox comment, which GitHub couldn't act on either).

import { createContext, memo, useContext, useMemo, useRef, type ReactNode } from "react";
import type { ContentSource } from "@purr/api-types";
import { escapeHtml, escapeHtmlWithSwatches, languageFor } from "@purr/highlight";
import { css, cva, cx, sva } from "styled-system/css";
import { button } from "styled-system/recipes";

import { markdownBlock } from "../markdown.ts";
import { useFootnoteBlock } from "../lib/useFootnoteBlock.ts";
import { sanitizeHtml } from "../lib/sanitizeHtml.ts";
import { lineHtml, useBlobHighlight } from "../lib/useBlobHighlight.ts";
import { useFenceHighlight } from "../lib/useFenceHighlight.ts";
import { useSnippetHighlight } from "../lib/useSnippetHighlight.ts";
import { parseComment } from "../lib/suggestions.ts";
import { useCommentRepo, useMentionUrlResolver, type HighlightSide } from "../queries.ts";
import { Tooltip } from "./Tooltip.tsx";
import { useWebUrl } from "../queries/auth.ts";
import { useMintedRender } from "../queries/assetUrls.ts";
import { useMarkdownImages } from "./MarkdownImages.tsx";

export const suggestionRecipe = sva({
  slots: ["root", "head", "table", "note", "num", "sign", "code"],
  base: {
    root: {
      display: "flex",
      flexDirection: "column",
      gap: "1",
    },
    head: {
      fontSize: "small",
      fontWeight: "semibold",
      color: "text.muted",
      paddingBlock: "1",
      paddingInline: "0",
    },
    table: {
      width: "full",
      borderCollapse: "collapse",
      fontFamily: "mono",
      fontSize: "small",
      lineHeight: "[1.5]",
      background: "bg",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border.muted",
      borderRadius: "control",
      "& :where(td)": {
        paddingBlock: "0",
        paddingInline: "3",
        whiteSpace: "pre",
        borderStyle: "none",
      },
      "& .hl-section, & .hl-strong, & .hl-emphasis": {
        fontWeight: "normal",
        fontStyle: "normal",
      },
    },
    note: {
      fontSize: "small",
      color: "text.muted",
      paddingBlock: "1",
      paddingInline: "0",
    },
    num: {
      color: "text.muted",
      textAlign: "right",
      userSelect: "none",
      minWidth: "[2.5em]",
    },
    sign: {
      userSelect: "none",
      width: "[1em]",
      paddingBlock: "0",
      paddingInline: "1",
    },
    code: {
      width: "full",
      overflow: "hidden",
      textOverflow: "ellipsis",
    },
  },
});

const suggestionClasses = suggestionRecipe();

const suggestionRowRecipe = cva({
  base: {},
  variants: {
    kind: {
      add: {
        "& [data-excerpt-code]": {
          background: "add.bg",
        },
        "& [data-excerpt-num], & [data-excerpt-sign]": {
          background: "add.gutter",
        },
      },
      del: {
        "& [data-excerpt-code]": {
          background: "del.bg",
        },
        "& [data-excerpt-num], & [data-excerpt-sign]": {
          background: "del.gutter",
        },
      },
    },
  },
});

const proseSegmentClass = css({
  "& > :first-child": {
    // oxlint-disable-next-line @pandacss/no-margin-properties -- strip outer margin on markdown prose between suggestion blocks
    marginBlockStart: "0",
  },
  "& > :last-child": {
    // oxlint-disable-next-line @pandacss/no-margin-properties -- strip outer margin on markdown prose between suggestion blocks
    marginBlockEnd: "0",
  },
});

const suggestionBodyClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const applyLinkClass = css({
  textDecoration: "none",
});

/**
 * The line range a suggestion in scope would replace, with its current text —
 * the removed side of every mini diff below, and what the composer's "Suggest
 * a change" button prefills. A context rather than props because the two ends
 * are far apart: the range is known where the DIFF is (a thread card inside
 * the diff table, the inbox's excerpt query, the composer's target), while the
 * consumers are the comment renderer and the markdown editor, several
 * components down. `lines` empty means "purr can't resolve the range here"
 * (an outdated thread, a conversation comment, a diff hunk not loaded) — the
 * renderer then shows only the proposal, and no compose affordance is offered.
 */
export interface SuggestionAnchor {
  lines: readonly string[];
  /** The range's first line number, for the removed rows' gutter. */
  firstLine: number | null;
  /** The anchored side's blob identity, for highlighting removed rows. */
  side?: HighlightSide | null;
  /** The anchored file's path, for highlighting added rows in the file's language. */
  path?: string | null;
}

const SuggestionAnchorContext = createContext<SuggestionAnchor | null>(null);

export const SuggestionAnchorProvider = SuggestionAnchorContext.Provider;

export const useSuggestionAnchor = (): SuggestionAnchor | null =>
  useContext(SuggestionAnchorContext);

/** One prose segment, with the same memoized-`__html` care as `DiffPane`'s
 * `RenderedMarkdown` (a fresh `{ __html }` object every render makes React
 * tear down and rebuild every child node, breaking mention hovercards). */
const ProseSegment = ({
  text,
  incarnation,
  source,
  delayMs,
}: {
  text: string;
  incarnation: string | null | undefined;
  source: ContentSource;
  delayMs?: number;
}): ReactNode => {
  const resolveMentionUrl = useMentionUrlResolver();
  const repo = useCommentRepo();
  const webUrl = useWebUrl();
  const { footnoteDocId, followFootnote } = useFootnoteBlock();
  const minted = useMintedRender(
    (resolveImageUrl) =>
      markdownBlock(text, footnoteDocId, resolveMentionUrl, resolveImageUrl, repo, webUrl),
    [text, footnoteDocId, resolveMentionUrl, repo, webUrl],
    incarnation,
    source,
  );
  const { rendered } = minted;
  const html = useMemo(() => ({ __html: rendered.html }), [rendered.html]);
  const proseRef = useRef<HTMLDivElement | null>(null);
  const fenceHighlighters = useFenceHighlight(proseRef, rendered.fences, html, { delayMs });
  const imageNotices = useMarkdownImages(proseRef, html, minted);
  return (
    <>
      <div
        ref={proseRef}
        data-suggestion-prose=""
        className={proseSegmentClass}
        dangerouslySetInnerHTML={html}
        onClick={(event) => {
          followFootnote(event, proseRef.current);
        }}
      />
      {fenceHighlighters}
      {imageNotices}
    </>
  );
};

const Row = memo(function Row({
  kind,
  number,
  html,
}: {
  kind: "del" | "add";
  number: number | null;
  html: string;
}): ReactNode {
  const innerHtml = useMemo(() => ({ __html: html }), [html]);
  return (
    <tr data-row-kind={kind} className={suggestionRowRecipe({ kind })}>
      <td data-excerpt-num="" className={suggestionClasses.num}>
        {number ?? ""}
      </td>
      <td data-excerpt-sign="" className={suggestionClasses.sign}>
        {kind === "add" ? "+" : "−"}
      </td>
      {/* Never markdown: escaped text first, then sanitized server highlight spans. */}
      <td
        data-excerpt-code=""
        className={suggestionClasses.code}
        dangerouslySetInnerHTML={innerHtml}
      />
    </tr>
  );
});

export interface SuggestionDiffProps {
  /** The anchored range's current text, first line number, and file/blob
   * identity — the removed side. Null or empty `lines` when purr can't
   * resolve the range (an outdated thread whose line is gone at head, or a
   * range the loaded diff covers only partially): the block then shows only
   * what's proposed. Callers must pass the range CONTIGUOUSLY or not at all —
   * the removed rows are numbered `firstLine + index` (`rangeText`'s
   * `complete`; a gappy range arrives here as an empty `lines` instead of a
   * mis-numbered one). */
  anchor?: SuggestionAnchor | null;
  /** The suggestion's replacement lines. Empty means "delete the range". */
  added: readonly string[];
  /** The comment's canonical GitHub URL, for the "Apply on GitHub" note. */
  url?: string | null;
  /** Debounce before requesting snippet highlighting (used by editor preview). */
  delayMs?: number;
}

const EMPTY_LINES: readonly string[] = [];

/**
 * One suggestion block as a mini diff, GitHub's own shape: a "Suggested
 * change" header, the anchored range as removed rows, the proposal as added
 * rows.
 */
export const SuggestionDiff = ({
  anchor = null,
  added,
  url = null,
  delayMs,
}: SuggestionDiffProps): ReactNode => {
  const removed = anchor?.lines ?? EMPTY_LINES;
  const firstLine = anchor?.firstLine ?? null;
  const side = anchor?.side ?? null;
  const path = anchor?.path ?? side?.path ?? null;
  const removedLines = useBlobHighlight(removed.length > 0 && firstLine !== null ? side : null);
  const language = useMemo(() => languageFor(path), [path]);
  const addedText = useMemo(() => added.join("\n"), [added]);
  const addedLines = useSnippetHighlight(added.length > 0 ? language : null, addedText, {
    delayMs,
  });
  const removedHtml = useMemo(
    () =>
      removed.map((text, index) => {
        const number = firstLine === null ? null : firstLine + index;
        return sanitizeHtml(lineHtml(removedLines, number, text, path));
      }),
    [removed, firstLine, removedLines, path],
  );
  const addedHtml = useMemo(
    () =>
      added.map((text, index) => {
        const raw = addedLines?.[index];
        return sanitizeHtml(
          raw ?? (language !== null ? escapeHtml(text) : escapeHtmlWithSwatches(text)),
        );
      }),
    [added, addedLines, language],
  );
  return (
    <div data-suggestion="" className={suggestionClasses.root}>
      <div data-suggestion-head="" className={suggestionClasses.head}>
        Suggested change
      </div>
      <table data-suggestion-diff="" className={suggestionClasses.table}>
        <tbody>
          {removedHtml.map((html, index) => (
            // Both sides are read-only snapshots of one render; duplicate lines
            // are legitimate, so the index is the only stable key available.
            <Row
              key={`del-${index}`}
              kind="del"
              number={firstLine === null ? null : firstLine + index}
              html={html}
            />
          ))}
          {addedHtml.map((html, index) => (
            <Row key={`add-${index}`} kind="add" number={null} html={html} />
          ))}
        </tbody>
      </table>
      {added.length === 0 && (
        <div data-suggestion-note="" className={suggestionClasses.note}>
          {removed.length === 0
            ? // No removed side to point at, so the copy can't claim "the line(s)
              // above" — all that's honest here is what the block itself says.
              "An empty suggestion — it proposes removing the commented line(s), which purr can't show here."
            : "Suggests deleting the line(s) above."}
        </div>
      )}
      {url && (
        <div data-suggestion-note="" className={suggestionClasses.note}>
          <Tooltip content="purr can't commit suggestions — GitHub has no API for it. Open the comment on GitHub to apply this one.">
            <a
              className={cx(button({ variant: "ghost", size: "sm" }), applyLinkClass)}
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              Apply on GitHub
            </a>
          </Tooltip>
        </div>
      )}
    </div>
  );
};

export interface SuggestionBodyProps {
  /** The raw comment body — must contain at least one suggestion block. */
  text: string;
  /** The binding incarnation `text` was read under, or the PR's current one for a draft. */
  incarnation: string | null | undefined;
  /** Whether GitHub already has `text` as shown (`ContentSource`). */
  source: ContentSource;
  /** The anchored range this comment's suggestions replace (see `SuggestionDiffProps.anchor`). */
  anchor?: SuggestionAnchor | null;
  url?: string | null;
  /** Placed on the WRAPPER, not on each prose fragment: the mention-hovercard
   * delegation in `Hovercard.tsx` is container-level, so one wrapper covers
   * every `a.mention-link` across all segments. */
  containerRef?: (node: HTMLElement | null) => void;
  className?: string;
  delayMs?: number;
}

/**
 * A comment body that contains suggestion blocks: prose segments through the
 * usual markdown pipeline, each suggestion as a mini diff, in source order.
 */
export const SuggestionBody = ({
  text,
  incarnation,
  source,
  anchor = null,
  url = null,
  containerRef,
  className = "comment-body",
  delayMs,
}: SuggestionBodyProps): ReactNode => {
  const segments = useMemo(() => parseComment(text), [text]);
  return (
    <div ref={containerRef} data-suggestion-body="" className={cx(suggestionBodyClass, className)}>
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          <ProseSegment
            key={index}
            text={segment.text}
            incarnation={incarnation}
            source={source}
            delayMs={delayMs}
          />
        ) : (
          <SuggestionDiff
            key={index}
            anchor={anchor}
            added={segment.lines}
            url={url}
            delayMs={delayMs}
          />
        ),
      )}
    </div>
  );
};
