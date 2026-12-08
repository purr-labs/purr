// A local provider's durable state of one change, in the change's own state directory: one
// metadata file is the authority, holding the provider's data and the refs it says its origin's
// refs stand at. A change number holds refs only under its own prefix in the origin its name
// shares (`localChangeRefPrefix`), and every ref move names where the ref must stand first, so a
// ref something else moved fails the move instead of being overwritten. An operation records its
// intent (the whole state it moves to) first, then moves the refs in one `update-ref`
// transaction, then writes the data and clears the intent. A process stopped in between leaves
// the intent behind; `recover`, run on the next acquisition before the change is served, finishes
// it once every ref stands where the metadata or the intent says, and puts every ref back where
// the metadata says.
//
// Operations run in the change's write lane, under its ownership, so one process at a time
// writes here and its writes never interleave.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { gitOrNull, gitText } from "../../git.ts";
import {
  ensureLocalChangeDir,
  localChangeDir,
  localChangeFiles,
  localChangeRefPrefix,
  localOriginDir,
  requireCanonical,
} from "./namespace.ts";

/** No object: an update-ref's "must not exist yet". */
const ZERO_OID = "0".repeat(40);

/** What may follow a change's ref prefix: plain path components. */
const OWN_REF_TAIL = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** The provider's data and its refs (full ref name → oid) at one moment. */
export interface LocalStateSnapshot<T> {
  readonly data: T;
  readonly refs: Readonly<Record<string, string>>;
}

/** The metadata file: the state, and the one it is moving to while an operation runs. */
interface Meta<T> extends LocalStateSnapshot<T> {
  readonly intent?: LocalStateSnapshot<T>;
}

/** Whether `value` is a state's shape: its data and refs naming oids. */
const isSnapshot = (value: unknown): value is LocalStateSnapshot<unknown> =>
  typeof value === "object" &&
  value !== null &&
  "data" in value &&
  "refs" in value &&
  typeof value.refs === "object" &&
  value.refs !== null &&
  Object.values(value.refs).every((oid) => typeof oid === "string");

/** Whether `value` is the metadata file's shape: a state, and maybe the intent it moves to. */
const isMeta = (value: unknown): value is Meta<unknown> =>
  isSnapshot(value) &&
  (!("intent" in value) || value.intent === undefined || isSnapshot(value.intent));

/** Hooks a test parks or stops an operation at. */
export interface LocalStateHooks {
  /** Runs once an operation's intent is recorded, before any ref moves. */
  afterIntent?: () => Promise<void>;
  /** Runs once an operation's refs moved, before its data is written and its intent cleared. */
  afterRefs?: () => Promise<void>;
}

export interface LocalChangeState<T> {
  /** The state as the metadata holds it now (an unfinished intent not included). */
  read(): LocalStateSnapshot<T>;
  /**
   * Moves the state to what `next` answers for the current one: intent, refs, data, in that
   * order. An unfinished intent is finished first. Answers the new state.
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

  const readMeta = (): Meta<T> => {
    requireCanonical(file);
    if (!existsSync(file)) return initial();
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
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

  /** Throws unless every ref `refs` names is this change number's own (`localChangeRefPrefix`). */
  const requireOwnRefs = (refs: Readonly<Record<string, string>>): void => {
    for (const ref of Object.keys(refs)) {
      const rest = ref.startsWith(prefix) ? ref.slice(prefix.length) : "";
      if (!OWN_REF_TAIL.test(rest)) {
        throw new Error(`${ref} is not change ${String(number)}'s ref (${prefix}…)`);
      }
    }
  };

  /** Where `ref` stands in the origin now; null when it does not exist. */
  const refAt = async (ref: string): Promise<string | null> => {
    requireCanonical(origin);
    return (
      (await gitOrNull("-C", origin, "rev-parse", "-q", "--verify", `${ref}^{commit}`))?.trim() ||
      null
    );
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
    requireOwnRefs(expected);
    requireOwnRefs(to);
    const commands: string[] = [];
    for (const [ref, oid] of Object.entries(to)) {
      if (expected[ref] !== oid) commands.push(`update ${ref} ${oid} ${expected[ref] ?? ZERO_OID}`);
    }
    for (const [ref, oid] of Object.entries(expected)) {
      if (!(ref in to)) commands.push(`delete ${ref} ${oid}`);
    }
    if (commands.length === 0) return;
    requireCanonical(origin);
    await gitText(
      ["-C", origin, "update-ref", "--stdin"],
      `${["start", ...commands, "commit"].join("\n")}\n`,
    );
  };

  /**
   * Finishes `meta`'s intent, or with none puts its refs back where it says: each ref is moved
   * from where it stands now. With an intent, a ref must stand where the metadata or the intent
   * says; anywhere else, something else moved it, and nothing is touched.
   */
  const finish = async (meta: Meta<T>): Promise<LocalStateSnapshot<T>> => {
    const target = meta.intent ?? { data: meta.data, refs: meta.refs };
    requireOwnRefs(meta.refs);
    requireOwnRefs(target.refs);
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
    const done = { data: target.data, refs: target.refs };
    writeMeta(done);
    return done;
  };

  return {
    read: () => {
      const { data, refs } = readMeta();
      return { data, refs };
    },
    transact: async (next) => {
      const meta = readMeta();
      const current = meta.intent ? await finish(meta) : meta;
      const target = next({ data: current.data, refs: current.refs });
      requireOwnRefs(target.refs);
      writeMeta({ data: current.data, refs: current.refs, intent: target });
      await hooks.afterIntent?.();
      try {
        // From where the metadata says each ref stands: one moved meanwhile fails the move.
        await moveRefs(current.refs, target.refs);
      } catch (error) {
        // Nothing moved: the operation is rolled back, the state as it was.
        writeMeta({ data: current.data, refs: current.refs });
        throw error;
      }
      await hooks.afterRefs?.();
      const done = { data: target.data, refs: target.refs };
      writeMeta(done);
      return done;
    },
    recover: async () => {
      requireCanonical(file);
      if (!existsSync(file)) return;
      await finish(readMeta());
    },
  };
};
