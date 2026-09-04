// Persisted review state, keyed by git blob sha rather than by path.
//
// A file counts as reviewed when the blob it has at PR head is one you already
// approved. That single rule produces the whole spec: approving at commit 3 and
// having commit 5 rewrite the file yields a new head blob, so it reverts to
// unreviewed, while a file no later commit touches keeps the blob you approved.

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Draft, DraftInput } from "@purr/api-types";

export const ABSENT_BLOB = "absent";

/** Which blobs of a given path have been approved, keyed by path. */
export type ApprovedMap = Record<string, string[]>;

/** Per-PR persisted review progress. */
export interface ReviewState {
  approved: ApprovedMap;
  drafts: Draft[];
  reviewBody: string;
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

const EMPTY: ReviewState = { approved: {}, drafts: [], reviewBody: "", collapsed: [] };

export const load = (repo: string, pr: number): ReviewState => {
  const path = fileFor(repo, pr);
  if (!existsSync(path)) return { ...EMPTY, approved: {}, drafts: [], collapsed: [] };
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

let nextDraftId = 1;

export const addDraft = (state: ReviewState, draft: DraftInput): string => {
  const id = `d${Date.now()}${nextDraftId++}`;
  state.drafts.push({ id, ...draft });
  return id;
};

export const removeDraft = (state: ReviewState, id: string): void => {
  state.drafts = state.drafts.filter((draft) => draft.id !== id);
};

export const updateDraft = (state: ReviewState, id: string, body: string): void => {
  const draft = state.drafts.find((d) => d.id === id);
  if (draft) draft.body = body;
};
