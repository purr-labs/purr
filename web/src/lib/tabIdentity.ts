// A tab's IDENTITY snapshot — title, author, state, branches — and the rules
// for learning it from whichever source is cheapest.
//
// Pure. Nothing here fetches: every function below adapts something the client
// ALREADY has (a landed session, an activity poll, a dashboard row, a finder
// hit) into the one `PrIdentity` shape the store persists and the tab card and
// label read. The only source that costs anything is the server's own batched
// `POST /api/lists/identity`, and even that is one call for the whole strip.
//
// The one rule everything here exists to enforce: NEWER WINS, per field. Three
// sources report the same PR at different times, in any order — an activity
// poll from 30s ago can land after a session query's older cached answer — so a
// merge that simply overwrote would let an older truth win, and one that only
// ever overwrote whole records would let a title-only saved fallback erase an
// author. `mergeIdentity` compares `asOf` and merges field-wise.

import type {
  BrowsePrRow,
  PrActivityPayload,
  PrGithubState,
  PrIdentity,
  PrLifecyclePayload,
  PrStack,
  PrStackLayer,
  SearchResultPr,
  SessionPayload,
} from "@purr/api-types";

/** GitHub's own PR states. A value outside the union (a hand-edited ui-state
 * file, a future gh) is not narrowed to "OPEN" — it is dropped, so the card
 * renders no chip rather than a wrong one. */
export const isPrGithubState = (value: string): value is PrGithubState =>
  value === "OPEN" || value === "MERGED" || value === "CLOSED";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPrStackLayer = (value: unknown): value is PrStackLayer =>
  isRecord(value) &&
  typeof value.number === "number" &&
  typeof value.position === "number" &&
  typeof value.title === "string" &&
  typeof value.state === "string" &&
  isPrGithubState(value.state) &&
  typeof value.isDraft === "boolean" &&
  typeof value.headRefName === "string" &&
  typeof value.locator === "string";

/** A persisted `stack` field, "invalid = absent" like every other optional
 * `PrIdentity` field: a malformed layer drops from `layers` rather than
 * failing the whole stack, matching `stackFromAlias`'s server-side rule.
 * `null` — "not in a stack" — is a real answer, returned as-is. */
const asPrStack = (value: unknown): PrStack | null | undefined => {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { number, size, position, baseRefName, layers, key } = value;
  if (
    typeof key !== "string" ||
    typeof number !== "number" ||
    typeof size !== "number" ||
    typeof position !== "number" ||
    typeof baseRefName !== "string" ||
    !Array.isArray(layers)
  ) {
    return undefined;
  }
  return { number, size, position, baseRefName, key, layers: layers.filter(isPrStackLayer) };
};

/**
 * One persisted identity entry, validated (`SessionUiState.tabIdentities` is a
 * hand-editable JSON file like every other durable value). `title` and `asOf`
 * are the record's identity — without a parseable `asOf` there is no way to
 * merge it, so the whole entry drops. Every OPTIONAL field is checked on its
 * own and simply absent when it doesn't hold up: the "invalid = absent" rule
 * every other guarded field in `lib/uiState.ts` follows, so one bad `state`
 * costs a chip and not a title.
 */
const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export const asPrIdentity = (value: unknown): PrIdentity | undefined => {
  if (!isRecord(value)) return undefined;
  const { title, asOf } = value;
  if (typeof title !== "string" || !title) return undefined;
  if (typeof asOf !== "string" || Number.isNaN(Date.parse(asOf))) return undefined;
  const state =
    typeof value.state === "string" && isPrGithubState(value.state) ? value.state : undefined;
  const stack = "stack" in value ? asPrStack(value.stack) : undefined;
  return {
    title,
    asOf,
    // `author: null` is a REAL value (a ghost account), distinct from absent.
    ...(value.author === null || typeof value.author === "string" ? { author: value.author } : {}),
    ...(typeof value.authorIsBot === "boolean" ? { authorIsBot: value.authorIsBot } : {}),
    ...(state === undefined ? {} : { state }),
    ...(typeof value.isDraft === "boolean" ? { isDraft: value.isDraft } : {}),
    ...(typeof value.headRefName === "string" ? { headRefName: value.headRefName } : {}),
    ...(typeof value.baseRefName === "string" ? { baseRefName: value.baseRefName } : {}),
    ...(typeof value.updatedAt === "string" ? { updatedAt: value.updatedAt } : {}),
    ...(isNonNegativeNumber(value.additions) ? { additions: value.additions } : {}),
    ...(isNonNegativeNumber(value.deletions) ? { deletions: value.deletions } : {}),
    ...(isNonNegativeNumber(value.changedFiles) ? { changedFiles: value.changedFiles } : {}),
    ...(stack === undefined ? {} : { stack }),
  };
};

/** The optional fields a merge may carry over, so adding one to `PrIdentity`
 * is a compile error here rather than a field that silently stops merging. */
const MERGED_FIELDS = [
  "title",
  "author",
  "authorIsBot",
  "state",
  "isDraft",
  "headRefName",
  "baseRefName",
  "updatedAt",
  "additions",
  "deletions",
  "changedFiles",
  "stack",
] as const satisfies readonly (keyof PrIdentity)[];

/**
 * Field-wise "newer wins" (§2.1). `next` overwrites a field only when its
 * `asOf` is at least as new as `existing`'s, and only for the fields it
 * actually carries — so a title-only saved fallback never erases a snapshot's
 * author, and an older batched answer arriving after a fresher session cannot
 * regress it.
 *
 * Returns `existing` BY REFERENCE when nothing changes. That is not a
 * micro-optimisation: the store's persistence subscription fires on an
 * identity-map change, so a merge that always allocated would PUT the whole
 * `tabIdentities` map on every 30s activity poll for every open tab.
 *
 * A tie goes to `next`: the two agree by construction (a snapshot written FROM
 * a source is stamped with that source's own time), and preferring the newer
 * arrival keeps this stable rather than order-dependent.
 */
export const mergeIdentity = (existing: PrIdentity | undefined, next: PrIdentity): PrIdentity => {
  if (!existing) return next;
  if (Date.parse(next.asOf) < Date.parse(existing.asOf)) return existing;
  const merged: PrIdentity = { ...existing, asOf: next.asOf };
  let changed = next.asOf !== existing.asOf;
  for (const field of MERGED_FIELDS) {
    const value = next[field];
    if (value === undefined) continue;
    if (existing[field] !== value) changed = true;
    Reflect.set(merged, field, value);
  }
  return changed ? merged : existing;
};

/**
 * Whether `next` reports NOTHING `existing` doesn't already say — every field
 * it carries already matches, so the only thing merging it would change is
 * `asOf`.
 *
 * The activity poll's own guard, and the reason it exists: that poll reports
 * the same title for every open tab every 30 seconds, and bumping `asOf` on
 * each one would rewrite the whole `tabIdentities` map — one PUT per 30s per
 * window, forever, for no new information. Deliberately NOT folded into
 * `mergeIdentity`: a session refresh at a newer `dataUpdatedAt` IS a
 * confirmation worth recording, and it happens only when the user asks.
 */
export const identityAddsNothing = (
  existing: PrIdentity | undefined,
  next: PrIdentity,
): boolean => {
  if (!existing) return false;
  return MERGED_FIELDS.every(
    (field) => next[field] === undefined || next[field] === existing[field],
  );
};

/**
 * A landed (or refreshed) session — the richest source there is, and free: the
 * session was built because the user opened the tab.
 *
 * `updatedAt` is deliberately ABSENT: a session's `pr` carries no GitHub
 * `updatedAt`, and inventing one from the fetch time would make the card's
 * `updated …` line lie.
 */
export const identityFromSession = (
  session: SessionPayload,
  dataUpdatedAt: number,
): PrIdentity => ({
  title: session.pr.title,
  ...(session.pr.author === undefined ? {} : { author: session.pr.author }),
  ...(session.pr.authorIsBot === undefined ? {} : { authorIsBot: session.pr.authorIsBot }),
  state: session.pr.state,
  isDraft: session.pr.isDraft,
  headRefName: session.pr.headRefName,
  baseRefName: session.pr.baseRefName,
  additions: session.pr.additions,
  deletions: session.pr.deletions,
  changedFiles: session.headFiles.length,
  asOf: new Date(dataUpdatedAt).toISOString(),
});

/**
 * The live activity feed's own view of a TRACKED tab: title, state, draftness
 * and GitHub's `updatedAt`, and nothing else (the poller knows nothing about
 * branches or authorship). `undefined` for the empty, never-observed shape —
 * that is an absence, not an answer, and treating it as one would blank a
 * perfectly good snapshot.
 */
export const identityFromActivity = (
  activity: PrActivityPayload | undefined,
  fetchedAt: number,
): PrIdentity | undefined => {
  if (!activity || activity.title === undefined || !activity.title) return undefined;
  return {
    title: activity.title,
    ...(activity.prState === undefined ? {} : { state: activity.prState }),
    ...(activity.isDraft === undefined ? {} : { isDraft: activity.isDraft }),
    ...(activity.updatedAt ? { updatedAt: activity.updatedAt } : {}),
    asOf: new Date(fetchedAt).toISOString(),
  };
};

/**
 * One dashboard row (`POST /api/lists/browse`) — free, because the dashboard
 * fetched the page anyway. `branch` is the head ref; an empty `baseRefName`
 * (GitHub didn't answer one) is dropped rather than rendered as `→ `, and a row
 * with no title at all is no identity: `title` is the one field the record is
 * FOR.
 */
export const identityFromBrowseRow = (row: BrowsePrRow, at: number): PrIdentity | undefined => {
  if (!row.title) return undefined;
  const head = row.headRefName || (row.branch ?? "");
  return {
    title: row.title,
    ...(row.author === undefined ? {} : { author: row.author }),
    ...(row.authorIsBot === undefined ? {} : { authorIsBot: row.authorIsBot }),
    state: row.state,
    isDraft: row.isDraft,
    ...(head ? { headRefName: head } : {}),
    ...(row.baseRefName ? { baseRefName: row.baseRefName } : {}),
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    ...(row.additions === undefined ? {} : { additions: row.additions }),
    ...(row.deletions === undefined ? {} : { deletions: row.deletions }),
    ...(row.changedFiles === undefined ? {} : { changedFiles: row.changedFiles }),
    asOf: new Date(at).toISOString(),
  };
};

/**
 * One finder hit, when it has a title (the local `open`-tab tier does not —
 * it is the very thing this whole layer exists to fill in). Thinner than a
 * browse row: search hits carry no PR state.
 */
export const identityFromSearchHit = (hit: SearchResultPr, at: number): PrIdentity | undefined => {
  if (!hit.title) return undefined;
  return {
    title: hit.title,
    ...(hit.author === undefined ? {} : { author: hit.author }),
    ...(hit.authorIsBot === undefined ? {} : { authorIsBot: hit.authorIsBot }),
    ...(hit.isDraft === undefined ? {} : { isDraft: hit.isDraft }),
    ...(hit.branch ? { headRefName: hit.branch } : {}),
    ...(hit.updatedAt ? { updatedAt: hit.updatedAt } : {}),
    asOf: new Date(at).toISOString(),
  };
};

/**
 * Where a merged PR's commit actually landed, for every render site
 * (`Toolbar`, `PrDetailsPopover`, `tabCard`) that shows `lifecycle.merged`.
 *
 * `lifecycle.merged.into` is `deriveLifecycle`'s own `baseRefName`
 * (`src/reviewState.ts`) — the layer's OWN base (e.g. `layer-1`) for a
 * stacked PR, never the trunk GitHub's async merge endpoint actually rebases
 * and merges onto (`stack.baseRefName`, e.g. `main`). `stack` is the tab's
 * own `PrIdentity.stack`/`PrStack` — `lifecycle` itself has no way to know it
 * is part of a stack. Not stacked (`stack` is `null`/`undefined`) or no merge
 * yet (`lifecycle` undefined or `lifecycle.merged` null): null.
 */
export const mergedIntoLabel = (
  lifecycle: PrLifecyclePayload | undefined,
  stack: PrStack | null | undefined,
): string | null => {
  if (!lifecycle?.merged) return null;
  return stack ? stack.baseRefName : lifecycle.merged.into;
};

/**
 * Overlays a fresher `PrActivityPayload` observation onto a `BrowsePrRow` once,
 * upstream of filtering, sorting, group rollups, and row rendering — so
 * `Ready to merge` / `Draft` filter chips, `ChecksGlyph`, `GroupRollupPills`,
 * and `SessionStateBadge` never disagree when an open tab updates ahead of
 * Browse's 60s `staleTime`.
 */
export const overlayLiveActivityOnBrowseRow = (
  row: BrowsePrRow,
  live: PrActivityPayload | undefined,
  rowsAt: number,
): BrowsePrRow => {
  if (!live || !live.updatedAt) return row;
  const actAt = Date.parse(live.updatedAt);
  if (!Number.isFinite(actAt) || actAt < rowsAt) return row;

  const state = live.prState ?? row.state;
  const isDraft = live.isDraft ?? row.isDraft;
  const title = live.title ?? row.title;
  const readyToMerge = state === "OPEN" && !isDraft && live.readyToMerge === true;
  const headPushedSinceFetch = live.events.some(
    (event) => event.type === "commits" && Date.parse(event.at) > rowsAt,
  );

  let checks: BrowsePrRow["checks"] = row.checks;
  switch (live.checksOverall) {
    case "success":
      checks = "SUCCESS";
      break;
    case "failure":
      checks = "FAILURE";
      break;
    case "running":
      checks = "PENDING";
      break;
    default:
      if (
        readyToMerge &&
        (row.checks === "PENDING" ||
          row.checks === "EXPECTED" ||
          row.checks === "FAILURE" ||
          row.checks === "ERROR")
      ) {
        checks = "SUCCESS";
      } else if (headPushedSinceFetch) {
        checks = null;
      }
      break;
  }

  let mergeable = row.mergeable;
  let inMergeQueue = row.inMergeQueue;
  let autoMergeEnabled = row.autoMergeEnabled;
  if (state !== "OPEN" || isDraft || readyToMerge) {
    inMergeQueue = undefined;
    autoMergeEnabled = undefined;
    if (readyToMerge) mergeable = "MERGEABLE";
  } else if (headPushedSinceFetch) {
    inMergeQueue = undefined;
    if (mergeable === "CONFLICTING") mergeable = "UNKNOWN";
  }

  return {
    ...row,
    state,
    isDraft,
    title,
    checks,
    mergeable,
    readyToMerge: readyToMerge ? true : undefined,
    inMergeQueue,
    autoMergeEnabled,
  };
};
