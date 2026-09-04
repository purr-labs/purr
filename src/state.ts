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
import type { PrIdentity, Side } from "@purr/api-types";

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
  /**
   * ISO timestamp of the last REVIEW INTERACTION (a viewed toggle, a label,
   * a session save) — the explicit MRU signal `listSessions` sorts by.
   * Deliberately separate from the file's own mtime: a metadata-only write
   * (recording `repoPath`/`title` — see `review.ts#buildSession`) still
   * touches the file, and mtime alone can't tell that apart from a real
   * interaction. Undefined on a state file written before this field
   * existed; `listSessions` falls back to that file's mtime until its next
   * real interaction sets this explicitly.
   */
  lastInteractionAt?: string;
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
export const stateDir = (): string =>
  process.env.PURR_STATE_DIR ||
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "purr");

// GitHub repo names are case-insensitive, so the filename is lowercased —
// otherwise case-variant refs would split one PR's history across two files.
const fileFor = (repo: string, pr: number): string =>
  join(stateDir(), `${repo.toLowerCase().replace("/", "__")}__${pr}.json`);

const EMPTY: ReviewState = { approved: {}, collapsed: [], labels: [] };

/**
 * The honest MRU signal to seed onto a state file that predates
 * `lastInteractionAt`, the first time metadata (title/repoPath) is written to
 * it WITHOUT a real interaction (see `review.ts#buildSession`): that file's
 * own current mtime if it already exists — preserving its existing recents
 * position rather than jumping it to "now" merely because it was reopened or
 * its title drifted upstream — or now, for a brand-new session with no prior
 * position to preserve.
 */
export const currentInteractionStamp = (repo: string, pr: number): string => {
  try {
    return new Date(statSync(fileFor(repo, pr)).mtimeMs).toISOString();
  } catch {
    return new Date().toISOString();
  }
};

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
 * The exact filename `fileFor` writes: `owner__repo__<number>.json`. The scan
 * below MUST match on this rather than on ".json", because the state dir is a
 * SHARED directory — purr also keeps `<pr>.outbox.json` files there, and used to
 * keep `ui-state.json` — and every non-matching name reverse-parsed into a
 * session summary invents a PR. `"ui-state".split("__")` yielded
 * `owner="ui-state"`, `repo=undefined`, `pr=NaN`, which `isValidRepoSegment`
 * happily accepted and the PR selector rendered as a top recents row
 * (`ui-state/undefined#`) — top, because that file is rewritten on every UI-state
 * flush and so was always the newest thing in the directory. An outbox file
 * misparses the same way (`pr = Number("7.outbox")` = NaN).
 *
 * A shared directory needs a POSITIVE filter: anything new dropped in here is
 * then ignored by default instead of becoming a phantom PR.
 */
const SESSION_FILE = /^[\w.-]+__[\w.-]+__\d+\.json$/;

/**
 * Saved sessions, most recently used first. Recency is each file's explicit
 * `lastInteractionAt` (a viewed toggle, a label, a session save — see
 * `review.ts#persist`) when present, falling back to the file's own mtime
 * for a state file written before that field existed. Deliberately NOT
 * always the raw mtime: a metadata-only write (recording `repoPath`/`title`
 * — see `review.ts#buildSession`) touches the file too, and merely opening a
 * PR (or its title drifting upstream) must not promote it in this order —
 * only a real review interaction may. The PR selector's recents tier leans
 * on this order.
 */
export const listSessions = (): SessionSummary[] => {
  if (!existsSync(stateDir())) return [];
  return readdirSync(stateDir())
    .filter((name) => SESSION_FILE.test(name))
    .flatMap((name) => {
      const path = join(stateDir(), name);
      // readdir→stat is a TOCTOU window: a state file deleted in between
      // must drop out of the list, not 500 the recents endpoint.
      let mtimeMs: number;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        return [];
      }
      let repoPath: string | undefined;
      let title: string | undefined;
      let sortKey = mtimeMs;
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (typeof parsed === "object" && parsed !== null) {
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
        // An unreadable state file still lists as a session; its fields are hints only.
      }
      return [{ name, sortKey, repoPath, title }];
    })
    .toSorted((a, b) => b.sortKey - a.sortKey)
    .map(({ name, repoPath, title, sortKey }) => {
      const [owner, repo, pr] = name.replace(/\.json$/, "").split("__");
      const summary: SessionSummary = {
        repo: `${owner}/${repo}`.toLowerCase(),
        pr: Number(pr),
        lastInteractionAt: new Date(sortKey).toISOString(),
      };
      if (repoPath !== undefined) summary.repoPath = repoPath;
      if (title !== undefined) summary.title = title;
      return summary;
    });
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
export const savedIdentity = (repo: string, pr: number): PrIdentity | null => {
  const path = fileFor(repo, pr);
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    if (!("title" in parsed) || typeof parsed.title !== "string" || !parsed.title) return null;
    return { title: parsed.title, asOf: new Date(statSync(path).mtimeMs).toISOString() };
  } catch {
    return null;
  }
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
