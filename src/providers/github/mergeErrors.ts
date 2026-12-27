// Pure classification of a failed GitHub merge into one of purr's own `MergeErrorCode`s
// — a regex table over GitHub's messages, unit-tested without a fake `gh`. Only GitHub's
// adapter reads it: the merge workflow gets its refusals already named.
//
// THE TABLE ADDS A CODE; IT NEVER SWALLOWS TEXT. `classifyMergeError` always
// returns GitHub's own message alongside the code, and an unrecognized message
// gets `unknown` with the text shown verbatim rather than being flattened into a
// generic "merge failed". GitHub's wording is not an API contract, so the table
// degrading gracefully is the point: a reworded message loses its tailored
// recovery hint, never the user's ability to see what GitHub actually said.

import type { MergeErrorCode } from "@purr/api-types";

import type { AsyncMergeResponse } from "../../github.ts";

import { classifyGitHubError } from "../../connectivity.ts";
import { RateLimitedError, RepositoryMovedError } from "../../github.ts";
import { GitHubApiError } from "../../githubErrors.ts";
import { responseErrorText, stringifyStderr } from "../../responseErrors.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const errorTextOf = (error: unknown): string => {
  if (isRecord(error) && "stderr" in error) {
    const s = stringifyStderr(error.stderr);
    if (s) return s.trim();
  }
  return (error instanceof Error ? error.message : String(error)).trim();
};

/**
 * GitHub's message substrings, in match order, mapped to purr's codes. Order
 * matters where messages overlap: the two head/base-moved messages are checked
 * before the generic mergeability ones,.
 *
 * Matched case-insensitively on the failure's whole text (message + stderr).
 */
const MESSAGE_CODES: readonly [pattern: string, code: MergeErrorCode][] = [
  ["head branch was modified", "head_moved"],
  ["head sha didn't match", "head_moved"],
  ["base branch was modified", "base_moved"],
  ["merge conflict between base and head", "update_conflict"],
  ["rebaseconflicterror", "update_conflict"],
  ["there are no new commits on the base branch", "already_up_to_date"],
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

/**
 * GitHub's refusals that are a whole sentence, matched only as the whole text (any case, an
 * optional final period): their words also turn up quoted inside other refusals, such as a
 * repository rule named after them, which say something else.
 */
const SENTENCE_CODES: readonly [sentence: string, code: MergeErrorCode][] = [
  // merge-async's own refusal of a draft.
  ["pull request is in draft", "not_mergeable"],
  ["pull request is in draft state", "not_mergeable"],
];

export interface ClassifiedMergeError {
  code: MergeErrorCode;
  /** GitHub's own message, always — the table never replaces it. */
  message: string;
}

const codeFor = (text: string): MergeErrorCode | undefined => {
  const lowered = text.toLowerCase();
  const sentence = lowered.trim().replace(/\.$/, "");
  return (
    SENTENCE_CODES.find(([whole]) => sentence === whole)?.[1] ??
    MESSAGE_CODES.find(([pattern]) => lowered.includes(pattern))?.[1]
  );
};

/**
 * Classifies a merge/deleteRef failure. A network-shaped failure is `offline`
 * first, whatever else its text says: `connectivity.classifyGitHubError` is the ONE
 * place purr decides what "offline" means, and a merge that never reached GitHub
 * must not be reported as a mergeability verdict about the PR.
 *
 * User-facing error text from child failures follows src/responseErrors.ts. `accountHost` is the
 * host GitHub answered from: a single sign-on refusal is only believed when it links there.
 */
export const classifyMergeError = (error: unknown, accountHost: string): ClassifiedMergeError => {
  if (error instanceof RepositoryMovedError) {
    return {
      code: "repository-moved",
      message: error.message,
    };
  }
  if (error instanceof RateLimitedError) {
    return {
      code: "rate-limited",
      message: error.message,
    };
  }
  if (classifyGitHubError(error) === "network") {
    return {
      code: "offline",
      message: responseErrorText(error, accountHost) || "the merge failed",
    };
  }
  if (error instanceof GitHubApiError) {
    for (const entry of error.errors) {
      if (typeof entry.message === "string") {
        const code = codeFor(entry.message);
        if (code !== undefined) {
          return { code, message: entry.message || "the merge failed" };
        }
      }
    }
    const code = codeFor(error.message);
    if (code !== undefined) {
      return { code, message: error.message || "the merge failed" };
    }
    return {
      code: "unknown",
      message: responseErrorText(error, accountHost) || "the merge failed",
    };
  }
  const text = errorTextOf(error);
  return {
    code: codeFor(text) ?? "unknown",
    message: responseErrorText(error, accountHost) || "the merge failed",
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
 * by GitHub's `errors[].type` first, then delegates to classifyMergeError.
 */
export const classifyGraphqlMergeError = (
  error: unknown,
  accountHost: string,
): NormalisedMergeError => {
  if (classifyGitHubError(error) === "network") {
    return { code: "offline", message: responseErrorText(error, accountHost) };
  }
  if (error instanceof GitHubApiError) {
    for (const entry of error.errors) {
      const byType = typeof entry.type === "string" ? GRAPHQL_TYPE_CODES[entry.type] : undefined;
      if (byType !== undefined) {
        const rawMessage = typeof entry.message === "string" ? entry.message : error.message;
        return { code: byType, message: rawMessage || "the merge failed" };
      }
      if (typeof entry.message === "string") {
        const code = codeFor(entry.message);
        if (code !== undefined) {
          return { code, message: entry.message || "the merge failed" };
        }
      }
    }
    const code = codeFor(error.message);
    if (code !== undefined) {
      return { code, message: error.message || "the merge failed" };
    }
  }
  return classifyMergeError(error, accountHost);
};
