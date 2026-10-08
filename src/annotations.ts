// Pure mapping from GitHub's raw check-annotations wire shape (src/github.ts)
// to the CheckAnnotationsPayload defined in @purr/api-types, plus the server-owned
// per-commit cache. Kept separate from github.ts so the mapping and cache logic are
// pure and unit-testable without any fake gh.

import type {
  AnnotationEvidencePayload,
  CheckAnnotationLevel,
  CheckAnnotationPayload,
  CheckRunOutputPayload,
  CheckStatusPayload,
  PrChecksPayload,
} from "@purr/api-types";

import { checkKeyOf, computeChecksRollup, normalizeCheck, sanitizeCheckUrl } from "./checks.ts";
import type { CheckRunAnnotationsWire, CheckSuiteWire, StatusCheckRollupItem } from "./github.ts";

const isAnnotationLevel = (level: string): level is CheckAnnotationLevel =>
  level === "NOTICE" || level === "WARNING" || level === "FAILURE";

export interface SelectedCheckRun {
  latest: CheckRunAnnotationsWire;
  effectiveAnnotationsRun: CheckRunAnnotationsWire;
  /** The suite's Actions workflow, null outside Actions — half of the check's identity. */
  workflowName: string | null;
}

/**
 * Pure selection of check runs: groups runs by (suite index, check name).
 * The latest attempt is the highest databaseId.
 * Re-run fallback: If the latest has annotations.totalCount === 0 AND an older
 * attempt in the same group has the same conclusion AND the same completedAt AND
 * totalCount > 0, use that older attempt's annotations (annotation ids from the
 * older run's databaseId). Otherwise use the latest attempt only; superseded
 * attempts contribute nothing.
 */
export const selectLatestCheckRuns = (
  suites: readonly CheckSuiteWire[] | null | undefined,
): SelectedCheckRun[] => {
  if (!suites) return [];

  const selected: SelectedCheckRun[] = [];

  for (let suiteIndex = 0; suiteIndex < suites.length; suiteIndex++) {
    const suite = suites[suiteIndex];
    if (!suite?.checkRuns?.nodes) continue;

    // Group runs by check name, preserving order of first appearance in the suite
    const groups = new Map<string, CheckRunAnnotationsWire[]>();
    for (const run of suite.checkRuns.nodes) {
      if (!run) continue;
      const existing = groups.get(run.name);
      if (existing) {
        existing.push(run);
      } else {
        groups.set(run.name, [run]);
      }
    }

    for (const attempts of groups.values()) {
      if (attempts.length === 0) continue;

      // The latest attempt is the highest databaseId
      const sorted = attempts.toSorted((a, b) => {
        const idA = a.databaseId ?? 0;
        const idB = b.databaseId ?? 0;
        return idB > idA ? 1 : idB < idA ? -1 : 0;
      });
      const latest = sorted[0]!;

      const latestCount = latest.annotations?.totalCount ?? latest.annotations?.nodes?.length ?? 0;
      let effectiveAnnotationsRun = latest;

      if (latestCount === 0) {
        const latestConclusion = latest.conclusion?.toUpperCase() ?? null;
        const latestCompletedAt = latest.completedAt ?? null;

        for (const older of sorted.slice(1)) {
          const olderConclusion = older.conclusion?.toUpperCase() ?? null;
          const olderCompletedAt = older.completedAt ?? null;
          const olderCount = older.annotations?.totalCount ?? older.annotations?.nodes?.length ?? 0;

          if (
            latestConclusion !== null &&
            olderConclusion === latestConclusion &&
            latestCompletedAt !== null &&
            olderCompletedAt === latestCompletedAt &&
            olderCount > 0
          ) {
            effectiveAnnotationsRun = older;
            break;
          }
        }
      }

      selected.push({
        latest,
        effectiveAnnotationsRun,
        workflowName: suite.workflowRun?.workflow?.name || null,
      });
    }
  }

  return selected;
};

/**
 * Completed check runs and their annotations on a single commit, as cached per commit.
 */
export interface CommitAnnotations {
  commit: string;
  annotations: CheckAnnotationPayload[];
  runs: CheckRunOutputPayload[];
  truncated: {
    checkKey: string;
    checkName: string;
    workflowName: string | null;
    shown: number;
    total: number;
  }[];
}

/**
 * Pure mapping from the GraphQL wire suites to CommitAnnotations.
 * - commit: the commit the check runs ran on
 * - runs: one CheckRunOutputPayload per selected latest attempt, INCLUDING zero-annotation runs;
 *   annotationCount = the annotations totalCount actually used; title/summary/text/"" -> null;
 *   conclusion uppercased; checkKey set from checkKeyOf(workflowName, latest.name).
 * - annotations: from the effective run (latest or fallback), with id = `${effectiveDatabaseId}:${index}`
 *   and checkKey set from checkKeyOf(workflowName, latest.name).
 * - level mapped from NOTICE / WARNING / FAILURE (dropped defensively otherwise)
 * - empty string "" for title/rawDetails mapped to null
 * - columns passed through when present, else null
 * - runner-level annotations (.github, null columns) kept in payload
 * - truncated lists runs where totalCount > nodes.length, with checkKey
 */
export const mapCheckSuites = (
  commit: string,
  suites: readonly CheckSuiteWire[] | null | undefined,
): CommitAnnotations => {
  const annotations: CheckAnnotationPayload[] = [];
  const runs: CheckRunOutputPayload[] = [];
  const truncated: CommitAnnotations["truncated"] = [];

  if (!suites) {
    return { commit, annotations, runs, truncated };
  }

  const selectedRuns = selectLatestCheckRuns(suites);

  for (const { latest, effectiveAnnotationsRun, workflowName } of selectedRuns) {
    const key = checkKeyOf(workflowName, latest.name);
    const nodes = effectiveAnnotationsRun.annotations?.nodes ?? [];
    const annotationCount = effectiveAnnotationsRun.annotations?.totalCount ?? nodes.length;

    runs.push({
      checkKey: key,
      checkName: latest.name,
      workflowName,
      checkUrl: sanitizeCheckUrl(latest.detailsUrl),
      conclusion:
        latest.conclusion && latest.conclusion.length > 0 ? latest.conclusion.toUpperCase() : null,
      title: latest.title && latest.title.length > 0 ? latest.title : null,
      summary: latest.summary && latest.summary.length > 0 ? latest.summary : null,
      text: latest.text && latest.text.length > 0 ? latest.text : null,
      annotationCount,
    });

    if (annotationCount > nodes.length) {
      truncated.push({
        checkKey: key,
        checkName: latest.name,
        workflowName,
        shown: nodes.length,
        total: annotationCount,
      });
    }

    nodes.forEach((node, index) => {
      if (!node) return;
      const upper = (node.annotationLevel ?? "").toUpperCase();
      if (!isAnnotationLevel(upper)) {
        return;
      }

      const id = `${effectiveAnnotationsRun.databaseId ?? 0}:${index}`;
      annotations.push({
        id,
        checkKey: key,
        checkName: latest.name,
        workflowName,
        checkUrl: sanitizeCheckUrl(latest.detailsUrl),
        path: node.path,
        startLine: node.location?.start?.line ?? 1,
        endLine: node.location?.end?.line ?? node.location?.start?.line ?? 1,
        startColumn: node.location?.start?.column ?? null,
        endColumn: node.location?.end?.column ?? null,
        level: upper,
        title: node.title && node.title.length > 0 ? node.title : null,
        message: node.message ?? "",
        rawDetails: node.rawDetails && node.rawDetails.length > 0 ? node.rawDetails : null,
      });
    });
  }

  return { commit, annotations, runs, truncated };
};

/**
 * Computes a deterministic fingerprint of completed check runs in the session's
 * current rollup (checkKey + completedAt, sorted). Returns empty string if no completed
 * check runs exist.
 */
export const computeCompletedRunsFingerprint = (checks: readonly CheckStatusPayload[]): string => {
  const completed = checks.filter((c) => c.status === "COMPLETED");
  if (completed.length === 0) return "";
  return completed
    .map((c) => `${c.checkKey}:${c.completedAt ?? ""}`)
    .toSorted()
    .join("\n");
};

export interface AnnotationsCacheOptions {
  sessionKey: string;
  commit: string;
  checks: readonly CheckStatusPayload[];
  fetcher: () => Promise<CommitAnnotations>;
}

/**
 * Server-owned per-commit cache for check annotations.
 * Entry is valid while the fingerprint of COMPLETED check runs in the commit's
 * rollup (checkKey + completedAt, sorted) is unchanged.
 * If the rollup has no completed CheckRun, returns empty payload without calling fetcher.
 * Concurrent requests for the same key share one in-flight promise.
 * Failures do not poison the cache and allow subsequent requests to retry.
 */
export class AnnotationsCache {
  private readonly cache = new Map<string, { fingerprint: string; payload: CommitAnnotations }>();
  /** Keyed by commit AND fingerprint: a request made after a check completed must not join a fetch started before. */
  private readonly inFlight = new Map<string, Promise<CommitAnnotations>>();
  /** Per commit, the sequence of the fetch whose result is cached — an older fetch finishing later never overwrites it. */
  private readonly cachedSeq = new Map<string, number>();
  private nextSeq = 0;

  async getAnnotations({
    sessionKey,
    commit,
    checks,
    fetcher,
  }: AnnotationsCacheOptions): Promise<CommitAnnotations> {
    const fingerprint = computeCompletedRunsFingerprint(checks);
    if (!fingerprint) {
      return { commit, annotations: [], runs: [], truncated: [] };
    }

    const key = `${sessionKey}@${commit}`;
    const cached = this.cache.get(key);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.payload;
    }

    const flightKey = `${key}#${fingerprint}`;
    const existing = this.inFlight.get(flightKey);
    if (existing) {
      return await existing;
    }

    const seq = ++this.nextSeq;
    const fetchPromise = (async () => {
      try {
        const payload = await fetcher();
        if (seq > (this.cachedSeq.get(key) ?? 0)) {
          this.cache.set(key, { fingerprint, payload });
          this.cachedSeq.set(key, seq);
        }
        return payload;
      } finally {
        this.inFlight.delete(flightKey);
      }
    })();

    this.inFlight.set(flightKey, fetchPromise);
    return await fetchPromise;
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
    this.cachedSeq.clear();
  }
}

export const createAnnotationsCache = (): AnnotationsCache => new AnnotationsCache();

/**
 * Which check run is the evidence for a view whose right side is revision `r`
 * (design: docs/superpowers/specs/2026-09-23-check-annotations-design.md, "Which
 * run is the evidence"). A check run is evidence about the code it ran on:
 *  - `r` is the head: the head's annotations, unlabelled (provenance null);
 *  - `r` is a PR commit: for each check key present in `r`'s own runs, use `r`'s
 *    annotations (provenance "commit", sourceRev r) — a clean own pass suppresses
 *    the head's annotations of that key; for keys `r` never ran, use the head's
 *    (provenance "head", sourceRev head).
 *  - A missing/empty head result must never hide `r`'s own settled results.
 */
export const selectAnnotationEvidence = (
  headPayload: CommitAnnotations | null | undefined,
  ownPayload: CommitAnnotations | null | undefined,
  r: string,
  headOid: string,
): AnnotationEvidencePayload[] => {
  const head = headPayload?.commit === headOid ? headPayload : null;

  const fromHead = (
    keep: (annotation: CheckAnnotationPayload) => boolean,
    provenance: AnnotationEvidencePayload["provenance"],
  ): AnnotationEvidencePayload[] =>
    (head?.annotations ?? [])
      .filter(keep)
      .map((annotation) => ({ annotation, sourceRev: headOid, provenance }));

  if (r === headOid) {
    return fromHead(() => true, null);
  }

  if (!ownPayload || ownPayload.commit !== r) {
    return fromHead(() => true, "head");
  }

  const ownCheckKeys = new Set(ownPayload.runs.map((run) => run.checkKey));

  return [
    ...ownPayload.annotations.map((annotation) => ({
      annotation,
      sourceRev: r,
      provenance: "commit" as const,
    })),
    ...fromHead((annotation) => !ownCheckKeys.has(annotation.checkKey), "head"),
  ];
};

/**
 * The checks rollup that fingerprints `commit`'s annotations. The poller
 * tracks GitHub's CURRENT head: after a push that is no longer the session's
 * head, and its still-running checks say nothing about `commit` — pairing them
 * would fingerprint the session head as "nothing completed" and serve it empty.
 * So the polled rollup is used only when it was observed on `commit` itself;
 * otherwise the commit's own rollup from the session (the head's, falling back
 * to the rollup the session was built with).
 */
export const annotationRollupFor = (
  commit: string,
  sources: {
    polled: Pick<PrChecksPayload, "checks" | "headOid">;
    isHead: boolean;
    ownRollup: StatusCheckRollupItem[] | null | undefined;
    sessionHeadRollup: StatusCheckRollupItem[];
  },
): CheckStatusPayload[] => {
  const { polled, isHead, ownRollup, sessionHeadRollup } = sources;
  if (isHead && polled.headOid === commit && polled.checks.checks.length > 0) {
    return polled.checks.checks;
  }
  return computeChecksRollup((isHead ? (ownRollup ?? sessionHeadRollup) : ownRollup) ?? []).checks;
};

/**
 * Whether any PR commit still has a check RUN that has not completed — the
 * only thing that can later add annotations to a commit. Legacy commit
 * statuses are ignored: they carry no annotations, and a required status that
 * never reports ("Expected — waiting for status") would otherwise keep the
 * server re-reading every commit's rollup on every poll, forever.
 */
export const hasPendingCheckRun = (
  commitChecks: ReadonlyMap<string, readonly StatusCheckRollupItem[] | null>,
): boolean => {
  for (const items of commitChecks.values()) {
    for (const item of items ?? []) {
      // oxlint-disable-next-line no-underscore-dangle -- GitHub's own GraphQL discriminant field name
      if (item.__typename === "StatusContext") continue;
      if (normalizeCheck(item).status !== "COMPLETED") return true;
    }
  }
  return false;
};
