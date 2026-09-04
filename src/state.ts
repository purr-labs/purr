// Persisted review state, keyed by git blob sha rather than by path.
//
// A file counts as reviewed when the blob it has at PR head is one you already
// approved. That single rule produces the whole spec: approving at commit 3 and
// having commit 5 rewrite the file yields a new head blob, so it reverts to
// unreviewed, while a file no later commit touches keeps the blob you approved.

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ABSENT_BLOB = "absent";

/** Which blobs of a given path have been approved, keyed by path. */
export type ApprovedMap = Record<string, string[]>;

/**
 * Per-PR persisted review progress. Reviewed state is the ONLY review data
 * purr stores itself — comments and reviews live natively on GitHub.
 */
export interface ReviewState {
  approved: ApprovedMap;
  collapsed: string[];
  /** The local clone this PR was last reviewed from, so reopening can reuse it. */
  repoPath?: string;
}

/** One saved session, as surfaced by `listSessions`. */
export interface SessionSummary {
  repo: string;
  pr: number;
  repoPath?: string;
}

/**
 * Review progress is XDG "state": per the spec, the "current state of the
 * application that can be reused on a restart". XDG applies on macOS too here —
 * that is where `gh`, which purr shells out to, keeps its own state.
 * Resolved per call so the environment can change it (tests, `PURR_STATE_DIR`).
 */
export const stateDir = (): string =>
  process.env.PURR_STATE_DIR ||
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "purr");

// GitHub repo names are case-insensitive, so the filename is lowercased —
// otherwise case-variant refs would split one PR's history across two files.
const fileFor = (repo: string, pr: number): string =>
  join(stateDir(), `${repo.toLowerCase().replace("/", "__")}__${pr}.json`);

const EMPTY: ReviewState = { approved: {}, collapsed: [] };

export const load = (repo: string, pr: number): ReviewState => {
  const path = fileFor(repo, pr);
  if (!existsSync(path)) return { ...EMPTY, approved: {}, collapsed: [] };
  // Unknown keys (e.g. a pre-native-reviews `drafts` array) ride along in the
  // loaded object so `legacyLocalDrafts` can migrate them.
  return { ...EMPTY, ...JSON.parse(readFileSync(path, "utf8")) };
};

export const save = (repo: string, pr: number, state: ReviewState): void => {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(fileFor(repo, pr), JSON.stringify(state, null, 2));
};

export const listSessions = (): SessionSummary[] => {
  if (!existsSync(stateDir())) return [];
  return readdirSync(stateDir())
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const [owner, repo, pr] = name.replace(/\.json$/, "").split("__");
      const summary: SessionSummary = {
        repo: `${owner}/${repo}`.toLowerCase(),
        pr: Number(pr),
      };
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(stateDir(), name), "utf8"));
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "repoPath" in parsed &&
          typeof parsed.repoPath === "string"
        ) {
          summary.repoPath = parsed.repoPath;
        }
      } catch {
        // An unreadable state file still lists as a session; the path is a hint only.
      }
      return summary;
    });
};

export const isApproved = (state: ReviewState, path: string, blob: string): boolean =>
  (state.approved[path] ?? []).includes(blob);

export const approve = (state: ReviewState, path: string, blob: string): void => {
  const blobs = (state.approved[path] ??= []);
  if (!blobs.includes(blob)) blobs.push(blob);
};

export const unapprove = (state: ReviewState, path: string, blob: string): void => {
  const blobs = state.approved[path];
  if (blobs) state.approved[path] = blobs.filter((b) => b !== blob);
};

export const toggle = (state: ReviewState, path: string, blob: string): boolean => {
  const approved = isApproved(state, path, blob);
  if (approved) unapprove(state, path, blob);
  else approve(state, path, blob);
  return !approved;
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
