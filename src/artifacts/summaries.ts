import type { ArtifactRelation, ArtifactSummary, ArtifactVersionRef } from "@purr/api-types";
import type { ListedArtifact } from "./identity.ts";

/** What a version's commit is judged against (§5.2). */
export interface RelationContext {
  /** C: the displayed review's commit. */
  readonly commit: string;
  readonly displayedHead: string;
  /** The session's commits, oldest to newest (`session.pr.commits` order). */
  readonly sessionCommits: readonly string[];
  /** False while session commit paging is loading or failed. */
  readonly commitsComplete: boolean;
  /** The poller's latest head oid; null for local changes. */
  readonly upstreamHead: string | null;
}

/** How many session commits `older` is behind `newer`; null when either is absent or not older. */
const distance = (older: string, newer: string, ctx: RelationContext): number | null => {
  const at = ctx.sessionCommits.indexOf(older);
  const to = ctx.sessionCommits.indexOf(newer);
  return at >= 0 && to >= 0 && at < to ? to - at : null;
};

/**
 * How a version's `revision` relates to `ctx.commit`. Server-only: the client words the answer.
 * The displayed head is a session commit even when the commit list doesn't hold it yet (paging
 * loads the oldest first). An oid outside the session is `newer-upstream` only when it is exactly
 * the poller's head and the commit list is complete; otherwise `unknown-commit`: while the list is
 * incomplete, the poller's head may be a session commit not yet loaded (a force push back).
 *
 * `commitsBehind`: for `other-commit`, how far the revision is behind C; for `this-commit`, how
 * far C is behind the displayed head (null at the head). Null when the session's commits don't
 * say. An incomplete list is the oldest commits, contiguous: a count between two it holds is
 * right, and one involving a commit it lacks is null.
 */
export const relationOf = (
  revision: string | null,
  ctx: RelationContext,
): { relation: ArtifactRelation; commitsBehind: number | null } => {
  if (revision === null) return { relation: "pr-wide", commitsBehind: null };
  if (revision === ctx.commit) {
    return { relation: "this-commit", commitsBehind: distance(revision, ctx.displayedHead, ctx) };
  }
  if (ctx.sessionCommits.includes(revision) || revision === ctx.displayedHead) {
    return { relation: "other-commit", commitsBehind: distance(revision, ctx.commit, ctx) };
  }
  if (ctx.commitsComplete && revision === ctx.upstreamHead) {
    return { relation: "newer-upstream", commitsBehind: null };
  }
  return { relation: "unknown-commit", commitsBehind: null };
};

const refOf = (a: ListedArtifact, ctx: RelationContext): ArtifactVersionRef => ({
  fingerprint: a.fingerprint,
  title: a.name,
  revision: a.commitOid,
  ...relationOf(a.commitOid, ctx),
  selectable: a.commitOid !== null && ctx.sessionCommits.includes(a.commitOid),
  createdBy: a.creator,
  updatedBy: a.updatedBy,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
  size: a.size,
});

/**
 * The later of an artifact's two versions by `updatedAt`; `all`'s on a tie or when either time is
 * unknown. The lists are cached apart (5 s), so C's can be a generation ahead of `all`'s: its
 * version is then the newest. A tie keeps `all`'s, so a stale pair corrects itself within the TTL
 * and a fresh `all` is never overridden.
 */
const later = (fromAll: ListedArtifact, fromSelected: ListedArtifact | null): ListedArtifact =>
  fromSelected !== null &&
  fromSelected.updatedAt !== null &&
  fromAll.updatedAt !== null &&
  Date.parse(fromSelected.updatedAt) > Date.parse(fromAll.updatedAt)
    ? fromSelected
    : fromAll;

/**
 * Joins C's list (`selected`; null for discovery) with the `all` list (`newest`) by artifact id.
 * An artifact absent from `selected` has `selected: null` and is still listed; whether that null
 * is an answer (`selectedKnown`) depends on whether C's list was read whole. Sorted by number,
 * nulls last.
 */
export const summarize = (
  selected: { readonly items: readonly ListedArtifact[]; readonly truncated: boolean } | null,
  newest: readonly ListedArtifact[],
  ctx: RelationContext,
): ArtifactSummary[] => {
  const selectedById = new Map((selected?.items ?? []).map((a) => [a.id, a]));
  const newestById = new Map(newest.map((a) => [a.id, a]));
  const ids = new Set([...newestById.keys(), ...selectedById.keys()]);
  const out: ArtifactSummary[] = [];
  for (const id of ids) {
    const sel = selectedById.get(id) ?? null;
    const fromAll = newestById.get(id);
    const latest = fromAll ? later(fromAll, sel) : sel;
    if (!latest) continue;
    out.push({
      key: id,
      number: latest.number,
      format: latest.format,
      selected: sel ? refOf(sel, ctx) : null,
      selectedKnown: sel !== null || (selected !== null && !selected.truncated),
      newest: refOf(latest, ctx),
      webUrl: latest.webUrl,
    });
  }
  return out.toSorted(
    (a, b) => (a.number ?? Number.POSITIVE_INFINITY) - (b.number ?? Number.POSITIVE_INFINITY) || 0,
  );
};
