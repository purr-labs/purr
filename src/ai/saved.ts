// The conversations purr keeps on disk, for as long as their change is open in it and a week more.
//
// A change has a folder, with a folder for each account that asked in it, and there two files for
// each conversation: all of it, and beside it what a list shows (`SavedHead`). Names in paths are
// digests. The first file is what counts: it is written before the other and removed before it, so
// a purr that ends between the two neither shows an old state nor brings back what was deleted.
//
// Only the purr that has a change (`prOwners.ts`) reads and writes its files. What is done to
// changes this one may not have goes through `exclusively`, and a folder that does not say whose it
// is is left alone. The one thing any purr may say of any change is that it is open here
// (`opened`): that, and the last look before a change's folder goes, take `marks.lock`, one for all
// changes and never held for long. What this purr has in memory of a change is taken down in the
// same breath as its files go (`setDown`): a question asked after finds none, one before keeps them.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import type { AiAnsweredBy, AiOutcome, AiTurnRecord, AiView } from "@purr/api-types";
import { z } from "zod";

import { defaultDiskCacheDeps, writeFileAtomic, type DiskCacheDeps } from "../diskCache.ts";
import { stateDir } from "../hostStorage.ts";
import { tryLock } from "../prLock.ts";
import type { Feature, FeatureContent } from "./features/feature.ts";
import { resultsIn } from "./tools/tool.ts";
import { traceOf } from "./trace.ts";

/** Whose a conversation is. */
export interface SavedOwner {
  /** The change's locator. */
  change: string;
  /** The user's id; null for a local change. */
  account: string | null;
}

export interface SavedTurn {
  id: string;
  /** The start ids that began or joined it, and the digest of what they asked. */
  starts: string[];
  asked: string;
  question: string | null;
  subject: unknown;
  prompt: string;
  answeredBy: AiAnsweredBy;
  /** Null while it runs. One read back never is: whoever wrote that has ended. */
  outcome: AiOutcome | null;
  records: AiTurnRecord[];
}

export interface SavedConversation {
  version: 1;
  id: string;
  feature: string;
  subject: unknown;
  view: AiView;
  sides: { before: string; after: string };
  instructions: string;
  answerer: { provider: string; model: string | null; effort: string | null };
  /** Why it takes no more replies; null while it does. */
  over: string | null;
  /** The last turn whose answer was seen. */
  seen: string | null;
  usedAt: number;
  turns: SavedTurn[];
}

/** What a list shows of a conversation. */
export interface SavedHead extends Omit<SavedConversation, "turns" | "instructions"> {
  /** What it began with. */
  question: string | null;
  answeredBy: AiAnsweredBy;
  last: { turn: string; outcome: AiOutcome | null };
  starts: string[];
  /**
   * Whether there is something in it to go to, as its feature read it then (`FeatureContent.by`).
   * Missing for a feature that does not tell.
   */
  content?: { by: string; isThere: boolean } | undefined;
  /** The state of the conversation's file that this was made from. */
  of: string;
}

/**
 * One whose file does not open now, and whose head is not of that file as it is: only what stays
 * true of it whatever was written since. It is no head, so nothing is decided by when it was used
 * or how it ended.
 */
export interface SavedUnread {
  id: string;
  feature: string;
  subject: unknown;
  scope: string | null;
}

export interface SavedList {
  /** The least recently used first. */
  heads: SavedHead[];
  unread: SavedUnread[];
}

/** What a start id began. */
export interface SavedStart {
  conversation: string;
  turn: string;
  /** `SavedTurn.asked`. */
  asked: string;
}

/** What was not deleted, in changes. */
export interface SavedLeft {
  /** Those another purr has, or something is being asked in. */
  left: number;
  /** Those nobody can tell the name of, so not who has them, until they are opened again. */
  unread: number;
}

export interface SavedConversations {
  /** Whether there is any, whoever's and of whichever change. */
  hasAny: () => boolean;
  /** All of an owner, without those that are damaged, and those nothing is known of now. */
  listAll: (owner: SavedOwner) => SavedList;
  /** Its `heads`. */
  list: (owner: SavedOwner) => SavedHead[];
  /** Null when there is none, or none that can be read; throws when its file does not open. */
  read: (owner: SavedOwner, id: string) => SavedConversation | null;
  /** Whether it was not deleted. Throws when it was not and cannot be read, now or at all. */
  isThere: (owner: SavedOwner, id: string) => boolean;
  /**
   * The turn that start id `start` began or joined, null when there is none. Throws when that is
   * not known, since a file does not open: to ask again could be to pay again.
   */
  begunBy: (owner: SavedOwner, start: string) => SavedStart | null;
  /** Throws when it cannot. Its head, which can be made again, does not count. */
  write: (owner: SavedOwner, conversation: SavedConversation) => void;
  /**
   * Deletes those of `change` used longest ago, whoever asked, while there are more than it may
   * keep: but none that `mayGo` refuses, which it is asked right before.
   */
  trim: (change: string, mayGo: (id: string) => boolean) => void;
  /** This and the next two throw when something is left; none keeps what else can go. */
  remove: (owner: SavedOwner, id: string) => void;
  /** All that `owner` asked in its change, `but` for some. */
  removeAll: (owner: SavedOwner, but?: ReadonlySet<string>) => void;
  /** All that anybody asked in `change`. */
  removeChange: (change: string) => void;
  /** Says that `change` is open here, or was until now: its week has not begun. */
  opened: (change: string) => Promise<void>;
  /** Deletes all there is but what another purr has, or may have. */
  removeEverything: () => Promise<SavedLeft>;
  /**
   * Deletes what is a week past its change being closed, then what is past the size of them all.
   * `open` tells the changes open in any purr, null when that is not known now; it is asked again
   * right before anything goes.
   */
  tidy: (open: () => ReadonlySet<string> | null) => Promise<void>;
}

export interface SavedLimits {
  /** Conversations of one change, whoever asked. */
  perChange: number;
  /** Bytes of all of them. */
  bytes: number;
  /** For how long those of a closed change are kept. */
  keepMs: number;
}

const LIMITS: SavedLimits = {
  perChange: 100,
  bytes: 100 * 1024 * 1024,
  keepMs: 7 * 24 * 60 * 60_000,
};

const VERSION = 1;

/** For how long `marks.lock` is waited for; whoever has it does no more than a rename. */
const MARKS_WAIT_MS = 5000;
const MARKS_RETRY_MS = 10;

const text = z.string();
const count = z.number();
const maybe = text.nullable();

const outcome: z.ZodType<AiOutcome> = z.enum([
  "done",
  "stopped",
  "unwatched",
  "limit",
  "failed",
  "cut",
]);

const answeredBy = z.object({
  provider: text,
  name: text,
  model: maybe,
  modelName: maybe,
  effort: maybe,
  effortName: maybe,
});

const seq = z.int().min(1);

const record: z.ZodType<AiTurnRecord> = z.discriminatedUnion("kind", [
  z.object({ seq, kind: z.literal("text"), text }),
  z.object({
    seq,
    kind: z.literal("activity"),
    id: text,
    tool: text,
    label: text,
    state: z.enum(["running", "done", "failed"]),
  }),
  z.object({
    seq,
    kind: z.literal("result"),
    id: text,
    type: text,
    version: count,
    data: z.unknown(),
  }),
  z.object({
    seq,
    kind: z.literal("places"),
    places: z.array(
      z.object({ text, path: text, line: count, side: z.enum(["LEFT", "RIGHT"]), rev: text }),
    ),
  }),
  z.object({
    seq,
    kind: z.literal("usage"),
    inputTokens: count,
    cachedTokens: count,
    outputTokens: count,
  }),
  z.object({ seq, kind: z.literal("error"), message: text }),
  z.object({ seq, kind: z.literal("end"), outcome }),
]);

/** What both of a conversation's files have. */
const shared = {
  version: z.literal(VERSION),
  id: text,
  feature: text,
  subject: z.unknown(),
  view: z.object({ snapshotId: text, resolution: text, scope: maybe }),
  sides: z.object({ before: text, after: text }),
  answerer: z.object({ provider: text, model: maybe, effort: maybe }),
  over: maybe,
  seen: maybe,
  usedAt: count,
};

const conversationFile: z.ZodType<SavedConversation> = z.object({
  ...shared,
  instructions: text,
  turns: z
    .array(
      z.object({
        id: text,
        starts: z.array(text),
        asked: text,
        question: maybe,
        subject: z.unknown(),
        prompt: text,
        answeredBy,
        outcome: outcome.nullable(),
        records: z.array(record),
      }),
    )
    .min(1),
});

const headFile: z.ZodType<SavedHead> = z.object({
  ...shared,
  question: maybe,
  answeredBy,
  last: z.object({ turn: text, outcome: outcome.nullable() }),
  starts: z.array(text),
  content: z.object({ by: text, isThere: z.boolean() }).optional(),
  of: text,
});

/** `change.json`: whose folder it is, and since when that is open nowhere. */
const markFile = z.object({ change: text, closedAt: count.nullable() });
type Mark = z.infer<typeof markFile>;

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DIGEST = /^[\w-]{43}$/;
const MARK = "change.json";
const FULL = ".json";
const HEAD = ".head.json";
const TEMP = ".tmp";
/** A change's folder that is being deleted. */
const GONE = "gone-";

const digest = (name: string): string => createHash("sha256").update(name).digest("base64url");

/** Files that are only the user's. */
const PRIVATE: DiskCacheDeps = {
  ...defaultDiskCacheDeps,
  mkdirSync: (path) => void mkdirSync(path, { recursive: true, mode: 0o700 }),
  writeFileSync: (path, content) => writeFileSync(path, content, { mode: 0o600 }),
};

const writeJson = (path: string, value: unknown): void =>
  writeFileAtomic(path, JSON.stringify(value), PRIVATE);

const isMissing = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error.code === "ENOENT" || error.code === "ENOTDIR");

const entriesOf = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
};

/** In the log a file has its name, which says nothing, and none of its content. */
const complain = (what: string, path: string, error?: unknown): void =>
  console.error(
    `purr: ${what} ${basename(path)}${error === undefined ? "" : `: ${traceOf(error)}`}`,
  );

/**
 * What `path` has by `schema`; `later` when a later purr wrote it, null when it is none of that or
 * not there. Throws when it does not open: what it has is not known then.
 */
const openJson = <T>(path: string, schema: z.ZodType<T>): T | "later" | null => {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const { data } = z.object({ version: count }).safeParse(value);
  return data !== undefined && data.version > VERSION ? "later" : null;
};

/** As `openJson`, null also for one that does not open. */
const readJson = <T>(path: string, schema: z.ZodType<T>): T | "later" | null => {
  try {
    return openJson(path, schema);
  } catch {
    return null;
  }
};

/** `turn` with how it ended as its last record: cut off, when it was still running. */
const settled = (turn: SavedTurn): SavedTurn => {
  const last = turn.records.at(-1);
  if (last?.kind === "end") return { ...turn, outcome: last.outcome };
  const how = turn.outcome ?? "cut";
  const end: AiTurnRecord = { seq: (last?.seq ?? 0) + 1, kind: "end", outcome: how };
  return { ...turn, outcome: how, records: [...turn.records, end] };
};

const headOf = (
  conversation: SavedConversation,
  of: string,
  content: FeatureContent | undefined,
): SavedHead | null => {
  const { version, id, feature, subject, view, sides, answerer, over, seen, usedAt, turns } =
    conversation;
  const [first] = turns;
  const last = turns.at(-1);
  if (first === undefined || last === undefined) return null;
  const how = settled(last).outcome ?? "cut";
  return {
    version,
    id,
    feature,
    subject,
    view,
    sides,
    answerer,
    over,
    seen,
    usedAt,
    question: first.question,
    answeredBy: last.answeredBy,
    last: { turn: last.id, outcome: how },
    starts: turns.flatMap(({ starts }) => starts),
    ...(content && { content: { by: content.by, isThere: content.isIn(resultsIn(turns), how) } }),
    of,
  };
};

/** Which file it is, and in which state; null when it is none. */
const stateOf = (path: string): string | null => {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : null;
};

/** Not a refusal: the page may ask the same again, and must with the same start id. */
export const unreadable = (): Error =>
  new Error("purr could not read a saved AI conversation, so nothing was asked. Try again.");

const removeFile = (path: string): void => rmSync(path, { force: true });

const byUse = (one: { usedAt: number }, other: { usedAt: number }): number =>
  one.usedAt - other.usedAt;

export const createSavedConversations = (options: {
  dir?: string;
  now?: () => number;
  /** Those whose conversations these are: some tell whether there is something in one. */
  features: readonly Pick<Feature, "id" | "content">[];
  /** Runs `use` while no other purr has `change`; false, without running it, when one has. */
  exclusively: (change: string, use: () => Promise<void>) => Promise<boolean>;
  /**
   * Takes what is idle of `change` out of this purr's memory, at once, so that it is not written
   * again; false when something is being asked in it.
   */
  setDown: (change: string) => boolean;
  limits?: SavedLimits;
}): SavedConversations => {
  const { now = Date.now, features, exclusively, setDown, limits = LIMITS } = options;
  const dir = options.dir ?? join(stateDir(), "ai", "conversations");

  const folderOf = (change: string): string => join(dir, digest(change));
  const accountFolder = ({ change, account }: SavedOwner): string =>
    join(folderOf(change), digest(account ?? ""));

  /** Null also for the mark of another change: whoever has that one need not have this folder's. */
  const readMark = (folder: string): Mark | null => {
    const mark = readJson(join(folder, MARK), markFile);
    return mark === null || mark === "later" || folderOf(mark.change) !== folder ? null : mark;
  };

  const idsIn = (folder: string): string[] =>
    entriesOf(folder).flatMap(({ name }) => {
      const id = name.slice(0, -FULL.length);
      return name === `${id}${FULL}` && ID.test(id) ? [id] : [];
    });

  const contentOf = (feature: string): FeatureContent | undefined =>
    features.find(({ id }) => id === feature)?.content;

  /**
   * What is in one account's folder. A head that is not of its conversation's file as it is, or does
   * not say what its feature would, is made again; what it says is not known when it cannot be.
   */
  const headsIn = (folder: string): SavedList => {
    const heads: SavedHead[] = [];
    const unread: SavedUnread[] = [];
    const names = entriesOf(folder).map(({ name }) => name);
    const has = new Set(names);
    for (const name of names) {
      const path = join(folder, name);
      const isOrphan = name.endsWith(HEAD) && !has.has(`${name.slice(0, -HEAD.length)}${FULL}`);
      if (isOrphan || name.endsWith(TEMP)) {
        try {
          removeFile(path);
        } catch (error) {
          complain("could not remove", path, error);
        }
        continue;
      }
      const id = name.slice(0, -FULL.length);
      if (name !== `${id}${FULL}` || !ID.test(id)) continue;
      const of = stateOf(path);
      if (of === null) continue;
      const read = readJson(join(folder, `${id}${HEAD}`), headFile);
      const head = read === "later" || read?.id !== id ? null : read;
      if (head?.of === of && head.content?.by === contentOf(head.feature)?.by) {
        heads.push(head);
        continue;
      }
      let conversation: SavedConversation | "later" | null;
      try {
        conversation = readIn(folder, id);
      } catch {
        if (head === null) continue;
        const { feature, subject, view } = head;
        unread.push({ id, feature, subject, scope: view.scope });
        continue;
      }
      if (conversation === null || conversation === "later") continue;
      const made = headOf(conversation, of, contentOf(conversation.feature));
      if (made === null) continue;
      heads.push(made);
      writeHead(folder, id, () => made);
    }
    return { heads: heads.toSorted(byUse), unread };
  };

  const readIn = (folder: string, id: string): SavedConversation | "later" | null => {
    const path = join(folder, `${id}${FULL}`);
    if (stateOf(path) === null) return null;
    let conversation: SavedConversation | "later" | null;
    try {
      conversation = openJson(path, conversationFile);
    } catch (error) {
      complain("could not open the saved AI conversation", path, error);
      throw unreadable();
    }
    if (conversation === "later" || conversation?.id === id) return conversation;
    complain("could not read the saved AI conversation", path);
    return null;
  };

  /** As `readIn`, null also for one that does not open. */
  const tryReadIn = (folder: string, id: string): SavedConversation | "later" | null => {
    try {
      return readIn(folder, id);
    } catch {
      return null;
    }
  };

  const begunBy = (owner: SavedOwner, start: string): SavedStart | null => {
    const folder = accountFolder(owner);
    for (const id of idsIn(folder)) {
      const read = readJson(join(folder, `${id}${HEAD}`), headFile);
      const head = read === "later" ? null : read;
      const isNamed = head?.starts.includes(start) === true;
      const isWhole = head?.id === id && head.of === stateOf(join(folder, `${id}${FULL}`));
      if (isWhole && !isNamed) continue;
      const conversation = readIn(folder, id);
      if (conversation === null || conversation === "later") {
        // It was asked, and is not there to answer with.
        if (isNamed) throw unreadable();
        continue;
      }
      const turn = conversation.turns.find(({ starts }) => starts.includes(start));
      if (turn !== undefined) return { conversation: id, turn: turn.id, asked: turn.asked };
    }
    return null;
  };

  /** Deleted is one whose file is: a head left alone goes when they are listed (`headsIn`). */
  const removeIn = (folder: string, id: string): void => {
    removeFile(join(folder, `${id}${FULL}`));
    const head = join(folder, `${id}${HEAD}`);
    try {
      removeFile(head);
    } catch (error) {
      complain("could not remove", head, error);
    }
  };

  const writeHead = (folder: string, id: string, make: () => SavedHead | null): void => {
    const path = join(folder, `${id}${HEAD}`);
    try {
      writeJson(path, make());
    } catch (error) {
      complain("could not write the head", path, error);
    }
  };

  const accountFoldersIn = (folder: string): string[] =>
    entriesOf(folder)
      .filter((entry) => entry.isDirectory() && DIGEST.test(entry.name))
      .map(({ name }) => join(folder, name));

  const changeFolders = (): string[] => accountFoldersIn(dir);

  /** Runs `use` with `marks.lock`; `use` waits for nothing. */
  const withMarks = async <T>(use: () => T): Promise<T> => {
    PRIVATE.mkdirSync(dir, { recursive: true });
    const path = join(dir, "marks.lock");
    for (let waited = 0; ; waited += MARKS_RETRY_MS) {
      const lock = await tryLock(path);
      if (lock !== null) {
        try {
          return use();
        } finally {
          lock.close();
        }
      }
      if (waited >= MARKS_WAIT_MS) throw new Error("The saved AI conversations stayed locked.");
      await wait(MARKS_RETRY_MS);
    }
  };

  /** Takes a change's folder away at once; it is deleted after (`discard`). */
  const setAside = (folder: string): string | null => {
    const gone = join(dir, `${GONE}${randomUUID()}`);
    try {
      renameSync(folder, gone);
      return gone;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const discard = (gone: string | null): void => {
    if (gone !== null) rmSync(gone, { recursive: true, force: true });
  };

  const opened = async (change: string): Promise<void> => {
    const folder = folderOf(change);
    // Damaged, it is made again: only whoever opens the change can tell what it said.
    const isBehind = (): boolean => existsSync(folder) && readMark(folder)?.closedAt !== null;
    // Asked for each tab at each change of them: most have none, or are not waiting for this.
    if (!isBehind()) return;
    await withMarks(() => {
      if (isBehind()) writeJson(join(folder, MARK), { change, closedAt: null });
    });
  };

  /**
   * Deletes `change`, whose folder that is, if `isDue` still holds once it may go. False when
   * another purr has it, or something is being asked in it.
   */
  const takeAway = async (
    change: string,
    folder: string,
    isDue: () => boolean = () => true,
  ): Promise<boolean> => {
    let isFree = true;
    const isHad = await exclusively(change, async () => {
      const gone = await withMarks(() => {
        if (!isDue()) return null;
        isFree = setDown(change);
        return isFree ? setAside(folder) : null;
      });
      discard(gone);
    });
    return isHad && isFree;
  };

  /** Deletes the change in `folder` when its week is over; starts that week when it is closed. */
  const tidyChange = async (
    folder: string,
    open: () => ReadonlySet<string> | null,
  ): Promise<void> => {
    /** The change, when its week is over. To call with the marks. */
    const due = (): string | null => {
      const mark = readMark(folder);
      if (mark === null) {
        complain("could not tell the change of the AI conversations in", folder);
        return null;
      }
      const isOpen = open()?.has(mark.change) ?? true;
      if (isOpen) return null;
      // A time that is still to come is of a clock that was wrong.
      if (mark.closedAt === null || mark.closedAt > now()) {
        writeJson(join(folder, MARK), { ...mark, closedAt: now() });
        return null;
      }
      return now() - mark.closedAt >= limits.keepMs ? mark.change : null;
    };
    const change = await withMarks(due);
    if (change !== null) await takeAway(change, folder, () => due() !== null);
  };

  /**
   * What the files of `id` say of it without having its change: when it was used last, and their
   * state then. A head that is behind says nothing, and the time of the file itself will do.
   */
  const peek = (folder: string, id: string): { usedAt: number; of: string } | null => {
    const path = join(folder, `${id}${FULL}`);
    const of = stateOf(path);
    const head = readJson(join(folder, `${id}${HEAD}`), headFile);
    if (of === null || head === "later") return null;
    if (head?.id === id && head.of === of) return { usedAt: head.usedAt, of };
    return { usedAt: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0, of };
  };

  /** Deletes the conversations used longest ago while all of them take more than they may. */
  const tidySize = async (): Promise<void> => {
    let bytes = 0;
    const all: { change: string; folder: string; id: string; usedAt: number; of: string }[] = [];
    const sizeIn = (folder: string, name: string): number =>
      statSync(join(folder, name), { throwIfNoEntry: false })?.size ?? 0;
    for (const changeFolder of changeFolders()) {
      const change = readMark(changeFolder)?.change;
      for (const folder of accountFoldersIn(changeFolder)) {
        for (const { name } of entriesOf(folder)) bytes += sizeIn(folder, name);
        if (change === undefined) continue;
        for (const id of idsIn(folder)) {
          const seen = peek(folder, id);
          if (seen !== null) all.push({ change, folder, id, ...seen });
        }
      }
    }
    const refused = new Set<string>();
    for (const { change, folder, id, of } of all.toSorted(byUse)) {
      if (bytes <= limits.bytes) return;
      if (refused.has(change)) continue;
      const isHad = await exclusively(change, async () => {
        if (!setDown(change)) {
          refused.add(change);
          return;
        }
        // Used since, it is no longer the one used longest ago.
        if (stateOf(join(folder, `${id}${FULL}`)) !== of) return;
        if (tryReadIn(folder, id) === "later") return;
        const size = sizeIn(folder, `${id}${FULL}`) + sizeIn(folder, `${id}${HEAD}`);
        removeIn(folder, id);
        bytes -= size;
      });
      if (!isHad) refused.add(change);
    }
  };

  return {
    hasAny: () =>
      changeFolders().some((folder) =>
        accountFoldersIn(folder).some((ofAccount) => idsIn(ofAccount).length > 0),
      ),
    listAll: (owner) => headsIn(accountFolder(owner)),
    list: (owner) => headsIn(accountFolder(owner)).heads,
    read: (owner, id) => {
      const conversation = ID.test(id) ? readIn(accountFolder(owner), id) : null;
      if (conversation === null || conversation === "later") return null;
      return { ...conversation, turns: conversation.turns.map(settled) };
    },
    isThere: (owner, id) => {
      const folder = accountFolder(owner);
      if (!ID.test(id) || stateOf(join(folder, `${id}${FULL}`)) === null) return false;
      const conversation = readIn(folder, id);
      if (conversation === null || conversation === "later") throw unreadable();
      return true;
    },
    begunBy,
    write: (owner, conversation) => {
      const { id } = conversation;
      if (!ID.test(id)) throw new Error("That is not a conversation's id.");
      const changeFolder = folderOf(owner.change);
      const folder = accountFolder(owner);
      const path = join(folder, `${id}${FULL}`);
      if (readMark(changeFolder) === null) {
        writeJson(join(changeFolder, MARK), { change: owner.change, closedAt: null });
      }
      writeJson(path, conversation);
      writeHead(folder, id, () =>
        headOf(conversation, stateOf(path) ?? "", contentOf(conversation.feature)),
      );
    },
    trim: (change, mayGo) => {
      // One that could not be read counts for nothing here, and stays.
      const all = accountFoldersIn(folderOf(change))
        .flatMap((folder) =>
          headsIn(folder).heads.map(({ id, usedAt }) => ({ folder, id, usedAt })),
        )
        .toSorted(byUse);
      let tooMany = all.length - limits.perChange;
      for (const { folder, id } of all) {
        if (tooMany <= 0) return;
        if (!mayGo(id)) continue;
        removeIn(folder, id);
        tooMany -= 1;
      }
    },
    remove: (owner, id) => {
      if (ID.test(id)) removeIn(accountFolder(owner), id);
    },
    removeAll: (owner, but) => {
      const folder = accountFolder(owner);
      const failures: unknown[] = [];
      for (const id of idsIn(folder)) {
        if (but?.has(id)) continue;
        try {
          if (tryReadIn(folder, id) !== "later") removeIn(folder, id);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
    },
    removeChange: (change) => discard(setAside(folderOf(change))),
    opened,
    removeEverything: async () => {
      let left = 0;
      let unread = 0;
      for (const folder of changeFolders()) {
        const change = readMark(folder)?.change;
        if (change === undefined) {
          complain("could not tell the change of the AI conversations in", folder);
          unread += 1;
        } else if (!(await takeAway(change, folder))) left += 1;
      }
      return { left, unread };
    },
    tidy: async (open) => {
      const here = open();
      if (here === null) return;
      for (const change of here) await opened(change);
      if (changeFolders().length === 0 && entriesOf(dir).length === 0) return;
      const lock = await tryLock(join(dir, "tidy.lock"));
      if (lock === null) return;
      try {
        for (const { name } of entriesOf(dir)) if (name.startsWith(GONE)) discard(join(dir, name));
        for (const folder of changeFolders()) {
          try {
            await tidyChange(folder, open);
          } catch (error) {
            complain("could not tidy the AI conversations in", folder, error);
          }
        }
        await tidySize();
      } finally {
        lock.close();
      }
    },
  };
};
