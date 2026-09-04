// The PR dashboard's six involvement buttons (design §3.2) — the
// single-select filter group that (along with scope, state and sort field)
// is the only thing that changes the `/api/prs/browse` fetch. The client's
// mirror of `src/browse.ts`'s `isPrInvolvement`: both sides validate the
// same wire value independently (a persisted/URL string here, a query param
// there), so neither trusts the other's parsing.

import type { PrInvolvement } from "@purr/api-types";

export const isPrInvolvement = (value: string): value is PrInvolvement =>
  value === "author" ||
  value === "assignee" ||
  value === "review-requested" ||
  value === "mentions" ||
  value === "involves" ||
  value === "reviewed-by";

/** Button order and copy mirror the design's own /pulls-tab mapping (§3.2). */
export const INVOLVEMENT_BUTTONS: readonly { id: PrInvolvement; label: string }[] = [
  { id: "author", label: "Created" },
  { id: "assignee", label: "Assigned" },
  { id: "review-requested", label: "Review requested" },
  { id: "mentions", label: "Mentioned" },
  { id: "involves", label: "Involved" },
  { id: "reviewed-by", label: "Reviewed by me" },
];

/** The design's own default: the superset, sorted by recency. */
export const DEFAULT_INVOLVEMENT: PrInvolvement = "involves";
