import type { ArtifactRelation, ArtifactSummary, ArtifactVersionRef } from "@purr/api-types";
import type { ProviderArtifact } from "../providers/operations.ts";
import { artifactFingerprint } from "./identity.ts";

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

/**
 * How a version's `revision` relates to `ctx.commit`. Server-only: the client words the answer.
 * An oid outside the session is `newer-upstream` only when it is exactly the poller's head;
 * otherwise `unknown-commit`, also while the commit list is incomplete.
 */
export const relationOf = (
  revision: string | null,
  ctx: RelationContext,
): { relation: ArtifactRelation; commitsBehind: number | null } => {
  if (revision === null) return { relation: "pr-wide", commitsBehind: null };
  if (revision === ctx.commit) return { relation: "this-commit", commitsBehind: null };
  const at = ctx.sessionCommits.indexOf(revision);
  if (at >= 0) {
    const current = ctx.sessionCommits.indexOf(ctx.commit);
    return {
      relation: "other-commit",
      commitsBehind: current >= 0 && at < current ? current - at : null,
    };
  }
  if (revision === ctx.upstreamHead) return { relation: "newer-upstream", commitsBehind: null };
  return { relation: "unknown-commit", commitsBehind: null };
};

const refOf = (a: ProviderArtifact, ctx: RelationContext): ArtifactVersionRef => ({
  fingerprint: artifactFingerprint(a),
  title: a.name,
  revision: a.commitOid,
  ...relationOf(a.commitOid, ctx),
  createdBy: a.creator,
  updatedBy: a.updatedBy,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
  size: Buffer.byteLength(a.body),
});

/**
 * Joins C's list (`selected`; null for discovery) with the `all` list (`newest`) by artifact id.
 * An artifact absent from `selected` has `selected: null` and is still listed. Sorted by number,
 * nulls last.
 */
export const summarize = (
  selected: readonly ProviderArtifact[] | null,
  newest: readonly ProviderArtifact[],
  ctx: RelationContext,
): ArtifactSummary[] => {
  const selectedById = new Map((selected ?? []).map((a) => [a.id, a]));
  const newestById = new Map(newest.map((a) => [a.id, a]));
  const ids = new Set([...newestById.keys(), ...selectedById.keys()]);
  const out: ArtifactSummary[] = [];
  for (const id of ids) {
    const sel = selectedById.get(id) ?? null;
    const latest = newestById.get(id) ?? sel;
    if (!latest) continue;
    out.push({
      key: id,
      number: latest.number,
      format: latest.format,
      selected: sel ? refOf(sel, ctx) : null,
      newest: refOf(latest, ctx),
      webUrl: latest.webUrl,
    });
  }
  return out.toSorted(
    (a, b) => (a.number ?? Number.POSITIVE_INFINITY) - (b.number ?? Number.POSITIVE_INFINITY) || 0,
  );
};
