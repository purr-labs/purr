// Pure classification of a failed merge into one of purr's own `MergeErrorCode`s
// — a regex table over GitHub's messages, unit-tested without a fake `gh`.
//
// THE TABLE ADDS A CODE; IT NEVER SWALLOWS TEXT. `classifyMergeError` always
// returns GitHub's own message alongside the code, and an unrecognized message
// gets `unknown` with the text shown verbatim rather than being flattened into a
// generic "merge failed". GitHub's wording is not an API contract, so the table
// degrading gracefully is the point: a reworded message loses its tailored
// recovery hint, never the user's ability to see what GitHub actually said.
//
// See §4.3 of `docs/superpowers/specs/2026-09-02-merge-design.md`.

import type { MergeErrorCode } from "@purr/api-types";

import { classifyGhError } from "./connectivity.ts";

/**
 * GitHub's message substrings, in match order, mapped to purr's codes. Order
 * matters where messages overlap: the two head/base-moved messages are checked
 * before the generic mergeability ones, and `merge queue` before `blocked` (a
 * queue refusal can mention required checks in the same breath).
 *
 * Matched case-insensitively on the failure's whole text (message + stderr):
 * `gh` surfaces a GraphQL error as exit 1 with the message on stderr, and
 * `gh api graphql` additionally puts `errors[].message` on stdout.
 */
const MESSAGE_CODES: readonly [pattern: string, code: MergeErrorCode][] = [
  ["head branch was modified", "head_moved"],
  ["base branch was modified", "base_moved"],
  ["must be merged via the merge queue", "merge_queue"],
  ["merge queue", "merge_queue"],
  // Covers all three of GitHub's phrasings — "Squash merges are not allowed…",
  // "Rebase merges are not allowed…" and "Merge commits are not allowed…", which
  // says COMMITS rather than merges and would slip a narrower pattern.
  ["are not allowed on this repository", "method_not_allowed"],
  ["must not contain merge commits", "rebase_conflict"],
  ["pull request is not mergeable", "not_mergeable"],
  ["required status check", "blocked"],
  ["approving review is required", "blocked"],
  ["changes requested", "blocked"],
  ["resource not accessible", "forbidden"],
  ["must have push access", "forbidden"],
  ["must have write access", "forbidden"],
  // GitHub's refusal of the legacy mutation for a stacked PR (§5.4). purr's
  // own `box.stack` detection should route these through the async endpoint
  // before this is ever reached; kept as a defensive classification.
  ["must be merged using the asynchronous merge rest api", "stack_requires_async"],
  ["auto-merge is not supported for stacked pull requests", "not_mergeable"],
];

/** The full text a gh failure carries: its message plus whatever it put on stderr. */
const failureText = (error: unknown): string => {
  const stderr =
    typeof error === "object" && error !== null && "stderr" in error
      ? error.stderr instanceof Buffer
        ? error.stderr.toString()
        : typeof error.stderr === "string"
          ? error.stderr
          : ""
      : "";
  const message = error instanceof Error ? error.message : String(error);
  return [message, stderr].filter(Boolean).join("\n");
};

/**
 * The message purr shows for a failed merge: GitHub's own line, cleaned of the
 * `gh`/GraphQL framing that makes it read like a purr bug. Only leading noise is
 * stripped — never any of GitHub's own words.
 */
const cleanMessage = (text: string): string => {
  const lines = text
    .split("\n")
    .map((line) =>
      line
        .replace(/^gh: /, "")
        .replace(/^GraphQL: /, "")
        .trim(),
    )
    .filter((line) => line.length > 0 && !line.startsWith("Command failed"));
  return lines[0] ?? "the merge failed";
};

export interface ClassifiedMergeError {
  code: MergeErrorCode;
  /** GitHub's own message, always — the table never replaces it. */
  message: string;
}

/**
 * Classifies a merge/deleteRef failure. A network-shaped failure is `offline`
 * first, whatever else its text says: `connectivity.classifyGhError` is the ONE
 * place purr decides what "offline" means, and a merge that never reached GitHub
 * must not be reported as a mergeability verdict about the PR.
 */
export const classifyMergeError = (error: unknown): ClassifiedMergeError => {
  const text = failureText(error);
  const message = cleanMessage(text);
  if (classifyGhError(error) === "network") return { code: "offline", message };
  const lowered = text.toLowerCase();
  const matched = MESSAGE_CODES.find(([pattern]) => lowered.includes(pattern));
  return { code: matched?.[1] ?? "unknown", message };
};
