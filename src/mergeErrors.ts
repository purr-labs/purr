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

import type { AsyncMergeResponse } from "./github.ts";

import { classifyGhError } from "./connectivity.ts";
import { cleanGhMessage, describeGhFailure } from "./github.ts";
import { responseErrorText } from "./responseErrors.ts";

/**
 * GitHub's message substrings, in match order, mapped to purr's codes. Order
 * matters where messages overlap: the two head/base-moved messages are checked
 * before the generic mergeability ones,.
 *
 * Matched case-insensitively on the failure's whole text (message + stderr):
 * `gh` surfaces a GraphQL error as exit 1 with the message on stderr, and
 * `gh api graphql` additionally puts `errors[].message` on stdout.
 */
const MESSAGE_CODES: readonly [pattern: string, code: MergeErrorCode][] = [
  ["head branch was modified", "head_moved"],
  ["base branch was modified", "base_moved"],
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
  // merge-async's own refusal of a draft (async-merge spec §1.1).
  ["pull request is in draft", "not_mergeable"],
];

export interface ClassifiedMergeError {
  code: MergeErrorCode;
  /** GitHub's own message, always — the table never replaces it. */
  message: string;
}

const codeFor = (text: string): MergeErrorCode | undefined => {
  const lowered = text.toLowerCase();
  return MESSAGE_CODES.find(([pattern]) => lowered.includes(pattern))?.[1];
};

/**
 * Classifies a merge/deleteRef failure. A network-shaped failure is `offline`
 * first, whatever else its text says: `connectivity.classifyGhError` is the ONE
 * place purr decides what "offline" means, and a merge that never reached GitHub
 * must not be reported as a mergeability verdict about the PR.
 *
 * User-facing error text from child failures follows src/responseErrors.ts.
 */
export const classifyMergeError = (error: unknown): ClassifiedMergeError => {
  if (classifyGhError(error) === "network") {
    return {
      code: "offline",
      message: cleanGhMessage(responseErrorText(error), "the merge failed"),
    };
  }
  const text = describeGhFailure(error, { truncate: false });
  return {
    code: codeFor(text) ?? "unknown",
    message: cleanGhMessage(responseErrorText(error), "the merge failed"),
  };
};

/** A merge failure normalised from any of GitHub's three error envelopes (async-merge spec §3.8). */
export interface NormalisedMergeError {
  code: MergeErrorCode;
  message: string;
  httpStatus?: number;
}

/**
 * Classifies a merge-async answer that was not a success: the async envelope's
 * `details.message`, then each REST `errors[]` entry, then the REST `message`.
 * An unrecognised text is shown verbatim WITH its HTTP status.
 */
export const classifyAsyncMergeResponse = (response: AsyncMergeResponse): NormalisedMergeError => {
  const candidates = [response.message, ...(response.errors ?? []), response.errorMessage].filter(
    (text): text is string => typeof text === "string" && text.length > 0,
  );
  for (const text of candidates) {
    const code = codeFor(text);
    if (code !== undefined) return { code, message: text, httpStatus: response.httpStatus };
  }
  const text = candidates[0] ?? "GitHub answered";
  if (response.httpStatus === 403) return { code: "forbidden", message: text, httpStatus: 403 };
  return {
    code: "unknown",
    message: `${text} (HTTP ${response.httpStatus})`,
    httpStatus: response.httpStatus,
  };
};

const GRAPHQL_TYPE_CODES: Readonly<Record<string, MergeErrorCode>> = { FORBIDDEN: "forbidden" };

/**
 * Classifies a failed GraphQL merge mutation (auto-merge, delete-branch)
 * by GitHub's `errors[].type` first, with message text from describeGhFailure,
 * then delegates to classifyMergeError.
 */
export const classifyGraphqlMergeError = (error: unknown): NormalisedMergeError => {
  if (classifyGhError(error) === "network") {
    return { code: "offline", message: responseErrorText(error) };
  }
  const stdout =
    typeof error === "object" &&
    error !== null &&
    "stdout" in error &&
    typeof error.stdout === "string"
      ? error.stdout
      : "";
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "errors" in parsed &&
      Array.isArray(parsed.errors)
    ) {
      for (const entry of parsed.errors) {
        const byType = typeof entry.type === "string" ? GRAPHQL_TYPE_CODES[entry.type] : undefined;
        if (byType !== undefined) {
          const rawMessage =
            typeof entry.message === "string" ? entry.message : describeGhFailure(error);
          return { code: byType, message: cleanGhMessage(rawMessage, "the merge failed") };
        }
      }
    }
  } catch {
    // ignore
  }
  return classifyMergeError(error);
};
