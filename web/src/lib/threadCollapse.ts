// Whether a review thread renders collapsed to its one-line summary. The one
// rule for it: the thread card, the toolbar toggle and the tests all ask here.
// See docs/superpowers/specs/2026-09-24-collapsible-threads-design.md.

import type { ReviewThreadPayload } from "@purr/api-types";

/**
 * The tab's collapse-all state: `open`, where only resolved threads are folded
 * (where every tab starts), or `collapsed`, where every thread is. "Collapse
 * comments" and "Expand unresolved" move between the two, so expanding always
 * returns to the state a tab started in.
 */
export type CommentsMode = "open" | "collapsed";

/** Per-thread choices, by thread id: `true` collapsed, `false` expanded. */
export type CollapseOverrides = Readonly<Record<string, boolean>>;

export const isCommentsMode = (value: unknown): value is CommentsMode =>
  value === "open" || value === "collapsed";

/** A thread's own choice when it has one, else the tab's mode. */
export const isThreadCollapsed = (
  thread: Pick<ReviewThreadPayload, "id" | "isResolved">,
  mode: CommentsMode,
  overrides: CollapseOverrides,
): boolean => {
  return overrides[thread.id] ?? (mode === "collapsed" || thread.isResolved);
};

/**
 * `overrides` without the threads the review no longer has, so the persisted
 * map stays bounded by the PR's threads. The same object when nothing goes.
 */
export const pruneCollapseOverrides = (
  overrides: CollapseOverrides,
  threadIds: Iterable<string>,
): CollapseOverrides => {
  const present = new Set(threadIds);
  const kept = Object.entries(overrides).filter(([id]) => present.has(id));
  return kept.length === Object.keys(overrides).length ? overrides : Object.fromEntries(kept);
};
