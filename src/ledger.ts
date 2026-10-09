// A PR's ledger: the one object through which this process reads and saves
// the PR's review state while it owns it (review-revision spec §2.5). It is
// created when the PR's lock is acquired and closed when the lock is
// released. Closing is one synchronous step: from then on no request is
// admitted and no save is made, so a save that outlives a release cannot
// overwrite the next owner.

import * as store from "./state.ts";
import type { ReviewState } from "./state.ts";

/** This process no longer owns the PR (it is releasing it): the request is answered as for another owner. */
export class NotOwnerError extends Error {
  readonly code = "owner_changed";
  constructor(key: string) {
    super(`this purr process is no longer serving ${key}; read it again`);
  }
}

/** A read-only view of a PR another process owns: nothing here may save. */
export class ReadOnlyError extends Error {
  constructor(key: string) {
    super(`${key} is open in another purr process; nothing is saved here`);
  }
}

export interface Ledger {
  /** `owner/repo#n`, lowercased: the same key as `reviewKey`. */
  readonly key: string;
  readonly repo: string;
  readonly number: number;
  /** This ownership's epoch; 0 for a read-only ledger. */
  readonly epoch: number;
  /** The PR's one canonical review state for this ownership. */
  readonly state: ReviewState;
  readonly readOnly: boolean;
  readonly closing: boolean;
  /** How many admitted requests are running. */
  readonly admitted: number;
  /**
   * Saves the canonical state through `store.save`. `interaction` (default
   * true) stamps `lastInteractionAt` first. Throws NotOwnerError once
   * closing, ReadOnlyError on a read-only ledger.
   */
  persist(options?: { interaction?: boolean }): void;
  /** Admits one request; call the answer when it ends. Throws NotOwnerError once closing. */
  admit(): () => void;
  /** Marks the ledger closing (one synchronous step) and resolves once no admitted request remains. */
  close(): Promise<void>;
}

export interface LedgerInit {
  repo: string;
  number: number;
  epoch: number;
  state: ReviewState;
  /** Defaults to `store.save`. */
  save?: (repo: string, pr: number, state: ReviewState) => void;
  /** Called on each admission (the owner registry's recency). */
  onAdmit?: () => void;
}

export const ledgerKey = (repo: string, number: number): string =>
  `${repo}#${number}`.toLowerCase();

export const createLedger = ({
  repo,
  number,
  epoch,
  state,
  save = store.save,
  onAdmit,
}: LedgerInit): Ledger => {
  const key = ledgerKey(repo, number);
  let closing = false;
  let admitted = 0;
  let drained: (() => void) | null = null;
  const settle = (): void => {
    if (closing && admitted === 0) drained?.();
  };
  return {
    key,
    repo,
    number,
    epoch,
    state,
    readOnly: false,
    get closing() {
      return closing;
    },
    get admitted() {
      return admitted;
    },
    persist: ({ interaction = true } = {}) => {
      if (closing) throw new NotOwnerError(key);
      if (interaction) state.lastInteractionAt = new Date().toISOString();
      save(repo, number, state);
    },
    admit: () => {
      if (closing) throw new NotOwnerError(key);
      admitted += 1;
      onAdmit?.();
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        admitted -= 1;
        settle();
      };
    },
    close: () => {
      closing = true;
      return new Promise<void>((resolve) => {
        drained = resolve;
        settle();
      });
    },
  };
};

/** The ledger of a PR another process owns: it reads the state file once and never saves. */
export const createReadOnlyLedger = (repo: string, number: number, state: ReviewState): Ledger => {
  const key = ledgerKey(repo, number);
  return {
    key,
    repo,
    number,
    epoch: 0,
    state,
    readOnly: true,
    closing: false,
    admitted: 0,
    persist: () => {
      throw new ReadOnlyError(key);
    },
    admit: () => () => {},
    close: () => Promise.resolve(),
  };
};
