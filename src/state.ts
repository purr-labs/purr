// Persisted review state. Reviewed state is line marks plus acknowledgements
// of line-less changes, each keyed by the blob pair it was made on and the
// revision its identity was read at; coverage projects them onto any view at
// read time (see `src/coverage.ts`).

import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  CarryOverEntry,
  ChangeIdentity,
  FileAck,
  Mark,
  NameObservation,
  PrIdentity,
  PrStackRead,
  Side,
} from "@purr/api-types";
import { storageRoot, stateDir } from "./hostStorage.ts";
import { isStateFileName, lockFile, ownerFile, stateFile } from "./prFiles.ts";
export { stateDir } from "./hostStorage.ts";
export type { FileAck, Mark, NameObservation } from "@purr/api-types";

export const ABSENT_BLOB = "absent";

/**
 * A purr-local named note on one diff line, blob+line-keyed exactly like
 * reviewed state: a note anchors to a specific blob's line, so it survives
 * a rebase that leaves the file untouched and silently stops resolving once
 * a later commit rewrites that blob (see `review.noteLocator`).
 */
export interface Note {
  id: string;
  blobSha: string;
  line: number;
  side: Side;
  name: string;
  note?: string;
}

/**
 * Per-PR persisted review progress. Reviewed state is the ONLY review data
 * purr stores itself — comments and reviews live natively on GitHub.
 */
/** A write operation's receipt in the review state (`ReviewState.recentOps`). */
export interface RecentOp {
  id: string;
  committed: number;
}

/** How many receipts `ReviewState.recentOps` keeps. */
export const RECENT_OPS_LIMIT = 256;

/** `recentOps` with `id`'s receipt at `committed` last, bounded to `RECENT_OPS_LIMIT`. */
export const withRecentOp = (
  recentOps: readonly RecentOp[],
  id: string,
  committed: number,
): RecentOp[] =>
  [...recentOps.filter((op) => op.id !== id), { id, committed }].slice(-RECENT_OPS_LIMIT);

/** Lines of one version of a file, by blob. */
interface SavedLines {
  blob: string;
  lines: [number, number][];
}

/**
 * A file that may be one that went (`SavedReview.returned`), as a mark names it. One that went too
 * (`isLost`) is a name to look for again.
 */
export interface ReturnedFile {
  path: string;
  identityAt: string;
  markedAt: string;
  /** The version of it last looked at, and the reviewed deletions nothing is asked of in it. */
  settled: SavedLines;
}

/**
 * What a rewrite of the PR's commits left of one reviewed version: the lines no mark speaks for.
 * The changed-since-review signal reads it as a mark older than all others; nothing else does.
 * It stays until the next rewrite finds its lines reviewed as gone.
 */
export interface SavedReview {
  id: string;
  /** The commit it was made at. No clone need have it. */
  reviewedAt: string;
  /** The name it was reviewed under. */
  reviewedPath: string;
  /** Where its file is now, as on a mark: followed at each carry-over. */
  path: string;
  /** As on a mark, or an identity of its own when head has no such file (`lostIdentity`). */
  identityAt: string;
  markedAt: string;
  /** The version reviewed, and the reviewed lines of it that head did not have. */
  after: SavedLines;
  /** The version it was compared with, and the reviewed deletions that were undone. */
  before: SavedLines;
  /** The file in the PR's base as it was then: `ABSENT_BLOB` when it had none, null if not known. */
  base: string | null;
  /** As in `ReturnedFile`. */
  settled?: SavedLines;
  /**
   * Other files that had a name of its, as each may be the one that was reviewed (`namesakesFor`), and
   * the other names that it and they had.
   */
  returned?: ReturnedFile[];
  /** As on a mark (`Mark.uncomparedSeen`): it could not be compared. */
  uncomparedSeen?: true;
}

/** A version of a file, so that it can be compared once no clone has it. */
export interface SavedVersion {
  /** Its blob's oid. */
  id: string;
  /** Its bytes, deflated, in base64. */
  text: string;
}

export interface ReviewState {
  collapsed: string[];
  /** Purr-local named notes on diff lines (feature 7 of the v2 design). */
  notes: Note[];
  /** A purr-local "I have seen these lines" mark. Immutable once written. */
  marks: Mark[];
  /**
   * A purr-local acknowledgement of a line-less change (mode-only, binary,
   * or rename-only — see `src/records.ts#isLineless`), the counterpart to
   * `marks` for a file with no lines to mark.
   */
  acks: FileAck[];
  /**
   * The last 10 carry-overs across a rewrite, oldest first (rebase carry-over
   * spec §6). `revisions` is the stranded revisions each one handled, so a
   * restart does not redo it.
   */
  carryOvers?: CarryOverLogEntry[];
  /**
   * The PR heads review writes were made under, or that a PR with reviews was
   * opened at, the last 10, oldest first (rebase carry-over spec §3.1). After a force-push they say where each old
   * chain ended: a record made in a commit view names only that commit.
   */
  heads?: string[];
  /** The base each of `heads` had when it was last noted. */
  bases?: Record<string, string>;
  /**
   * Observations of file names when reviewed (design 2026-10-01 §2).
   * Keyed by where the file is now for relation; `seen` records the name seen.
   */
  names?: NameObservation[];
  /** What carry-overs could place nowhere and head no longer has. */
  saved?: SavedReview[];
  /** The versions `saved` names that the PR's base does not hold, each once. */
  versions?: SavedVersion[];
  /** The local clone this PR was last reviewed from, so reopening can reuse it. */
  repoPath?: string;
  /**
   * The PR's title as of the last successful session build — recorded here
   * (alongside `repoPath`) precisely so a recents row for this session can
   * show `#N title` without GitHub reachable, and even for a repo that isn't
   * the cwd's (the `/api/prs/recent` "open PRs" list only ever covers the cwd
   * repo). Can go stale if the PR is renamed after the last time it was
   * opened; that's an acceptable "as of last review" snapshot, same as
   * `repoPath` itself.
   */
  title?: string;
  /**
   * ISO timestamp of the last REVIEW INTERACTION (a viewed toggle, a note,
   * a session save) — the explicit MRU signal `listSessions` sorts by.
   * Deliberately separate from the file's own mtime: a metadata-only write
   * (recording `repoPath`/`title` — see `review.ts#buildSession`) still
   * touches the file, and mtime alone can't tell that apart from a real
   * interaction. Undefined on a state file written before this field
   * existed; `listSessions` falls back to that file's mtime until its next
   * real interaction sets this explicitly.
   */
  lastInteractionAt?: string;
  /**
   * Raised by one each time a process acquires this PR (review-revision spec
   * §2.5): answers carry it, so a client can tell one owner from the next.
   */
  epoch?: number;
  /**
   * The last `RECENT_OPS_LIMIT` write operations this state recorded, oldest first: each id with
   * the revision its write committed at, written in the same file write as its effect. A lookup
   * whose answer was lost reads its receipt here, at any epoch; an id no longer here is unknown.
   */
  recentOps?: RecentOp[];
  /** Canonical "owner/repo" slug identifying the repository this review belongs to. */
  repo?: string;
  /** Pull request number this review belongs to. */
  pr?: number;
}

/** One saved session, as surfaced by `listSessions`. */
export interface SessionSummary {
  repo: string;
  pr: number;
  repoPath?: string;
  title?: string;
  /**
   * ISO timestamp of the sort key `listSessions` itself computed: the
   * file's explicit `lastInteractionAt` when present, else its mtime.
   * Exposed so `storage.ts#scanCache` can derive a clone's `lastUsedAt`
   * (design §2.2) without re-reading and re-parsing every state file.
   */
  lastInteractionAt?: string;
}

/**
 * Review progress is XDG "state": per the spec, the "current state of the
 * application that can be reused on a restart". XDG applies on macOS too here —
 * that is where `gh`, which purr shells out to, keeps its own state.
 * Resolved per call so the environment can change it (tests, `PURR_STATE_DIR`).
 */
/** A repository reference: either an `{ owner, repo }` object or a full `"owner/repo"` string. */
export interface RepoIdentity {
  owner: string;
  repo: string;
}

export type RepoTarget = RepoIdentity | string;

export const normalizeRepo = (target: RepoTarget): string => {
  if (typeof target === "object" && target !== null) {
    return `${target.owner}/${target.repo}`;
  }
  if (!target.includes("/")) {
    throw new Error(
      `store requires an { owner, repo } object or full "owner/repo" slug, got: "${target}"`,
    );
  }
  return target;
};

// The files are named by `prFiles.ts`, lowercased: GitHub repo names are case-insensitive,
// and case-variant refs must not split one PR's history across two files.
export const fileFor = (repo: RepoTarget, pr: number, host: string): string =>
  stateFile(host, normalizeRepo(repo), pr);

/** The PR's ownership lock (`prLock.ts`), next to its state file. */
export const lockFileFor = (repo: RepoTarget, pr: number, host: string): string =>
  lockFile(host, normalizeRepo(repo), pr);

/** Who owns the PR now (`prOwners.ts`): read by a process the lock refused. */
export const ownerFileFor = (repo: RepoTarget, pr: number, host: string): string =>
  ownerFile(host, normalizeRepo(repo), pr);

const EMPTY: ReviewState = { collapsed: [], notes: [], marks: [], acks: [], names: [] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Structurally validates one legacy (or current) note entry, so the migration
 * below can narrow `unknown[]` to `Note[]` without an unsafe type assertion. */
const isNoteLike = (value: unknown): value is Note =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.blobSha === "string" &&
  typeof value.line === "number" &&
  (value.side === "LEFT" || value.side === "RIGHT") &&
  typeof value.name === "string";

const isRange = (value: unknown): value is [number, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  typeof value[0] === "number" &&
  typeof value[1] === "number" &&
  Number.isInteger(value[0]) &&
  Number.isInteger(value[1]) &&
  value[0] >= 1 &&
  value[0] <= value[1];

export const isMarkLike = (value: unknown): value is Mark =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.newBlob === "string" &&
  typeof value.oldBlob === "string" &&
  (value.newRange === null || isRange(value.newRange)) &&
  (value.oldRange === null || isRange(value.oldRange)) &&
  (value.newRange !== null || value.oldRange !== null) &&
  typeof value.markedAt === "string" &&
  (value.path === undefined || typeof value.path === "string") &&
  (value.identityAt === undefined || typeof value.identityAt === "string") &&
  (value.nameId === undefined || typeof value.nameId === "string") &&
  (value.exact === undefined || value.exact === true);

/** Structurally validates one `ChangeIdentity`, the nested shape `isFileAckLike` checks `change` against. */
const isChangeIdentityLike = (value: unknown): value is ChangeIdentity =>
  isRecord(value) &&
  (value.oldPath === null || typeof value.oldPath === "string") &&
  (value.newPath === null || typeof value.newPath === "string") &&
  typeof value.oldBlob === "string" &&
  typeof value.newBlob === "string" &&
  (value.oldMode === null || typeof value.oldMode === "string") &&
  (value.newMode === null || typeof value.newMode === "string");

/** Structurally validates one ack entry, exactly like `isMarkLike` does for marks. */
export const isFileAckLike = (value: unknown): value is FileAck =>
  isRecord(value) &&
  typeof value.id === "string" &&
  isChangeIdentityLike(value.change) &&
  typeof value.context === "string" &&
  (value.identityAt === undefined || typeof value.identityAt === "string") &&
  (value.markedAt === undefined || typeof value.markedAt === "string") &&
  (value.nameId === undefined || typeof value.nameId === "string");

/** Structurally validates one name observation entry. */
export const isNameObservationLike = (value: unknown): value is NameObservation =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.seen === "string" &&
  typeof value.path === "string" &&
  typeof value.identityAt === "string" &&
  typeof value.markedAt === "string" &&
  (value.seenMode === undefined || typeof value.seenMode === "string");

const isSavedLinesLike = (value: unknown): value is SavedLines =>
  isRecord(value) &&
  typeof value.blob === "string" &&
  Array.isArray(value.lines) &&
  value.lines.every(isRange);

const isReturnedFileLike = (value: unknown): value is ReturnedFile =>
  isRecord(value) &&
  [value.path, value.identityAt, value.markedAt].every((field) => typeof field === "string") &&
  isSavedLinesLike(value.settled);

/** Structurally validates one saved review read from disk. */
export const isSavedReviewLike = (value: unknown): value is SavedReview =>
  isRecord(value) &&
  [
    value.id,
    value.reviewedAt,
    value.reviewedPath,
    value.path,
    value.identityAt,
    value.markedAt,
  ].every((field) => typeof field === "string") &&
  (value.base === null || typeof value.base === "string") &&
  isSavedLinesLike(value.after) &&
  isSavedLinesLike(value.before) &&
  (value.settled === undefined || isSavedLinesLike(value.settled)) &&
  (value.returned === undefined ||
    (Array.isArray(value.returned) && value.returned.every(isReturnedFileLike)));

const isSavedVersionLike = (value: unknown): value is SavedVersion =>
  isRecord(value) && typeof value.id === "string" && typeof value.text === "string";

/** One carry-over as the log keeps it: the summary entry plus the revisions it handled. */
export interface CarryOverLogEntry extends CarryOverEntry {
  revisions: string[];
  /**
   * git failed placing some record at this head: stranded marks or acks are
   * retried by a later session build; a stranded observation waits for a
   * carry-over with marks or acks (see `CarryOverPlan.incomplete`).
   */
  incomplete?: true;
  /** The PR was opened at another head since: records can be back at `revisions`, or new there. */
  past?: true;
}

/**
 * The carry-overs to `head` since the PR was last opened at another: what they covered needs no other
 * one. Without `heads`, as in a state from before they were noted, none is known to be past.
 */
export const carryOversNow = (
  { carryOvers = [], heads }: Pick<ReviewState, "carryOvers" | "heads">,
  head: string,
): CarryOverLogEntry[] =>
  (heads?.at(-1) ?? head) === head
    ? carryOvers.filter((entry) => entry.head === head && !entry.past)
    : [];

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/** Structurally validates one operation receipt read from disk. */
const isRecentOpLike = (value: unknown): value is RecentOp =>
  isRecord(value) && typeof value.id === "string" && typeof value.committed === "number";

/** Structurally validates one carry-over log entry read from disk. */
export const isCarryOverLogEntryLike = (value: unknown): value is CarryOverLogEntry =>
  isRecord(value) &&
  isStringArray(value.oldTips) &&
  typeof value.head === "string" &&
  (value.mode === "commits" || value.mode === "content") &&
  (value.reason === undefined ||
    value.reason === "shallow" ||
    value.reason === "offline" ||
    value.reason === "fetch") &&
  typeof value.matched === "number" &&
  typeof value.unmatched === "number" &&
  typeof value.keptLines === "number" &&
  typeof value.lostLines === "number" &&
  typeof value.at === "string" &&
  (value.incomplete === undefined || value.incomplete === true) &&
  (value.past === undefined || value.past === true) &&
  (value.keptChecks === undefined || typeof value.keptChecks === "number") &&
  (value.lostChecks === undefined || typeof value.lostChecks === "number") &&
  isStringArray(value.revisions);

/**
 * Narrows a freshly `JSON.parse`'d value enough to read its legacy `labels`
 * array (pre-rename name for `notes`) off it without `any` leaking further,
 * so the migration in `load()` below needs no lint-disable.
 */
const legacyLabels = (parsed: unknown): Note[] | undefined => {
  if (!isRecord(parsed) || !Array.isArray(parsed.labels)) return undefined;
  return parsed.labels.filter(isNoteLike);
};

/**
 * The honest MRU signal to seed onto a state file that predates
 * `lastInteractionAt`, the first time metadata (title/repoPath) is written to
 * it WITHOUT a real interaction (see `review.ts#buildSession`): that file's
 * own current mtime if it already exists — preserving its existing recents
 * position rather than jumping it to "now" merely because it was reopened or
 * its title drifted upstream — or now, for a brand-new session with no prior
 * position to preserve.
 */
export const currentInteractionStamp = (repo: RepoTarget, pr: number, host: string): string => {
  try {
    return new Date(statSync(fileFor(repo, pr, host)).mtimeMs).toISOString();
  } catch {
    return new Date().toISOString();
  }
};

export const load = (repo: RepoTarget, pr: number, host: string): ReviewState =>
  loadFile(fileFor(repo, pr, host));

/** The review state in the state file at `path`: empty when there is none. */
export const loadFile = (path: string): ReviewState => {
  if (!existsSync(path))
    return { ...EMPTY, collapsed: [], notes: [], marks: [], acks: [], names: [] };
  // Unknown keys (e.g. a pre-native-reviews `drafts` array) ride along in the
  // loaded object so `legacyLocalDrafts` can migrate them. Files written by a
  // pre-notes purr have no `notes` key, so EMPTY's `[]` fills in for them.
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  const state: StoredState = { ...EMPTY, ...(isRecord(parsed) ? parsed : {}) };
  // Files written before this feature was renamed from "labels" to "notes"
  // carry their notes under the old `labels` key. Migrate them onto `notes`
  // only when `notes` itself is absent (a file carrying both keeps `notes`,
  // its labels dropped), and always strip `labels` so `save()` never writes
  // it back.
  if (!isRecord(parsed) || !("notes" in parsed)) {
    const labels = legacyLabels(parsed);
    if (labels) state.notes = labels;
  }
  if (!Array.isArray(state.marks)) {
    state.marks = [];
  } else {
    // Hidden-only marks are retired (design 2026-12-09 §7): a legacy record
    // is dropped here, so no consumer sees it, and the next save omits it.
    state.marks = state.marks.filter((m) => isMarkLike(m) && m.hiddenOnly !== true);
    for (const m of state.marks) {
      Reflect.deleteProperty(m, "incarnation");
    }
  }
  if (!Array.isArray(state.acks)) {
    state.acks = [];
  } else {
    state.acks = state.acks.filter(isFileAckLike);
    for (const a of state.acks) {
      Reflect.deleteProperty(a, "incarnation");
    }
  }
  if (Array.isArray(state.carryOvers)) {
    state.carryOvers = state.carryOvers.filter(isCarryOverLogEntryLike);
  } else {
    delete state.carryOvers;
  }
  if (!isStringArray(state.heads)) delete state.heads;
  if (!isRecord(state.bases) || !isStringArray(Object.values(state.bases))) delete state.bases;
  if (Array.isArray(state.saved)) state.saved = state.saved.filter(isSavedReviewLike);
  else delete state.saved;
  if (Array.isArray(state.versions)) state.versions = state.versions.filter(isSavedVersionLike);
  else delete state.versions;
  if (!(typeof state.epoch === "number" && Number.isInteger(state.epoch) && state.epoch > 0)) {
    delete state.epoch;
  }
  if (!Array.isArray(state.names)) {
    state.names = [];
  } else {
    state.names = state.names.filter(isNameObservationLike);
  }
  // A file written before receipts were kept has none (an absent list is an empty one): no
  // operation it saved is known by id.
  if (Array.isArray(state.recentOps)) state.recentOps = state.recentOps.filter(isRecentOpLike);
  else delete state.recentOps;
  delete state.labels;
  // Whole-file blob approvals are retired (spec §3.5): a legacy `approved`
  // key is ignored, and stripped so `save()` never writes it back.
  delete state.approved;
  return state;
};

/**
 * Writes `state` whole: to a temp file, renamed over the state file, so a
 * failure (an unserializable state, a full disk) leaves the previous file as
 * it was. The rename is the commit point.
 */
export const save = (repo: RepoTarget, pr: number, state: ReviewState, host: string): void => {
  const repoSlug = normalizeRepo(repo);
  state.repo = repoSlug;
  state.pr = pr;
  mkdirSync(storageRoot("state", host), { recursive: true });
  saveFile(fileFor(repo, pr, host), state);
};

/**
 * Writes `state` whole to the state file at `file`, in a directory that exists, as `save` does.
 * Its owner alone can read it: it can hold lines of the code under review.
 */
export const saveFile = (file: string, state: ReviewState): void => {
  const text = JSON.stringify(state, null, 2);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
};

/**
 * Saved sessions, most recently used first. Recency is each file's explicit
 * `lastInteractionAt` (a viewed toggle, a note, a session save — see
 * `review.ts#persist`) when present, falling back to the file's own mtime
 * for a state file written before that field existed. Deliberately NOT
 * always the raw mtime: a metadata-only write (recording `repoPath`/`title`
 * — see `review.ts#buildSession`) touches the file too, and merely opening a
 * PR (or its title drifting upstream) must not promote it in this order —
 * only a real review interaction may. The PR selector's recents tier leans
 * on this order.
 */
const scanSessionDir = (
  dir: string,
): Array<{
  repo: string;
  pr: number;
  sortKey: number;
  repoPath?: string;
  title?: string;
}> => {
  if (!existsSync(dir)) return [];
  try {
    // The state dir is SHARED (outboxes, owed records, locks, settings), so the filter is
    // positive: anything new dropped in here is ignored instead of becoming a phantom PR.
    // Identity is never parsed from the name; it is read from the file's contents.
    const names = readdirSync(dir).filter(isStateFileName);
    const entries: Array<{
      repo: string;
      pr: number;
      sortKey: number;
      repoPath?: string;
      title?: string;
    }> = [];
    for (const name of names) {
      const path = join(dir, name);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      let repoPath: string | undefined;
      let title: string | undefined;
      let sortKey = mtimeMs;
      let repo: string | undefined;
      let pr: number | undefined;
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (typeof parsed === "object" && parsed !== null) {
          if ("repo" in parsed && typeof parsed.repo === "string" && parsed.repo.includes("/")) {
            repo = parsed.repo.toLowerCase();
          }

          if ("pr" in parsed && typeof parsed.pr === "number" && Number.isInteger(parsed.pr)) {
            pr = parsed.pr;
          }

          if ("repoPath" in parsed && typeof parsed.repoPath === "string") {
            repoPath = parsed.repoPath;
          }
          if ("title" in parsed && typeof parsed.title === "string") {
            title = parsed.title;
          }
          if ("lastInteractionAt" in parsed && typeof parsed.lastInteractionAt === "string") {
            const explicit = Date.parse(parsed.lastInteractionAt);
            if (!Number.isNaN(explicit)) sortKey = explicit;
          }
        }
      } catch {
        // An unreadable state file cannot provide identity; drop it.
      }
      if (!repo || pr === undefined) continue;
      entries.push({ repo, pr, sortKey, repoPath, title });
    }
    return entries;
  } catch {
    return [];
  }
};

const toSummaries = (
  entries: Array<{
    repo: string;
    pr: number;
    sortKey: number;
    repoPath?: string;
    title?: string;
  }>,
): SessionSummary[] =>
  entries
    .toSorted((a, b) => b.sortKey - a.sortKey)
    .map(({ repo, pr, repoPath, title, sortKey }) => {
      const summary: SessionSummary = {
        repo,
        pr,
        lastInteractionAt: new Date(sortKey).toISOString(),
      };
      if (repoPath) summary.repoPath = repoPath;
      if (title) summary.title = title;
      return summary;
    });

/**
 * Saved sessions for `host`, most recently used first.
 */
export const listSessions = (host: string): SessionSummary[] => {
  const root = storageRoot("state", host);
  return toSummaries(scanSessionDir(root));
};

/**
 * Saved sessions across all hosts (unqualified and qualified), most recently used first.
 */
export const listAllSessions = (): SessionSummary[] => {
  const base = stateDir();
  const dirs: string[] = [];
  if (existsSync(base)) {
    dirs.push(base);
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          entry.name !== "merge-ops" &&
          !entry.name.startsWith(".")
        ) {
          dirs.push(join(base, entry.name));
        }
      }
    } catch {
      // ignore
    }
  }
  const allEntries = dirs.flatMap(scanSessionDir);
  return toSummaries(allEntries);
};

/**
 * The title the last successful session build recorded for this PR, dated by
 * the state file's own mtime — the offline (and first-boot-after-upgrade)
 * fallback behind `GET /api/prs/identity`, so a restored tab that was ever
 * open shows a title with GitHub unreachable. Null when there is no state
 * file, it is unreadable, or it carries no title. Never spawns anything.
 *
 * The mtime is an UPPER BOUND on when that title was true — any later review
 * interaction rewrites the file too — which is exactly why it is what `asOf`
 * reports: the card's footer then says `as of 3d ago` instead of implying the
 * title was confirmed now. An accepted imprecision (design §11).
 */
export const savedIdentity = (
  repo: RepoTarget,
  pr: number,
  host: string,
): PrIdentity<PrStackRead> | null => {
  const path = fileFor(repo, pr, host);
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    if (!("title" in parsed) || typeof parsed.title !== "string" || !parsed.title) return null;
    return { title: parsed.title, asOf: new Date(statSync(path).mtimeMs).toISOString() };
  } catch {
    return null;
  }
};

/* ------------------------------------------------------------------- notes
 *
 * Notes are stored pre-validated: the server's route parsers (see
 * `asNoteCreateBody` / `asNotePatchBody` in src/changeNotes.ts) reject malformed
 * input before it ever reaches this model.
 */

export interface AddNoteInput {
  blobSha: string;
  line: number;
  side: Side;
  name: string;
  note?: string;
}

/** Adds a note with a freshly generated id and returns it. */
export const addNote = (state: ReviewState, input: AddNoteInput): Note => {
  const note: Note = {
    id: randomUUID(),
    blobSha: input.blobSha,
    line: input.line,
    side: input.side,
    name: input.name,
    ...(input.note ? { note: input.note } : {}),
  };
  state.notes.push(note);
  return note;
};

export interface NotePatch {
  name?: string;
  note?: string;
}

/** Renames and/or updates a note's body. Returns null if `id` is unknown. */
export const updateNote = (state: ReviewState, id: string, patch: NotePatch): Note | null => {
  const note = state.notes.find((entry) => entry.id === id);
  if (!note) return null;
  if (patch.name !== undefined) note.name = patch.name;
  if (patch.note !== undefined) {
    if (patch.note) note.note = patch.note;
    else delete note.note;
  }
  return note;
};

/** Removes a note by id. Returns whether one was found and removed. */
export const removeNote = (state: ReviewState, id: string): boolean => {
  const index = state.notes.findIndex((entry) => entry.id === id);
  if (index === -1) return false;
  state.notes.splice(index, 1);
  return true;
};

/* -------------------------------------------------- legacy draft migration
 *
 * Older purr versions stored unsubmitted review comments locally, as
 * `drafts` + `reviewBody` inside the state file. That model is gone —
 * comments live in GitHub's native pending review now — but state files
 * written by those versions may still carry drafts. These helpers read (and
 * clear) them so opening a PR can migrate them into a pending review.
 */

/** One locally stored draft comment, as older purr versions wrote it. */
export interface LegacyDraft {
  path: string;
  line: number;
  side?: string;
  body: string;
}

/** Everything a legacy state file may hold for migration. */
export interface LegacyLocalDrafts {
  drafts: LegacyDraft[];
  reviewBody: string;
}

/** The extra keys a state file written by an older purr version may carry. */
interface StoredState extends ReviewState {
  drafts?: unknown;
  reviewBody?: unknown;
  /** Pre-rename name for `notes`; migrated onto it and stripped by `load()`. */
  labels?: unknown;
  /** Retired whole-file blob approvals; ignored and stripped by `load()`. */
  approved?: unknown;
}

const isLegacyDraft = (value: unknown): value is LegacyDraft =>
  typeof value === "object" &&
  value !== null &&
  "path" in value &&
  typeof value.path === "string" &&
  "line" in value &&
  typeof value.line === "number" &&
  "body" in value &&
  typeof value.body === "string";

/** Legacy local drafts still sitting in `state`, or null when there are none. */
export const legacyLocalDrafts = (state: ReviewState): LegacyLocalDrafts | null => {
  const stored: StoredState = state;
  const drafts = Array.isArray(stored.drafts) ? stored.drafts.filter(isLegacyDraft) : [];
  const reviewBody = typeof stored.reviewBody === "string" ? stored.reviewBody : "";
  if (drafts.length === 0 && reviewBody === "") return null;
  return { drafts, reviewBody };
};

/** Drops the legacy draft keys after a successful migration. */
export const clearLegacyLocalDrafts = (state: ReviewState): void => {
  const stored: StoredState = state;
  delete stored.drafts;
  delete stored.reviewBody;
};

/**
 * Removes ONE legacy draft (matched by its content) after it migrated. The
 * per-thread migration path persists after every removal, so a mid-way
 * failure leaves only the not-yet-migrated drafts — a retry never
 * re-posts a draft that already made it to GitHub.
 */
export const clearLegacyLocalDraft = (state: ReviewState, draft: LegacyDraft): void => {
  const stored: StoredState = state;
  if (!Array.isArray(stored.drafts)) return;
  const index = stored.drafts.findIndex(
    (entry) =>
      isLegacyDraft(entry) &&
      entry.path === draft.path &&
      entry.line === draft.line &&
      entry.side === draft.side &&
      entry.body === draft.body,
  );
  if (index !== -1) stored.drafts.splice(index, 1);
};
