// A ledger for tests that build a Session by hand: no lock, and saves through
// the real store, so a test that reads the state file back still sees them.
// One ledger per state object, like one owner per PR: two sessions built on
// the same state (a test's "rebuild") share it.
import { randomUUID } from "node:crypto";
import { createLedger, type Ledger, type LedgerInit } from "../../src/ledger.ts";
import { githubChangeRef } from "../../src/providers/dispatch.ts";
import { processTmpDir } from "./tmp.ts";
import { createPrOwners, type PrOwners, type PrOwnersOptions } from "../../src/prOwners.ts";
import { save, type ReviewState } from "../../src/state.ts";

import { createDisposerScope, type DisposerScope } from "../../src/cache.ts";

const ledgers = new WeakMap<ReviewState, Ledger>();

export const testLedger = (state: ReviewState, init: Partial<LedgerInit> = {}): Ledger => {
  let ledger = ledgers.get(state);
  if (!ledger) {
    const { repo: slug = "octo/smoke", number = 1 } = init;
    const [owner = "", repo = ""] = slug.split("/");
    ledger = createLedger({
      change: githubChangeRef("github.com", { owner, repo, number }),
      repo: slug,
      number,
      epoch: 1,
      state,
      save: (name, pr, saved) => save(name, pr, saved, "github.com"),
      ...init,
    });
    ledgers.set(state, ledger);
  }
  return ledger;
};

/** `{ state, ledger, scope }` for a Session literal whose state is an expression. */
export const withLedger = (
  state: ReviewState,
  init: Partial<LedgerInit> = {},
): { state: ReviewState; ledger: Ledger; scope: DisposerScope; snapshotId: string } => ({
  snapshotId: randomUUID(),
  state,
  ledger: testLedger(state, init),
  scope: createDisposerScope(),
});

/**
 * An owner registry for tests: its own lock table (no files are locked, so
 * registries never refuse each other) over a fresh temp state directory,
 * unless the test already set PURR_STATE_DIR.
 */
export const testOwners = (options: PrOwnersOptions = {}): PrOwners => {
  process.env.PURR_STATE_DIR ||= processTmpDir("purr-test-owners-");
  const taken = new Set<string>();
  return createPrOwners({
    tryLock: (path) => {
      if (taken.has(path)) return Promise.resolve(null);
      taken.add(path);
      return Promise.resolve({ close: () => void taken.delete(path) });
    },
    ...options,
  });
};

export const emptyReviewState = (): ReviewState => ({
  collapsed: [],
  notes: [],
  marks: [],
  acks: [],
  names: [],
});
