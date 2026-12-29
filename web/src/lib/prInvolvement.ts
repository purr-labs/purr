// The PR dashboard's involvement buttons (design §3.2) — the
// single-select filter group that (along with scope, state and sort field)
// is the only thing that changes the list the dashboard asks for.

import type { PrInvolvement } from "@purr/api-types";

/** Button order and copy mirror the design's own /pulls-tab mapping (§3.2). */
export const INVOLVEMENT_BUTTONS: readonly { id: PrInvolvement; label: string }[] = [
  { id: "all", label: "All" },
  { id: "author", label: "Created" },
  { id: "assignee", label: "Assigned" },
  { id: "review-requested", label: "Review requested" },
  { id: "mentions", label: "Mentioned" },
  { id: "involves", label: "Involved" },
  { id: "reviewed-by", label: "Reviewed by me" },
];

/** The design's own default: the superset, sorted by recency. */
export const DEFAULT_INVOLVEMENT: PrInvolvement = "involves";
