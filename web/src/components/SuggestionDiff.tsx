// Renders GitHub's ```suggestion blocks: the mini diff (the anchored range's
// current text as removed rows, the block's content as added rows) and the
// comment-body wrapper that interleaves those blocks with the prose around
// them. Parsing lives in `../lib/suggestions.ts`; this file is only DOM.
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
// A suggestion's content is TEXT: every added/removed line goes into a `<td>`
// as a React child, never through `dangerouslySetInnerHTML`, no markdown pass
// and no syntax highlighting. The only `dangerouslySetInnerHTML` here is the
// prose segments' `markdown()` — the same pipeline (and the same escaping)
// every comment body already rendered through.
//
// ── The missing "Commit suggestion" button ─────────────────────────────────
// Deliberate: see the module doc in `../lib/suggestions.ts`. Applying a
// suggestion has no public GitHub API, so purr would have to push to the PR's
// head branch — deferred. Instead of a dead button, the block's footer links
// the comment on github.com (where the real button lives) with a tooltip
// saying so, and says nothing at all when the comment has no URL yet (a
// pending or offline-outbox comment, which github.com couldn't act on either).

import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";

import { markdown } from "../markdown.ts";
import { useFenceHighlight } from "../lib/useFenceHighlight.ts";
import { parseComment } from "../lib/suggestions.ts";
import { useCommentRepo, useImageUrlResolver, useMentionUrlResolver } from "../queries.ts";
import { Tooltip } from "./Tooltip.tsx";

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
}

const SuggestionAnchorContext = createContext<SuggestionAnchor | null>(null);

export const SuggestionAnchorProvider = SuggestionAnchorContext.Provider;

export const useSuggestionAnchor = (): SuggestionAnchor | null =>
  useContext(SuggestionAnchorContext);

/** One prose segment, with the same memoized-`__html` care as `DiffPane`'s
 * `RenderedMarkdown` (a fresh `{ __html }` object every render makes React
 * tear down and rebuild every child node, breaking mention hovercards). */
const ProseSegment = ({ text, delayMs }: { text: string; delayMs?: number }): ReactNode => {
  const resolveMentionUrl = useMentionUrlResolver();
  const resolveImageUrl = useImageUrlResolver();
  const repo = useCommentRepo();
  const rendered = useMemo(
    () => markdown(text, resolveMentionUrl, resolveImageUrl, repo),
    [text, resolveMentionUrl, resolveImageUrl, repo],
  );
  const html = useMemo(() => ({ __html: rendered.html }), [rendered.html]);
  const proseRef = useRef<HTMLDivElement | null>(null);
  const fenceHighlighters = useFenceHighlight(proseRef, rendered.fences, html, { delayMs });
  return (
    <>
      <div ref={proseRef} className="comment-prose" dangerouslySetInnerHTML={html} />
      {fenceHighlighters}
    </>
  );
};

const Row = ({
  kind,
  number,
  text,
}: {
  kind: "del" | "add";
  number: number | null;
  text: string;
}): ReactNode => (
  <tr className={`excerpt-${kind}`}>
    <td className="excerpt-num">{number ?? ""}</td>
    <td className="excerpt-sign">{kind === "add" ? "+" : "−"}</td>
    {/* Text, always — never markdown, never HTML. */}
    <td className="excerpt-code">{text}</td>
  </tr>
);

export interface SuggestionDiffProps {
  /** The anchored range's CURRENT text — the removed side. Empty when purr
   * can't resolve the range (an outdated thread whose line is gone at head, or
   * a range the loaded diff covers only partially): the block then shows only
   * what's proposed. Callers must pass the range CONTIGUOUSLY or not at all —
   * see `firstLine`. */
  removed: readonly string[];
  /** The suggestion's replacement lines. Empty means "delete the range". */
  added: readonly string[];
  /** The first line number of the anchored range. The removed rows are numbered
   * `firstLine + index`, which is only correct because `removed` is guaranteed
   * to be the range's every line in order (`rangeText`'s `complete`); a gappy
   * range arrives here as an empty `removed` instead of a mis-numbered one. */
  firstLine?: number | null;
  /** The comment's canonical GitHub URL, for the "apply on github.com" note. */
  url?: string | null;
}

/**
 * One suggestion block as a mini diff, GitHub's own shape: a "Suggested
 * change" header, the anchored range as removed rows, the proposal as added
 * rows.
 */
export const SuggestionDiff = ({
  removed,
  added,
  firstLine = null,
  url = null,
}: SuggestionDiffProps): ReactNode => (
  <div className="suggestion">
    <div className="suggestion-head">Suggested change</div>
    <table className="suggestion-diff">
      <tbody>
        {removed.map((text, index) => (
          // Both sides are read-only snapshots of one render; duplicate lines
          // are legitimate, so the index is the only stable key available.
          <Row
            key={`del-${index}`}
            kind="del"
            number={firstLine === null ? null : firstLine + index}
            text={text}
          />
        ))}
        {added.map((text, index) => (
          <Row key={`add-${index}`} kind="add" number={null} text={text} />
        ))}
      </tbody>
    </table>
    {added.length === 0 && (
      <div className="suggestion-note">
        {removed.length === 0
          ? // No removed side to point at, so the copy can't claim "the line(s)
            // above" — all that's honest here is what the block itself says.
            "An empty suggestion — it proposes removing the commented line(s), which purr can't show here."
          : "Suggests deleting the line(s) above."}
      </div>
    )}
    {url && (
      <div className="suggestion-note">
        <Tooltip content="purr can't commit suggestions — GitHub has no API for it. Open the comment on github.com to apply this one.">
          <a href={url} target="_blank" rel="noreferrer">
            Apply on github.com
          </a>
        </Tooltip>
      </div>
    )}
  </div>
);

export interface SuggestionBodyProps {
  /** The raw comment body — must contain at least one suggestion block. */
  text: string;
  /** The anchored range's current text (see `SuggestionDiffProps.removed`). */
  removed: readonly string[];
  firstLine?: number | null;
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
  removed,
  firstLine = null,
  url = null,
  containerRef,
  className = "comment-body",
  delayMs,
}: SuggestionBodyProps): ReactNode => {
  const segments = useMemo(() => parseComment(text), [text]);
  return (
    <div ref={containerRef} className={className}>
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          <ProseSegment key={index} text={segment.text} delayMs={delayMs} />
        ) : (
          <SuggestionDiff
            key={index}
            removed={removed}
            added={segment.lines}
            firstLine={firstLine}
            url={url}
          />
        ),
      )}
    </div>
  );
};
