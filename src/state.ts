// Persisted review state, keyed by git blob sha rather than by path.
//
// A file counts as reviewed when the blob it has at PR head is one you already
// approved. That single rule produces the whole spec: approving at commit 3 and
// having commit 5 rewrite the file yields a new head blob, so it reverts to
// unreviewed, while a file no later commit touches keeps the blob you approved.

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Side } from "@purr/api-types";

export const ABSENT_BLOB = "absent";

/** Which blobs of a given path have been approved, keyed by path. */
export type ApprovedMap = Record<string, string[]>;

/**
 * A purr-local named label on one diff line, blob+line-keyed exactly like
 * reviewed state: a label anchors to a specific blob's line, so it survives
 * a rebase that leaves the file untouched and silently stops resolving once
 * a later commit rewrites that blob (see `review.resolveLabels`).
 */
export interface Label {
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
export interface ReviewState {
  approved: ApprovedMap;
  collapsed: string[];
  /** Purr-local named labels on diff lines (feature 7 of the v2 design). */
  labels: Label[];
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
}

/** One saved session, as surfaced by `listSessions`. */
export interface SessionSummary {
  repo: string;
  pr: number;
  repoPath?: string;
  title?: string;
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

const EMPTY: ReviewState = { approved: {}, collapsed: [], labels: [] };

export const load = (repo: string, pr: number): ReviewState => {
  const path = fileFor(repo, pr);
  if (!existsSync(path)) return { ...EMPTY, approved: {}, collapsed: [], labels: [] };
  // Unknown keys (e.g. a pre-native-reviews `drafts` array) ride along in the
  // loaded object so `legacyLocalDrafts` can migrate them. Files written by a
  // pre-labels purr have no `labels` key, so EMPTY's `[]` fills in for them.
  return { ...EMPTY, ...JSON.parse(readFileSync(path, "utf8")) };
};

export const save = (repo: string, pr: number, state: ReviewState): void => {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(fileFor(repo, pr), JSON.stringify(state, null, 2));
};

/**
 * Saved sessions, most recently used first. Recency is the state file's
 * mtime — every review interaction (viewed toggles, labels, session saves)
 * rewrites it, so it IS purr's own last-interaction record and needs no
 * GitHub call. The PR selector's recents tier leans on this order.
 */
export const listSessions = (): SessionSummary[] => {
  if (!existsSync(stateDir())) return [];
  return readdirSync(stateDir())
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      // readdir→stat is a TOCTOU window: a state file deleted in between
      // must drop out of the list, not 500 the recents endpoint.
      try {
        return [{ name, mtime: statSync(join(stateDir(), name)).mtimeMs }];
      } catch {
        return [];
      }
    })
    .toSorted((a, b) => b.mtime - a.mtime)
    .map(({ name }) => {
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
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "title" in parsed &&
          typeof parsed.title === "string"
        ) {
          summary.title = parsed.title;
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

/* ------------------------------------------------------------------ labels
 *
 * Labels are stored pre-validated: the server's route parsers (see
 * `asLabelCreateBody` / `asLabelPatchBody` in src/server.ts) reject malformed
 * input before it ever reaches this model, matching how `approve`/`unapprove`
 * above take a caller-validated blob rather than re-checking it.
 */

export interface AddLabelInput {
  blobSha: string;
  line: number;
  side: Side;
  name: string;
  note?: string;
}

/** Adds a label with a freshly generated id and returns it. */
export const addLabel = (state: ReviewState, input: AddLabelInput): Label => {
  const label: Label = {
    id: randomUUID(),
    blobSha: input.blobSha,
    line: input.line,
    side: input.side,
    name: input.name,
    ...(input.note ? { note: input.note } : {}),
  };
  state.labels.push(label);
  return label;
};

export interface LabelPatch {
  name?: string;
  note?: string;
}

/** Renames and/or updates a label's note. Returns null if `id` is unknown. */
export const updateLabel = (state: ReviewState, id: string, patch: LabelPatch): Label | null => {
  const label = state.labels.find((entry) => entry.id === id);
  if (!label) return null;
  if (patch.name !== undefined) label.name = patch.name;
  if (patch.note !== undefined) {
    if (patch.note) label.note = patch.note;
    else delete label.note;
  }
  return label;
};

/** Removes a label by id. Returns whether one was found and removed. */
export const removeLabel = (state: ReviewState, id: string): boolean => {
  const index = state.labels.findIndex((entry) => entry.id === id);
  if (index === -1) return false;
  state.labels.splice(index, 1);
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
