// The status marks a plain-data helper can hand a component: which state a
// line is about, as a name, never as a text glyph. Components render each
// mark as its Lucide icon (`STATUS_MARK_ICON` in `components/statusIcons.tsx`)
// beside the line's own words, which always say the state too.

import type { ReviewMark } from "./reviewPill.ts";

export type StatusMark =
  | ReviewMark
  | "checks_success"
  | "checks_failure"
  | "checks_running"
  | "checks_queued"
  /** New commits were pushed. */
  | "commits"
  /** Entered (or moved within) the merge queue. */
  | "queue_in"
  /** Left the merge queue. */
  | "queue_out"
  /** Some other update (comments, edits). */
  | "updated";

/** A line of status text led by its mark (`null`: no mark). */
export interface StatusLine {
  mark: StatusMark | null;
  text: string;
}
