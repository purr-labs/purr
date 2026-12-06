// A test session's change, built from a GitHub pull request the way a session build does.

import type { PullRequest } from "../../src/github.ts";
import { PROVIDER_COLUMNS } from "../../src/providers/capabilities.ts";
import { githubSessionChange } from "../../src/providers/github/operations.ts";

/** `pr` and `source` for a test session over `pr`, under GitHub's column. */
export const sessionChangeOf = (pr: PullRequest) =>
  githubSessionChange(pr, PROVIDER_COLUMNS.github);

/**
 * Changes a test session's pull request the way a fresh read would: GitHub's answer and the
 * change built from it move together, so a cache save keeps the change.
 */
export const editSessionPr = (
  session: { source?: { pr: PullRequest } },
  edit: Partial<PullRequest>,
): void => {
  if (!session.source) throw new Error("a test session without GitHub's answer");
  Object.assign(session, sessionChangeOf({ ...session.source.pr, ...edit }));
};
