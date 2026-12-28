// A PR's ledger: the one object through which this process reads and saves
// the PR's review state while it owns it (review-revision spec §2.5). It is
// created when the PR's lock is acquired and closed when the lock is
// released. Closing is one synchronous step: from then on no request is
// admitted and no save is made, so a save that outlives a release cannot
// overwrite the next owner.
//
// The ledger also orders what this process publishes (spec §2.1–§2.3): every
// change to an input of a review projection is one `publish`, which persists
// first and then installs the change and raises the revision in one
// synchronous step; a read is computed against one revision, restarting when
// a publish interleaves it.

import type { WriteRefusalCode } from "@purr/api-types";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import {
  createOperationRegistry,
  type OperationRegistry,
  type OperationRegistryOptions,
} from "./operations.ts";
import type { Session } from "./review.ts";
import { applyUndoChange, type UndoChange } from "./reviewUndo.ts";
import { changeKey, changeName, type ChangeKey, type ChangeKeyRef } from "./providers/dispatch.ts";
import * as store from "./state.ts";
import type { ReviewState } from "./state.ts";

/** This process no longer owns the PR (it is releasing it): the request is answered as for another owner. */
export class NotOwnerError extends Error {
  readonly code = "owner_changed" satisfies WriteRefusalCode;
  constructor(change: ChangeKeyRef) {
    super(`this purr process is no longer serving ${changeName(change)}; read it again`);
  }
}

/** A read-only view of a PR another process owns: nothing here may save. */
export class ReadOnlyError extends Error {
  constructor(change: ChangeKeyRef) {
    super(`${changeName(change)} is open in another purr process; nothing is saved here`);
  }
}

/** The owned record fields a publish may replace. */
export type RecordFields = Pick<
  ReviewState,
  "marks" | "acks" | "names" | "heads" | "bases" | "carryOvers" | "saved" | "versions"
>;

const RECORD_FIELDS = [
  "marks",
  "acks",
  "names",
  "heads",
  "bases",
  "carryOvers",
  "saved",
  "versions",
] as const;

/** Of those, the lists a state without any leaves out: absent is empty. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: fixed set of fields
const OPTIONAL_LISTS: ReadonlySet<keyof RecordFields> = new Set(["names", "saved", "versions"]);

/** A prepared change, installed in one step by `publish`. */
export interface Change {
  /** Owned record arrays to persist and assign (each replaces the state's field). */
  fields?: Partial<RecordFields>;
  /** Default true: a reviewer's action stamps lastInteractionAt. */
  interaction?: boolean;
  /** Synchronous, non-throwing installation of anything that is not a record field. */
  install?: () => void;
  /** The Undo-stack change, applied after the fields. */
  undo?: UndoChange;
  /** Publish only at this revision; otherwise nothing is installed and `moved` is true. */
  expectRevision?: number;
  /** Publish only if the current session matches; otherwise nothing is installed and `moved` is true. */
  expectCurrent?: object;
  /** Guard evaluated after gate wait and expect checks; false abandons publication without writing. */
  stillCurrent?: () => boolean;
  /**
   * The write operation this change applies: its receipt (`recentOps`) is saved in the same
   * file write as the change, or alone when the change publishes nothing.
   */
  op?: string;
}

export interface Published {
  /** The revision after the call: the new one, or the current one when nothing was published. */
  revision: number;
  published: boolean;
  /** `expectRevision` was given and the revision had moved: prepare again. */
  moved: boolean;
  /** True when publication was abandoned because stillCurrent returned false: do not retry. */
  abandoned?: true;
}

export interface Stamp {
  epoch: number;
  revision: number;
}

/** A publish attempted inside a read that holds the read gate: a bug (it would deadlock). */
export class PublishInsideReadError extends Error {}

export interface Ledger {
  /**
   * The `changeKey` of the change as it was acquired: a PR keeps it when its repository is
   * renamed. A session's `reviewKey` is this key.
   */
  readonly key: ChangeKey;
  /** The change as errors and logs name it (`changeName`), never its key. */
  readonly name: string;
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
   * Saves the canonical state through `LedgerInit.save`. `interaction` (default
   * true) stamps `lastInteractionAt` first. Throws NotOwnerError once
   * closing, ReadOnlyError on a read-only ledger.
   */
  persist(options?: { interaction?: boolean }): void;
  /** Admits one request; call the answer when it ends. Throws NotOwnerError once closing. */
  admit(): () => void;
  /** Marks the ledger closing (one synchronous step) and resolves once no admitted request remains. */
  close(): Promise<void>;
  /** The review revision: raised by one by every publish (spec §2.1). */
  readonly revision: number;
  readonly ops: OperationRegistry;
  /** The session the PR is served from now; throws before `attach`. */
  readonly session: Session;
  /** Installs the PR's first session (an open, a restore); raises nothing. */
  attach(session: Session): void;
  /**
   * Makes `next` the current session and retires the one it replaces; only
   * inside a publish's `install` (a rebuild's swap).
   */
  replace(next: Session): void;
  /**
   * Where `session` stands (part 2 plan revision 14): `building` before it is
   * ever attached (its preparation is private: assign directly), `current`
   * (publish), or `retired` (a rebuild replaced it: change nothing).
   */
  standing(session: object): "building" | "current" | "retired";
  /**
   * Installs `change` and raises the revision by one (spec §2.1, §2.2):
   * waits for the read gate, persists the prepared fields first (a failure
   * throws and leaves everything as it was), then assigns them, runs
   * `install`, applies the Undo change and raises the revision, none of which
   * throws. A change with nothing different publishes nothing. Throws
   * NotOwnerError once closing.
   */
  publish(change: Change): Promise<Published>;
  /** Runs `fn` against one revision (spec §2.3); answers its value and that revision's stamp. */
  read<T>(fn: (session: Session) => Promise<T>): Promise<{ value: T; stamp: Stamp }>;
  /** Called after every publish with its stamp; answers the unsubscribe. */
  onPublish(listener: (stamp: Stamp) => void): () => void;
}

/** The ledger key whose read gate the current async context holds. */
const gatedRead = new AsyncLocalStorage<ChangeKey>();

/** Reads restart this many times before one takes the read gate (spec §2.3). */
const READ_STARTS = 3;

export interface LedgerInit {
  /** Whose ledger it is: it is held and its Undo published under the change's `changeKey`. */
  change: ChangeKeyRef;
  repo: string;
  number: number;
  epoch: number;
  state: ReviewState;
  /** Writes the state to the change's own file. */
  save: (repo: string, pr: number, state: ReviewState) => void;
  /** Called on each admission (the owner registry's recency). */
  onAdmit?: () => void;
  /** The operation registry's bounds (defaults: `createOperationRegistry`'s). */
  operations?: OperationRegistryOptions;
}

export const createLedger = ({
  change: owned,
  repo,
  number,
  epoch,
  state,
  save,
  onAdmit,
  operations,
}: LedgerInit): Ledger => {
  const key = changeKey(owned);
  const name = changeName(owned);
  let closing = false;
  let admitted = 0;
  let drained: (() => void) | null = null;
  const settle = (): void => {
    if (closing && admitted === 0) drained?.();
  };
  let revision = 0;
  let current: Session | undefined;
  const retired = new WeakSet<object>();
  let gate: Promise<void> | null = null;
  // Publishers waiting for the gate go before the next reader takes it, so
  // a stream of gated reads cannot starve them.
  let waiting = 0;
  let waited = Promise.withResolvers<void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: ledger transaction listeners
  const listeners = new Set<(stamp: Stamp) => void>();
  const ops = createOperationRegistry(operations);
  const sessionNow = (): Session => {
    if (!current) throw new Error(`${name} has no session yet`);
    return current;
  };

  const publish = async (change: Change): Promise<Published> => {
    if (gatedRead.getStore() === key) {
      throw new PublishInsideReadError(`a publish inside a gated read of ${name}`);
    }
    if (gate !== null) {
      waiting += 1;
      try {
        for (let held: Promise<void> | null = gate; held !== null; held = gate) await held;
      } finally {
        waiting -= 1;
        if (waiting === 0) {
          waited.resolve();
          waited = Promise.withResolvers<void>();
        }
      }
    }
    if (closing) throw new NotOwnerError(owned);
    if (change.expectRevision !== undefined && change.expectRevision !== revision) {
      return { revision, published: false, moved: true };
    }
    if (change.expectCurrent !== undefined && current !== change.expectCurrent) {
      return { revision, published: false, moved: true };
    }
    if (change.stillCurrent !== undefined && !change.stillCurrent()) {
      return { revision, published: false, moved: true, abandoned: true };
    }
    const fields: Partial<RecordFields> = {};
    for (const field of RECORD_FIELDS) {
      const next = change.fields?.[field];
      const [now, then] = OPTIONAL_LISTS.has(field)
        ? [state[field] ?? [], next ?? []]
        : [state[field], next];
      if (change.fields && field in change.fields && !isDeepStrictEqual(then, now)) {
        Object.assign(fields, { [field]: next });
      }
    }
    const changesFields = Object.keys(fields).length > 0;
    const publishes = changesFields || change.install !== undefined || change.undo !== undefined;
    if (!publishes) {
      // Nothing changes, and the operation is done: its receipt alone is saved.
      if (change.op !== undefined) {
        const recentOps = store.withRecentOp(state.recentOps ?? [], change.op, revision);
        save(repo, number, { ...state, recentOps });
        state.recentOps = recentOps;
      }
      return { revision, published: false, moved: false };
    }
    const receipt =
      change.op === undefined
        ? {}
        : { recentOps: store.withRecentOp(state.recentOps ?? [], change.op, revision + 1) };
    if (changesFields || change.op !== undefined) {
      const stamped =
        changesFields && change.interaction !== false
          ? { lastInteractionAt: new Date().toISOString() }
          : {};
      // The commit point: everything after it cannot throw.
      save(repo, number, { ...state, ...fields, ...stamped, ...receipt });
      Object.assign(state, stamped, fields, receipt);
    }
    // Past the commit point the revision moves whatever happens, so no cache
    // can serve what was read before it under the old revision.
    try {
      change.install?.();
      if (change.undo) applyUndoChange(key, change.undo);
    } catch (error) {
      console.error(`purr: installing a publish of ${name} failed`, error);
    } finally {
      revision += 1;
    }
    const stamp = { epoch, revision };
    for (const listener of listeners) {
      try {
        listener(stamp);
      } catch (error) {
        console.error(`purr: a publish listener of ${name} failed`, error);
      }
    }
    return { revision, published: true, moved: false };
  };

  const read = async <T>(
    fn: (session: Session) => Promise<T>,
  ): Promise<{ value: T; stamp: Stamp }> => {
    for (let start = 0; start < READ_STARTS; start += 1) {
      const at = revision;
      const value = await fn(sessionNow());
      if (revision === at) return { value, stamp: { epoch, revision: at } };
    }
    for (;;) {
      if (gate !== null) await gate;
      else if (waiting > 0) await waited.promise;
      else break;
    }
    const holding = Promise.withResolvers<void>();
    gate = holding.promise;
    try {
      const at = revision;
      const value = await gatedRead.run(key, () => fn(sessionNow()));
      return { value, stamp: { epoch, revision: at } };
    } finally {
      gate = null;
      holding.resolve();
    }
  };

  return {
    key,
    name,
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
      if (closing) throw new NotOwnerError(owned);
      if (interaction) state.lastInteractionAt = new Date().toISOString();
      save(repo, number, state);
    },
    admit: () => {
      if (closing) throw new NotOwnerError(owned);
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
      current = undefined;
      return new Promise<void>((resolve) => {
        drained = resolve;
        settle();
      });
    },
    get revision() {
      return revision;
    },
    ops,
    get session() {
      return sessionNow();
    },
    attach: (session) => {
      current = session;
    },
    replace: (next) => {
      if (current && current !== next) retired.add(current);
      current = next;
    },
    standing: (session) =>
      session === current ? "current" : retired.has(session) ? "retired" : "building",
    publish,
    read,
    onPublish: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
};

/** The ledger of a PR another process owns: it reads the state file once and never saves. */
export const createReadOnlyLedger = (
  change: ChangeKeyRef,
  repo: string,
  number: number,
  state: ReviewState,
): Ledger => {
  const key = changeKey(change);
  const name = changeName(change);
  let current: Session | undefined;
  const readOnlySession = (): Session => {
    if (!current) throw new Error(`${name} has no session yet`);
    return current;
  };
  return {
    key,
    name,
    repo,
    number,
    epoch: 0,
    state,
    readOnly: true,
    closing: false,
    admitted: 0,
    persist: () => {
      throw new ReadOnlyError(change);
    },
    admit: () => () => {},
    close: () => Promise.resolve(),
    revision: 0,
    ops: createOperationRegistry(),
    get session(): Session {
      if (!current) throw new Error(`${name} has no session yet`);
      return current;
    },
    attach: (session) => {
      current = session;
    },
    replace: (next) => {
      current = next;
    },
    standing: (session) => (session === current ? "current" : "building"),
    publish: () => Promise.reject(new ReadOnlyError(change)),
    read: async (fn) => ({ value: await fn(readOnlySession()), stamp: { epoch: 0, revision: 0 } }),
    onPublish: () => () => {},
  };
};

/**
 * Installs `install` for `session` as the spec's publishers must (part 2
 * plan revision 14): directly while the session is still being built (or has
 * no ledger: a test double), as a publish once it is the PR's current
 * session, and not at all once a rebuild retired it.
 */
export const publishOn = async (
  session: { ledger?: Ledger },
  install: () => void,
  change: Omit<Change, "install"> = {},
): Promise<void> => {
  if (change.stillCurrent !== undefined && !change.stillCurrent()) {
    return;
  }
  const ledger = session.ledger;
  if (!ledger || ledger.readOnly) {
    install();
    return;
  }
  const standing = ledger.standing(session);
  if (standing === "retired") return;
  if (standing === "building") {
    install();
    return;
  }
  await ledger.publish({ ...change, expectCurrent: session, install });
};
