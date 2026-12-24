// What an adopted session answer changes, by name: `sessionQuery`'s `onAdopt` and a Refresh act on
// these.

import type { SessionPayload } from "@purr/api-types";

/** The server built the session anew: another snapshot, or another head. */
const replaced = (prev: SessionPayload, next: SessionPayload): boolean =>
  prev.snapshotId !== next.snapshotId || prev.head !== next.head;

/**
 * The review's views (files, diffs, ranges) held for `prev` no longer describe `next`: the session
 * was replaced, or reads whitespace in another mode.
 */
export const outdatesReviewViews = (prev: SessionPayload, next: SessionPayload): boolean =>
  replaced(prev, next) || prev.mode !== next.mode;

/**
 * The server would judge the artifact lists afresh for `next`. It relates each version to the head
 * it holds, so a replaced session's lists name the new head's "Current commit" instead of the old
 * one's until the next poll. So does a commit list that grew: paging finished under the same
 * snapshot, and versions were judged against the incomplete list (`unknown-commit`). A list grows
 * only when it completes (one drain), whether or not this window saw it loading.
 */
export const outdatesArtifactLists = (prev: SessionPayload, next: SessionPayload): boolean =>
  replaced(prev, next) || prev.commits.length !== next.commits.length;
