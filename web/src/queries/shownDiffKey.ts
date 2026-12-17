import { effectiveContext, type UiState } from "../store.ts";
import { diffKey } from "./keys.ts";

/**
 * `path`'s diff query key as the diff pane reads it: the tab's PR and scope, its context and its
 * whitespace mode, under `snapshotId` (null outside a PR). The one derivation for whatever must
 * find the pane's own diff in the cache (a landing's readiness, the artifacts gate).
 */
export const shownDiffKey = (
  st: UiState,
  snapshotId: string,
  path: string,
): ReturnType<typeof diffKey> | null =>
  st.pr === null
    ? null
    : diffKey(st.pr, snapshotId, st.scope, path, effectiveContext(st), st.hideWhitespace);
