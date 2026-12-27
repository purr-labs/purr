// The review transactions per PR, newest last, as exact record deltas (spec
// §7.2): the records a write removed, verbatim, and the ids it added. Undo
// pops the newest: it deletes the added records and reinserts the removed
// ones. Held in memory outside the Session because a push rebuilds the
// Session and must not withdraw Undo (records are immutable anchors and
// projection is read-time); a server restart forgets it.

import { randomUUID } from "node:crypto";
import type { FileAck, Mark, NameObservation, UndoLocation } from "@purr/api-types";
import type { ChangeKey } from "./providers/dispatch.ts";

export interface RecordSet {
  marks: Mark[];
  acks: FileAck[];
  names?: NameObservation[];
}

/** What the reviewer is told, and taken to, when a transaction is undone. */
export interface TransactionMeta {
  label: string;
  location: UndoLocation;
  /** The blob `location.line` numbers, so undo can re-map the line onto the file as it is then. */
  lineBlob?: string;
}

interface Entry extends TransactionMeta {
  id: string;
  removed: { marks: Mark[]; acks: FileAck[]; names: NameObservation[] };
  added: { marks: Set<string>; acks: Set<string>; names: Set<string> };
}

/** The deepest a PR's stack grows; the oldest entry falls off past it. */
export const UNDO_LIMIT = 200;

// oxlint-disable-next-line purr/no-adhoc-state -- controller: review undo stacks
const stacks = new Map<ChangeKey, Entry[]>();

const diff = <T extends { id: string }>(
  before: T[],
  after: T[],
): { removed: T[]; added: Set<string> } => {
  const afterIds = new Set(after.map((r) => r.id));
  const beforeIds = new Set(before.map((r) => r.id));
  return {
    removed: before.filter((r) => !afterIds.has(r.id)),
    added: new Set(after.filter((r) => !beforeIds.has(r.id)).map((r) => r.id)),
  };
};

/** A transaction prepared off the stack, pushed when its write publishes. */
export type PreparedTransaction = Entry;

/**
 * The entry `before → after` would push, or null when no record changed:
 * there is nothing to revert, and an entry for it would make the next undo
 * a silent no-op.
 */
export const prepareTransaction = (
  before: RecordSet,
  after: RecordSet,
  meta: TransactionMeta,
): PreparedTransaction | null => {
  const m = diff(before.marks, after.marks);
  const a = diff(before.acks, after.acks);
  const n = diff(before.names ?? [], after.names ?? []);
  if (
    m.removed.length +
      m.added.size +
      a.removed.length +
      a.added.size +
      n.removed.length +
      n.added.size ===
    0
  )
    return null;
  return {
    ...meta,
    id: randomUUID(),
    removed: { marks: m.removed, acks: a.removed, names: n.removed },
    added: { marks: m.added, acks: a.added, names: n.added },
  };
};

const push = (key: ChangeKey, entry: Entry): void => {
  let stack = stacks.get(key);
  if (!stack) {
    stack = [];
    stacks.set(key, stack);
  }
  stack.push(entry);
  if (stack.length > UNDO_LIMIT) stack.splice(0, stack.length - UNDO_LIMIT);
};

/**
 * Pushes `before → after` onto the PR's stack and returns its id ("" when no
 * record changed). Outside a ledger publish only for callers with no ledger.
 */
export const pushTransaction = (
  key: ChangeKey,
  before: RecordSet,
  after: RecordSet,
  meta: TransactionMeta,
): string => {
  const entry = prepareTransaction(before, after, meta);
  if (!entry) return "";
  push(key, entry);
  return entry.id;
};

/** A change to a PR's Undo stack, applied inside a ledger publish (review-revision spec §2.1). */
export type UndoChange =
  | { kind: "push"; entry: PreparedTransaction }
  | { kind: "pop"; id: string }
  | { kind: "clear" };

/** Applies `change` to the PR's stack. Never throws. */
export const applyUndoChange = (key: ChangeKey, change: UndoChange): void => {
  if (change.kind === "push") push(key, change.entry);
  else if (change.kind === "pop") popTransaction(key, change.id);
  else clearTransactions(key);
};

/** The transaction a plain Undo would undo now: what answers carry as `undoTop` (spec §2.4). */
export const undoTop = (key: ChangeKey): { id: string; label: string } | null => {
  const top = stacks.get(key)?.at(-1);
  return top ? { id: top.id, label: top.label } : null;
};

/** The id of the PR's newest transaction, or null when its stack is empty. */
export const topTransactionId = (key: ChangeKey): string | null =>
  stacks.get(key)?.at(-1)?.id ?? null;

/** How many transactions the PR's stack holds. */
export const stackDepth = (key: ChangeKey): number => stacks.get(key)?.length ?? 0;

export type PreparedUndo =
  | { kind: "empty" }
  | { kind: "notTop" }
  | { kind: "unsafe" }
  | { kind: "ok"; id: string; restored: RecordSet; meta: TransactionMeta };

/**
 * What reverting the newest transaction would leave in `state`. `id`, when
 * given (an Undo toast's), must name the newest: a toast is stale once a
 * newer action happened. The revert is unsafe when a record the transaction
 * added is gone or one it removed is back — a background write (the Viewed
 * import) touched them since. Pure: nothing is mutated and the entry stays
 * on the stack, so a caller persists the result first and `popTransaction`s
 * only once that succeeded.
 */
export const prepareUndo = (
  key: ChangeKey,
  id: string | undefined,
  state: RecordSet,
): PreparedUndo => {
  const top = stacks.get(key)?.at(-1);
  if (!top) return { kind: "empty" };
  if (id !== undefined && id !== top.id) return { kind: "notTop" };
  const present = new Set([
    ...state.marks.map((r) => r.id),
    ...state.acks.map((r) => r.id),
    ...(state.names ?? []).map((r) => r.id),
  ]);
  for (const added of [...top.added.marks, ...top.added.acks, ...top.added.names]) {
    if (!present.has(added)) return { kind: "unsafe" };
  }
  for (const removed of [...top.removed.marks, ...top.removed.acks, ...top.removed.names]) {
    if (present.has(removed.id)) return { kind: "unsafe" };
  }
  return {
    kind: "ok",
    id: top.id,
    restored: {
      marks: [...state.marks.filter((r) => !top.added.marks.has(r.id)), ...top.removed.marks],
      acks: [...state.acks.filter((r) => !top.added.acks.has(r.id)), ...top.removed.acks],
      names: [
        ...(state.names ?? []).filter((r) => !top.added.names.has(r.id)),
        ...top.removed.names,
      ],
    },
    meta: {
      label: top.label,
      location: top.location,
      ...(top.lineBlob !== undefined ? { lineBlob: top.lineBlob } : {}),
    },
  };
};

/** Pops the newest transaction once its revert is durable; a no-op unless `id` is the newest. */
export const popTransaction = (key: ChangeKey, id: string): void => {
  const stack = stacks.get(key);
  if (stack?.at(-1)?.id === id) stack.pop();
};

/**
 * Drops the PR's whole stack. After an unsafe revert no older entry can be
 * trusted either: each was recorded against the state the newer ones built on.
 */
export const clearTransactions = (key: ChangeKey): void => {
  stacks.delete(key);
};

export const resetForTests = (): void => stacks.clear();
