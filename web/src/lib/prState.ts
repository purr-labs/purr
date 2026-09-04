// The PR status chip's text + modifier class — GitHub's own visual
// language: open green, merged purple, closed red, draft grey. Merged/
// closed win over draftness (GitHub never shows a merged PR as draft).
// Moved out of `Header.tsx` (the header status chip's original home) so the
// tab card (`lib/tabCard.ts`) can share the exact same mapping instead of
// re-deriving it — two chips computing "open/draft/merged/closed" from the
// same `PrGithubState`/`isDraft` pair is exactly the kind of duplication
// that drifts.

import type { PrGithubState } from "@purr/api-types";

export interface PrStatusChip {
  label: string;
  kind: string;
}

/**
 * Takes the `PrGithubState` union, not a bare string, so a new gh state
 * value is a compile error here rather than silently rendering as "open".
 */
export const prStatusChip = (state: PrGithubState, isDraft: boolean): PrStatusChip => {
  if (state === "MERGED") return { label: "merged", kind: "merged" };
  if (state === "CLOSED") return { label: "closed", kind: "closed" };
  if (isDraft) return { label: "draft", kind: "draft" };
  return { label: "open", kind: "open" };
};
