/**
 * Which lines of a change block are equal but for whitespace. The hidden view
 * shows these pairs as unchanged (hideWhitespace.ts), and the shown diff's
 * repair counts them to tell whether an alignment is better (realign.ts), so
 * what the repair is accepted for is what the reader gets.
 *
 * Pure.
 */

import { matchSequences, type Match } from "@purr/diff";

/**
 * Which whitespace a policy ignores: `all` every whitespace character (`git
 * diff -w`), `eol` only trailing whitespace (files where indentation is syntax).
 */
export type WhitespacePolicy = "all" | "eol";

/**
 * The matcher's budget for one change block. Fixed, so a file's hidden view
 * never depends on its neighbours or on the request; a block past it stays as
 * the shown diff has it.
 */
export const BLOCK_LIMITS = { maxEdits: 2000, maxWork: 8_000_000 } as const;

/** Git's whitespace (its `isspace`): space, tab, CR, LF. Not VT, FF or NBSP. */
const GIT_SPACE_ALL = /[ \t\r\n]+/g;
const GIT_SPACE_TRAILING = /[ \t\r\n]+$/;

/**
 * The text two lines are compared by under `policy`, or null for a line that
 * never pairs: one containing U+FFFD, which is also what an undecodable byte
 * becomes in the parsed diff, so two different lines could look equal.
 */
export const comparisonKey = (text: string, policy: WhitespacePolicy): string | null => {
  if (text.includes("�")) return null;
  return policy === "all" ? text.replace(GIT_SPACE_ALL, "") : text.replace(GIT_SPACE_TRAILING, "");
};

/**
 * `lines` as the keys a block's sides are matched by. A line that never pairs
 * gets a key no other line has; a comparison key never contains a newline.
 */
export const pairingKeys = (
  lines: readonly string[],
  policy: WhitespacePolicy,
  side: "old" | "new",
): string[] => lines.map((text, i) => comparisonKey(text, policy) ?? `\n${side}${i}`);

/** Whether `key` is that of a line that never pairs. */
export const isUnpairable = (key: string): boolean => key.startsWith("\n");

/** The pairs of one block, in order; null when it is past `BLOCK_LIMITS`. */
export const pairBlock = (olds: readonly string[], news: readonly string[]): Match[] | null =>
  olds.length === 0 || news.length === 0 ? [] : matchSequences(olds, news, BLOCK_LIMITS);
