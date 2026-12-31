import { dismissToast, toast, useUi, type ToastAction } from "../store.ts";

/**
 * Universal per-PR LIFO Undo coordinator (`AGENTS.md` §5: one source of truth).
 *
 * Every action in Purr that offers Undo — whether a server review-marks ledger
 * transaction (`/review/undo`) or a client/GitHub mutation (such as resolving a
 * review thread) — registers here. Both snackbar `"Undo"` clicks and the
 * keyboard `u` shortcut (`pr.undoReview`) operate on this single per-PR stack,
 * and `purr/shortcut-discipline` forbids constructing `{ label: "Undo" }`
 * anywhere outside this module.
 */

export interface ServerUndoStackEntry {
  readonly kind: "server";
  readonly prKey: string;
  readonly token: number;
  transactionId?: string;
}

export interface ClientUndoStackEntry {
  readonly kind: "client";
  readonly id: string;
  readonly prKey: string;
  readonly token: number;
  readonly targetKey?: string;
  readonly run: () => Promise<void>;
}

export type UndoStackEntry = ServerUndoStackEntry | ClientUndoStackEntry;

export interface OfferedServerUndo<Info = unknown> {
  readonly kind: "server";
  readonly prKey: string;
  readonly transactionId: string;
  readonly action: ToastAction;
  readonly token: number;
  readonly info?: Info;
}

export interface OfferedClientUndo {
  readonly kind: "client";
  readonly prKey: string;
  readonly id: string;
  readonly targetKey?: string;
  readonly action: ToastAction;
  readonly token: number;
}

export type OfferedUndoEntry<Info = unknown> = OfferedServerUndo<Info> | OfferedClientUndo;

const stacks = new Map<string, UndoStackEntry[]>();
let offeredUndo: OfferedUndoEntry | null = null;
let nextClientUndoSeq = 0;

/** The ONLY place in Purr permitted to construct an `"Undo"` snackbar action. */
const makeUndoToastAction = (run: () => void): ToastAction => ({
  label: "Undo",
  run,
});

const stackFor = (prKey: string): UndoStackEntry[] => {
  let stack = stacks.get(prKey);
  if (!stack) {
    stack = [];
    stacks.set(prKey, stack);
  }
  return stack;
};

const removeEntry = (prKey: string, entry: UndoStackEntry): void => {
  const stack = stacks.get(prKey);
  if (!stack) return;
  const idx = stack.lastIndexOf(entry);
  if (idx !== -1) stack.splice(idx, 1);
  if (stack.length === 0) stacks.delete(prKey);
};

const dismissIfCurrentAction = (action: ToastAction): void => {
  if (useUi.getState().toast?.action === action) dismissToast();
};

/**
 * Records the start of a server review write (`queueCheck`, `batchSetMarks`) in
 * exact chronological order relative to client undoable actions.
 */
export const pushServerUndoWrite = (prKey: string, token: number): ServerUndoStackEntry => {
  const entry: ServerUndoStackEntry = { kind: "server", prKey, token };
  stackFor(prKey).push(entry);
  return entry;
};

/**
 * Attaches `transactionId` once a server write answers, or removes `entry` when
 * the write failed or wrote nothing (`transactionId === null || transactionId === ""`).
 */
export const settleServerUndoWrite = (
  entry: ServerUndoStackEntry,
  transactionId: string | null,
): void => {
  if (!transactionId) {
    removeEntry(entry.prKey, entry);
    return;
  }
  entry.transactionId = transactionId;
};

/** Whether an Undo now would take `entry` back: nothing undoable came after it, and it still can be. */
export const isNewestUndo = (entry: ServerUndoStackEntry): boolean =>
  stacks.get(entry.prKey)?.at(-1) === entry;

/**
 * Withdraws `prKey`'s active Undo toast when it matches the optional filter
 * (`transactionId`, `clientId`, or `maxToken`), leaving newer Undo toasts alone.
 */
export const withdrawOfferedUndo = (
  prKey: string,
  options?: { transactionId?: string; clientId?: string; maxToken?: number },
): void => {
  if (offeredUndo?.prKey !== prKey) return;
  if (options?.maxToken !== undefined && offeredUndo.token > options.maxToken) return;
  if (options?.transactionId !== undefined) {
    if (offeredUndo.kind !== "server" || offeredUndo.transactionId !== options.transactionId) {
      return;
    }
  }
  if (options?.clientId !== undefined) {
    if (offeredUndo.kind !== "client" || offeredUndo.id !== options.clientId) {
      return;
    }
  }
  dismissIfCurrentAction(offeredUndo.action);
  offeredUndo = null;
};

/**
 * Shows an `"Undo"` snackbar for a server review transaction (`transactionId`)
 * and ensures it is represented on `prKey`'s unified Undo stack.
 */
export const offerServerUndoToast = (params: {
  prKey: string;
  text: string;
  transactionId: string;
  token: number;
  info?: unknown;
  onUndo: () => void;
}): void => {
  const { prKey, text, transactionId, token, info, onUndo } = params;
  const stack = stackFor(prKey);
  const existing = stack.find(
    (entry): entry is ServerUndoStackEntry =>
      entry.kind === "server" &&
      (entry.transactionId === transactionId ||
        (entry.transactionId === undefined && entry.token === token)),
  );
  if (existing) {
    existing.transactionId = transactionId;
  } else {
    stack.push({ kind: "server", prKey, token, transactionId });
  }

  // If a newer undoable action happened while this write was in flight, keep
  // the newer action's Undo toast on screen rather than clobbering it.
  if (offeredUndo?.prKey === prKey && offeredUndo.token > token) {
    return;
  }

  const action = makeUndoToastAction(onUndo);
  offeredUndo = {
    kind: "server",
    prKey,
    transactionId,
    action,
    token,
    info,
  };
  toast(text, action);
};

/**
 * Registers a client/GitHub undoable action (such as resolving a thread) on
 * `prKey`'s unified Undo stack and immediately displays its `"Undo"` snackbar,
 * so both clicking `"Undo"` and pressing `u` invoke the exact same undo path.
 */
export const offerClientUndoToast = (params: {
  prKey: string;
  text: string;
  token: number;
  targetKey?: string;
  id?: string;
  run: () => Promise<void>;
}): ClientUndoStackEntry => {
  const { prKey, text, token, targetKey, run } = params;
  const id = params.id ?? `client-undo:${++nextClientUndoSeq}`;

  withdrawOfferedUndo(prKey, { maxToken: token });
  if (targetKey !== undefined) {
    dropClientUndosByTarget(prKey, targetKey);
  }

  const entry: ClientUndoStackEntry = {
    kind: "client",
    id,
    prKey,
    token,
    targetKey,
    run,
  };
  stackFor(prKey).push(entry);

  const action = makeUndoToastAction(() => {
    removeEntry(prKey, entry);
    withdrawOfferedUndo(prKey, { clientId: entry.id });
    void entry.run();
  });

  offeredUndo = {
    kind: "client",
    prKey,
    id: entry.id,
    targetKey,
    action,
    token,
  };
  toast(text, action);
  return entry;
};

/** Returns `prKey`'s currently offered server Undo (for instant client-side mark restoration). */
export const getOfferedServerUndo = <Info>(
  prKey: string,
  transactionId?: string,
): OfferedServerUndo<Info> | null => {
  if (offeredUndo?.kind !== "server" || offeredUndo.prKey !== prKey) return null;
  if (transactionId !== undefined && offeredUndo.transactionId !== transactionId) return null;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Info matches offerServerUndoToast caller
  return offeredUndo as OfferedServerUndo<Info>;
};

/** Pops the newest undoable entry for `prKey` (LIFO), withdrawing its toast if active. */
export const popNextUndo = (prKey: string): UndoStackEntry | undefined => {
  const stack = stacks.get(prKey);
  if (!stack || stack.length === 0) return undefined;
  const top = stack.pop();
  if (stack.length === 0) stacks.delete(prKey);
  if (top?.kind === "client") {
    withdrawOfferedUndo(prKey, { clientId: top.id });
  } else if (top?.kind === "server" && top.transactionId !== undefined) {
    withdrawOfferedUndo(prKey, { transactionId: top.transactionId });
  }
  return top;
};

/** Removes a specific server transaction from `prKey`'s stack when undone via its toast button. */
export const removeServerUndoFromStack = (
  prKey: string,
  transactionId: string,
): ServerUndoStackEntry | undefined => {
  const stack = stacks.get(prKey);
  if (!stack) return undefined;
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i];
    if (entry?.kind === "server" && entry.transactionId === transactionId) {
      stack.splice(i, 1);
      if (stack.length === 0) stacks.delete(prKey);
      return entry;
    }
  }
  return undefined;
};

/** Restores a popped server Undo entry in token order when its Undo request transiently fails. */
export const restoreServerUndoEntry = (entry: ServerUndoStackEntry): void => {
  const stack = stackFor(entry.prKey);
  if (
    entry.transactionId !== undefined &&
    stack.some((e) => e.kind === "server" && e.transactionId === entry.transactionId)
  ) {
    return;
  }
  const insertAt = stack.findIndex((e) => e.token > entry.token);
  if (insertAt === -1) stack.push(entry);
  else stack.splice(insertAt, 0, entry);
};

/** Withdraws a client Undo entry from both the stack and toast (e.g. when its optimistic write fails). */
export const withdrawClientUndo = (prKey: string, id: string): void => {
  const stack = stacks.get(prKey);
  if (stack) {
    for (let i = stack.length - 1; i >= 0; i--) {
      const entry = stack[i];
      if (entry?.kind === "client" && entry.id === id) {
        stack.splice(i, 1);
      }
    }
    if (stack.length === 0) stacks.delete(prKey);
  }
  withdrawOfferedUndo(prKey, { clientId: id });
};

/** Drops client Undo entries targeting `targetKey` (e.g. when a resolved thread is manually unresolved). */
export const dropClientUndosByTarget = (prKey: string, targetKey: string): void => {
  const stack = stacks.get(prKey);
  if (stack) {
    for (let i = stack.length - 1; i >= 0; i--) {
      const entry = stack[i];
      if (entry?.kind === "client" && entry.targetKey === targetKey) {
        withdrawOfferedUndo(prKey, { clientId: entry.id });
        stack.splice(i, 1);
      }
    }
    if (stack.length === 0) stacks.delete(prKey);
  }
  if (
    offeredUndo?.kind === "client" &&
    offeredUndo.prKey === prKey &&
    offeredUndo.targetKey === targetKey
  ) {
    dismissIfCurrentAction(offeredUndo.action);
    offeredUndo = null;
  }
};

/** Clears server-ledger Undo entries invalidated by a rebase carry-over while keeping client entries. */
export const clearServerUndosOnCarryOver = (prKey: string, maxToken?: number): void => {
  const stack = stacks.get(prKey);
  if (stack) {
    for (let i = stack.length - 1; i >= 0; i--) {
      const entry = stack[i];
      if (entry?.kind === "server" && (maxToken === undefined || entry.token <= maxToken)) {
        stack.splice(i, 1);
      }
    }
    if (stack.length === 0) stacks.delete(prKey);
  }
  if (
    offeredUndo?.kind === "server" &&
    offeredUndo.prKey === prKey &&
    (maxToken === undefined || offeredUndo.token <= maxToken)
  ) {
    dismissIfCurrentAction(offeredUndo.action);
    offeredUndo = null;
  }
};

/** Clears all Undo state for a closed PR tab. */
export const clearPrUndos = (prKey: string): void => {
  stacks.delete(prKey);
  withdrawOfferedUndo(prKey);
};

/** Test-only reset (`resetActionLatches`). */
export const resetUndoStack = (): void => {
  stacks.clear();
  offeredUndo = null;
  nextClientUndoSeq = 0;
};
