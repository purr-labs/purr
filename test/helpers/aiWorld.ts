// A world for the engine that keeps conversations: a repository, an owner that can go, a model whose
// turns are scripted, and files that a second engine can go on with, as purr started again would.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { AiAnswerer, AiProviderId, AiRefusalCode, AiTurnRecord } from "@purr/api-types";

import {
  createAiConversations,
  type AiConversations,
  type ConversationOwner,
  type FollowUpRequest,
  type StartRequest,
} from "../../src/ai/conversations.ts";
import type { Feature, FeatureContext } from "../../src/ai/features/feature.ts";
import { AiRefusedError } from "../../src/ai/refusal.ts";
import {
  createSavedConversations,
  type SavedConversations,
  type SavedLimits,
} from "../../src/ai/saved.ts";
import type { RepoSides } from "../../src/ai/tools/repo.ts";
import { aboutOf } from "./aiAbout.ts";
import {
  aborted,
  fakeAi,
  lineFeature,
  outlineFeature,
  says,
  type FakeAi,
  type Script,
} from "./fakeAi.ts";
import { builderGit } from "./fixtureGit.ts";
import { tmpDir } from "./tmp.ts";

/** A repository of two commits: `src/a.ts` has two lines before the change and three after. */
export const repository = (t: TestContext) => {
  const dir = tmpDir(t, "purr-ai-conversations-");
  builderGit("init", "-q", "-b", "main", dir);
  mkdirSync(join(dir, "src"));
  const commit = (content: string): string => {
    writeFileSync(join(dir, "src/a.ts"), content);
    builderGit("-C", dir, "add", "-A");
    builderGit("-C", dir, "commit", "-qm", "change");
    return builderGit("-C", dir, "rev-parse", "HEAD");
  };
  const before = commit("one\ntwo\n");
  return { dir, before, after: commit("one\n2\nthree\n") };
};

/** A change's owner a test can take the conversation away from. */
export const ownerOf = (change = "octo/smoke#1", account = "U_octocat") => {
  const owner = {
    saved: { change, account },
    about: aboutOf(),
    standing: true as boolean,
    held: 0,
    stands: (): boolean => owner.standing,
    hold: () => {
      owner.held += 1;
      return () => {
        owner.held -= 1;
      };
    },
  } satisfies ConversationOwner & { standing: boolean; held: number };
  return owner;
};

/** A provider with settings of its own. */
export const by = (provider: AiProviderId, model: string | null = null): AiAnswerer => ({
  provider,
  model,
  effort: null,
});

let starts = 0;
/** A start id no other call used. */
export const newStart = (): string => `start-${String(++starts).padStart(8, "0")}`;

/** No conversation has anything that another could begin with. */
export const carried: FeatureContext["carried"] = async () => {
  throw new Error("Nothing is carried over here");
};

/** For places that are of the conversation's own versions. */
export const find: FeatureContext["find"] = async (places) => places.map((place) => ({ place }));

/** The engines of each test: closed before the folders they write to are deleted. */
const engines = new WeakMap<TestContext, Pick<AiConversations, "close">[]>();
export const closing = (t: TestContext, ...made: Pick<AiConversations, "close">[]): void => {
  const known = engines.get(t);
  if (known !== undefined) return void known.push(...made);
  engines.set(t, made);
  t.after(() => Promise.all(made.map((one) => one.close())));
};

/** A store no other purr has a part of. */
const storeIn = (
  dir: string,
  features: readonly Feature[],
  setDown: (change: string) => boolean,
  limits?: SavedLimits,
): SavedConversations =>
  createSavedConversations({
    dir,
    features,
    exclusively: async (_change, use) => {
      await use();
      return true;
    },
    setDown,
    ...(limits ? { limits } : {}),
  });

export const world = (
  t: TestContext,
  scripts: Script[],
  options: {
    features?: Feature[];
    ceilings?: Parameters<typeof createAiConversations>[0]["ceilings"];
    /** Who can be asked besides `custom`, which plays `scripts` and is the main choice. */
    others?: Partial<Record<AiProviderId, FakeAi>>;
    /** The repository and the folder of files, of a purr that ran before this one. */
    after?: { repo: RepoSides; dir: string };
    /** How many conversations of one change are kept. */
    perChange?: number;
    /** In place of the files. */
    saved?: (files: SavedConversations) => SavedConversations;
    whyNot?: (provider: string) => string | null;
    now?: () => number;
    isShown?: (change: string) => boolean;
  } = {},
) => {
  closing(t);
  const repo = options.after?.repo ?? repository(t);
  const dir = options.after?.dir ?? tmpDir(t, "purr-ai-saved-");
  const features = options.features ?? [lineFeature(), outlineFeature()];
  const files = storeIn(dir, features, (change) => conversations.setDown(change), {
    perChange: options.perChange ?? 100,
    bytes: 100_000_000,
    keepMs: 7 * 24 * 60 * 60_000,
  });
  const ai = fakeAi(...scripts);
  const asked: Partial<Record<AiProviderId, FakeAi>> = { ...options.others, custom: ai };
  let main = by("custom");
  const conversations: AiConversations = createAiConversations({
    features,
    answerer: () => main,
    provider: async ({ provider }) => asked[provider]?.provider ?? null,
    whyNot: options.whyNot ?? (() => null),
    saved: options.saved?.(files) ?? files,
    isShown: options.isShown ?? (() => true),
    ...(options.ceilings ? { ceilings: options.ceilings } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  closing(t, conversations);
  const owner = ownerOf();
  const request = (changes: Partial<StartRequest> = {}): StartRequest => ({
    owner,
    start: newStart(),
    feature: "line",
    subject: { path: "src/a.ts", line: 2 },
    // Its own: the same question of the same view would join the one being answered.
    view: { snapshotId: "snapshot", resolution: `resolution-${String(starts)}`, scope: null },
    open: async () => repo.dir,
    prepare: async () => ({ repo, title: "Two is 2", description: "", find, carried }),
    ...changes,
  });
  const choose = (answerer: AiAnswerer): void => {
    main = answerer;
  };
  /** Asks more in a conversation. */
  const askMore = (conversation: string, changes: Partial<FollowUpRequest> = {}) =>
    conversations.reply(owner, conversation, {
      start: newStart(),
      text: "And?",
      open: async () => repo.dir,
      ...changes,
    });
  return { ai, askMore, choose, conversations, dir, files, owner, repo, request };
};

/** Which of the owner's conversations are in memory, the least recently used first. */
export const inMemory = (conversations: AiConversations, owner: ConversationOwner): string[] =>
  conversations
    .listAll(owner)
    .conversations.map(({ id }) => id)
    .filter((id) => {
      const turn = conversations.read(owner, id).turns.at(-1)?.id ?? "";
      try {
        conversations.follow(owner, id, turn, 0, { record: () => {}, cut: () => {} })();
        return true;
      } catch (error) {
        if (refusal("ai-conversation-gone")(error)) return false;
        throw error;
      }
    });

/** Follows a turn, collecting what it is told. */
export const watch = (
  conversations: AiConversations,
  owner: ConversationOwner,
  { conversation, turn }: { conversation: string; turn: string },
  after = 0,
) => {
  const records: AiTurnRecord[] = [];
  const ended = Promise.withResolvers<"end" | "cut">();
  const leave = conversations.follow(owner, conversation, turn, after, {
    record: (record) => {
      records.push(record);
      if (record.kind === "end") ended.resolve("end");
    },
    cut: () => ended.resolve("cut"),
  });
  return { records, ended: ended.promise, leave };
};

export const kinds = (records: readonly AiTurnRecord[]): string[] =>
  records.map(({ kind }) => kind);

/** What was said in `records`. */
export const text = (records: readonly AiTurnRecord[]): string =>
  records.map((record) => (record.kind === "text" ? record.text : "")).join("");

export const outcomeOf = (records: readonly AiTurnRecord[]): string | undefined => {
  const last = records.at(-1);
  return last?.kind === "end" ? last.outcome : undefined;
};

export const refusal = (code: AiRefusalCode) => (error: unknown) =>
  error instanceof AiRefusedError && error.code === code;

/** Resolves once `done` holds. */
export const until = async (done: () => boolean, what: string): Promise<void> => {
  for (let waited = 0; !done(); waited += 5) {
    assert.ok(waited < 5000, `never happened: ${what}`);
    await sleep(5);
  }
};

/** What every feature's first prompt begins with here. */
export const TITLED = "The change is titled: Two is 2\n\n";

/** What the model is asked first, unless the request says otherwise. */
export const FIRST = `${TITLED}What does src/a.ts:2 do?`;

export const hello: Script = async function* () {
  yield says("Hel");
  yield says("lo.");
};

/** Says "Hello", then nothing until it is stopped. */
export const talksUntilStopped: Script = async function* ({ signal }) {
  yield says("Hello");
  await aborted(signal);
  yield says(" too late");
};
