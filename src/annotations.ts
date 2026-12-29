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
import type { CheckRunAnnotationsWire, CheckSuiteWire } from "./github.ts";
import type { CommitCheck } from "./providers/operations.ts";
import {
  createCache,
  registerAccountScoped,
  type Cache,
  type CacheAccount,
  type DisposerScope,
} from "./cache.ts";
import type { PrRef } from "./sessions.ts";
import { legacyKey } from "./providers/github/prKeys.ts";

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
  loading?: boolean;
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

export type AnnotationsFetchedPage = CommitAnnotations & {
  drain?: () => Promise<CommitAnnotations>;
};

export interface AnnotationsCacheOptions {
  sessionKey: string;
  commit: string;
  checks: readonly CheckStatusPayload[];
  fetcher: () => Promise<AnnotationsFetchedPage>;
  stillCurrent?: () => boolean;
  onSettled?: () => void;
  /** The account `fetcher` (and its drain) reads through; defaults to the cache's own. */
  account?: CacheAccount;
}

export interface RetryAnnotationsOptions {
  stillCurrent: () => boolean;
  checksForCommit: (commit: string) => readonly CheckStatusPayload[];
  fetcher: (commit: string) => Promise<AnnotationsFetchedPage>;
  onSettled?: (commit: string) => void;
}

interface AnnotationsPagingEntry {
  sessionKey: string;
  commit: string;
  fingerprint: string;
  paging: "loading" | "failed";
  /** The account whose drain fetched the page: only its change resets this entry. */
  account: CacheAccount;
  /**
   * Gives up the drain: the incomplete first page it owns leaves the shared
   * cache and its readers are told, so the next reader fetches afresh.
   */
  abandon: () => void;
}

export const ANNOTATIONS_FAILURE_TTL_MS = 10_000;

export interface AnnotationsCacheDeps {
  account: CacheAccount;
  scope: DisposerScope;
  now?: () => number;
  failureTtlMs?: number;
  /** The PR of a session key as a log line names it (default: the key). */
  prName?: (sessionKey: string) => string;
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
  private readonly cache: Cache<string, CommitAnnotations>;
  private readonly account: CacheAccount;
  private readonly scope: DisposerScope;
  private readonly prName: (sessionKey: string) => string;
  private annotationsPaging: Record<string, AnnotationsPagingEntry> = {};
  /** The accounts whose change already resets their own paging entries, with that registration. */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: accounts with a paging reset registered
  private readonly pagingResets = new Map<CacheAccount, () => void>();

  constructor(deps: AnnotationsCacheDeps) {
    this.account = deps.account;
    this.scope = deps.scope;
    this.prName = deps.prName ?? ((sessionKey) => sessionKey);
    this.cache = createCache<string, CommitAnnotations>(
      {
        name: "annotations",
        invalidation: { on: "shared" },
        okTtlMs: Infinity,
        failureTtlMs: deps.failureTtlMs ?? ANNOTATIONS_FAILURE_TTL_MS,
        maxEntries: 200,
      },
      deps,
      (k) => k,
    );
    this.resetPagingWith(deps.account);
  }

  /** `account`'s change forgets the paging of the pages its drains fetched, no other. */
  private resetPagingWith(account: CacheAccount): void {
    if (this.pagingResets.has(account)) return;
    const unregister = registerAccountScoped(account, this.scope, {
      name: "annotations-paging",
      reset: () => this.forgetPagingOf(account),
    });
    this.pagingResets.set(account, unregister);
  }

  private forgetPagingOf(account: CacheAccount): void {
    for (const [commitKey, entry] of Object.entries(this.annotationsPaging)) {
      if (entry.account !== account) continue;
      delete this.annotationsPaging[commitKey];
      if (entry.paging === "loading") entry.abandon();
    }
  }

  /**
   * `account` serves no more (a removed identity's): its paging entries and its reset
   * registration go now rather than with the cache. The default account is never retired.
   */
  forgetAccount(account: CacheAccount): void {
    const unregister = this.pagingResets.get(account);
    if (!unregister || account === this.account) return;
    this.pagingResets.delete(account);
    unregister();
    this.forgetPagingOf(account);
  }

  async getAnnotations({
    sessionKey,
    commit,
    checks,
    fetcher,
    stillCurrent,
    onSettled,
    account = this.account,
  }: AnnotationsCacheOptions): Promise<CommitAnnotations> {
    const fingerprint = computeCompletedRunsFingerprint(checks);
    if (!fingerprint) {
      return { commit, annotations: [], runs: [], truncated: [] };
    }

    const commitKey = `${sessionKey}@${commit}`;
    const key = `${commitKey}#${fingerprint}`;
    let pendingDrain:
      | {
          initial: CommitAnnotations;
          drain: () => Promise<CommitAnnotations>;
        }
      | undefined;

    const answer = await this.cache.get(
      key,
      async () => {
        const fetched = await fetcher();
        if (!fetched.drain) {
          delete this.annotationsPaging[commitKey];
          return { kind: "ok", value: fetched };
        }
        const { drain, ...firstPage } = fetched;
        const initial: CommitAnnotations = { ...firstPage, loading: true };
        pendingDrain = { initial, drain };
        return { kind: "ok", value: initial };
      },
      { account },
    );

    if (
      pendingDrain &&
      answer.isCurrent() &&
      this.cache.peek(key)?.value === pendingDrain.initial
    ) {
      this.startDrain(commitKey, key, pendingDrain.initial, pendingDrain.drain, {
        sessionKey,
        commit,
        fingerprint,
        stillCurrent,
        onSettled,
        account,
      });
    }
    return answer.value;
  }

  private startDrain(
    commitKey: string,
    key: string,
    initial: CommitAnnotations,
    drain: () => Promise<CommitAnnotations>,
    options: {
      sessionKey: string;
      commit: string;
      fingerprint: string;
      stillCurrent?: () => boolean;
      onSettled?: () => void;
      account: CacheAccount;
    },
  ): void {
    const { sessionKey, commit, fingerprint, stillCurrent, onSettled, account } = options;
    const prev = this.annotationsPaging[commitKey];
    const alreadyFailed = prev?.fingerprint === fingerprint && prev.paging === "failed";
    const entry: AnnotationsPagingEntry = {
      sessionKey,
      commit,
      fingerprint,
      paging: "loading",
      account,
      // A reader served this page from the shared cache (another identity's,
      // say) relies on this drain alone to finish it.
      abandon: () => {
        if (this.annotationsPaging[commitKey] === entry) delete this.annotationsPaging[commitKey];
        if (this.cache.peek(key)?.value !== initial) return;
        this.cache.delete(key);
        onSettled?.();
      },
    };
    this.resetPagingWith(account);
    this.annotationsPaging[commitKey] = entry;
    // The first page passed the publication gate in this generation of the
    // account that fetched it; the drain's `put` stores its rest only while
    // that account stays in it, whatever the caller's `stillCurrent` says.
    const startGen = account.generation();
    const dropIfAbandoned = (): boolean => {
      if (
        account.generation() === startGen &&
        (stillCurrent ? stillCurrent() : true) &&
        this.cache.peek(key)?.value === initial
      ) {
        return false;
      }
      entry.abandon();
      return true;
    };

    void (async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (dropIfAbandoned()) return;
      try {
        const complete = await drain();
        if (dropIfAbandoned()) return;
        delete this.annotationsPaging[commitKey];
        this.cache.put(key, {
          kind: "ok",
          value: { ...complete, loading: false },
        });
        onSettled?.();
      } catch (error) {
        if (dropIfAbandoned()) return;
        if (!alreadyFailed) {
          console.error(
            `purr: loading remaining check annotations failed for ${this.prName(sessionKey)}@${commit.slice(0, 7)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        entry.paging = "failed";
        this.cache.put(key, {
          kind: "failure",
          value: { ...initial, loading: false },
        });
        onSettled?.();
      }
    })();
  }

  async retryFailed(
    ref: PrRef | string,
    { stillCurrent, checksForCommit, fetcher, onSettled }: RetryAnnotationsOptions,
  ): Promise<void> {
    const sessionKey = typeof ref === "string" ? ref : legacyKey(ref);
    const pending = Object.entries(this.annotationsPaging).filter(
      ([, entry]) => entry.sessionKey === sessionKey && entry.paging === "failed",
    );
    for (const [commitKey, entry] of pending) {
      if (!stillCurrent()) return;
      const { commit, fingerprint } = entry;
      const cacheKey = `${commitKey}#${fingerprint}`;
      if (computeCompletedRunsFingerprint(checksForCommit(commit)) !== fingerprint) {
        if (this.annotationsPaging[commitKey] === entry) {
          delete this.annotationsPaging[commitKey];
        }
        continue;
      }
      try {
        const { drain, ...firstPage } = await fetcher(commit);
        let complete: CommitAnnotations = firstPage;
        if (drain) {
          try {
            complete = await drain();
          } catch (drainError) {
            if (stillCurrent() && this.annotationsPaging[commitKey] === entry) {
              this.cache.put(cacheKey, {
                kind: "failure",
                value: { ...firstPage, loading: false },
              });
            }
            throw drainError;
          }
        }
        if (!stillCurrent() || this.annotationsPaging[commitKey] !== entry) {
          return;
        }
        if (computeCompletedRunsFingerprint(checksForCommit(commit)) !== fingerprint) {
          delete this.annotationsPaging[commitKey];
          continue;
        }
        delete this.annotationsPaging[commitKey];
        this.cache.put(cacheKey, {
          kind: "ok",
          value: { ...complete, loading: false },
        });
        onSettled?.(commit);
      } catch {
        if (!stillCurrent() || this.annotationsPaging[commitKey] !== entry) {
          return;
        }
      }
    }
  }

  forget(ref: PrRef | string): void {
    const sessionKey = typeof ref === "string" ? ref : legacyKey(ref);
    for (const [commitKey, entry] of Object.entries(this.annotationsPaging)) {
      if (entry.sessionKey === sessionKey) {
        delete this.annotationsPaging[commitKey];
        this.cache.delete(`${commitKey}#${entry.fingerprint}`);
      }
    }
  }

  clear(): void {
    this.annotationsPaging = {};
    this.cache.clear();
  }
}

export const createAnnotationsCache = (deps: AnnotationsCacheDeps): AnnotationsCache =>
  new AnnotationsCache(deps);

/**
 * Which check run is the evidence for a view whose right side is revision `r`.
 * A check run is evidence about the code it ran on:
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
    ownRollup: CommitCheck[] | null | undefined;
    /** The checks the session was built with, at its head. */
    sessionHeadChecks: CheckStatusPayload[];
  },
): CheckStatusPayload[] => {
  const { polled, isHead, ownRollup, sessionHeadChecks } = sources;
  if (isHead && polled.headOid === commit && polled.checks.checks.length > 0) {
    return polled.checks.checks;
  }
  if (isHead && !ownRollup) return sessionHeadChecks;
  return computeChecksRollup(ownRollup ?? []).checks;
};

/**
 * Whether any PR commit still has a check RUN that has not completed — the
 * only thing that can later add annotations to a commit. Legacy commit
 * statuses are ignored: they carry no annotations, and a required status that
 * never reports ("Expected — waiting for status") would otherwise keep the
 * server re-reading every commit's rollup on every poll, forever.
 */
export const hasPendingCheckRun = (
  commitChecks: ReadonlyMap<string, readonly CommitCheck[] | null>,
): boolean => {
  for (const items of commitChecks.values()) {
    for (const item of items ?? []) {
      if (item.kind === "status") continue;
      if (normalizeCheck(item).status !== "COMPLETED") return true;
    }
  }
  return false;
};
