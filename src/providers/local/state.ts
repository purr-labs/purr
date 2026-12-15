// A local provider's durable state of one change, in the change's own state directory: one metadata
// file is the authority, holding the provider's data and the refs it says its origin's refs stand
// at. A change number holds refs only under its own prefix in the origin its name shares
// (`localChangeRefPrefix`), each holding a complete object id in the origin's format and moved
// itself, never through a symbolic ref; every ref move names where the ref must stand first, so a
// ref something else moved fails the move instead of being overwritten. An operation records its
// intent (the whole state it moves to) first, then moves the refs in one `update-ref` transaction,
// then writes the data and clears the intent. A process stopped in between leaves the intent
// behind; `recover`, run on the next acquisition before the change is served, finishes it once
// every ref stands where the metadata or the intent says, and puts every ref back where the
// metadata says.
//
// Operations run in the change's write lane, under its ownership, so one process at a time
// writes here and its writes never interleave.
//
// A change can be made in another's place (`publishLocalChange`): written whole in a staging
// directory, then renamed to its number, so no process sees it before it is complete. It records
// the change it replaced and the operation that made it, which is that operation's receipt.

import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { gitOrNull, gitText } from "../../git.ts";
import { runningOperation } from "../../operations.ts";
import {
  ensureLocalChangeDir,
  ensureLocalProvidersRoot,
  localChangeDir,
  localChangeDirNumbers,
  localChangeFiles,
  localChangeFilesIn,
  localChangeNumbers,
  localNameDir,
  localChangeRefPrefix,
  localOriginDir,
  requireCanonical,
} from "./namespace.ts";

/** What may follow a change's ref prefix: plain path components. */
const OWN_REF_TAIL = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** The provider's data and its refs (full ref name → oid) at one moment. */
export interface LocalStateSnapshot<T> {
  readonly data: T;
  readonly refs: Readonly<Record<string, string>>;
}

/** How an operation of the change settled, written with its effect: what a lookup reads. */
export type LocalReceiptOutcome = "committed" | "refused";

interface Receipt {
  readonly op: string;
  readonly outcome: LocalReceiptOutcome;
}

/**
 * The change a change was made in place of, the operation that made it (when it had an id), and
 * when it was published (ms since the epoch): the durable record that the replaced change is
 * retired, and since when.
 */
export interface LocalReplacement {
  readonly number: number;
  readonly op?: string;
  readonly at?: number;
}

/** How many operations' receipts the metadata keeps. */
const RECEIPTS_LIMIT = 256;

/**
 * The metadata file: the state, the one it is moving to while an operation runs (with the
 * operation's id, when it has one), the receipts of the operations it settled, and the change it
 * was made in place of (`publishLocalChange`), kept through every write.
 */
interface Meta<T> extends LocalStateSnapshot<T> {
  readonly intent?: LocalStateSnapshot<T> & { readonly op?: string };
  readonly receipts?: readonly Receipt[];
  readonly replaces?: LocalReplacement;
}

/** `receipts` with `op` settled as `outcome` last, bounded; unchanged with no `op`. */
const withReceipt = (
  receipts: readonly Receipt[] | undefined,
  op: string | undefined,
  outcome: LocalReceiptOutcome,
): readonly Receipt[] | undefined =>
  op === undefined
    ? receipts
    : [...(receipts ?? []).filter((r) => r.op !== op), { op, outcome }].slice(-RECEIPTS_LIMIT);

/** A settled metadata file: `state`, no intent, `receipts`, and what `kept` was made in place of. */
const settledMeta = <T>(
  state: LocalStateSnapshot<T>,
  receipts: readonly Receipt[] | undefined,
  kept: Pick<Meta<T>, "replaces">,
): Meta<T> => ({
  data: state.data,
  refs: state.refs,
  ...(receipts === undefined ? {} : { receipts }),
  ...(kept.replaces === undefined ? {} : { replaces: kept.replaces }),
});

/** Whether `value` is a state's shape: its data and refs naming oids. */
const isSnapshot = (value: unknown): value is LocalStateSnapshot<unknown> =>
  typeof value === "object" &&
  value !== null &&
  "data" in value &&
  "refs" in value &&
  typeof value.refs === "object" &&
  value.refs !== null &&
  Object.values(value.refs).every((oid) => typeof oid === "string");

/** Whether `value` is an operation's receipt. */
const isReceipt = (value: unknown): value is Receipt =>
  typeof value === "object" &&
  value !== null &&
  "op" in value &&
  typeof value.op === "string" &&
  "outcome" in value &&
  (value.outcome === "committed" || value.outcome === "refused");

/** Whether `value` names a replaced change: its number, and maybe the operation's id. */
const isReplacement = (value: unknown): value is LocalReplacement =>
  typeof value === "object" &&
  value !== null &&
  "number" in value &&
  typeof value.number === "number" &&
  (!("op" in value) || value.op === undefined || typeof value.op === "string") &&
  (!("at" in value) || value.at === undefined || typeof value.at === "number");

/**
 * Whether `value` is the metadata file's shape: a state, maybe the intent it moves to, maybe
 * receipts (a file written before receipts were kept has none), and maybe what it replaced.
 */
const isMeta = (value: unknown): value is Meta<unknown> =>
  isSnapshot(value) &&
  (!("intent" in value) || value.intent === undefined || isSnapshot(value.intent)) &&
  (!("receipts" in value) ||
    value.receipts === undefined ||
    (Array.isArray(value.receipts) && value.receipts.every(isReceipt))) &&
  (!("replaces" in value) || value.replaces === undefined || isReplacement(value.replaces));

/** Whether two refs maps name the same refs at the same oids. */
const sameRefs = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([ref, oid]) => b[ref] === oid);

/** Whether two states hold the same data (as the metadata file stores it) and refs. */
const sameState = (a: LocalStateSnapshot<unknown>, b: LocalStateSnapshot<unknown>): boolean =>
  JSON.stringify(a.data) === JSON.stringify(b.data) && sameRefs(a.refs, b.refs);

/**
 * An operation failed, and what is on disk shows it committed: the metadata at its state, or its
 * intent standing with every ref already moved, for recovery to finish. What failed is `cause`.
 */
export class LocalStateCommittedError extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LocalStateCommittedError";
    this.cause = cause;
  }
}

/**
 * An operation failed, and what is on disk shows it neither committed nor refused: its intent
 * stands, its refs are not where it moves them, and it could be neither rolled back nor finished.
 * What first failed is `cause`; what failed resolving it is `failures`.
 */
export class LocalStateUnresolvedError extends Error {
  override readonly cause: unknown;
  readonly failures: readonly unknown[];
  constructor(cause: unknown, failures: readonly unknown[]) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LocalStateUnresolvedError";
    this.cause = cause;
    this.failures = failures;
  }
}

/** Whether `error`, or an error it was raised for (its `cause`s), is a committed operation's. */
export const committedInLocalState = (error: unknown): boolean => {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    if (at instanceof LocalStateCommittedError) return true;
  }
  return false;
};

/** Whether `error`, or an error it was raised for (its `cause`s), is an unresolved operation's. */
export const unresolvedInLocalState = (error: unknown): boolean => {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    if (at instanceof LocalStateUnresolvedError) return true;
  }
  return false;
};

/** Hooks a test parks or stops an operation at. */
export interface LocalStateHooks {
  /** Runs once an operation's intent is recorded, before any ref moves. */
  afterIntent?: () => Promise<void>;
  /** Runs once an operation's refs moved, before its data is written and its intent cleared. */
  afterRefs?: () => Promise<void>;
  /**
   * Runs as a failed operation's metadata is rolled back, before its intent is removed: failing,
   * it stands for that rollback's write failing.
   */
  beforeRollback?: () => Promise<void>;
}

export interface LocalChangeState<T> {
  /** The state as the metadata holds it now (an unfinished intent not included). */
  read(): LocalStateSnapshot<T>;
  /**
   * Moves the state to what `next` answers for the current one: intent, refs, data, in that
   * order. An unfinished intent is finished first. Answers the new state. A failure is resolved
   * from what is then on disk: refused (rethrown) once the operation is rolled back, intent and
   * all; `LocalStateCommittedError` once it is finished, or its refs moved; otherwise
   * `LocalStateUnresolvedError`.
   */
  transact(
    next: (current: LocalStateSnapshot<T>) => LocalStateSnapshot<T>,
  ): Promise<LocalStateSnapshot<T>>;
  /** Finishes an unfinished intent, then puts every ref the metadata names where it says. */
  recover(): Promise<void>;
}

/**
 * Change `number` of `provider`'s `name`: its durable state, in its namespace's state directory,
 * with refs in the provider's origin for `name` (`localOriginDir`). `initial` is the state before
 * anything was stored.
 */
export const openLocalChangeState = <T>(
  provider: string,
  name: string,
  number: number,
  initial: () => LocalStateSnapshot<T>,
  hooks: LocalStateHooks = {},
): LocalChangeState<T> => {
  const file = localChangeFiles(provider, name, number).provider;
  const origin = localOriginDir(provider, name);
  const prefix = localChangeRefPrefix(number);

  /**
   * The metadata file's text; null only when it does not exist (`ENOENT`). Any other failure to
   * read it (an inaccessible directory among them) is thrown, never taken for "nothing stored".
   */
  const readStored = (): string | null => {
    requireCanonical(file);
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  };

  const readMeta = (): Meta<T> => {
    const stored = readStored();
    if (stored === null) return initial();
    const parsed: unknown = JSON.parse(stored);
    if (!isMeta(parsed)) throw new Error(`${file} does not hold a local change's state`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked; its data is written by this provider's own `writeMeta` alone
    return parsed as Meta<T>;
  };

  const writeMeta = (meta: Meta<T>): void => {
    // Checked before the directory is made, so nothing is written where a link would lead.
    requireCanonical(localChangeDir("state", provider, name, number));
    requireCanonical(file);
    ensureLocalChangeDir("state", provider, name, number);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(meta));
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  };

  /** The origin's object ids: their length (its object format's), read once. */
  let oidLength: number | undefined;
  const objectIdLength = async (): Promise<number> => {
    if (oidLength !== undefined) return oidLength;
    requireCanonical(origin);
    const format = (await gitText(["-C", origin, "rev-parse", "--show-object-format"])).trim();
    if (format !== "sha1" && format !== "sha256") {
      throw new Error(`${origin} stores objects as ${format}, which purr does not read`);
    }
    oidLength = format === "sha1" ? 40 : 64;
    return oidLength;
  };

  /**
   * Throws unless every ref `refs` names is this change number's own (`localChangeRefPrefix`)
   * and names a complete object id in the origin's format, never the all-zero one (a ref is
   * deleted by leaving it out): nothing else reaches an intent or an `update-ref` line.
   */
  const requireOwnRefs = async (refs: Readonly<Record<string, string>>): Promise<void> => {
    const entries = Object.entries(refs);
    if (entries.length === 0) return;
    const oid = new RegExp(`^[0-9a-f]{${String(await objectIdLength())}}$`);
    for (const [ref, value] of entries) {
      const rest = ref.startsWith(prefix) ? ref.slice(prefix.length) : "";
      if (!OWN_REF_TAIL.test(rest)) {
        throw new Error(`${ref} is not change ${String(number)}'s ref (${prefix}…)`);
      }
      if (!oid.test(value) || /^0+$/.test(value)) {
        throw new Error(`${ref} names no complete object id`);
      }
    }
  };

  /**
   * Where `ref` stands in the origin now, as stored (never peeled or followed); null only once
   * git confirms it does not exist. A symbolic ref at the change's own name leads elsewhere, and
   * is refused.
   */
  const refAt = async (ref: string): Promise<string | null> => {
    requireCanonical(origin);
    if ((await gitOrNull("-C", origin, "symbolic-ref", "-q", ref)) !== null) {
      throw new Error(`${ref} is a symbolic ref: it is not the change's own`);
    }
    const oid = (await gitOrNull("-C", origin, "rev-parse", "-q", "--verify", ref))?.trim();
    if (oid) return oid;
    // A ref git could not read reads as none, too: it is absent only once a transaction that
    // locks it confirms so, and any other failure (an unreadable ref among them) is thrown.
    const none = "0".repeat(await objectIdLength());
    await gitText(
      ["-C", origin, "update-ref", "--no-deref", "--stdin"],
      `start\nverify ${ref} ${none}\ncommit\n`,
    );
    return null;
  };

  /** Where every ref `refs` names stands now (absent refs left out). */
  const actualRefs = async (
    refs: Readonly<Record<string, string>>,
  ): Promise<Record<string, string>> => {
    const actual: Record<string, string> = {};
    for (const ref of Object.keys(refs)) {
      const oid = await refAt(ref);
      if (oid !== null) actual[ref] = oid;
    }
    return actual;
  };

  /**
   * Moves the origin's refs from `expected` (where each must stand now; absent: must not exist)
   * to `to`, in one transaction: every move, or none. A ref something else moved fails it.
   */
  const moveRefs = async (
    expected: Readonly<Record<string, string>>,
    to: Readonly<Record<string, string>>,
  ): Promise<void> => {
    await requireOwnRefs(expected);
    await requireOwnRefs(to);
    // No object: an update's "must not exist yet".
    const none = "0".repeat(await objectIdLength());
    const commands: string[] = [];
    for (const [ref, oid] of Object.entries(to)) {
      if (expected[ref] !== oid) commands.push(`update ${ref} ${oid} ${expected[ref] ?? none}`);
    }
    for (const [ref, oid] of Object.entries(expected)) {
      if (!(ref in to)) commands.push(`delete ${ref} ${oid}`);
    }
    if (commands.length === 0) return;
    // A ref moved is the ref itself, never one a symbolic ref there leads to.
    for (const ref of new Set([...Object.keys(expected), ...Object.keys(to)])) await refAt(ref);
    await gitText(
      ["-C", origin, "update-ref", "--no-deref", "--stdin"],
      `${["start", ...commands, "commit"].join("\n")}\n`,
    );
  };

  /**
   * Finishes `meta`'s intent, or with none puts its refs back where it says: each ref is moved
   * from where it stands now. With an intent, a ref must stand where the metadata or the intent
   * says; anywhere else, something else moved it, and nothing is touched.
   */
  const finish = async (meta: Meta<T>): Promise<Meta<T>> => {
    const target = meta.intent ?? { data: meta.data, refs: meta.refs };
    await requireOwnRefs(meta.refs);
    await requireOwnRefs(target.refs);
    const now = await actualRefs({ ...meta.refs, ...target.refs });
    if (meta.intent) {
      for (const ref of Object.keys({ ...meta.refs, ...target.refs })) {
        const at = now[ref];
        if (at !== meta.refs[ref] && at !== target.refs[ref]) {
          throw new Error(`${ref} moved outside the change's operation — refusing to recover it`);
        }
      }
    }
    await moveRefs(now, target.refs);
    // A finished intent is its operation committed.
    const done = settledMeta(
      target,
      withReceipt(meta.receipts, meta.intent?.op, "committed"),
      meta,
    );
    writeMeta(done);
    return done;
  };

  /**
   * Settles an operation from `current` to `target` that failed with `error`, from what is on
   * disk, while the change is still owned. Its intent is rolled back while its refs have not
   * `moved` (their one move never landed), and the operation is refused once that write
   * succeeded. An intent still standing is finished, as recovery would. The operation is then
   * committed when the metadata stands at `target`, or its intent does with every ref there
   * already; refused when the metadata stands at `current`, intent and all; unresolved otherwise.
   */
  const resolve = async (
    error: unknown,
    current: Meta<T>,
    target: LocalStateSnapshot<T> | undefined,
    moved: boolean,
    op: string | undefined,
  ): Promise<never> => {
    const failures: unknown[] = [];
    try {
      const names = { ...current.refs, ...target?.refs };
      const atTarget = async (): Promise<boolean> =>
        target !== undefined && sameRefs(await actualRefs(names), target.refs);
      let meta = readMeta();
      if (meta.intent && !moved) {
        let rolledBack = false;
        try {
          await hooks.beforeRollback?.();
          // Rolled back is refused: its receipt is written with the rollback.
          writeMeta(settledMeta(current, withReceipt(current.receipts, op, "refused"), current));
          rolledBack = true;
        } catch (rollbackFailure) {
          failures.push(rollbackFailure);
        }
        // Refused only once the intent is known to be gone.
        if (rolledBack) throw error;
        meta = readMeta();
      }
      if (meta.intent) {
        try {
          await finish(meta);
        } catch (finishFailure) {
          failures.push(finishFailure);
        }
        meta = readMeta();
      }
      if (target !== undefined && sameState(meta.intent ?? meta, target) && (await atTarget())) {
        throw new LocalStateCommittedError(error);
      }
      if (meta.intent === undefined && sameState(meta, current)) throw error;
    } catch (settled) {
      if (settled === error || settled instanceof LocalStateCommittedError) throw settled;
      failures.push(settled);
    }
    throw new LocalStateUnresolvedError(error, failures);
  };

  return {
    read: () => {
      const { data, refs } = readMeta();
      return { data, refs };
    },
    transact: async (next) => {
      // The operation this transaction applies, recorded in its intent and its receipt.
      const op = runningOperation();
      const meta = readMeta();
      const current = meta.intent ? await finish(meta) : meta;
      let target: LocalStateSnapshot<T> | undefined;
      let moved = false;
      try {
        target = next({ data: current.data, refs: current.refs });
        await requireOwnRefs(target.refs);
        writeMeta({
          ...settledMeta(current, current.receipts, current),
          intent: { data: target.data, refs: target.refs, ...(op === undefined ? {} : { op }) },
        });
        await hooks.afterIntent?.();
        // From where the metadata says each ref stands: one moved meanwhile fails the move.
        await moveRefs(current.refs, target.refs);
        moved = true;
        await hooks.afterRefs?.();
        writeMeta(settledMeta(target, withReceipt(current.receipts, op, "committed"), current));
        return { data: target.data, refs: target.refs };
      } catch (error) {
        return resolve(error, current, target, moved, op);
      }
    },
    recover: async () => {
      if (readStored() === null) return;
      await finish(readMeta());
    },
  };
};

/** The metadata file at `file`, parsed; undefined when there is none, or none readable. */
const storedMeta = (file: string): Meta<unknown> | undefined => {
  requireCanonical(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  return isMeta(parsed) ? parsed : undefined;
};

/** How an operation of a change settled, as its state records it, and the change it made in its place. */
export interface LocalReceipt {
  readonly outcome: LocalReceiptOutcome;
  /** The change the operation made in this one's place (`publishLocalChange`), if it made one. */
  readonly replacedBy?: number;
}

/**
 * How operation `op` of change `number` of `provider`'s `name` settled: from the receipts its
 * state's metadata keeps (`openLocalChangeState`), else from a change published in its place by
 * that operation (`publishLocalChange`), which is that operation committed. Undefined when
 * neither is kept: it never reached the state store, or its receipt is gone, and either is
 * unknown.
 */
export const localStateReceipt = (
  provider: string,
  name: string,
  number: number,
  op: string,
): LocalReceipt | undefined => {
  const own = storedMeta(localChangeFiles(provider, name, number).provider)?.receipts?.find(
    (receipt) => receipt.op === op,
  );
  if (own !== undefined) return { outcome: own.outcome };
  const replaced = localReplacements(provider, name).get(number);
  return replaced !== undefined && replaced.op === op
    ? { outcome: "committed", replacedBy: replaced.by }
    : undefined;
};

/** A change's retirement, as the change published in its place records it. */
export interface LocalRetirement {
  /** The change made in its place. */
  readonly by: number;
  /** The operation that made it, when it had an id. */
  readonly op?: string;
  /** When it was published (ms since the epoch), when recorded. */
  readonly at?: number;
}

/**
 * Every change of `provider`'s `name` another was published in place of (`publishLocalChange`),
 * by number: the durable records of which changes are retired. A change not here is not retired,
 * whatever its provider serves now.
 */
export const localReplacements = (provider: string, name: string): Map<number, LocalRetirement> => {
  const retired = new Map<number, LocalRetirement>();
  for (const by of localChangeNumbers(provider, name)) {
    const replaces = storedMeta(localChangeFiles(provider, name, by).provider)?.replaces;
    if (replaces === undefined || replaces.number >= by) continue;
    retired.set(replaces.number, {
      by,
      ...(replaces.op === undefined ? {} : { op: replaces.op }),
      ...(replaces.at === undefined ? {} : { at: replaces.at }),
    });
  }
  return retired;
};

/** Where a change is staged before `publishLocalChange` renames it to its number. */
const STAGING_PREFIX = ".publishing-";

/**
 * A new change of `provider`'s `name`, made in place of `replaces.number` by operation
 * `replaces.op`, with `data` and no refs: written whole in a staging directory beside the
 * changes, then renamed to the next free number, the one step that publishes it and its commit
 * point: it records the replaced change, the operation and when (`now`), and nothing after it
 * can fail it. Until then no process can find it (`localChangeNumbers` lists numbered directories
 * only), and once found it is complete. Answers its number. No receipt is written for it: the
 * operation that made it is the replaced change's (`localStateReceipt`).
 */
export const publishLocalChange = async (
  provider: string,
  name: string,
  data: unknown,
  replaces: Omit<LocalReplacement, "at">,
  now: () => number = Date.now,
): Promise<number> => {
  ensureLocalProvidersRoot("state");
  const parent = localNameDir(provider, name);
  await fsp.mkdir(parent, { recursive: true });
  requireCanonical(parent);
  const staging = join(parent, `${STAGING_PREFIX}${randomUUID()}`);
  await fsp.mkdir(staging);
  try {
    const meta: Meta<unknown> = { data, refs: {}, replaces: { ...replaces, at: now() } };
    await fsp.writeFile(localChangeFilesIn(staging).provider, JSON.stringify(meta));
    // Past every number a directory holds, stored state or not: a rename never lands on one
    // something else made.
    const taken = localChangeDirNumbers(provider, name);
    for (let number = Math.max(replaces.number, ...taken) + 1; ; number++) {
      try {
        await fsp.rename(staging, localChangeDir("state", provider, name, number));
        // Published: the staging directory is the change now, and nothing is left to remove.
        return number;
      } catch (error) {
        // Taken meanwhile: the next one.
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
      }
    }
  } catch (error) {
    // Nothing published. What was staged is removed when it can be, or later
    // (`removeStaleStaging`); the failure is the publication's.
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
};

/**
 * Change `number`'s provider state reduced to what a lookup of its operations reads: its data
 * dropped (null), its receipts, refs and what it replaced kept. For a change its provider no
 * longer serves, while nothing owns it; one with no state is left as it is.
 */
export const pruneLocalChangeState = (provider: string, name: string, number: number): void => {
  const file = localChangeFiles(provider, name, number).provider;
  const meta = storedMeta(file);
  if (meta === undefined || (meta.data === null && meta.intent === undefined)) return;
  const pruned: Meta<null> = settledMeta({ data: null, refs: meta.refs }, meta.receipts, meta);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(pruned));
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
};

/** Staging directories of `provider`'s `name` left by a process that stopped while publishing. */
export const removeStaleStaging = (provider: string, name: string, olderThanMs: number): void => {
  const parent = localNameDir(provider, name);
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch {
    return;
  }
  const cutoff = Date.now() - olderThanMs;
  for (const entry of entries) {
    if (!entry.startsWith(STAGING_PREFIX)) continue;
    const dir = join(parent, entry);
    try {
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Gone meanwhile (published, or removed by another process).
    }
  }
};
