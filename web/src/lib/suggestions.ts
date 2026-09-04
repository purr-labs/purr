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
//
// ── What is deliberately NOT here: applying one ────────────────────────────
// GitHub renders a "Commit suggestion" button next to each block. purr has no
// equivalent, on purpose: there is no public GitHub API for applying a
// suggestion (it is a web-UI-only mutation), so purr would have to `git apply`
// the change locally and PUSH to the PR's head branch — writing to a remote
// branch on the user's behalf, which is a product decision the user
// explicitly deferred for this layer. The renderer instead links the comment
// on github.com, where the button lives. See `SuggestionDiff.tsx`.

import type { DiffFile, DiffLine, Side } from "@purr/api-types";

import type { EditResult } from "./markdownEditing.ts";

/** One piece of a comment body: prose (markdown) or one suggestion block. */
export type CommentSegment =
  | { kind: "text"; text: string }
  /** The block's replacement lines — empty means "delete the anchored range". */
  | { kind: "suggestion"; lines: string[] };

/**
 * A fence opener: up to three spaces of indentation (CommonMark's limit),
 * three or more backticks or tildes, then the info string. Backtick fences
 * may not contain a backtick in their info string (CommonMark), which is what
 * keeps an inline `` `code` `` span on the same line from being read as one.
 */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;

/** Is `info` the suggestion info string? Trimmed and case-insensitive, since
 * GitHub tolerates `` ```suggestion `` with trailing spaces; anything else
 * (including `suggestion js`) is an ordinary code block. */
const isSuggestionInfo = (info: string): boolean => info.trim().toLowerCase() === "suggestion";

/** A fence closer for `marker`: same character, at least as many of them, nothing else. */
const closesFence = (line: string, marker: string): boolean => {
  const match = FENCE_OPEN.exec(line);
  if (!match) return false;
  const [, fence = "", info = ""] = match;
  return fence[0] === marker[0] && fence.length >= marker.length && info.trim() === "";
};

/** Drops a segment's leading/trailing blank lines — the separators around a
 * suggestion block belong to the block's layout, not to the prose, and left
 * in they render as stray `<br>`s. */
const trimBlankLines = (text: string): string => text.replace(/^[\r\n]+|[\r\n]+$/g, "");

/**
 * Splits a comment body into prose and suggestion segments, in order. A body
 * with no suggestion block comes back as a single `text` segment holding the
 * body unchanged (the caller's cue to keep its existing render path), and a
 * body that is nothing but a suggestion has no `text` segment at all.
 */
export const parseComment = (body: string | null | undefined): CommentSegment[] => {
  const lines = (body ?? "").split("\n");
  const segments: CommentSegment[] = [];
  let prose: string[] = [];
  const flush = (): void => {
    const text = trimBlankLines(prose.join("\n"));
    prose = [];
    if (text !== "") segments.push({ kind: "text", text });
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const open = FENCE_OPEN.exec(line);
    if (!open) {
      prose.push(line);
      continue;
    }
    const marker = open[1]!;
    const info = open[2] ?? "";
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
      segments.push({ kind: "suggestion", lines: lines.slice(index + 1, close) });
    } else {
      // Some other fenced block (```ts, ```, ~~~sh …): prose, untouched, so
      // it keeps rendering as a plain code block.
      prose.push(...lines.slice(index, close + 1));
    }
    index = close;
  }
  flush();
  return segments;
};

/** Does this body contain at least one suggestion block? */
export const hasSuggestion = (body: string | null | undefined): boolean =>
  parseComment(body).some((segment) => segment.kind === "suggestion");

/** The line number a diff row carries on `side` (RIGHT = new, LEFT = old). */
const sideNumber = (row: DiffLine, side: Side): number | null =>
  side === "RIGHT" ? row.newNumber : row.oldNumber;

/**
 * The CURRENT text of a thread's (or composer's) anchored line range, in file
 * order — what a suggestion would replace, and what the compose affordance
 * prefills. `startLine` null (or equal to `line`) means a single-line anchor.
 * Empty when the range isn't in the diff we hold (an outdated thread, or a
 * range outside the loaded hunks): callers must treat that as "no removed
 * side to show" rather than as an empty file line.
 */
export const rangeText = (
  file: DiffFile | null | undefined,
  side: Side,
  line: number,
  startLine: number | null = null,
): string[] => {
  if (!file) return [];
  const from = Math.min(startLine ?? line, line);
  const to = Math.max(startLine ?? line, line);
  const found: string[] = [];
  for (const hunk of file.hunks) {
    for (const row of hunk.lines) {
      if (row.type === "meta") continue;
      const number = sideNumber(row, side);
      if (number !== null && number >= from && number <= to) found.push(row.text);
    }
  }
  return found;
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
