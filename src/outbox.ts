// The offline comment outbox. While GitHub is unreachable, comment-ish
// mutations (new review threads, thread replies, conversation comments) are
// accepted into a per-PR outbox persisted in the state dir — the purr server
// is local, so the state dir IS the durable store; nothing is kept
// client-side. The review payload merges outbox entries back in as synthetic
// `local: true` comments so the UI keeps showing what the user wrote, and on
// reconnect the whole outbox replays IN ORDER through the normal gh
// mutations: successes drop their entries, a real API failure keeps the
// entry with a `syncError` (deletable via its local id), and a network
// failure aborts the replay untouched (still offline — the next reconnect
// owes it again).

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

import { storageRoot, stateDir } from "./hostStorage.ts";
import { OUTBOX_SUFFIX, outboxFile } from "./prFiles.ts";
import { isNetworkError } from "./connectivity.ts";
import type { PrTarget } from "./github.ts";
import {
  AccountChangedError,
  SignedOutError,
  isSamePrincipal,
  type Principal,
} from "./account/account.ts";
import {
  AccountNotWritableError,
  createMutationAttempt,
  runWithMutationAttempt,
} from "./githubTransport.ts";
import type { SignedInSet } from "./identityContexts.ts";
import type {
  CommentMode,
  ConversationCommentPayload,
  HeldOutboxGroup,
  OutboxSyncResult,
  ReviewCommentPayload,
  ReviewPayload,
  ReviewThreadPayload,
  Side,
} from "@purr/api-types";

/**
 * A queued new review thread — the same fields POST review/comments takes.
 * Two independent axes cross here: `subjectType` (LINE anchors to a line,
 * FILE anchors to the whole file — mine) and `mode` (review joins a pending
 * review, single posts immediately via REST — see `CommentMode`); either
 * subjectType can carry either mode.
 */
export type OutboxCommentInput = (
  | { path: string; subjectType: "FILE"; body: string }
  | {
      path: string;
      subjectType: "LINE";
      line: number;
      side: Side;
      startLine?: number;
      startSide?: Side;
      body: string;
    }
) & {
  /** Defaults to "review" (unset predates this field — same online default). */
  mode?: CommentMode;
  /**
   * The PR head oid the comment was drafted against — only set (and only
   * needed) for `mode: "single"`, whose REST replay requires a commit sha
   * that GraphQL's line-anchored `addReviewThread` never needed.
   */
  commitId?: string;
  /**
   * The earlier PR commit the comment is anchored at, when its content does
   * not survive to head (src/commitAnchor.ts) — `line` is numbered there.
   * Only a single comment is ever queued with one (it replays via
   * `commitId`); the synthetic thread carries it as its `commit`.
   */
  anchorCommit?: string;
};

export const OUTBOX_SCHEMA_VERSION = 2;

export type OutboxDispatchState = "queued" | "maybe-sent" | "indeterminate";

interface OutboxEntryBase {
  /** Outbox-local id; surfaced to the client as `local:<id>` comment/thread ids. */
  id: string;
  createdAt: string;
  /**
   * The node id of the pull request this entry was written on, fixed at enqueue time. A replay
   * posts to it, so a later entry at the same repo and number (a different pull request there)
   * never redirects this one.
   */
  changeId: string;
  /** Set when a replay attempt failed with a real API error (not offline). */
  syncError?: string;
  /** Owner principal at enqueue time; missing on legacy entries written before Task 26. */
  owner?: { host: string; userId: string; login: string };
  /** Host this legacy entry was imported into from the unqualified namespace. */
  importedTo?: string;
  /**
   * Replay dispatch state:
   * - `queued`: eligible for automatic replay;
   * - `maybe-sent`: persisted before handing a replay attempt to the transport (edits/deletes
   *   refused with `OutboxSendingError`; a crashed process's leftover turns into `indeterminate`
   *   on the next fresh acquisition);
   * - `indeterminate`: a live replay ended ambiguously or a stopped process left `maybe-sent`;
   *   excluded from every automatic replay until the user chooses Post again or Discard.
   */
  dispatch?: OutboxDispatchState;
}

const dispatchOf = (entry: OutboxEntry): OutboxDispatchState => entry.dispatch ?? "queued";

/** What each mutation queues — an entry minus the outbox-assigned id/createdAt. */
export type OutboxEntryInput =
  | { kind: "comment"; comment: OutboxCommentInput }
  | { kind: "reply"; threadId: string; body: string }
  | { kind: "conversation"; body: string };

export type OutboxEntry = OutboxEntryBase & OutboxEntryInput;

/**
 * One PR's persisted outbox. Each entry carries the pull request it was written on, so a
 * replay after a server restart never needs a rebuilt session: everything a replay dispatches
 * with lives in this file.
 */
export interface Outbox {
  version?: number;
  repo: string;
  number: number;
  entries: OutboxEntry[];
  host?: string;
}

/**
 * An outbox as written before entries carried their pull request or dispatch state:
 * v1 files had no `version`, optional `pullRequestId`, and boolean `sending`.
 */
type StoredOutbox = Omit<Outbox, "entries"> & {
  pullRequestId?: string;
  entries: (OutboxEntryInput &
    Omit<OutboxEntryBase, "changeId" | "dispatch"> & {
      changeId?: string;
      dispatch?: unknown;
      sending?: unknown;
    })[];
};

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null;

const isDispatchState = (val: unknown): val is OutboxDispatchState =>
  val === "queued" || val === "maybe-sent" || val === "indeterminate";

/**
 * Whether a stored entry's identity is one purr writes: a string `id`, and a string `changeId`
 * unless it is an older entry that takes its outbox's `pullRequestId`. Every lookup selects
 * entries by these, so an entry with any other value would be one nothing can find or remove.
 */
const hasStoredIdentity = (entry: unknown): boolean =>
  isRecord(entry) &&
  typeof entry.id === "string" &&
  (entry.changeId === undefined || typeof entry.changeId === "string");

/**
 * An outbox file's contents in the current shape, or null when they are not an outbox. The
 * only reader of outbox files: migrates older schema versions in place on read (v1 `sending: true`
 * becomes `dispatch: "indeterminate"`, all other v1 entries become `dispatch: "queued"`).
 */
export const outboxFromDisk = (raw: unknown): Outbox | null => {
  if (
    !isRecord(raw) ||
    typeof raw.repo !== "string" ||
    typeof raw.number !== "number" ||
    !Array.isArray(raw.entries) ||
    !raw.entries.every(hasStoredIdentity) ||
    (raw.pullRequestId !== undefined && typeof raw.pullRequestId !== "string")
  ) {
    return null;
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- purr itself wrote this file via saveOutbox
  const { pullRequestId, entries, version, ...rest } = raw as unknown as StoredOutbox;
  const storedVersion = typeof version === "number" ? version : 1;
  return {
    ...rest,
    version: OUTBOX_SCHEMA_VERSION,
    entries: entries.map((rawEntry) => {
      const { sending, dispatch: rawDispatch, ...clean } = rawEntry;
      // An older entry marked `sending` may have been dispatched: never queued again.
      const dispatch: OutboxDispatchState =
        storedVersion >= OUTBOX_SCHEMA_VERSION && isDispatchState(rawDispatch)
          ? rawDispatch
          : sending === true
            ? "indeterminate"
            : "queued";
      return {
        ...clean,
        changeId: clean.changeId ?? pullRequestId ?? "",
        dispatch,
      };
    }),
  };
};

/**
 * One change's place in the outbox: `repo`/`number` only address its file, and `changeId` (the
 * pull request's node id, fixed when an entry is queued) selects its entries. Every read and
 * write for a change goes through it, so a later pull request at the same address never sees,
 * edits, adopts or discards another's entries.
 */
export interface OutboxChange {
  repo: string;
  number: number;
  changeId: string;
}

/** `outbox` with only `changeId`'s entries. */
const entriesOf = (outbox: Outbox, changeId: string): Outbox => ({
  ...outbox,
  entries: outbox.entries.filter((entry) => entry.changeId === changeId),
});

/** An edit of a queued entry made from a body it no longer has: `current` is the one it has. */
export class OutboxBodyChangedError extends Error {
  readonly current: string;
  constructor(current: string) {
    super("This comment changed since it was loaded");
    this.name = "OutboxBodyChangedError";
    this.current = current;
  }
}

/** An edit or delete of the entry a replay is posting right now: answered 409 `outbox-sending`. */
export class OutboxSendingError extends Error {
  readonly code = "outbox-sending";
  constructor() {
    super("This comment is being posted. Try again in a moment.");
    this.name = "OutboxSendingError";
  }
}

const bodyOf = (entry: OutboxEntry): string =>
  entry.kind === "comment" ? entry.comment.body : entry.body;

/* ------------------------------------------------------------ local ids */

const LOCAL_ID_PREFIX = "local:";

/** Whether a client-supplied comment/thread node id names an outbox entry. */
export const isLocalId = (id: string): boolean => id.startsWith(LOCAL_ID_PREFIX);

export const toLocalId = (entryId: string): string => `${LOCAL_ID_PREFIX}${entryId}`;

export const fromLocalId = (id: string): string => id.slice(LOCAL_ID_PREFIX.length);

/* ---------------------------------------------------------- persistence */

// Lowercased like the state file (`prFiles.ts`): GitHub names are case-insensitive and
// one PR's outbox must never split across case-variant files.
const fileFor = (
  repo: string,
  number: number,
  store: string = storageRoot("state", "github.com"),
): string => outboxFile(store, repo, number);

/**
 * An outbox file that exists but cannot be read, or is no outbox: a change to it is refused and
 * the file is left as it is. Answered 409 `outbox-unreadable`.
 */
export class OutboxUnreadableError extends Error {
  readonly code = "outbox-unreadable";
  constructor(cause: unknown) {
    super("The local outbox couldn't be read; nothing was changed", { cause });
    this.name = "OutboxUnreadableError";
  }
}

/** A change to the outbox whose write failed: it may or may not be on disk. */
export class OutboxPersistError extends Error {
  constructor(cause: unknown) {
    super("The local outbox couldn't be saved", { cause });
    this.name = "OutboxPersistError";
  }
}

/**
 * The PR's outbox file as it is on disk. Null only when there is no such file (`ENOENT`); any
 * other failure to read it, or content that is not an outbox, throws `OutboxUnreadableError`.
 * Every change to an outbox reads through it, so a file it cannot read is never overwritten.
 */
const readOutbox = (repo: string, number: number, store: string): Outbox | null =>
  readOutboxFile(fileFor(repo, number, store));

/** The outbox file at `file`, read as `readOutbox` reads it. */
const readOutboxFile = (file: string): Outbox | null => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw new OutboxUnreadableError(error);
  }
  let outbox: Outbox | null;
  try {
    outbox = outboxFromDisk(JSON.parse(text));
  } catch (error) {
    throw new OutboxUnreadableError(error);
  }
  if (outbox === null) throw new OutboxUnreadableError(new Error("not an outbox"));
  return outbox;
};

/**
 * The PR's outbox for display and other read-only uses: a file that cannot be read reads as none,
 * so it never sinks a review payload, and stays on disk as it is. Never the read behind a change
 * to the outbox: those read through `readOutbox`, which refuses such a file.
 */
export const loadOutbox = (
  repo: string,
  number: number,
  store: string = stateDir(),
): Outbox | null => {
  try {
    return readOutbox(repo, number, store);
  } catch {
    return null;
  }
};

/**
 * One change's outbox: its entries alone, from the file at its address. Null when it has none.
 * What a session overlays, holds and counts.
 */
export const outboxOf = (change: OutboxChange, store: string = stateDir()): Outbox | null => {
  const file = loadOutbox(change.repo, change.number, store);
  if (!file) return null;
  const own = entriesOf(file, change.changeId);
  return own.entries.length === 0 ? null : own;
};

/**
 * Persists the PR's outbox (removes its file once it has no entries). A write that fails throws
 * `OutboxPersistError`: the change may or may not be on disk.
 */
export const saveOutbox = (outbox: Outbox, store: string = stateDir()): void => {
  const path = fileFor(outbox.repo, outbox.number, store);
  try {
    if (outbox.entries.length === 0) {
      rmSync(path, { force: true });
      return;
    }
    mkdirSync(store, { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify(
        {
          ...outbox,
          version: OUTBOX_SCHEMA_VERSION,
          entries: outbox.entries.map((entry) => ({ ...entry, dispatch: dispatchOf(entry) })),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    renameSync(tmp, path);
  } catch (error) {
    throw new OutboxPersistError(error);
  }
};

/**
 * Every persisted outbox with entries — the reconnect replay's work list.
 * The filename is only an opaque discovery key: reverse-parsing it by "__"
 * would misparse a repo NAME containing "__" (GitHub allows those), silently
 * orphaning that PR's outbox — so `repo`/`number` come from the stored file
 * contents, where they are written verbatim.
 */
export const listOutboxes = (store: string = stateDir()): Outbox[] => {
  if (!existsSync(store)) return [];
  return readdirSync(store)
    .filter((name) => name.endsWith(OUTBOX_SUFFIX))
    .map((name): Outbox | null => {
      try {
        return readOutboxFile(join(store, name));
      } catch {
        // Same policy as loadOutbox: an unreadable file must not sink the
        // sweep; it stays on disk for inspection.
        return null;
      }
    })
    .filter((outbox): outbox is Outbox => outbox !== null && outbox.entries.length > 0);
};

/** An entry owned by a signed-in identity (not an imported copy), regardless of dispatch state. */
const isSignedInEntry = (
  entry: OutboxEntry,
  signedIn: SignedInSet,
): entry is OutboxEntry & { owner: NonNullable<OutboxEntry["owner"]> } =>
  entry.importedTo === undefined && entry.owner !== undefined && signedIn.has(entry.owner);

/** An entry its owner can auto-replay: owned, signed in, and queued (never indeterminate or in-flight). */
const isQueued = (
  entry: OutboxEntry,
  signedIn: SignedInSet,
): entry is OutboxEntry & { owner: NonNullable<OutboxEntry["owner"]> } =>
  isSignedInEntry(entry, signedIn) && dispatchOf(entry) === "queued";

/** An entry `principal` sends itself: owned by it and not an imported copy. */
const isOwnedBy = (entry: OutboxEntry, principal: Principal | null): boolean =>
  principal !== null &&
  entry.importedTo === undefined &&
  entry.owner !== undefined &&
  isSamePrincipal(entry.owner, principal);

/**
 * Whether a change by `principal` is refused for `entry`: another owner's entry, or an owned one
 * with no one signed in. No principal given (`undefined`) refuses nothing.
 */
const refusesOwner = (entry: OutboxEntry, principal: Principal | null | undefined): boolean =>
  principal !== undefined && entry.owner !== undefined && !isOwnedBy(entry, principal);

/** Throws `OutboxSendingError` while a replay is posting any of `entries`. */
const assertNotSending = (entries: readonly OutboxEntry[]): void => {
  if (entries.some((entry) => entry.dispatch === "maybe-sent")) throw new OutboxSendingError();
};

/** Queued entries across every PR, for the connectivity payload. Held entries never count. */
export const outboxCount = (store: string, signedIn: SignedInSet): number =>
  listOutboxes(store).reduce(
    (count, outbox) => count + outbox.entries.filter((entry) => isQueued(entry, signedIn)).length,
    0,
  );

/**
 * The signed-in owners with at least one queued entry across every PR, once each: the
 * identities a replay runs for besides the live ones (spec §8.3).
 */
export const queuedOwners = (store: string, signedIn: SignedInSet): Principal[] =>
  ownersOf(listOutboxes(store), signedIn);

/** The signed-in owners with at least one queued entry in one PR's outbox, once each. */
export const queuedOwnersOf = (outbox: Outbox, signedIn: SignedInSet): Principal[] =>
  ownersOf([outbox], signedIn);

const ownersOf = (outboxes: readonly Outbox[], signedIn: SignedInSet): Principal[] => {
  const owners = new Map<string, Principal>();
  for (const outbox of outboxes) {
    for (const entry of outbox.entries) {
      if (!isQueued(entry, signedIn)) continue;
      const key = `${entry.owner.host}:${entry.owner.userId}`;
      if (!owners.has(key)) owners.set(key, entry.owner);
    }
  }
  return [...owners.values()];
};

/**
 * Appends an entry to the PR's outbox (creating it when there is no file) and persists.
 * Returns the stored entry, its fresh id included. Throws `OutboxUnreadableError`, writing
 * nothing, when the file exists but cannot be read.
 */
export const addEntry = (
  repo: string,
  number: number,
  pullRequestId: string,
  entry: OutboxEntryInput,
  owner: Principal | undefined,
  store: string = stateDir(),
): OutboxEntry => {
  const outbox = readOutbox(repo, number, store) ?? {
    version: OUTBOX_SCHEMA_VERSION,
    repo,
    number,
    entries: [],
  };
  if (owner?.host && !outbox.host) outbox.host = owner.host;

  // Strip any owner smuggled via ...entry
  const { owner: _smuggled, ...cleanEntry } = entry as OutboxEntryInput & { owner?: unknown };
  const stored: OutboxEntry = {
    ...cleanEntry,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    changeId: pullRequestId,
    dispatch: "queued",
    ...(owner ? { owner } : {}),
  };
  outbox.entries.push(stored);
  saveOutbox(outbox, store);
  return stored;
};

/**
 * Removes the entries `entryIds` names as one change: every one is checked first, and nothing is
 * removed when `currentPrincipal` (when given) may not change one of them (answers 0), while a
 * replay is posting any of them (`OutboxSendingError`) or the outbox cannot be read
 * (`OutboxUnreadableError`). Persisted once; a failed write throws `OutboxPersistError`.
 * Returns how many it removed.
 */
export const removeEntries = (
  change: OutboxChange,
  entryIds: readonly string[],
  store: string = stateDir(),
  currentPrincipal?: Principal | null,
): number => {
  const outbox = readOutbox(change.repo, change.number, store);
  if (!outbox) return 0;
  const named = new Set(entryIds);
  const removed = outbox.entries.filter(
    (entry) => named.has(entry.id) && entry.changeId === change.changeId,
  );
  if (removed.some((entry) => refusesOwner(entry, currentPrincipal))) return 0;
  assertNotSending(removed);
  if (removed.length === 0) return 0;
  outbox.entries = outbox.entries.filter((entry) => !removed.includes(entry));
  saveOutbox(outbox, store);
  return removed.length;
};

/**
 * Edits one queued entry's body in place — editing a local (unsynced)
 * comment IS an outbox write, no GitHub round-trip involved. A body edit
 * also clears any previous `syncError`: the failure belonged to the old
 * body, and the edited entry deserves a fresh replay attempt.
 * When `currentPrincipal` is given, refuses another owner's entry so one
 * identity cannot rewrite text that will post as another. Throws `OutboxSendingError` while
 * a replay is posting it. With `base`, the body the edit was made from, throws
 * `OutboxBodyChangedError` when the entry's body is no longer it (line endings aside).
 */
export const updateEntryBody = (
  change: OutboxChange,
  entryId: string,
  body: string,
  store: string = stateDir(),
  currentPrincipal?: Principal | null,
  base?: string,
): boolean => {
  const outbox = readOutbox(change.repo, change.number, store);
  const entry = outbox?.entries.find(
    (candidate) => candidate.id === entryId && candidate.changeId === change.changeId,
  );
  if (!outbox || !entry || refusesOwner(entry, currentPrincipal)) return false;
  assertNotSending([entry]);
  const current = entry.kind === "comment" ? entry.comment.body : entry.body;
  const lf = (text: string): string => text.replace(/\r\n/g, "\n");
  if (base !== undefined && lf(current) !== lf(base)) throw new OutboxBodyChangedError(current);
  if (entry.kind === "comment") entry.comment.body = body;
  else entry.body = body;
  delete entry.syncError;
  saveOutbox(outbox, store);
  return true;
};

/** What `adoptEntries` did: adopted every named entry of the change, or none (`foreign`). */
export type AdoptOutcome = "adopted" | "foreign";

/**
 * Gives `owner` the change's ownerless entries among `entryIds`. Refuses all of them when any
 * named entry already has an owner. Entries of another change at the same address are never
 * matched.
 */
export const adoptEntries = (
  change: OutboxChange,
  entryIds: readonly string[],
  owner: Principal,
  store: string = stateDir(),
): AdoptOutcome => {
  const outbox = readOutbox(change.repo, change.number, store);
  if (!outbox) return "adopted";
  const named = new Set(entryIds);
  const matched = outbox.entries.filter(
    (entry) => named.has(entry.id) && entry.changeId === change.changeId,
  );
  if (matched.some((entry) => entry.owner !== undefined)) return "foreign";
  for (const entry of matched) {
    entry.owner = { host: owner.host, userId: owner.userId, login: owner.login };
  }
  saveOutbox(outbox, store);
  return "adopted";
};

/** The signed-in owners with queued entries in the file at `repo`/`number`: who replays it. */
export const queuedOwnersAt = (
  repo: string,
  number: number,
  store: string,
  signedIn: SignedInSet,
): Principal[] => {
  const outbox = loadOutbox(repo, number, store);
  return outbox ? queuedOwnersOf(outbox, signedIn) : [];
};

/**
 * Returns matched `indeterminate` (or failed) entries of `change` back to `queued` so the user's
 * explicit "Post again" replays them. Throws `OutboxSendingError` if an entry is currently in flight.
 */
export const requeueEntries = (
  change: OutboxChange,
  entryIds: readonly string[],
  store: string = stateDir(),
  currentPrincipal?: Principal | null,
): boolean => {
  const outbox = readOutbox(change.repo, change.number, store);
  if (!outbox) return false;
  const named = new Set(entryIds);
  const matched = outbox.entries.filter(
    (entry) => named.has(entry.id) && entry.changeId === change.changeId,
  );
  if (matched.length === 0) return false;
  if (matched.some((entry) => refusesOwner(entry, currentPrincipal))) return false;
  assertNotSending(matched);
  for (const entry of matched) {
    entry.dispatch = "queued";
    delete entry.syncError;
  }
  saveOutbox(outbox, store);
  return true;
};

/**
 * Converts `maybe-sent` marks a stopped process left in the PR's outbox into `indeterminate`,
 * never back to `queued`. Called only on a fresh acquisition of the PR's lock: no live process
 * can be posting them then.
 */
export const settleAbandonedSending = (
  repo: string,
  number: number,
  store: string = stateDir(),
): void => {
  const outbox = readOutbox(repo, number, store);
  if (!outbox?.entries.some((entry) => entry.dispatch === "maybe-sent")) return;
  for (const entry of outbox.entries) {
    if (entry.dispatch === "maybe-sent") entry.dispatch = "indeterminate";
  }
  saveOutbox(outbox, store);
};

/**
 * Settles one entry after a replay attempt finishes, on a fresh disk read:
 * - `accepted`: removes it when its body is still `sentBody` (otherwise returns to `queued`);
 * - `not-sent`: returns to `queued` so a later replay sends it;
 * - `refused`: returns to `queued` with `syncError` recorded when body is unchanged;
 * - `indeterminate`: marks `indeterminate` immediately so nothing auto-replays it.
 */
type SettleOutcome =
  | { kind: "accepted" }
  | { kind: "not-sent" }
  | { kind: "refused"; syncError: string }
  | { kind: "indeterminate" };

const settleSending = (
  repo: string,
  number: number,
  entryId: string,
  sentBody: string,
  outcome: SettleOutcome,
  store: string,
): void => {
  const outbox = readOutbox(repo, number, store);
  const index = outbox?.entries.findIndex((candidate) => candidate.id === entryId) ?? -1;
  if (!outbox || index === -1) return;
  const entry = outbox.entries[index]!;
  const unchanged = bodyOf(entry) === sentBody;
  if (outcome.kind === "accepted" && unchanged) {
    outbox.entries.splice(index, 1);
  } else if (outcome.kind === "indeterminate") {
    entry.dispatch = "indeterminate";
    delete entry.syncError;
  } else {
    entry.dispatch = "queued";
    if (outcome.kind === "refused" && unchanged) {
      entry.syncError = outcome.syncError;
    }
  }
  saveOutbox(outbox, store);
};

/* ---------------------------------------------------- merge into payload */

/**
 * `ownerLogin` is set for an entry another signed-in identity than the reader owns: the row
 * names who it posts as. Unset for the reader's own entries, as before.
 */
const syntheticComment = (
  entry: OutboxEntry,
  body: string,
  pending: boolean,
  ownerLogin?: string,
): ReviewCommentPayload => {
  const canEdit = ownerLogin === undefined;
  return {
    id: toLocalId(entry.id),
    databaseId: null,
    body,
    createdAt: entry.createdAt,
    pending,
    viewerCanUpdate: canEdit,
    viewerCanDelete: canEdit,
    url: null,
    reactions: [],
    local: true,
    ...(entry.syncError === undefined ? {} : { syncError: entry.syncError }),
    ...(entry.dispatch === "indeterminate" ? { indeterminate: true } : {}),
    ...(ownerLogin === undefined ? {} : { ownerLogin }),
  };
};

const syntheticThread = (
  entry: OutboxEntry & { kind: "comment" },
  ownerLogin?: string,
): ReviewThreadPayload => {
  const comment = entry.comment;
  // A single comment never joins a pending review, on replay or otherwise —
  // only the (default) "review" mode's synthetic comment counts as pending.
  // Another identity's comment joins ITS pending review, never the reader's.
  const pending = comment.mode !== "single" && ownerLogin === undefined;
  if (comment.subjectType === "FILE") {
    return {
      id: toLocalId(entry.id),
      path: comment.path,
      subjectType: "FILE",
      line: null,
      startLine: null,
      originalLine: null,
      originalStartLine: null,
      originalCommit: null,
      commit: null,
      diffHunk: "",
      side: "RIGHT",
      startSide: null,
      isResolved: false,
      isOutdated: false,
      // Nothing exists on GitHub to resolve yet.
      viewerCanResolve: false,
      viewerCanUnresolve: false,
      comments: [syntheticComment(entry, comment.body, pending, ownerLogin)],
      commentsTruncated: false,
    };
  }
  return {
    id: toLocalId(entry.id),
    path: comment.path,
    subjectType: "LINE",
    line: comment.line,
    startLine: comment.startLine ?? null,
    originalLine: comment.line,
    originalStartLine: comment.startLine ?? null,
    // A local comment is written against the CURRENT head — or its anchor
    // commit — and the client places it by `line`/`side` there (it is never
    // outdated).
    originalCommit: null,
    commit: comment.anchorCommit ?? null,
    diffHunk: "",
    side: comment.side,
    startSide: comment.startSide ?? null,
    isResolved: false,
    isOutdated: false,
    // Nothing exists on GitHub to resolve yet.
    viewerCanResolve: false,
    viewerCanUnresolve: false,
    comments: [syntheticComment(entry, comment.body, pending, ownerLogin)],
    commentsTruncated: false,
  };
};

const syntheticConversation = (
  entry: OutboxEntry & { kind: "conversation" },
  ownerLogin?: string,
): ConversationCommentPayload => {
  const canEdit = ownerLogin === undefined;
  return {
    id: toLocalId(entry.id),
    databaseId: null,
    body: entry.body,
    createdAt: entry.createdAt,
    viewerCanUpdate: canEdit,
    viewerCanDelete: canEdit,
    url: null,
    reactions: [],
    local: true,
    ...(entry.syncError === undefined ? {} : { syncError: entry.syncError }),
    ...(entry.dispatch === "indeterminate" ? { indeterminate: true } : {}),
    ...(ownerLogin === undefined ? {} : { ownerLogin }),
  };
};

/**
 * Groups the entries held for the review payload: legacy entries with no owner, and entries
 * whose owner is not signed in (spec §8.3). The current principal's entries and every other
 * signed-in identity's are queued, not held. Entries marked `importedTo` are ignored (§4.7).
 */
export const computeHeldOutbox = (
  outbox: Outbox | null,
  currentPrincipal: Principal | null,
  signedIn: SignedInSet,
): HeldOutboxGroup[] => {
  if (!outbox || outbox.entries.length === 0) return [];
  const groups: HeldOutboxGroup[] = [];
  const byLogin = new Map<string, HeldOutboxGroup>();
  let unknownGroup: HeldOutboxGroup | null = null;

  for (const entry of outbox.entries) {
    if (entry.importedTo !== undefined) continue;
    if (isOwnedBy(entry, currentPrincipal) || isSignedInEntry(entry, signedIn)) continue;

    if (!entry.owner) {
      if (!unknownGroup) {
        unknownGroup = { owner: null, count: 0, entryIds: [] };
        groups.push(unknownGroup);
      }
      unknownGroup.count += 1;
      unknownGroup.entryIds.push(entry.id);
    } else {
      const login = entry.owner.login;
      let grp = byLogin.get(login);
      if (!grp) {
        grp = { owner: { login }, count: 0, entryIds: [] };
        byLogin.set(login, grp);
        groups.push(grp);
      }
      grp.count += 1;
      grp.entryIds.push(entry.id);
    }
  }
  return groups;
};

/**
 * Merges a PR's outbox into its review payload as synthetic `local: true`
 * comments: a queued new thread becomes a whole synthetic thread (its
 * comment `pending` — it will join the pending review on replay, and the
 * ReviewBar's pending list must count it), a queued reply is appended to its
 * thread's comments (falling back to a synthetic unanchored thread when the
 * thread isn't in this payload — e.g. an empty offline cache after a server
 * restart — so the user's words are never invisible), and a queued
 * conversation comment is appended to the conversation. Pure: the input
 * payload is not mutated.
 */
export const mergeOutbox = (
  payload: ReviewPayload,
  outbox: Outbox | null,
  currentPrincipal: Principal | null,
  signedIn: SignedInSet,
): ReviewPayload => {
  const heldOutbox = computeHeldOutbox(outbox, currentPrincipal, signedIn);
  if (!outbox || outbox.entries.length === 0) {
    return { ...payload, heldOutbox: [] };
  }
  const threads = payload.threads.map((thread) => ({ ...thread, comments: [...thread.comments] }));
  const conversation = [...payload.conversation];

  // The current principal's entries merge as its own. Another signed-in identity's merge as
  // queued rows naming their owner (spec §8.3). Legacy entries and entries of identities that
  // are not signed in appear ONLY in the held prompt.
  const entriesToMerge = outbox.entries.filter(
    (entry) => isOwnedBy(entry, currentPrincipal) || isSignedInEntry(entry, signedIn),
  );

  for (const entry of entriesToMerge) {
    const ownerLogin = isOwnedBy(entry, currentPrincipal) ? undefined : entry.owner?.login;
    if (entry.kind === "comment") {
      threads.push(syntheticThread(entry, ownerLogin));
    } else if (entry.kind === "conversation") {
      conversation.push(syntheticConversation(entry, ownerLogin));
    } else {
      const target = threads.find((thread) => thread.id === entry.threadId);
      const comment = syntheticComment(entry, entry.body, false, ownerLogin);
      if (target) target.comments.push(comment);
      else {
        threads.push({
          id: toLocalId(entry.id),
          path: "",
          subjectType: "LINE",
          line: null,
          startLine: null,
          originalLine: null,
          originalStartLine: null,
          originalCommit: null,
          commit: null,
          diffHunk: "",
          side: "RIGHT",
          startSide: null,
          isResolved: false,
          isOutdated: false,
          viewerCanResolve: false,
          viewerCanUnresolve: false,
          comments: [comment],
          commentsTruncated: false,
        });
      }
    }
  }
  return { ...payload, threads, conversation, heldOutbox };
};

/* ----------------------------------------------------------------- replay */

/**
 * The gh mutations a replay dispatches through — injectable for tests. All
 * are the SAME calls the online routes make (src/server.ts), so a replayed
 * comment is indistinguishable from one posted online.
 */
/** The pull request one entry posts to: the one it was written on. */
const targetOf = (outbox: Outbox, entry: OutboxEntry): PrTarget => ({
  repo: outbox.repo,
  number: outbox.number,
  pullRequestId: entry.changeId,
});

export interface ReplayDeps {
  /** Adds one comment to the viewer's pending review, starting it if there is none. */
  addReviewComment: (
    repo: string,
    number: number,
    pullRequestId: string,
    input: ReturnType<typeof threadInputOf>,
  ) => Promise<unknown>;
  /** REST create-review-comment: posts one comment immediately, no pending review involved. */
  addSingleComment: (
    target: PrTarget,
    commitId: string,
    input: OutboxCommentInput,
  ) => Promise<unknown>;
  /** Replies on thread `threadId` of `target`. */
  replyToThread: (target: PrTarget, threadId: string, body: string) => Promise<void>;
  /** Adds a comment to `target`'s conversation. */
  addConversationComment: (target: PrTarget, body: string) => Promise<void>;
  /**
   * After a replayed post GitHub records as a submitted review of its own (a
   * single comment, or a reply): the viewer's last review may have moved.
   * Best-effort; never fails the replay.
   */
  onReviewPublished?: (repo: string, number: number) => Promise<void>;
  /**
   * Whether `owner` can post now (signed in and confirmed), checked before each dispatch. An
   * entry whose owner can't stays held: never reassigned, never sent as anyone else.
   */
  ownerCanSend?: (owner: Principal) => boolean;
  /** Called after one PR's outbox finishes syncing >= 1 entries so open sessions refresh. */
  onPrSynced?: (repo: string, number: number, synced: number) => void;
}

const failureText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The (subjectType-aware) mutation input a comment entry replays with, minus the mode/commitId envelope its dispatch already consumed. */
const threadInputOf = (
  comment: OutboxCommentInput,
):
  | { path: string; subjectType: "FILE"; body: string }
  | {
      path: string;
      subjectType: "LINE";
      line: number;
      side: Side;
      startLine?: number;
      startSide?: Side;
      body: string;
    } =>
  comment.subjectType === "FILE"
    ? { path: comment.path, subjectType: "FILE", body: comment.body }
    : (({ path, line, side, startLine, startSide, body }) => ({
        path,
        subjectType: "LINE" as const,
        line,
        side,
        ...(startLine === undefined ? {} : { startLine, startSide: startSide ?? side }),
        body,
      }))(comment);

/** `deps.onReviewPublished`, best-effort: the post itself already succeeded. */
const reviewPublished = async (outbox: Outbox, deps: ReplayDeps): Promise<void> => {
  try {
    await deps.onReviewPublished?.(outbox.repo, outbox.number);
  } catch {
    // The next refresh re-reads the last review anyway.
  }
};

const dispatchEntry = async (
  outbox: Outbox,
  entry: OutboxEntry,
  deps: ReplayDeps,
): Promise<void> => {
  if (entry.kind === "comment") {
    const comment = entry.comment;
    if (comment.mode === "single") {
      // Always set alongside `mode: "single"` (see `OutboxCommentInput`) —
      // enforced here rather than guessed, so a future caller that forgets
      // it fails loudly instead of replaying against a stale/empty sha.
      if (comment.commitId === undefined) {
        throw new Error("outbox: a single-comment entry is missing its commitId");
      }
      await deps.addSingleComment(
        targetOf(outbox, entry),
        comment.commitId,
        threadInputOf(comment),
      );
      await reviewPublished(outbox, deps);
    } else {
      await deps.addReviewComment(
        outbox.repo,
        outbox.number,
        entry.changeId,
        threadInputOf(comment),
      );
    }
  } else if (entry.kind === "reply") {
    await deps.replyToThread(targetOf(outbox, entry), entry.threadId, entry.body);
    await reviewPublished(outbox, deps);
  } else {
    await deps.addConversationComment(targetOf(outbox, entry), entry.body);
  }
};

export interface ReplayOutcome {
  synced: number;
  failed: number;
  /** True when a network failure stopped the replay partway — still offline. */
  aborted: boolean;
}

/** Errors that stop a replay: GitHub went away, or the account changed under it. */
const stopsReplay = (error: unknown): boolean =>
  isNetworkError(error) ||
  error instanceof AccountChangedError ||
  error instanceof SignedOutError ||
  error instanceof AccountNotWritableError;

/**
 * Replays one PR's outbox in order. Runs in the PR's owner process (the caller holds its lock
 * and an admission on its ledger), where every write to this outbox also happens.
 *
 * Only queued entries are replayed. Each is re-read from disk just before its dispatch: one
 * removed since is skipped, and the current body is sent. One whose owner can no longer send
 * (signed out, unconfirmed) stops the replay and stays held. The entry in flight is marked
 * `maybe-sent` on disk before its mutation is handed to the transport, so an edit or delete
 * meanwhile is refused rather than lost. The attempt's phase settles it: accepted removes it if
 * its body is still the one sent; refused by GitHub keeps it queued with `syncError`; never sent
 * (offline, an account change) keeps it queued and aborts, so the next trigger replays the rest;
 * maybe sent makes it `indeterminate` at once, left for the user to post again or discard. A
 * process that stops mid-dispatch leaves `maybe-sent`, which the next fresh acquisition makes
 * `indeterminate` (`settleAbandonedSending`), never queued.
 */
export const replayOutbox = async (
  outbox: Outbox,
  deps: ReplayDeps,
  currentPrincipal: Principal | null,
  store: string = stateDir(),
): Promise<ReplayOutcome> => {
  const outcome: ReplayOutcome = { synced: 0, failed: 0, aborted: false };
  let indeterminate = 0;
  const { repo, number } = outbox;
  // Replay runs only for queued entries owned by the current principal while writable.
  // Indeterminate entries, other owners' entries, and legacy (no owner) entries are never
  // auto-replayed.
  try {
    const ids = (readOutbox(repo, number, store) ?? outbox).entries
      .filter((entry) => isOwnedBy(entry, currentPrincipal) && dispatchOf(entry) === "queued")
      .map((entry) => entry.id);
    for (const id of ids) {
      const current = readOutbox(repo, number, store);
      const entry = current?.entries.find((candidate) => candidate.id === id);
      if (
        !current ||
        !entry ||
        !isOwnedBy(entry, currentPrincipal) ||
        dispatchOf(entry) !== "queued"
      ) {
        continue;
      }
      if (entry.owner && deps.ownerCanSend && !deps.ownerCanSend(entry.owner)) {
        outcome.aborted = true;
        return outcome;
      }
      const sentBody = bodyOf(entry);
      entry.dispatch = "maybe-sent";
      saveOutbox(current, store);
      const attempt = createMutationAttempt();
      try {
        await runWithMutationAttempt(attempt, () => dispatchEntry(current, entry, deps));
      } catch (error) {
        // The attempt's own phase decides, never the error that ended it: a read after an
        // accepted mutation can fail, and a failure after the hand-over proves nothing was sent.
        if (attempt.phase === "accepted") {
          settleSending(repo, number, id, sentBody, { kind: "accepted" }, store);
          outcome.synced += 1;
          continue;
        }
        const stop = stopsReplay(error);
        if (attempt.phase === "maybe-sent") {
          // It may have been posted: never sent again unless the user asks (Post again).
          settleSending(repo, number, id, sentBody, { kind: "indeterminate" }, store);
          indeterminate += 1;
        } else {
          settleSending(
            repo,
            number,
            id,
            sentBody,
            stop ? { kind: "not-sent" } : { kind: "refused", syncError: failureText(error) },
            store,
          );
        }
        if (stop) {
          outcome.aborted = true;
          return outcome;
        }
        outcome.failed += 1;
        continue;
      }
      settleSending(repo, number, id, sentBody, { kind: "accepted" }, store);
      outcome.synced += 1;
    }
  } catch (error) {
    // A file it cannot read is left as it is and replays nothing more: said once, not retried.
    if (!(error instanceof OutboxUnreadableError)) throw error;
    reportUnreadable(fileFor(repo, number, store), error);
  } finally {
    if (outcome.synced > 0 || indeterminate > 0) {
      deps.onPrSynced?.(repo, number, outcome.synced);
    }
  }
  return outcome;
};

/** The outbox files a replay has found unreadable, each reported once. */
// oxlint-disable-next-line purr/no-adhoc-state -- registry: unreadable outbox files already reported
const reportedUnreadable = new Set<string>();

const reportUnreadable = (file: string, error: OutboxUnreadableError): void => {
  if (reportedUnreadable.has(file)) return;
  reportedUnreadable.add(file);
  console.error(`purr: the outbox at ${file} couldn't be read; left as it is`, error.cause);
};

/** The last completed full replay's outcome, for the client's "Synced N" snackbar. */
let lastSync: OutboxSyncResult | null = null;

export const lastSyncResult = (): OutboxSyncResult | null => lastSync;

/**
 * In-flight `replayAllOutboxes` runs: per store (canonical realpath path), the principals
 * (`host:userId`) whose run is running or queued, with that run — the single-flight guard.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: active outbox replay principals per store
const replayingStores = new Map<string, Map<string, Promise<void>>>();
/**
 * Per store, the last run's settlement. Two principals' runs on one store go one after the
 * other: each rewrites the same outbox files, which single-flight per principal alone would
 * let them do at once.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- controller: per-store outbox replay serialization
const storeTails = new Map<string, Promise<void>>();

const canonicalStore = (dir: string): string => {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
};

export const isReplaying = (store: string = stateDir()): boolean =>
  replayingStores.has(canonicalStore(store));

export interface ReplayAllOptions {
  stateDir?: string;
  currentPrincipal: Principal | null;
  onSyncResult?: (result: OutboxSyncResult) => void;
  /** Replays only this PR's outbox (a fresh acquisition of its lock). */
  only?: { repo: string; number: number };
  /**
   * Takes the PR's ownership for its replay: answers the release of an admission on its ledger,
   * held until the last entry's removal is on disk, or null when another live process owns the
   * PR (that process replays it). Without it, every PR is replayed.
   */
  claim?: (outbox: Outbox) => Promise<(() => void) | null>;
}

const principalKey = (principal: Principal | null): string =>
  principal === null ? "" : `${principal.host}:${principal.userId}`;

/**
 * Replays every PR's outbox for `options.currentPrincipal`, single-flight per store and
 * principal: the reconnect transition, the startup sweep, and any overlapping trigger for
 * the same principal share one run — a comment must never be dispatched twice because two
 * triggers raced. A trigger for one PR (`only`) that meets a running run waits for it and then
 * replays that PR: the running run may have passed it while another process owned it.
 * Another principal's run on the same store waits for the running one.
 * Records the combined outcome (unless the principal owned nothing) for `GET /api/connectivity`.
 */
export const replayAllOutboxes = async (
  deps: ReplayDeps,
  options: ReplayAllOptions,
): Promise<void> => {
  const store = options.stateDir ?? stateDir();
  const canonical = canonicalStore(store);
  const principal = principalKey(options.currentPrincipal);
  const running = replayingStores.get(canonical) ?? new Map<string, Promise<void>>();
  const current = running.get(principal);
  if (current) {
    if (!options.only) return;
    await current;
    return replayAllOutboxes(deps, options);
  }
  const previous = storeTails.get(canonical);
  const run = previous
    ? previous.then(() => replayStore(deps, options, canonical))
    : replayStore(deps, options, canonical);
  const tail = run.catch(() => {});
  running.set(principal, tail);
  replayingStores.set(canonical, running);
  storeTails.set(canonical, tail);
  try {
    await run;
  } finally {
    running.delete(principal);
    if (running.size === 0) replayingStores.delete(canonical);
    if (storeTails.get(canonical) === tail) storeTails.delete(canonical);
  }
};

const replayStore = async (
  deps: ReplayDeps,
  options: ReplayAllOptions,
  canonical: string,
): Promise<void> => {
  const only = options.only;
  // A one-PR replay reads that PR's file alone, never every outbox on the store.
  const named = only === undefined ? null : loadOutbox(only.repo, only.number, canonical);
  const outboxes =
    only === undefined
      ? listOutboxes(canonical)
      : named !== null && Array.isArray(named.entries) && named.entries.length > 0
        ? [named]
        : [];
  // A run that owns nothing has nothing to report: it must not overwrite the result of the
  // run that did (another identity's, on the same store).
  const owned = outboxes.some((outbox) =>
    outbox.entries.some(
      (entry) => isOwnedBy(entry, options.currentPrincipal) && dispatchOf(entry) === "queued",
    ),
  );
  if (!owned) return;
  let synced = 0;
  let failed = 0;
  let aborted = false;
  for (const outbox of outboxes) {
    if (
      !outbox.entries.some(
        (entry) => isOwnedBy(entry, options.currentPrincipal) && dispatchOf(entry) === "queued",
      )
    ) {
      continue;
    }
    const release = options.claim ? await options.claim(outbox) : () => {};
    if (release === null) continue;
    let outcome: ReplayOutcome;
    try {
      outcome = await replayOutbox(outbox, deps, options.currentPrincipal, canonical);
    } finally {
      release();
    }
    synced += outcome.synced;
    failed += outcome.failed;
    if (outcome.aborted) {
      aborted = true;
      break;
    }
  }
  // An aborted run isn't a completed sync: the client would toast "Synced
  // N" while the rest still waits. The next reconnect reports the whole story.
  if (!aborted) {
    const result: OutboxSyncResult = { synced, failed, at: new Date().toISOString() };
    lastSync = result;
    options.onSyncResult?.(result);
  }
};
/** Test-only: clears the replay bookkeeping between tests. */
export const resetReplayForTests = (): void => {
  reportedUnreadable.clear();
  replayingStores.clear();
  storeTails.clear();
  lastSync = null;
};
