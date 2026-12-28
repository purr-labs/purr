// A PR over a real repository with its review state, for tests of the changed-since-review
// signal: commits, sessions at any revision over the shared records, and file checks.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import type { ChangedSinceReviewEntry } from "@purr/api-types";
import { parseScope } from "@purr/scope";

import { changedSinceReview, ensureSignalScopes } from "../../src/changedSinceReview.ts";
import { warmMergeCommits, type Session } from "../../src/review.ts";
import { resetForTests as resetUndo } from "../../src/reviewUndo.ts";
import { applyReviewWrite } from "../../src/reviewWrites.ts";
import { ensureScope } from "../../src/scopeResolver.ts";
import type { ReviewState } from "../../src/state.ts";
import { initRepo, sessionFor } from "./prServer.ts";
import { commitTree, type Commit } from "./reviewScenario.ts";
import { tmpDir } from "./tmp.ts";

export const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

export interface Pr {
  root: string;
  state: ReviewState;
  /** Commits `files` on the checked-out branch (or detached HEAD); returns the oid. */
  commit: (files: Commit, message?: string) => string;
  /** The PR from `oids[0]` (its base) to the last oid, over the shared review state. */
  at: (oids: string[]) => Session;
  /** `at`, with every merge commit's scope resolved, as a session build does. */
  atResolved: (oids: string[]) => Promise<Session>;
  /** A file check in `scope` ("head", a commit oid, or `since:<oid>`). */
  check: (s: Session, path: string, scope?: string) => Promise<void>;
}

/** A PR repo whose review state saves under a throwaway directory. */
export const setup = (t: TestContext, prefix: string): Pr => {
  resetUndo();
  const root = initRepo(t, prefix);
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, `${prefix}state-`);
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const state: ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  return {
    root,
    state,
    commit: (files, message = "c") => commitTree(root, files, message),
    at: (oids) => sessionFor(root, oids, state),
    atResolved: async (oids) => {
      const s = sessionFor(root, oids, state);
      await warmMergeCommits(s);
      return s;
    },
    check: async (s, path, scope = "head") => {
      await applyReviewWrite(s, {
        scope,
        expectedHead: scope === "head" || scope.startsWith("since:") ? s.head : scope,
        changes: [],
        files: [{ path, reviewed: true }],
        mode: "shown",
      });
    },
  };
};

/** Resolves `scope` as the write route does before its handler runs. */
export const resolve = async (s: Session, scope: string): Promise<void> => {
  const parsed = parseScope(scope);
  if (parsed && parsed.kind !== "head") await ensureScope(s, parsed);
};

/** The signal as a request reads it: its since scopes resolved first (`ensureSignalScopes`). */
export const signalOf = async (s: Session): Promise<ReturnType<typeof changedSinceReview>> => {
  await ensureSignalScopes(s);
  return changedSinceReview(s);
};

/** Entries without their items, for tests of what stands out rather than how it is grouped. */
export const withoutItems = (
  entries: readonly ChangedSinceReviewEntry[],
): (Omit<ChangedSinceReviewEntry, "items" | "fileId" | "groups"> & {
  groups: Omit<ChangedSinceReviewEntry["groups"][number], "removedRows">[];
})[] =>
  entries.map(({ items: _items, fileId: _fileId, groups, ...rest }) => ({
    ...rest,
    groups: groups.map(({ removedRows: _removedRows, ...group }) => group),
  }));
