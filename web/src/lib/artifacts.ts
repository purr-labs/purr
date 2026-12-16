// The Artifacts tab's list, as words and groups. The server decides every relation, version and
// selection (AGENTS.md §5); this module only groups, filters and words what it sent (spec §5.2,
// §5.4).

import type {
  ArtifactActor,
  ArtifactFormat,
  ArtifactSummary,
  ArtifactVersionRef,
  ArtifactsPayload,
} from "@purr/api-types";

export type ArtifactGroupId =
  | "this-commit"
  | "pr-wide"
  | "other-commit"
  | "newer-upstream"
  | "missing";

/** The list's groups, in the order they show. */
const GROUP_ORDER: readonly ArtifactGroupId[] = [
  "this-commit",
  "pr-wide",
  "other-commit",
  "newer-upstream",
  "missing",
];

export const ARTIFACT_GROUP_LABELS: Record<ArtifactGroupId, string> = {
  "this-commit": "This commit",
  "pr-wide": "PR-wide",
  "other-commit": "Other commits",
  "newer-upstream": "Newer push",
  missing: "No version for this commit",
};

export interface ArtifactGroup {
  id: ArtifactGroupId;
  label: string;
  items: ArtifactSummary[];
}

/** The version a row shows: the commit's own, else the newest. */
export const shownVersion = (artifact: ArtifactSummary): ArtifactVersionRef =>
  artifact.selected ?? artifact.newest;

/** The row's title, as GitHub names the artifact. */
export const artifactTitle = (artifact: ArtifactSummary): string => shownVersion(artifact).title;

/** Who added the shown version, if GitHub says. */
export const artifactAuthor = (artifact: ArtifactSummary): ArtifactActor | null =>
  shownVersion(artifact).createdBy;

const groupOf = (artifact: ArtifactSummary): ArtifactGroupId => {
  if (artifact.selected === null) return "missing";
  const { relation } = artifact.selected;
  return relation === "unknown-commit" ? "other-commit" : relation;
};

/** Number order; an artifact GitHub gave no number goes last, by key. */
const byNumber = (a: ArtifactSummary, b: ArtifactSummary): number => {
  if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
  if (a.number === null && b.number !== null) return 1;
  if (a.number !== null && b.number === null) return -1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
};

/**
 * The list in its groups, in `GROUP_ORDER`, each in number order. A row with no version for the
 * commit goes to "No version for this commit"; an unknown commit's to "Other commits". Empty
 * groups are omitted.
 */
export const groupArtifacts = (list: readonly ArtifactSummary[]): ArtifactGroup[] => {
  const buckets = new Map<ArtifactGroupId, ArtifactSummary[]>();
  for (const artifact of list) {
    const id = groupOf(artifact);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(artifact);
    else buckets.set(id, [artifact]);
  }
  const groups: ArtifactGroup[] = [];
  for (const id of GROUP_ORDER) {
    const items = buckets.get(id);
    if (items)
      groups.push({ id, label: ARTIFACT_GROUP_LABELS[id], items: items.toSorted(byNumber) });
  }
  return groups;
};

export interface ArtifactFilter {
  author?: string;
  format?: ArtifactFormat;
}

/**
 * The rows whose shown title holds `query` (case-insensitive; GitHub filters names only), and,
 * when given, whose author and format match.
 */
export const filterArtifacts = (
  list: readonly ArtifactSummary[],
  query: string,
  { author, format }: ArtifactFilter = {},
): ArtifactSummary[] => {
  const needle = query.trim().toLocaleLowerCase();
  return list.filter(
    (artifact) =>
      (needle === "" || artifactTitle(artifact).toLocaleLowerCase().includes(needle)) &&
      (author === undefined || artifactAuthor(artifact)?.login === author) &&
      (format === undefined || artifact.format === format),
  );
};

/** The authors present in the list, once each, in name order (the author filter's choices). */
export const artifactAuthors = (list: readonly ArtifactSummary[]): string[] =>
  [
    ...new Set(
      list.flatMap((artifact) => {
        const login = artifactAuthor(artifact)?.login;
        return login === undefined ? [] : [login];
      }),
    ),
  ].toSorted((a, b) => a.localeCompare(b));

/** A commit as a person reads it: seven characters. */
export const shortOid = (oid: string): string => oid.slice(0, 7);

/** The row's relation pill for `ref`, judged against the list's commit (spec §5.2). */
export const relationPill = (ref: ArtifactVersionRef, payload: ArtifactsPayload): string => {
  const atHead = payload.commit === payload.displayedHead;
  const words: Record<ArtifactVersionRef["relation"], () => string> = {
    "this-commit": () => (atHead ? "Current commit" : "This commit"),
    "pr-wide": () => "No associated commit",
    "other-commit": () =>
      atHead || ref.revision === null ? "Outdated" : `From ${shortOid(ref.revision)}`,
    "newer-upstream": () => "Newer push",
    "unknown-commit": () => "Unknown commit",
  };
  return words[ref.relation]();
};

/**
 * What a row with no version for the list's commit says instead of substituting one: "No version
 * for {C} · last published for {newest}". Null for a row that has a version.
 */
export const missingEvidence = (
  artifact: ArtifactSummary,
  payload: ArtifactsPayload,
): string | null => {
  if (artifact.selected !== null) return null;
  const { revision } = artifact.newest;
  const where = revision === null ? "with no associated commit" : `for ${shortOid(revision)}`;
  return `No version for ${shortOid(payload.commit)} · last published ${where}`;
};
