// Persisted per-identity reach and past repo involvement (spec §7, §8.1 steps 4, 5, 7).
// Stored per host at `identity-reach.json` in the state directory via `createJsonFileStore`
// (stat-signature memo, atomic 0600 write in 0700 directory, refusing writes on unreadable or
// newer-version files). Never opened while fewer than two stored identities can act.

import { createJsonFileStore, type JsonFileRead, type JsonFileSystem } from "./jsonFileStore.ts";

export const IDENTITY_REACH_FILE = "identity-reach.json";
export const REACH_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1_000;
export const INFERRED_REACH_MAX_AGE_MS = 48 * 60 * 60 * 1_000;
/** Controller ruling: persisted team memberships older than 7 days are dropped by `teamsOf`. */
export const TEAMS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
export const NOT_VISIBLE_TTL_MS = 24 * 60 * 60 * 1_000;
export const CHECKED_OWNER_TTL_MS = 24 * 60 * 60 * 1_000;
export const REPO_INVOLVEMENT_TTL_MS = 21 * 24 * 60 * 60 * 1_000;
export const REPO_INVOLVEMENT_NONE_TTL_MS = 24 * 60 * 60 * 1_000;
export const MAX_CACHED_REPO_ENTRIES = 500;
export const MAX_CACHED_OWNER_ENTRIES = 200;

/** The file version this purr reads and writes. */
const VERSION = 1;

export type RepoVisibility = "private" | "internal" | "public" | "unknown";
export type CachedInvolvementOutcome = "involved" | "none" | "unsearchable";

export interface WithheldSsoOrg {
  id?: string;
  login: string | null;
}

export interface ReachSnapshot {
  refreshedAt: string | null;
  /** Stored identity's `credentialAt` when refreshed; null when absent on the stored identity. */
  credentialAt: string | null;
  complete: { orgs: boolean; repos: boolean; teams: boolean };
  orgs: readonly string[];
  repos: readonly string[];
  /** Strictly `visibility === "private"` repos (never `"internal"` or `"public"`), lowercased. */
  privateRepos: readonly string[];
  /** Lowercased `org/slug` memberships. */
  teams: readonly string[];
  needsAuthorising: readonly WithheldSsoOrg[];
}

export interface ReachCandidateRef {
  userId: string;
  /** Current `StoredIdentity.credentialAt`; `undefined` (legacy entry) is never eligible for snapshot inference. */
  credentialAt?: string;
}

export interface RepoReachLookup {
  /** Fresh matching snapshot lists `owner/repo` in `repos`. */
  visible: ReadonlySet<string>;
  /**
   * Inferred unable to see `owner/repo` (R2: never hard-observed `notVisible`):
   * - persisted `< 24 h` `notVisibleRepos` entry recorded under the candidate's `credentialAt`
   *   (none for a legacy candidate); or
   * - fresh (`<= 48 h`) snapshot whose `credentialAt` is non-null and equals `candidate.credentialAt`:
   *   `owner` in `needsAuthorising`, or `complete.repos === true` missing `owner/repo` when
   *   `knownVisibility === "private"` (or any fresh matching snapshot's `privateRepos` contains `owner/repo`).
   */
  inferredNotVisible: ReadonlySet<string>;
  /** Fresh matching candidates whose `orgs` contains `owner` (for org-member-first trial ordering). */
  orgMembers: ReadonlySet<string>;
}

/** What fresh matching snapshots (same rule as `RepoReachLookup`) say about one owner. */
export interface OwnerReachLookup {
  /** The owner is in `orgs`, or owns a repo in `repos`. */
  known: ReadonlySet<string>;
  /** The owner is in `needsAuthorising` (SAML withholds it from this credential). */
  needsAuthorising: ReadonlySet<string>;
}

/**
 * Per-host persisted reach and past repo involvement. Every `repo` parameter on this store is
 * `"owner/repo"` (case-insensitive).
 */
export interface IdentityReachStore {
  get(userId: string): ReachSnapshot | null;
  /**
   * Teams of `userId` when `refreshedAt` is `<= 7 days` old (`TEAMS_MAX_AGE_MS`) and `credentialAt`
   * has not changed; else empty set (controller ruling).
   */
  teamsOf(userId: string, now: number, credentialAt?: string): ReadonlySet<string>;
  /**
   * `repo` is `"owner/repo"` (case-insensitive), matching every other `repo` parameter here; the
   * owner (for `orgMembers` and `needsAuthorising`) is its part before the slash.
   */
  repoReach(
    candidates: readonly ReachCandidateRef[],
    repo: string,
    now: number,
    knownVisibility?: RepoVisibility,
  ): RepoReachLookup;
  /**
   * `owner`'s place in each candidate's reach, from snapshots that are fresh (`<= 48 h`) and
   * recorded under the candidate's current `credentialAt` only (a legacy candidate has none).
   */
  ownerReach(
    candidates: readonly ReachCandidateRef[],
    owner: string,
    now: number,
  ): OwnerReachLookup;
  /**
   * Cached past-involvement answers for `pool` on `owner/repo`:
   * - `"unsearchable"` (HTTP 422) maps to `false` ONLY while `< 24 h` old, regardless of other candidates;
   * - `"involved"` (`true`) and `"none"` (`false`) use a 21-day TTL when any pool member has a fresh
   *   `"involved"`, and a 24-hour TTL when none does.
   */
  pastInvolvementOf(
    pool: readonly ReachCandidateRef[],
    repo: string,
    now: number,
  ): ReadonlyMap<string, boolean>;
  /**
   * Whether `owner` is known to `userId`'s reach: in the recorded `orgs`, the owner of a recorded
   * repo (a user's or an org's repo it collaborates on) or named in `needsAuthorising` (any
   * snapshot age), or checked by a surprise refresh `< 24 h` ago.
   * Snapshot membership has no freshness gate (Task 6 ruling): it only stops a surprise refresh
   * from looping, the refresh controller already refreshes a live identity whose snapshot is
   * older than 24 h or from another `credentialAt`, and a stale "seen" costs at most a refresh
   * that waits for the next scheduled one, never a routing decision.
   */
  hasSeenOwner(userId: string, owner: string, now: number): boolean;
  hasFreshNotVisibleRepo(userId: string, repo: string, now: number, credentialAt?: string): boolean;
  /**
   * Replaces `userId`'s snapshot. Kept across it, so surprise refreshes never ping-pong: unexpired
   * `checkedOwners` and `involvement`; fresh (`< 24 h`) `notVisibleRepos` from the same
   * `credentialAt`, even when REST lists the repo again (a read under this credential failed;
   * only a successful read, `noteRepoVisible`, clears it); and, from the same `credentialAt`,
   * SAML orgs noted from refusals (`noteNeedsAuthorising`: id-less, named), which REST may never
   * withhold by id. `replaceNotedSso` (an explicit "Check again") drops those noted orgs, so
   * `needsAuthorising` is exactly what REST withheld.
   */
  setRefreshed(
    userId: string,
    snapshot: Omit<ReachSnapshot, "refreshedAt"> & { refreshedAt: string },
    now: number,
    options?: { replaceNotedSso?: boolean },
  ): boolean;
  noteRepoVisible(
    userId: string,
    repo: string,
    options?: { visibility?: RepoVisibility; credentialAt?: string },
  ): { wrote: boolean; clearedSso: boolean };
  noteRepoNotVisible(userId: string, repo: string, nowIso: string, credentialAt?: string): boolean;
  noteNeedsAuthorising(userId: string, org: WithheldSsoOrg, credentialAt?: string): boolean;
  noteOwnerChecked(userId: string, owner: string, nowIso: string): boolean;
  setRepoInvolvement(
    userId: string,
    repo: string,
    outcome: CachedInvolvementOutcome,
    checkedAt: string,
  ): boolean;
  removeIdentity(userId: string): boolean;
}

interface NotVisibleRepoEntry {
  checkedAt: string;
  credentialAt: string | null;
}

interface RepoInvolvementEntry {
  outcome: CachedInvolvementOutcome;
  checkedAt: string;
}

interface IdentityReachRecord {
  refreshedAt: string | null;
  credentialAt: string | null;
  complete: { orgs: boolean; repos: boolean; teams: boolean };
  orgs: string[];
  repos: string[];
  privateRepos: string[];
  teams: string[];
  needsAuthorising: WithheldSsoOrg[];
  notVisibleRepos: Record<string, NotVisibleRepoEntry>;
  checkedOwners: Record<string, string>;
  involvement: Record<string, RepoInvolvementEntry>;
}

interface ReachFileData {
  version: number;
  identities: Record<string, IdentityReachRecord>;
}

const emptyReachData = (): ReachFileData => ({ version: VERSION, identities: {} });

const emptyIdentityRecord = (credentialAt: string | null = null): IdentityReachRecord => ({
  refreshedAt: null,
  credentialAt,
  complete: { orgs: false, repos: false, teams: false },
  orgs: [],
  repos: [],
  privateRepos: [],
  teams: [],
  needsAuthorising: [],
  notVisibleRepos: {},
  checkedOwners: {},
  involvement: {},
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const ownEntry = <V>(record: Record<string, V>, key: string): V | null =>
  Object.hasOwn(record, key) ? (record[key] ?? null) : null;

const withoutKey = <V>(record: Record<string, V>, key: string): Record<string, V> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const normalizeLowerList = (items: readonly string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const lower = item.toLowerCase();
    if (lower.length > 0 && !seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out;
};

const decodeStringList = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? normalizeLowerList(raw.filter((item): item is string => typeof item === "string"))
    : [];

const mergeWithheldSsoOrgs = (items: readonly WithheldSsoOrg[]): WithheldSsoOrg[] => {
  const out: WithheldSsoOrg[] = [];
  for (const item of items) {
    const id = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
    const login =
      typeof item.login === "string" && item.login.length > 0 ? item.login.toLowerCase() : null;
    const matchIndex = out.findIndex(
      (existing) =>
        (id !== undefined && existing.id === id) ||
        (login !== null && existing.login === login) ||
        (id === undefined &&
          login === null &&
          existing.id === undefined &&
          existing.login === null),
    );
    if (matchIndex >= 0) {
      const existing = out[matchIndex]!;
      const mergedId = existing.id ?? id;
      out[matchIndex] = {
        ...(mergedId !== undefined ? { id: mergedId } : {}),
        login: existing.login ?? login,
      };
    } else {
      out.push({ ...(id !== undefined ? { id } : {}), login });
    }
  }
  return out;
};

const sameWithheldSsoOrgs = (a: readonly WithheldSsoOrg[], b: readonly WithheldSsoOrg[]): boolean =>
  a.length === b.length &&
  a.every((item, idx) => item.id === b[idx]?.id && item.login === b[idx]?.login);

const decodeWithheldOrgs = (raw: unknown): WithheldSsoOrg[] => {
  if (!Array.isArray(raw)) return [];
  const candidates: WithheldSsoOrg[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const login = entry.login;
    if (login !== null && typeof login !== "string") continue;
    const id = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined;
    candidates.push({ ...(id !== undefined ? { id } : {}), login });
  }
  return mergeWithheldSsoOrgs(candidates);
};

const parsedTime = (iso: string): number | null => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/** Caps a keyed map to `max` entries, retaining the entries with the newest timestamps. */
const capNewestEntries = <V>(
  entries: readonly (readonly [string, V])[],
  max: number,
  checkedAtOf: (value: V) => string,
): Record<string, V> => {
  if (entries.length <= max) return Object.fromEntries(entries);
  const indexed = entries.map(([key, value], idx) => ({
    key,
    value,
    idx,
    ms: parsedTime(checkedAtOf(value)) ?? -Infinity,
  }));
  indexed.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.idx - b.idx));
  return Object.fromEntries(
    indexed.slice(indexed.length - max).map(({ key, value }) => [key, value]),
  );
};

const isOutcome = (value: unknown): value is CachedInvolvementOutcome =>
  value === "involved" || value === "none" || value === "unsearchable";

const decodeNotVisibleRepos = (raw: unknown): Record<string, NotVisibleRepoEntry> => {
  if (!isRecord(raw)) return {};
  const entries: [string, NotVisibleRepoEntry][] = [];
  for (const [repo, val] of Object.entries(raw)) {
    if (!isRecord(val) || typeof val.checkedAt !== "string") continue;
    if (
      val.credentialAt !== undefined &&
      val.credentialAt !== null &&
      typeof val.credentialAt !== "string"
    ) {
      continue;
    }
    entries.push([
      repo.toLowerCase(),
      {
        checkedAt: val.checkedAt,
        credentialAt: typeof val.credentialAt === "string" ? val.credentialAt : null,
      },
    ]);
  }
  return capNewestEntries(entries, MAX_CACHED_REPO_ENTRIES, (v) => v.checkedAt);
};

const decodeCheckedOwners = (raw: unknown): Record<string, string> => {
  if (!isRecord(raw)) return {};
  const entries: [string, string][] = [];
  for (const [owner, checkedAt] of Object.entries(raw)) {
    if (typeof checkedAt === "string") {
      entries.push([owner.toLowerCase(), checkedAt]);
    }
  }
  return capNewestEntries(entries, MAX_CACHED_OWNER_ENTRIES, (v) => v);
};

const decodeInvolvement = (raw: unknown): Record<string, RepoInvolvementEntry> => {
  if (!isRecord(raw)) return {};
  const entries: [string, RepoInvolvementEntry][] = [];
  for (const [repo, val] of Object.entries(raw)) {
    if (!isRecord(val) || !isOutcome(val.outcome) || typeof val.checkedAt !== "string") continue;
    entries.push([repo.toLowerCase(), { outcome: val.outcome, checkedAt: val.checkedAt }]);
  }
  return capNewestEntries(entries, MAX_CACHED_REPO_ENTRIES, (v) => v.checkedAt);
};

const decodeIdentityRecord = (raw: unknown): IdentityReachRecord | null => {
  if (!isRecord(raw)) return null;
  const completeRaw = isRecord(raw.complete) ? raw.complete : null;
  return {
    refreshedAt: typeof raw.refreshedAt === "string" ? raw.refreshedAt : null,
    credentialAt: typeof raw.credentialAt === "string" ? raw.credentialAt : null,
    complete: {
      orgs: completeRaw?.orgs === true,
      repos: completeRaw?.repos === true,
      teams: completeRaw?.teams === true,
    },
    orgs: decodeStringList(raw.orgs),
    repos: decodeStringList(raw.repos),
    privateRepos: decodeStringList(raw.privateRepos),
    teams: decodeStringList(raw.teams),
    needsAuthorising: decodeWithheldOrgs(raw.needsAuthorising),
    notVisibleRepos: decodeNotVisibleRepos(raw.notVisibleRepos),
    checkedOwners: decodeCheckedOwners(raw.checkedOwners),
    involvement: decodeInvolvement(raw.involvement),
  };
};

const decodeReachData = (raw: unknown): ReachFileData => {
  if (!isRecord(raw)) return emptyReachData();
  if (typeof raw.version === "number" && raw.version > VERSION) {
    return { version: raw.version, identities: {} };
  }
  if (raw.version !== VERSION) return emptyReachData();
  const identities: Record<string, IdentityReachRecord> = {};
  if (isRecord(raw.identities)) {
    for (const [userId, val] of Object.entries(raw.identities)) {
      const decoded = decodeIdentityRecord(val);
      if (decoded !== null) {
        identities[userId] = decoded;
      }
    }
  }
  return { version: VERSION, identities };
};

const snapshotView = (record: IdentityReachRecord): ReachSnapshot => ({
  refreshedAt: record.refreshedAt,
  credentialAt: record.credentialAt,
  complete: { ...record.complete },
  orgs: [...record.orgs],
  repos: [...record.repos],
  privateRepos: [...record.privateRepos],
  teams: [...record.teams],
  needsAuthorising: record.needsAuthorising.map((o) => ({ ...o })),
});

const isFreshMatchingSnapshot = (
  record: IdentityReachRecord,
  candidateCredentialAt: string | undefined,
  now: number,
): boolean => {
  if (candidateCredentialAt === undefined || record.credentialAt === null) return false;
  if (record.credentialAt !== candidateCredentialAt || record.refreshedAt === null) return false;
  const refreshedMs = parsedTime(record.refreshedAt);
  return refreshedMs !== null && now - refreshedMs <= INFERRED_REACH_MAX_AGE_MS;
};

const hasFreshNotVisibleIn = (
  record: IdentityReachRecord,
  repoLower: string,
  now: number,
  credentialAt: string | undefined,
): boolean => {
  const found = ownEntry(record.notVisibleRepos, repoLower);
  if (found === null) return false;
  // A legacy candidate (no `credentialAt`) matches only entries recorded without one.
  if (found.credentialAt !== (credentialAt ?? null)) return false;
  const checkedMs = parsedTime(found.checkedAt);
  return checkedMs !== null && now - checkedMs < NOT_VISIBLE_TTL_MS;
};

/**
 * Prepares an identity record for an incremental credential-scoped observation (`noteRepoVisible`
 * or `noteNeedsAuthorising`): if `credentialAt` indicates the stored identity rotated credentials
 * since `prev`, resets stale credential-dependent snapshot/notVisible state while keeping
 * `checkedOwners` and `involvement`.
 */
const prepareIncrementalBase = (
  prev: IdentityReachRecord | null,
  credentialAt: string | undefined,
): { base: IdentityReachRecord; reset: boolean } => {
  if (prev === null) {
    return { base: emptyIdentityRecord(credentialAt ?? null), reset: true };
  }
  if (credentialAt === undefined || prev.credentialAt === credentialAt) {
    return { base: prev, reset: false };
  }
  if (prev.credentialAt === null && prev.refreshedAt === null) {
    return { base: { ...prev, credentialAt }, reset: true };
  }
  return {
    base: {
      ...emptyIdentityRecord(credentialAt),
      checkedOwners: prev.checkedOwners,
      involvement: prev.involvement,
    },
    reset: true,
  };
};

const reachOver = (store: {
  read(): JsonFileRead<ReachFileData>;
  set(data: ReachFileData): void;
}): IdentityReachStore => {
  const writable = (): ReachFileData | null => {
    const current = store.read();
    if (current.kind === "unreadable" || current.data.version > VERSION) return null;
    return current.data;
  };

  return {
    get(userId) {
      const record = ownEntry(store.read().data.identities, userId);
      return record === null ? null : snapshotView(record);
    },

    teamsOf(userId, now, credentialAt) {
      const record = ownEntry(store.read().data.identities, userId);
      if (record === null || record.refreshedAt === null) return new Set();
      const refreshedMs = parsedTime(record.refreshedAt);
      if (refreshedMs === null || now - refreshedMs > TEAMS_MAX_AGE_MS) return new Set();
      if (credentialAt !== undefined && record.credentialAt !== credentialAt) return new Set();
      return new Set(record.teams);
    },

    repoReach(candidates, repo, now, knownVisibility) {
      const data = store.read().data;
      const fullRepo = repo.toLowerCase();
      const slash = fullRepo.indexOf("/");
      // A bare name (no owner) matches no org: every `repo` here is "owner/repo".
      const ownerLower = slash > 0 ? fullRepo.slice(0, slash) : null;

      const resolved = candidates.map((candidate) => {
        const record = ownEntry(data.identities, candidate.userId);
        const freshSnapshot =
          record !== null && isFreshMatchingSnapshot(record, candidate.credentialAt, now);
        return { candidate, record, freshSnapshot };
      });

      const isKnownPrivate =
        knownVisibility === "private" ||
        ((knownVisibility === undefined || knownVisibility === "unknown") &&
          resolved.some(
            ({ record, freshSnapshot }) =>
              freshSnapshot && record !== null && record.privateRepos.includes(fullRepo),
          ));

      const visible = new Set<string>();
      const inferredNotVisible = new Set<string>();
      const orgMembers = new Set<string>();

      for (const { candidate, record, freshSnapshot } of resolved) {
        if (record === null) continue;
        const freshNotVisible = hasFreshNotVisibleIn(record, fullRepo, now, candidate.credentialAt);
        if (freshNotVisible) {
          inferredNotVisible.add(candidate.userId);
        }
        if (!freshSnapshot) continue;

        if (ownerLower !== null && record.orgs.includes(ownerLower)) {
          orgMembers.add(candidate.userId);
        }
        const ownerNeedsSso = record.needsAuthorising.some(
          (org) => org.login !== null && org.login === ownerLower,
        );
        if (ownerNeedsSso) {
          inferredNotVisible.add(candidate.userId);
        } else if (!freshNotVisible && record.repos.includes(fullRepo)) {
          visible.add(candidate.userId);
        } else if (record.complete.repos && isKnownPrivate) {
          inferredNotVisible.add(candidate.userId);
        }
      }

      return { visible, inferredNotVisible, orgMembers };
    },

    ownerReach(candidates, owner, now) {
      const data = store.read().data;
      const ownerLower = owner.toLowerCase();
      const known = new Set<string>();
      const needsAuthorising = new Set<string>();
      for (const candidate of candidates) {
        const record = ownEntry(data.identities, candidate.userId);
        if (record === null || !isFreshMatchingSnapshot(record, candidate.credentialAt, now)) {
          continue;
        }
        if (record.needsAuthorising.some((org) => org.login?.toLowerCase() === ownerLower)) {
          needsAuthorising.add(candidate.userId);
        }
        if (
          record.orgs.includes(ownerLower) ||
          record.repos.some((repo) => repo.startsWith(`${ownerLower}/`))
        ) {
          known.add(candidate.userId);
        }
      }
      return { known, needsAuthorising };
    },

    pastInvolvementOf(pool, repo, now) {
      const data = store.read().data;
      const repoLower = repo.toLowerCase();
      const entries: { userId: string; outcome: CachedInvolvementOutcome; checkedMs: number }[] =
        [];

      for (const candidate of pool) {
        const record = ownEntry(data.identities, candidate.userId);
        if (record === null) continue;
        const found = ownEntry(record.involvement, repoLower);
        if (found === null) continue;
        const checkedMs = parsedTime(found.checkedAt);
        if (checkedMs === null) continue;
        entries.push({ userId: candidate.userId, outcome: found.outcome, checkedMs });
      }

      const anyInvolved = entries.some(
        (e) => e.outcome === "involved" && now - e.checkedMs <= REPO_INVOLVEMENT_TTL_MS,
      );

      const out = new Map<string, boolean>();
      for (const entry of entries) {
        const age = now - entry.checkedMs;
        if (entry.outcome === "unsearchable") {
          if (age < REPO_INVOLVEMENT_NONE_TTL_MS) {
            out.set(entry.userId, false);
          }
        } else if (anyInvolved) {
          if (age <= REPO_INVOLVEMENT_TTL_MS) {
            out.set(entry.userId, entry.outcome === "involved");
          }
        } else if (age < REPO_INVOLVEMENT_NONE_TTL_MS) {
          out.set(entry.userId, false);
        }
      }
      return out;
    },

    hasSeenOwner(userId, owner, now) {
      const record = ownEntry(store.read().data.identities, userId);
      if (record === null) return false;
      const ownerLower = owner.toLowerCase();
      if (record.orgs.includes(ownerLower)) return true;
      if (record.repos.some((repo) => repo.startsWith(`${ownerLower}/`))) return true;
      if (record.needsAuthorising.some((org) => org.login !== null && org.login === ownerLower)) {
        return true;
      }
      const checkedAt = ownEntry(record.checkedOwners, ownerLower);
      if (checkedAt === null) return false;
      const checkedMs = parsedTime(checkedAt);
      return checkedMs !== null && now - checkedMs < CHECKED_OWNER_TTL_MS;
    },

    hasFreshNotVisibleRepo(userId, repo, now, credentialAt) {
      const record = ownEntry(store.read().data.identities, userId);
      if (record === null) return false;
      return hasFreshNotVisibleIn(record, repo.toLowerCase(), now, credentialAt);
    },

    setRefreshed(userId, snapshot, now, options) {
      const data = writable();
      if (data === null) return false;
      const prev = ownEntry(data.identities, userId);

      const repos = normalizeLowerList(snapshot.repos);
      const sameCredential = prev !== null && prev.credentialAt === snapshot.credentialAt;

      const keptNotVisible = prev
        ? Object.entries(prev.notVisibleRepos).filter(([, val]) => {
            if (val.credentialAt !== snapshot.credentialAt) return false;
            const ms = parsedTime(val.checkedAt);
            return ms !== null && now - ms < NOT_VISIBLE_TTL_MS;
          })
        : [];

      const keptCheckedOwners = prev
        ? Object.entries(prev.checkedOwners).filter(([, checkedAt]) => {
            const ms = parsedTime(checkedAt);
            return ms !== null && now - ms < CHECKED_OWNER_TTL_MS;
          })
        : [];

      const keptInvolvement = prev
        ? Object.entries(prev.involvement).filter(([, val]) => {
            const ms = parsedTime(val.checkedAt);
            if (ms === null) return false;
            const age = now - ms;
            return val.outcome === "unsearchable"
              ? age < REPO_INVOLVEMENT_NONE_TTL_MS
              : age <= REPO_INVOLVEMENT_TTL_MS;
          })
        : [];

      const nextRecord: IdentityReachRecord = {
        refreshedAt: snapshot.refreshedAt,
        credentialAt: snapshot.credentialAt,
        complete: { ...snapshot.complete },
        orgs: normalizeLowerList(snapshot.orgs),
        repos,
        privateRepos: normalizeLowerList(snapshot.privateRepos),
        teams: normalizeLowerList(snapshot.teams),
        needsAuthorising: mergeWithheldSsoOrgs([
          ...snapshot.needsAuthorising,
          ...(sameCredential && options?.replaceNotedSso !== true
            ? prev.needsAuthorising.filter((org) => org.id === undefined && org.login !== null)
            : []),
        ]),
        notVisibleRepos: capNewestEntries(
          keptNotVisible,
          MAX_CACHED_REPO_ENTRIES,
          (v) => v.checkedAt,
        ),
        checkedOwners: capNewestEntries(keptCheckedOwners, MAX_CACHED_OWNER_ENTRIES, (v) => v),
        involvement: capNewestEntries(keptInvolvement, MAX_CACHED_REPO_ENTRIES, (v) => v.checkedAt),
      };

      store.set({
        ...data,
        identities: { ...data.identities, [userId]: nextRecord },
      });
      return true;
    },

    noteRepoVisible(userId, repo, options) {
      const data = writable();
      if (data === null) return { wrote: false, clearedSso: false };
      const prev = ownEntry(data.identities, userId);
      const { base, reset } = prepareIncrementalBase(prev, options?.credentialAt);

      const repoLower = repo.toLowerCase();
      const slash = repoLower.indexOf("/");
      const ownerLower = slash > 0 ? repoLower.slice(0, slash) : "";

      // Repos noted between refreshes are capped (the oldest go first). A list that lost
      // entries no longer counts as complete, so no absence from it is inferred.
      const addedRepo = !base.repos.includes(repoLower);
      let nextRepos = addedRepo ? [...base.repos, repoLower] : base.repos;
      let nextComplete = base.complete;
      if (nextRepos.length > MAX_CACHED_REPO_ENTRIES) {
        nextRepos = nextRepos.slice(-MAX_CACHED_REPO_ENTRIES);
        nextComplete = { ...base.complete, repos: false };
      }
      let nextPrivateRepos = base.privateRepos;
      if (options?.visibility === "private" && !base.privateRepos.includes(repoLower)) {
        nextPrivateRepos = [...base.privateRepos, repoLower].slice(-MAX_CACHED_REPO_ENTRIES);
      } else if (
        (options?.visibility === "public" || options?.visibility === "internal") &&
        base.privateRepos.includes(repoLower)
      ) {
        nextPrivateRepos = base.privateRepos.filter((r) => r !== repoLower);
      }

      const clearsSsoForVisibility =
        options?.visibility === "private" || options?.visibility === "internal";
      const nextNeedsAuthorising =
        ownerLower === "" || !clearsSsoForVisibility
          ? base.needsAuthorising
          : base.needsAuthorising.filter((org) => org.login === null || org.login !== ownerLower);
      const clearedSso = nextNeedsAuthorising.length < base.needsAuthorising.length;

      const hadNotVisible = Object.hasOwn(base.notVisibleRepos, repoLower);
      const nextNotVisibleRepos = hadNotVisible
        ? withoutKey(base.notVisibleRepos, repoLower)
        : base.notVisibleRepos;

      const changed =
        prev === null ||
        reset ||
        addedRepo ||
        nextPrivateRepos !== base.privateRepos ||
        clearedSso ||
        hadNotVisible;

      if (!changed) return { wrote: false, clearedSso: false };

      store.set({
        ...data,
        identities: {
          ...data.identities,
          [userId]: {
            ...base,
            complete: nextComplete,
            repos: nextRepos,
            privateRepos: nextPrivateRepos,
            needsAuthorising: nextNeedsAuthorising,
            notVisibleRepos: nextNotVisibleRepos,
          },
        },
      });
      return { wrote: true, clearedSso };
    },

    noteRepoNotVisible(userId, repo, nowIso, credentialAt) {
      const data = writable();
      if (data === null) return false;
      const prev = ownEntry(data.identities, userId) ?? emptyIdentityRecord(credentialAt ?? null);
      const repoLower = repo.toLowerCase();
      const nextEntry: NotVisibleRepoEntry = {
        checkedAt: nowIso,
        credentialAt: credentialAt ?? null,
      };
      const existing = ownEntry(prev.notVisibleRepos, repoLower);
      if (
        existing !== null &&
        existing.checkedAt === nextEntry.checkedAt &&
        existing.credentialAt === nextEntry.credentialAt
      ) {
        return false;
      }
      const merged = Object.entries({ ...prev.notVisibleRepos, [repoLower]: nextEntry });
      store.set({
        ...data,
        identities: {
          ...data.identities,
          [userId]: {
            ...prev,
            notVisibleRepos: capNewestEntries(merged, MAX_CACHED_REPO_ENTRIES, (v) => v.checkedAt),
          },
        },
      });
      return true;
    },

    noteNeedsAuthorising(userId, org, credentialAt) {
      const data = writable();
      if (data === null) return false;
      const prev = ownEntry(data.identities, userId);
      const { base, reset } = prepareIncrementalBase(prev, credentialAt);
      const nextNeedsAuthorising = mergeWithheldSsoOrgs([...base.needsAuthorising, org]);
      const changed =
        prev === null || reset || !sameWithheldSsoOrgs(base.needsAuthorising, nextNeedsAuthorising);
      if (!changed) return false;

      store.set({
        ...data,
        identities: {
          ...data.identities,
          [userId]: {
            ...base,
            needsAuthorising: nextNeedsAuthorising,
          },
        },
      });
      return true;
    },

    noteOwnerChecked(userId, owner, nowIso) {
      const data = writable();
      if (data === null) return false;
      const prev = ownEntry(data.identities, userId);
      const ownerLower = owner.toLowerCase();
      const nowMs = parsedTime(nowIso);

      if (prev !== null) {
        const existingAt = ownEntry(prev.checkedOwners, ownerLower);
        if (existingAt !== null) {
          if (existingAt === nowIso) return false;
          const existingMs = parsedTime(existingAt);
          if (existingMs !== null && nowMs !== null && nowMs - existingMs < CHECKED_OWNER_TTL_MS) {
            return false;
          }
        }
      }

      const base = prev ?? emptyIdentityRecord();
      const merged = Object.entries({ ...base.checkedOwners, [ownerLower]: nowIso });
      store.set({
        ...data,
        identities: {
          ...data.identities,
          [userId]: {
            ...base,
            checkedOwners: capNewestEntries(merged, MAX_CACHED_OWNER_ENTRIES, (v) => v),
          },
        },
      });
      return true;
    },

    setRepoInvolvement(userId, repo, outcome, checkedAt) {
      const data = writable();
      if (data === null) return false;
      const prev = ownEntry(data.identities, userId);
      const repoLower = repo.toLowerCase();
      if (prev !== null) {
        const existing = ownEntry(prev.involvement, repoLower);
        if (existing !== null && existing.outcome === outcome && existing.checkedAt === checkedAt) {
          return false;
        }
      }
      const base = prev ?? emptyIdentityRecord();
      const merged = Object.entries({
        ...base.involvement,
        [repoLower]: { outcome, checkedAt },
      });
      store.set({
        ...data,
        identities: {
          ...data.identities,
          [userId]: {
            ...base,
            involvement: capNewestEntries(merged, MAX_CACHED_REPO_ENTRIES, (v) => v.checkedAt),
          },
        },
      });
      return true;
    },

    removeIdentity(userId) {
      const data = writable();
      if (data === null) return false;
      if (!Object.hasOwn(data.identities, userId)) return false;
      store.set({
        ...data,
        identities: withoutKey(data.identities, userId),
      });
      return true;
    },
  };
};

/**
 * The SAML orgs withholding themselves from `identity`'s reach, as Settings and tab views show
 * them: the stored snapshot's `needsAuthorising` with no freshness gate (a warning stays until a
 * read succeeds or "Check again"), ignoring a snapshot from a replaced `credentialAt`.
 */
export const withheldSsoOrgsOf = (
  reach: IdentityReachStore,
  identity: { userId: string; credentialAt?: string },
): readonly WithheldSsoOrg[] => {
  const snapshot = reach.get(identity.userId);
  if (snapshot === null || snapshot.credentialAt !== (identity.credentialAt ?? null)) return [];
  return snapshot.needsAuthorising;
};

export const fileIdentityReach = (
  path: string,
  options?: { parse?: (text: string) => unknown; fs?: JsonFileSystem },
): IdentityReachStore =>
  reachOver(
    createJsonFileStore(path, {
      decode: decodeReachData,
      empty: emptyReachData,
      parse: options?.parse,
      fs: options?.fs,
    }),
  );

export const createInMemoryIdentityReach = (): IdentityReachStore => {
  let data = emptyReachData();
  return reachOver({
    read: () => ({ kind: "ok", data: structuredClone(data) }),
    set: (next) => {
      data = structuredClone(next);
    },
  });
};
