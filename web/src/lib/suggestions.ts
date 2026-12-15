// Pure logic for GitHub's ```suggestion blocks: splitting a comment body into
// prose and suggestion segments (the render side), pulling the CURRENT text of
// a thread's anchored line range out of a parsed diff, and building the fenced
// block a composer prefills (the author side). No DOM, no React — see
// `components/SuggestionDiff.tsx` for the rendering and `MarkdownEditor.tsx`
// for the toolbar action.
//
// ── GitHub's semantics, as implemented here ────────────────────────────────
// A review comment may contain any number of fenced blocks whose info string
// is exactly `suggestion`. Each one proposes a replacement for the ENTIRE
// line range the comment is anchored to — a single line, or `startLine..line`
// for a multi-line thread — with the fence's content, one line per line.
//
//   * The newline immediately before the closing fence is the fence's own
//     delimiter, NOT part of the suggestion: "```suggestion\nfoo\n```"
//     suggests exactly one line, `foo`. A blank line kept before the closing
//     fence therefore IS meaningful — "```suggestion\nfoo\n\n```" suggests
//     two lines (`foo` and an empty one), which is how you propose adding a
//     trailing blank line.
//   * An EMPTY suggestion ("```suggestion\n```") is legal and means
//     "delete the anchored range" — zero replacement lines, not one empty one.
//   * An UNCLOSED fence is not a suggestion at all. GitHub only recognizes a
//     complete fenced block, and so do we: the text stays in the prose
//     segment and renders exactly as it did before this module existed.
//   * A plain ```code fence (or any other info string) is never a suggestion.
//     The info string is matched CASE-SENSITIVELY, like GitHub: ```SUGGESTION
//     is an ordinary code block, not a proposal.
//   * LINE ENDINGS: github.com's own comment box submits CRLF, so most
//     suggestions written on the web arrive as "```suggestion\r\n…". Every
//     line ending is normalized to LF once, at the split below — before that,
//     a trailing `\r` rode along on every line and defeated the fence regexes
//     (`.` doesn't match `\r`), so purr rendered incoming suggestions as raw
//     backticks and only recognized the ones it had written itself.
//   * An indented fence's content is DEDENTED by the opener's own indentation
//     (CommonMark), so "   ```suggestion\n   foo\n   ```" suggests `foo`, not
//     `   foo` — otherwise purr would show, and prefill, spurious leading
//     spaces.
//
// ── What is deliberately NOT here: applying one ────────────────────────────
// GitHub renders a "Commit suggestion" button next to each block. purr has no
// equivalent, on purpose — but the reason is narrower than it first appears,
// and it is worth stating precisely so the next reader does not re-derive a
// dead end.
//
// There is indeed no API that *applies a suggestion*: committing one is a
// web-UI-only mutation, confirmed by introspecting the full GraphQL mutation
// list (nothing matches; `applyPendingIssueSuggestions` is about issue labels
// and assignees) and by the REST pulls/comments surface, which has no such
// endpoint.
//
// What is NOT true is that purr would therefore have to shell out to
// `git apply` and push. The `createCommitOnBranch` mutation takes a branch,
// `fileChanges`, a message, and an `expectedHeadOid` — a server-side commit
// with optimistic-concurrency protection against a racing push, and no local
// git operations at all. The mechanical objection is gone.
//
// What remains is purely a product decision: applying a suggestion means purr
// writes a commit to someone's PR branch on their behalf. That is deferred,
// not blocked. The renderer instead links the comment on github.com, where the
// button lives. See `SuggestionDiff.tsx`.

import type { DiffFile, DiffLine, Side } from "@purr/api-types";

import { lineTextOn } from "./diff.ts";
import type { EditResult } from "./markdownEditing.ts";

/** One piece of a comment body: prose (markdown) or one suggestion block. */
export type CommentSegment =
  | { kind: "text"; text: string }
  /** The block's replacement lines — empty means "delete the anchored range". */
  | { kind: "suggestion"; lines: string[] };

/**
 * A fence opener: up to three spaces of indentation (CommonMark's limit,
 * captured so the block's content can be dedented by it), three or more
 * backticks or tildes, then the info string. Backtick fences may not contain a
 * backtick in their info string (CommonMark), which is what keeps an inline
 * `` `code` `` span on the same line from being read as one.
 */
const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})[ \t]*(.*)$/;

/**
 * Every line ending normalized to LF, and the ONE place that happens. Doing it
 * at the split (rather than patching the fence regexes) is what keeps `\r` out
 * of the closer scan, the info-string comparison, AND the replacement text a
 * suggestion emits — a `\r` surviving into the last of those would be silently
 * carried into what purr shows as the proposed line.
 */
const splitLines = (body: string): string[] => body.split(/\r\n|\r|\n/);

/** Is `info` the suggestion info string? Trailing whitespace is tolerated (as
 * GitHub does), but CASE IS NOT: github.com treats ```SUGGESTION as an
 * ordinary code block, and so must purr — otherwise a shouty code fence turns
 * into a proposed change nobody wrote. Anything else (`suggestion js`
 * included) is an ordinary code block too. */
const isSuggestionInfo = (info: string): boolean => info.trim() === "suggestion";

/** A fence closer for `marker`: same character, at least as many of them, nothing else. */
const closesFence = (line: string, marker: string): boolean => {
  const match = FENCE_OPEN.exec(line);
  if (!match) return false;
  const [, , fence = "", info = ""] = match;
  return fence[0] === marker[0] && fence.length >= marker.length && info.trim() === "";
};

/**
 * Strips up to `indent` leading spaces from one content line — CommonMark's
 * rule for an indented fenced block. Up to, not exactly: a content line
 * indented LESS than its opener keeps whatever it has rather than losing real
 * characters.
 */
const dedent = (line: string, indent: number): string => {
  let cut = 0;
  while (cut < indent && line[cut] === " ") cut++;
  return line.slice(cut);
};

/** Drops a segment's leading/trailing blank lines. Applied only to prose that
 * ABUTS a suggestion block: the separator lines around a fence belong to the
 * block's layout, not to the prose, and left in they render as stray `<br>`s.
 * A body with no suggestion in it is never touched (see `parseComment`). */
const trimBlankLines = (text: string): string => text.replace(/^\n+|\n+$/g, "");

/**
 * Splits a comment body into prose and suggestion segments, in order.
 *
 * Line endings are normalized to LF (see `splitLines`); apart from that, a
 * body with NO suggestion block comes back as a single `text` segment holding
 * it verbatim — blank lines, unclosed fences and all — which is both the
 * caller's cue to keep its existing render path and a promise that nothing
 * about an ordinary comment is rewritten on the way through here. Only when a
 * suggestion IS present does the prose around it get its blank edges trimmed.
 * A body that is nothing but a suggestion has no `text` segment at all, and a
 * blank (or empty) body has no segments.
 */
export const parseComment = (body: string | null | undefined): CommentSegment[] => {
  const lines = splitLines(body ?? "");
  const segments: CommentSegment[] = [];
  let prose: string[] = [];
  const flush = (): void => {
    const text = prose.join("\n");
    prose = [];
    if (text.trim() !== "") segments.push({ kind: "text", text });
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const open = FENCE_OPEN.exec(line);
    if (!open) {
      prose.push(line);
      continue;
    }
    const indent = (open[1] ?? "").length;
    const marker = open[2]!;
    const info = open[3] ?? "";
    let close = -1;
    for (let scan = index + 1; scan < lines.length; scan++) {
      if (closesFence(lines[scan]!, marker)) {
        close = scan;
        break;
      }
    }
    if (close === -1) {
      // Unclosed: not a fenced block at all as far as GitHub is concerned.
      // Everything from here on is prose, verbatim.
      prose.push(...lines.slice(index));
      break;
    }
    if (isSuggestionInfo(info)) {
      flush();
      segments.push({
        kind: "suggestion",
        lines: lines.slice(index + 1, close).map((content) => dedent(content, indent)),
      });
    } else {
      // Some other fenced block (```ts, ```, ~~~sh …): prose, untouched, so
      // it keeps rendering as a plain code block.
      prose.push(...lines.slice(index, close + 1));
    }
    index = close;
  }
  flush();
  // No suggestion anywhere: hand the body back verbatim (normalized endings
  // only). Trimming here would silently eat blank lines an ordinary comment —
  // or an unclosed fence's contents — is entitled to keep.
  if (!segments.some((segment) => segment.kind === "suggestion")) {
    const text = lines.join("\n");
    return text.trim() === "" ? [] : [{ kind: "text", text }];
  }
  return segments.map((segment) =>
    segment.kind === "text" ? { kind: "text", text: trimBlankLines(segment.text) } : segment,
  );
};

/** Does this body contain at least one suggestion block? */
export const hasSuggestion = (body: string | null | undefined): boolean =>
  parseComment(body).some((segment) => segment.kind === "suggestion");

/** The line number a diff row carries on `side` (RIGHT = new, LEFT = old). */
const sideNumber = (row: DiffLine, side: Side): number | null =>
  side === "RIGHT" ? row.newNumber : row.oldNumber;

/**
 * What `rangeText` found for a line range: the text it holds, plus whether that
 * is the WHOLE range.
 *
 * `complete` exists because a suggestion replaces the entire anchored range on
 * GitHub's side, whatever purr managed to display. A diff we hold covers a
 * range only in hunks: `lib/lineSelection.ts` constrains a gutter selection to
 * one file and one side but NOT to one hunk, so shift-clicking from hunk 1 to
 * hunk 2 yields an anchor like `20..200` of which the loaded diff holds a
 * dozen lines. Handing those back as a dense array — the old behavior — let the
 * composer prefill 12 lines for a 181-line range, and committing THAT on
 * github.com would delete ~170 lines the user never saw. So callers must check
 * this flag; `lines` alone cannot tell a full range from a sampled one.
 */
export interface RangeText {
  /** The rows the diff holds for the range, in file order. */
  lines: string[];
  /**
   * True only when every line number in the range was found: no gap between
   * hunks, nothing past the end of the loaded diff, nothing missing. False (with
   * possibly-nonempty `lines`) means partial coverage — never safe to prefill or
   * to number as a contiguous block.
   */
  complete: boolean;
}

/**
 * The CURRENT text of a thread's (or composer's) anchored line range, in file
 * order — what a suggestion would replace, and what the compose affordance
 * prefills. `startLine` null (or equal to `line`) means a single-line anchor.
 *
 * Coverage is reported, not guessed at: `{ lines: [], complete: false }` when
 * the range isn't in the diff we hold at all (an outdated thread, a file-level
 * thread, a range outside the loaded hunks), and `complete: false` with a
 * partial `lines` when the range spans a gap the diff doesn't show (see
 * `RangeText`). Only `complete: true` licenses treating `lines` as the range.
 */
export const rangeText = (
  file: DiffFile | null | undefined,
  side: Side,
  line: number,
  startLine: number | null = null,
): RangeText => {
  if (!file) return { lines: [], complete: false };
  const from = Math.min(startLine ?? line, line);
  const to = Math.max(startLine ?? line, line);
  const found: string[] = [];
  const seen = new Set<number>();
  for (const hunk of file.hunks) {
    for (const row of hunk.lines) {
      if (row.type === "meta") continue;
      const number = sideNumber(row, side);
      if (number === null || number < from || number > to) continue;
      // A number can legitimately appear once per side; guard anyway so a
      // duplicate row could never fake full coverage of a gappy range.
      if (seen.has(number)) continue;
      seen.add(number);
      found.push(lineTextOn(row, side));
    }
  }
  return { lines: found, complete: seen.size === to - from + 1 };
};

/** The fenced block itself, exactly as GitHub parses it back. */
export const suggestionBlock = (lines: readonly string[]): string =>
  `\`\`\`suggestion\n${lines.length === 0 ? "" : `${lines.join("\n")}\n`}\`\`\``;

/**
 * The "Suggest a change" toolbar action: inserts a ```suggestion fence
 * prefilled with `lines` (the anchored range's current text) at the caret,
 * and returns the selection to restore — the prefilled CONTENT, selected, so
 * the very next keystroke edits the suggestion rather than the fence
 * (`markdownEditing.ts`'s placeholder convention). An empty range collapses
 * the selection to the empty content line instead.
 *
 * The block is always placed on its own line: a fence that starts mid-line is
 * not a fence at all, so any partial line before the caret gets a newline
 * first (and a blank separator when there is real prose above it, matching
 * how GitHub's own "Add a suggestion" spaces the block out).
 */
export const insertSuggestion = (
  value: string,
  start: number,
  end: number,
  lines: readonly string[],
): EditResult => {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const lead =
    before === "" ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const trail = after === "" ? "\n" : after.startsWith("\n") ? "" : "\n";
  const block = suggestionBlock(lines);
  const newValue = `${before}${lead}${block}${trail}${after}`;
  const contentStart = before.length + lead.length + "```suggestion\n".length;
  return {
    value: newValue,
    selectionStart: contentStart,
    selectionEnd: contentStart + (lines.length === 0 ? 0 : lines.join("\n").length),
  };
};
