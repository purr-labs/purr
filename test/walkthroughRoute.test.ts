// The walkthrough of a view as a page reads it (`GET ai/walkthrough`): a scripted model saves its
// parts, stops and pictures, by hand here, and the server lays them over the change.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { earlierOf, laterThan, walkthroughIdOf } from "@purr/api-types";
import type {
  AiConversation,
  AiConversationsPayload,
  AiStarted,
  LineRange,
  MarksPayload,
  MovesResponse,
  Walkthrough,
  WalkthroughPayload,
  WalkFile,
  WalkPlace,
  WalkStop,
} from "@purr/api-types";
import { z } from "zod";

import { defineFeature, defineResult, type Feature } from "../src/ai/features/feature.ts";
import { walkthrough as realFeature } from "../src/ai/features/walkthrough.ts";
import { CARRIED, resultsIn, type ToolAnswer } from "../src/ai/tools/tool.ts";
import { strandedRevisions } from "../src/carryOver.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import { localOriginDir } from "../src/providers/local/namespace.ts";
import { resolvedHeadScope } from "../src/scopeResolver.ts";
import { startServer } from "../src/server.ts";
import { MOST } from "../src/walkthrough/pictures.ts";
import {
  beforeIn,
  SAVED,
  savedIn,
  WALKTHROUGH,
  type SavedPart,
  type SavedPicture,
  type SavedStops,
} from "../src/walkthrough/saved.ts";
import { walkthroughFor } from "../src/walkthrough/service.ts";
import { canMean } from "../src/changeConversations.ts";
import { json, ok, pageOf, recordsOf, refusedAs } from "./helpers/aiPage.ts";
import { withEnv } from "./helpers/env.ts";
import {
  aborted,
  fakeAi,
  says,
  settingsFor,
  type Script,
  type ScriptedTurn,
} from "./helpers/fakeAi.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { recordGitSpawns } from "./helpers/gitSpawnLog.ts";
import {
  createLocalProvider,
  LOCAL_TEST_COLUMN,
  localRegistration,
  TEST_PROVIDER,
} from "./helpers/localProvider.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hooksOf,
  hubot,
  startWith,
} from "./helpers/multiAccountServer.ts";
import { initRepo, startPrServer } from "./helpers/prServer.ts";
import { commitTree, type Commit } from "./helpers/reviewScenario.ts";
import { tmpDir } from "./helpers/tmp.ts";

type Saved =
  | { type: "add_part"; data: SavedPart }
  | { type: "add_stop"; data: SavedStops }
  | { type: "add_picture"; data: SavedPicture };

const walkFeature = defineFeature({
  id: WALKTHROUGH,
  subject: z.null(),
  begin: () => ({ instructions: "Walk through changes.", prompt: "Write it." }),
  results: [
    defineResult({ type: "add_part", description: "Add a part.", ...SAVED.add_part }),
    defineResult({ type: "add_stop", description: "Add a stop.", ...SAVED.add_stop }),
    defineResult({ type: "add_picture", description: "Add a picture.", ...SAVED.add_picture }),
  ],
  unwatched: "runs-on",
});

const save = async (call: ScriptedTurn["call"], { type, data }: Saved): Promise<void> => {
  const { refused, text } = await call(type, data);
  assert.equal(refused, false, text);
};

/** A model that saves these and is done. */
const writes = (...saved: Saved[]): Script =>
  async function* ({ call }) {
    for (const one of saved) await save(call, one);
    yield says("Done.");
  };

type Page = Awaited<ReturnType<typeof pageOf>>;
const ASKED = { feature: WALKTHROUGH, subject: null };

/** Asks for a walkthrough, and waits until it is written. */
const written = async (page: Page, changes = {}): Promise<string> => {
  const started = await page.start({ ...ASKED, ...changes });
  assert.deepEqual((await recordsOf(await page.stream(started))).at(-1)?.kind, "end");
  return started.conversation;
};

const ask = (pr: string, { headers }: Pick<Page, "headers">, query = ""): Promise<Response> =>
  fetch(`${pr}/ai/walkthrough${query}`, { headers });

const read = async (pr: string, page: Page, query = ""): Promise<Walkthrough | null> =>
  (await ok<WalkthroughPayload>(await ask(pr, page, query))).walkthrough;

const walkOf = async (pr: string, page: Page, query = ""): Promise<Walkthrough> => {
  const walkthrough = await read(pr, page, query);
  assert.ok(walkthrough);
  return walkthrough;
};

/** Makes the last commit in `root` again with an id that begins as `oid` does; the new id. */
const likened = (root: string, oid: string): string => {
  const git = (args: string[], input = ""): string =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", input });
  const commit = git(["cat-file", "commit", "HEAD"]);
  for (let nth = 0; ; nth += 1) {
    const body = `${commit}${String(nth)}\n`;
    const id = createHash("sha1")
      .update(`commit ${String(body.length)}\0${body}`)
      .digest("hex");
    if (!id.startsWith(oid.slice(0, 4))) continue;
    assert.equal(git(["hash-object", "-t", "commit", "-w", "--stdin"], body).trim(), id);
    git(["reset", "-q", "--soft", id]);
    return id;
  }
};

/** A pull request of `commits` on `base`, on a server that starts again and gets pushes. */
const changeFor = async (
  t: TestContext,
  feature: Feature,
  base: Commit,
  commits: Commit[],
  ...scripts: Script[]
) => {
  const root = initRepo(t, "purr-walkthrough-");
  const [from = "", ...oids] = [base, ...commits].map((files, nth) =>
    commitTree(root, files, `c${String(nth)}`),
  );
  const ai = fakeAi(...scripts);
  const listed = () => oids.map((oid) => ({ oid, headline: "change" }));
  const start = async (stateDirectory?: string) =>
    await startPrServer(t, {
      repoDir: root,
      baseOid: from,
      headOid: oids.at(-1) ?? "",
      commits: listed(),
      ai: { features: [feature], settings: settingsFor(ai) },
      ...(stateDirectory === undefined ? {} : { stateDirectory }),
    });
  let s = await start();
  const session = () => {
    const its = hooksOf(s.server).sessions.peek(s.ref);
    assert.ok(its);
    return its;
  };
  return {
    ai,
    root,
    base: from,
    oids,
    pr: () => s.pr,
    page: () => pageOf(s.pr, s.server),
    session,
    stateDirectory: () => s.stateDirectory,
    restart: async () => {
      await s.close();
      s = await start(s.stateDirectory);
    },
    /** With `like`, its id begins as that one does; with `isInstead`, no other commit is left. */
    push: async (files: Commit, { like, isInstead }: { like?: string; isInstead?: true } = {}) => {
      const oid = commitTree(root, files, "push");
      oids.splice(isInstead ? 0 : oids.length, oids.length, like ? likened(root, like) : oid);
      await s.refresh(oids.at(-1) ?? "", listed());
    },
    /** The change made again, as `made`, on a base that has `main` too. */
    rebase: async (main: Commit, ...made: Commit[]): Promise<string> => {
      execFileSync("git", ["-C", root, "checkout", "-q", "--detach", from]);
      const newBase = commitTree(root, main, "main");
      execFileSync("git", ["-C", root, "push", "-qf", "origin", `${newBase}:refs/heads/main`]);
      oids.splice(0, oids.length, ...made.map((files) => commitTree(root, files, "again")));
      await s.refresh(oids.at(-1) ?? "", listed());
      // The marks go to the new commits by themselves, soon after.
      for (let nth = 0; (await strandedRevisions(session())).length > 0; nth += 1) {
        assert.ok(nth < 150, "timed out waiting for the marks");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return newBase;
    },
    /** How many changed lines git has for each file from `left` to the head. */
    counts: (left = from): Map<string, number> => {
      const range = `${left}..${oids.at(-1) ?? ""}`;
      const args = ["-C", root, "diff", "--numstat", "--no-renames", range];
      const rows = execFileSync("git", args, { encoding: "utf8" }).trim().split("\n");
      return new Map(
        rows.map((row) => {
          const [added, removed, path = ""] = row.split("\t");
          return [path, Number(added) + Number(removed)];
        }),
      );
    },
  };
};

/** One whose model saves what a test says, checked by nothing. */
const change = (t: TestContext, base: Commit, commits: Commit[], ...scripts: Script[]) =>
  changeFor(t, walkFeature, base, commits, ...scripts);

const text = (...lines: string[]): string => `${lines.join("\n")}\n`;
const at = (path: string, from: number, to = from, side: WalkPlace["side"] = "after") => ({
  path,
  side,
  from,
  to,
});
const range = (start: number, end = start): LineRange => ({ start, end });
const lines = (before: LineRange[], after: LineRange[]) => ({ before, after });

const stopsOf = ({ parts, last }: Walkthrough): WalkStop[] => [
  ...parts.flatMap(({ stops }) => stops),
  ...last,
];

const storyOf = (title: string, path: string, before: LineRange[], after: LineRange[]): Saved => ({
  type: "add_stop",
  data: {
    part: 1,
    stops: [{ kind: "story", title, files: [{ path, lines: lines(before, after) }] }],
  },
});

/** Holds the end of the next git diff of `rev` until released; it then ends with `exit`. */
const heldDiff = (t: TestContext, rev: string, exit: number) => {
  const [reached, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let isNext = true;
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      const child = base.spawn(args, options);
      if (!isNext || !args.includes("diff") || !args.some((arg) => arg.includes(rev))) return child;
      isNext = false;
      reached.resolve();
      const on = child.on.bind(child);
      child.on = (event: string, listener: (...said: unknown[]) => void) =>
        on(event, (...said: unknown[]) => {
          if (event !== "close" && event !== "exit") return listener(...said);
          void released.promise.then(() => listener(exit, null));
        });
      return child;
    },
  }));
  t.after(restore);
  return {
    reached: reached.promise,
    release: () => {
      restore();
      released.resolve();
    },
  };
};

/** How many lines of each file the stops have in all, once no line is in two of them. */
const countsIn = (walkthrough: Walkthrough): Map<string, number> => {
  const seen = new Map<string, Set<string>>();
  for (const { kind, files } of stopsOf(walkthrough)) {
    if (kind === "outstanding") continue;
    for (const file of files) {
      const its = seen.get(file.path) ?? new Set();
      seen.set(file.path, its);
      for (const side of ["before", "after"] as const) {
        for (const { start, end } of file.lines[side]) {
          for (let line = start; line <= end; line++) {
            assert.ok(!its.has(`${side} ${line}`), `${file.path} ${side} ${line} is there twice`);
            its.add(`${side} ${line}`);
          }
        }
      }
    }
  }
  return new Map([...seen].map(([path, its]) => [path, its.size]));
};

const sorted = (counts: ReadonlyMap<string, number>) =>
  [...counts].toSorted(([one], [other]) => one.localeCompare(other));

/* A closed terminal ended a program that had its number by then: with the fix, its test, the
   lockfile, and a line nobody explained. */

const TERMINAL = "src/terminal.ts";
const TERMINAL_TEST = "test/terminal.test.ts";
const terminalBase: Commit = {
  [TERMINAL]: text(
    "export const close = (terminal) => {",
    "  kill(terminal.pid);",
    "  terminals.delete(terminal.id);",
    "};",
  ),
  "bun.lock": text("a 1"),
  "README.md": text("Terminals."),
};
const terminalHead: Commit = {
  [TERMINAL]: text(
    "export const close = async (terminal) => {",
    "  const started = await startedAt(terminal.pid);",
    "  if (started === terminal.started) kill(terminal.pid);",
    "  terminals.delete(terminal.id);",
    "};",
  ),
  [TERMINAL_TEST]: text(
    'test("another program lives", async () => {',
    "  await close({ pid: 7, started: 1 });",
    "  assert.deepEqual(killed, []);",
    "});",
  ),
  "bun.lock": text("a 2"),
  "README.md": text("Terminals.", "They close."),
};

const closing: Saved = {
  type: "add_stop",
  data: {
    part: 1,
    stops: [
      {
        kind: "story",
        title: "Look who has the number now",
        files: [
          {
            path: TERMINAL,
            lines: lines([range(1, 2)], [range(1, 3)]),
            look: at(TERMINAL, 3),
            sentence: { say: "It ends only the program it started.", at: at(TERMINAL, 2, 3) },
            check: { ask: "Can the program end in between?", at: at(TERMINAL, 3) },
            test: { change: at(TERMINAL, 3), asserted: at(TERMINAL_TEST, 3) },
          },
        ],
      },
    ],
  },
};
const testing: Saved = {
  type: "add_stop",
  data: {
    part: 1,
    stops: [
      {
        kind: "story",
        title: "Another program lives",
        files: [
          {
            path: TERMINAL_TEST,
            lines: lines([], [range(1, 4)]),
            sentence: { say: "Nothing is ended here.", at: at(TERMINAL_TEST, 3) },
          },
        ],
      },
    ],
  },
};
const thePart: Saved = {
  type: "add_part",
  data: {
    part: 1,
    title: "Close only your own",
    problem: "Closing a terminal could end another program.",
  },
};
const timeline = (label: string): Saved & { type: "add_picture" } => ({
  type: "add_picture",
  data: {
    part: 1,
    name: "What happens when",
    drawing: {
      kind: "timeline",
      lanes: ["Terminal", "Another program"],
      spans: [
        { lane: 0, start: 0, end: 3, when: "both", text: label, at: [at(TERMINAL, 2)] },
        { lane: 1, start: 4, end: 8, when: "now", text: "Lives", at: [at(TERMINAL_TEST, 3)] },
        { lane: 1, start: 4, end: 5, when: "before", text: "Is ended", tone: "bad" },
      ],
    },
  },
});

const idsOf = (walkthrough: Walkthrough) => ({
  parts: walkthrough.parts.map(({ id }) => id),
  stops: stopsOf(walkthrough).map(({ id }) => id),
  pictures: walkthrough.parts.flatMap(({ pictures }) => pictures.map(({ id }) => id)),
});

const only = ({ data }: Saved & { type: "add_stop" }) => {
  const [stop] = data.stops;
  assert.ok(stop);
  return stop;
};

void test("a page reads the walkthrough of a pull request, each changed line in one stop", async (t) => {
  const saved = [thePart, closing, timeline("Runs"), testing];
  const s = await change(t, terminalBase, [terminalHead], writes(...saved));
  const page = await s.page();
  const revs = { left: s.base, right: s.oids[0] };
  assert.deepEqual(await ok(await ask(s.pr(), page)), { revs, walkthrough: null });

  const conversation = await written(page);
  const walkthrough = await walkOf(s.pr(), page);
  assert.deepEqual(walkthrough, {
    conversation,
    id: conversation,
    revs,
    parts: [
      {
        id: "part-1",
        title: "Close only your own",
        problem: "Closing a terminal could end another program.",
        stops: [
          { id: "add_stop-2.1", ...only(closing) },
          { id: "add_stop-4.1", ...only(testing) },
        ],
        pictures: [
          {
            id: "add_picture-3",
            name: "What happens when",
            drawing: timeline("Runs").data.drawing,
          },
        ],
      },
    ],
    last: [
      {
        id: "unplaced",
        kind: "unplaced",
        title: "Unplaced changes",
        files: [{ path: "README.md", lines: lines([], [range(2)]) }],
      },
      {
        id: "rest-lockfile",
        kind: "rest",
        title: "Lockfiles",
        rule: "Package managers write files with these names.",
        files: [{ path: "bun.lock", lines: lines([range(1)], [range(1)]) }],
      },
    ],
    overall: null,
    push: null,
  });
  assert.deepEqual(sorted(countsIn(walkthrough)), sorted(s.counts()));

  await s.restart();
  assert.deepEqual(await walkOf(s.pr(), await s.page()), walkthrough);
});

/* What purr did not make is never cleaned up: with a name changed in many places, a file that
   moved, and one that was indented. */

const cleanupBase: Commit = {
  "src/cleanup.ts": text(
    "export const cleanUp = (folder) => {",
    "  log();",
    "  remove(folder);",
    "};",
  ),
  "src/list.ts": text("export const list = (folder) => read(folder);"),
  "src/size.ts": text("export const size = (folder) => sum(folder);"),
  "src/show.ts": text("export const show = (folder) => print(folder);"),
  "src/old.ts": text("export const one = 1;", "export const two = 2;", "export const three = 3;"),
  "src/run.ts": text("start();", "work();", "stop();"),
};
const cleanupHead: Commit = {
  "src/cleanup.ts": text(
    "export const cleanUp = (place) => {",
    "  log();",
    "  if (!isOurs(place)) return;",
    "  remove(place);",
    "};",
  ),
  "src/list.ts": text("export const list = (place) => read(place);"),
  "src/size.ts": text("export const size = (place) => sum(place);"),
  "src/show.ts": text("export const show = (place) => print(place, 2);"),
  "src/old.ts": null,
  "src/new.ts": text("export const one = 1;", "export const two = 2;", "export const three = 3;"),
  "src/run.ts": text("if (isOurs) {", "  start();", "  work();", "  stop();", "}"),
};
const line1 = (path: string): Omit<WalkFile, "isLineless"> => ({
  path,
  lines: lines([range(1)], [range(1)]),
});
const swaps = [{ from: "folder", to: "place" }];
const renaming: Saved[] = [
  {
    type: "add_stop",
    data: {
      part: 2,
      stops: [
        {
          kind: "near",
          title: "Also prints more",
          files: [line1("src/show.ts")],
          swaps,
          places: 1,
        },
        {
          kind: "same",
          title: "A folder is a place",
          files: [line1("src/list.ts"), line1("src/size.ts"), line1("src/cleanup.ts")],
          swaps,
          places: 3,
        },
      ],
    },
  },
  { type: "add_part", data: { part: 2, title: "One name", problem: "It had two names." } },
  {
    type: "add_stop",
    data: {
      part: 1,
      stops: [
        {
          kind: "story",
          title: "Remove only what is ours",
          // More than it can have: a line of it is in the stop before.
          files: [{ path: "src/cleanup.ts", lines: lines([range(1, 4)], [range(1, 900)]) }],
        },
      ],
    },
  },
  {
    type: "add_stop",
    data: {
      part: 1,
      stops: [
        {
          kind: "story",
          title: "Run what is ours",
          files: [{ path: "src/run.ts", lines: lines([range(1, 3)], [range(1, 5)]) }],
        },
      ],
    },
  },
];

const outline = (walkthrough: Walkthrough) =>
  stopsOf(walkthrough).map(({ kind, title, files }) => [
    kind,
    title,
    ...files.map(({ path }) => path),
  ]);

void test("an edit in many places is two stops, and hidden whitespace is in none", async (t) => {
  const s = await change(t, cleanupBase, [cleanupHead], writes(...renaming));
  const page = await s.page();
  await written(page);
  const walkthrough = await walkOf(s.pr(), page);
  assert.deepEqual(outline(walkthrough), [
    ["story", "Remove only what is ours", "src/cleanup.ts"],
    ["story", "Run what is ours", "src/run.ts"],
    ["near", "Also prints more", "src/show.ts"],
    ["same", "A folder is a place", "src/list.ts", "src/size.ts", "src/cleanup.ts"],
    ["rest", "Only renamed", "src/new.ts"],
  ]);
  const [ours, second] = walkthrough.parts;
  // Nobody has said what its first part is about yet.
  assert.deepEqual([ours?.title, ours?.problem], ["Remove only what is ours", ""]);
  assert.deepEqual([second?.title, second?.problem], ["One name", "It had two names."]);
  assert.deepEqual(ours?.stops[0]?.files[0]?.lines, lines([range(3)], [range(3, 4)]));
  assert.deepEqual(
    second?.stops.map((stop) => [stop.swaps, stop.places]),
    [
      [swaps, 1],
      [swaps, 3],
    ],
  );
  const counts = s.counts();
  // Git sees no change in it, only another name.
  counts.delete("src/old.ts");
  assert.deepEqual(sorted(countsIn(walkthrough)), sorted(counts.set("src/new.ts", 0)));

  const hidden = await walkOf(s.pr(), page, "?ws=hide");
  const run = stopsOf(hidden).find(({ title }) => title === "Run what is ours");
  assert.deepEqual(run?.files, [{ path: "src/run.ts", lines: lines([], [range(1), range(5)]) }]);
  assert.deepEqual(idsOf(hidden), idsOf(walkthrough));
});

void test("hiding whitespace makes no edit of a group out of a part of another", async (t) => {
  const group: Saved = {
    type: "add_stop",
    data: {
      part: 1,
      stops: [
        {
          kind: "same",
          title: "Another name",
          files: [line1("one.ts"), line1("two.ts")],
          swaps: [{ from: "foo", to: "bar" }],
          places: 2,
        },
      ],
    },
  };
  const s = await change(
    t,
    { "one.ts": text("foo();"), "two.ts": text("foo();", 'say("a b");') },
    [{ "one.ts": text("bar();"), "two.ts": text("bar();", 'say("ab");') }],
    writes(group),
  );
  const page = await s.page();
  await written(page);
  const two = { shown: [range(1, 2)], hidden: [range(1)] };
  for (const [query, left] of [
    ["", two.shown],
    ["?ws=hide", two.hidden],
  ] as const) {
    const [stop, unplaced] = stopsOf(await walkOf(s.pr(), page, query));
    const one = { ...line1("one.ts"), places: 1 };
    assert.deepEqual([stop?.places, stop?.files], [1, [one]], query);
    assert.deepEqual(unplaced?.files, [{ path: "two.ts", lines: lines([...left], [...left]) }]);
  }
});

/** A model that writes when the test says so, until it is stopped. */
const dictated = () => {
  const calling = Promise.withResolvers<ScriptedTurn["call"]>();
  const script: Script = async function* ({ call, signal }) {
    yield says("Reading.");
    calling.resolve(call);
    await aborted(signal);
  };
  return {
    script,
    says: async (saved: Saved) => await save(await calling.promise, saved),
  };
};

void test("what is written so far keeps its names as more comes, and only news is worked out", async (t) => {
  const model = dictated();
  const s = await change(t, terminalBase, [terminalHead], model.script);
  const page = await s.page();
  await page.start(ASKED);
  const now = () => walkOf(s.pr(), page);
  assert.equal(await read(s.pr(), page), null);

  await model.says(testing);
  const [untitled] = (await now()).parts;
  assert.deepEqual([untitled?.id, untitled?.title], ["part-1", "Another program lives"]);
  const { id: first } = untitled?.stops[0] ?? {};
  await model.says(timeline("Runs"));
  await model.says(thePart);
  await model.says(closing);
  await model.says({
    type: "add_picture",
    data: { ...timeline("").data, name: "Another", part: 1 },
  });
  const before = await now();
  assert.equal(before.parts[0]?.title, "Close only your own");
  assert.equal(before.parts[0]?.stops[0]?.id, first);

  // Drawn again, it is the same picture in the same place.
  await model.says(timeline("Runs on"));
  const after = await now();
  assert.deepEqual(idsOf(after), idsOf(before));
  assert.deepEqual(after.parts[0]?.pictures[0]?.drawing, timeline("Runs on").data.drawing);

  const session = s.session();
  const conversation = await ok<AiConversation>(await page.send("GET", `/${after.conversation}`));
  const scope = resolvedHeadScope(session);
  const again = { scope, mode: "shown", conversation, moves: null } as const;
  const spawned = recordGitSpawns(t);
  const { walkthrough } = await walkthroughFor(session, again);
  assert.equal((await walkthroughFor(session, again)).walkthrough, walkthrough, "the same one");
  assert.deepEqual(walkthrough, after);
  assert.deepEqual(spawned, []);
  await s.restart();
  // Cut by the restart, so no more is written in it.
  const { isWriting, ...rest } = after;
  assert.equal(isWriting, true);
  assert.deepEqual(await walkOf(s.pr(), await s.page()), rest);
});

void test("a new one takes the place of the one before with its first stop, for a page that does not hold on", async (t) => {
  const model = dictated();
  const old = writes(storyOf("The old one", "a.ts", [range(1)], [range(1)]));
  const s = await change(t, { "a.ts": text("0") }, [{ "a.ts": text("1") }], old, model.script);
  const page = await s.page();
  const first = await written(page);
  const second = await page.start(ASKED);
  const shown = async (query = "") => {
    const { conversation, isWriting } = await walkOf(s.pr(), page, query);
    return [conversation, isWriting];
  };
  assert.deepEqual(await shown(), [first, undefined]);
  await model.says(storyOf("The new one", "a.ts", [range(1)], [range(1)]));
  assert.deepEqual(await shown(), [second.conversation, true]);
  assert.deepEqual(await shown(`?of=${first}`), [first, undefined]);
  // Stopped by the reader, it still has its stop, and nobody writes on.
  await ok(await page.send("POST", `/${second.conversation}/turns/${second.turn}/stop`, {}));
  await recordsOf(await page.stream(second));
  assert.deepEqual(await shown(), [second.conversation, undefined]);
  // What was held on to may be deleted in another window.
  await ok(await page.send("DELETE", `/${first}`));
  assert.deepEqual(await shown(`?of=${first}`), [second.conversation, undefined]);
});

void test("one that ended before its first stop leaves the one before, or none", async (t) => {
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1") }],
    writes(storyOf("The old one", "a.ts", [range(1)], [range(1)])),
    // oxlint-disable-next-line require-yield -- it fails before it writes anything
    async function* () {
      throw new Error("No credit left.");
    },
  );
  const page = await s.page();
  const first = await written(page);
  const second = await written(page);
  assert.equal((await walkOf(s.pr(), page)).conversation, first);
  await ok(await page.send("DELETE", `/${first}`));
  assert.equal(await read(s.pr(), page), null);
  assert.equal(await read(s.pr(), page, `?of=${second}`), null);
});

void test("the conversations of one feature are deleted, and no other", async (t) => {
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1") }],
    writes(storyOf("One", "a.ts", [range(1)], [range(1)])),
    writes(storyOf("Two", "a.ts", [range(1)], [range(1)])),
  );
  const page = await s.page();
  await written(page);
  const last = await written(page);
  await ok(await page.send("DELETE", "?feature=ask"));
  assert.equal((await walkOf(s.pr(), page)).conversation, last);
  await ok(await page.send("DELETE", `?feature=${WALKTHROUGH}`));
  assert.equal(await read(s.pr(), page), null);
});

void test("the walkthroughs of one view are deleted, and those of no other", async (t) => {
  const story = (title: string) => writes(storyOf(title, "a.ts", [range(1)], [range(1)]));
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1") }, { "a.ts": text("2") }],
    story("The whole"),
    story("The whole again"),
    story("Since the first"),
    story("Both commits"),
  );
  const page = await s.page();
  const [first = "", second = ""] = s.oids;
  const views = [
    { asked: `since:${first.slice(0, 9)}`, shown: `since:${first}` },
    { asked: `${second}..${first}`, shown: `${first}..${second}` },
  ];
  await written(page);
  await written(page);
  for (const { asked, shown } of views) {
    const marks = await fetch(`${s.pr()}/marks?scope=${shown}`, { headers: page.headers });
    const { identity: resolution } = await ok<MarksPayload>(marks);
    await written(page, { scope: asked, resolution });
  }
  const left = async (): Promise<(string | null)[]> => {
    const listed = await page.send("GET", "");
    const { conversations } = await ok<{ conversations: AiConversation[] }>(listed);
    return conversations.map(({ scope }) => scope);
  };
  const [since, both] = views;
  assert.ok(since && both);
  assert.deepEqual(await left(), [null, null, since.shown, both.shown]);
  const of = (scope: string) => `?feature=${WALKTHROUGH}&scope=${scope}`;
  assert.equal((await page.send("DELETE", of("nonsense"))).status, 400);
  // Which one it was is not known any more, so it is not said that it is deleted.
  assert.equal((await page.send("DELETE", of("since:0000"))).status, 400);
  await ok(await page.send("DELETE", `?feature=ask&scope=head`));
  assert.equal((await left()).length, 4);
  await ok(await page.send("DELETE", of("head")));
  assert.deepEqual(await left(), [since.shown, both.shown]);
  await ok(await page.send("DELETE", of(both.asked)));
  assert.deepEqual(await left(), [since.shown]);
  await ok(await page.send("DELETE", of(since.asked)));
  assert.deepEqual(await left(), []);
  // Again, by a page that was not told: there is nothing to say about it.
  await ok(await page.send("DELETE", of(since.asked)));
});

void test("where a big change went is told once the moved code in it is known", async (t) => {
  const block = (name: string): string =>
    text(
      ...Array.from(
        { length: 12 },
        (_, nth) => `export const ${name}${String(nth)} = ${name}(${String(nth * 7)});`,
      ),
    );
  const small = Array.from({ length: 8 }, (_, nth) => `small-${String(nth)}.ts`);
  const s = await change(
    t,
    { "all.ts": block("alpha") + block("omega"), "bun.lock": text("a 1") },
    [
      {
        "all.ts": text("moved();"),
        "alpha.ts": block("alpha"),
        "omega.ts": block("omega"),
        "bun.lock": text("a 2"),
        ...Object.fromEntries(small.map((path) => [path, text("small();")])),
      },
    ],
    writes(storyOf("One small file", "small-0.ts", [], [range(1)])),
  );
  const page = await s.page();
  await written(page);
  assert.equal((await walkOf(s.pr(), page)).overall, null);
  /** Asks for the moved code as the page does, until all of it is known. */
  const findMoves = async (query = ""): Promise<void> => {
    for (let nth = 0; nth < 200; nth += 1) {
      const answer = await fetch(`${s.pr()}/moves${query}`, { headers: page.headers });
      if ((await ok<MovesResponse>(answer)).complete) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("the moved code is still being looked for");
  };
  await findMoves();
  const walkthrough = await walkOf(s.pr(), page);
  const rowsOf = ({ overall }: Walkthrough): string[] | undefined =>
    overall?.drawing.kind === "table"
      ? overall.drawing.rows.map((row) => row.map(({ text: said }) => said).join(" | "))
      : undefined;
  assert.deepEqual(rowsOf(walkthrough), [
    "Moved | all.ts to alpha.ts | 24",
    "Moved | all.ts to omega.ts | 24",
    "Lockfiles | 1 file | 2",
    "Left to read | 9 files | 9",
  ]);
  // With whitespace hidden the change is another one, whose moves nobody asked for yet.
  assert.equal((await walkOf(s.pr(), page, "?ws=hide")).overall, null);
  await findMoves("?ws=hide");
  assert.deepEqual(rowsOf(await walkOf(s.pr(), page, "?ws=hide")), rowsOf(walkthrough));
  await s.restart();
  assert.deepEqual(await walkOf(s.pr(), await s.page()), walkthrough);
});

void test("each view has its own walkthrough, the one last asked for", async (t) => {
  const stopOf = (title: string): Saved => ({
    type: "add_stop",
    data: { part: 1, stops: [{ kind: "story", title, files: [line1("a.ts")] }] },
  });
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1") }, { "a.ts": text("2") }],
    writes(stopOf("The whole")),
    writes(stopOf("The whole again")),
    writes(stopOf("One commit")),
  );
  const page = await s.page();
  const [scope = ""] = s.oids;
  const commit = `?scope=${scope}`;
  await written(page);
  const newer = await written(page);
  assert.equal(await read(s.pr(), page, commit), null);
  const resolution = page.session.identities?.commits[scope];
  await written(page, { scope, resolution });

  const whole = await walkOf(s.pr(), page);
  assert.equal(whole.conversation, newer);
  assert.deepEqual(outline(whole), [["story", "The whole again", "a.ts"]]);
  const one = await walkOf(s.pr(), page, commit);
  assert.deepEqual(outline(one), [["story", "One commit", "a.ts"]]);
  assert.deepEqual(one.revs, { left: s.base, right: scope });
});

void test("a page finds it however the scope was written, also once purr started again", async (t) => {
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1") }, { "a.ts": text("2") }],
    writes(storyOf("Since the first", "a.ts", [range(1)], [range(1)])),
    writes(storyOf("Both commits", "a.ts", [range(1)], [range(1)])),
  );
  const [first = "", second = ""] = s.oids;
  const page = await s.page();
  const views = [
    { asked: `since:${first.slice(0, 9)}`, shown: `since:${first}`, title: "Since the first" },
    { asked: `${second}..${first}`, shown: `${first}..${second}`, title: "Both commits" },
  ];
  for (const { asked, shown } of views) {
    const marks = await fetch(`${s.pr()}/marks?scope=${shown}`, { headers: page.headers });
    const { identity: resolution } = await ok<MarksPayload>(marks);
    await written(page, { scope: asked, resolution });
  }
  const isFound = async (now: Page): Promise<void> => {
    for (const { asked, shown, title } of views) {
      for (const scope of [shown, asked]) {
        const walkthrough = await walkOf(s.pr(), now, `?scope=${scope}`);
        assert.deepEqual(outline(walkthrough), [["story", title, "a.ts"]], scope);
      }
    }
    assert.equal(await read(s.pr(), now), null);
  };
  await isFound(page);
  await s.restart();
  await isFound(await s.page());
});

void test("a scope with a short commit id stays the one it was asked on after a push", async (t) => {
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1") }, { "a.ts": text("2") }],
    writes(storyOf("Since the first", "a.ts", [range(1)], [range(1)])),
  );
  const [first = ""] = s.oids;
  const [short, full] = [`since:${first.slice(0, 4)}`, `since:${first}`];
  const page = await s.page();
  const marks = await fetch(`${s.pr()}/marks?scope=${full}`, { headers: page.headers });
  const { identity: resolution } = await ok<MarksPayload>(marks);
  const id = await written(page, { scope: short, resolution });
  const saved = await ok<AiConversation>(await page.send("GET", `/${id}`));
  assert.equal(saved.scope, full);

  // Now it could be either of two commits, and then only another one.
  await s.push({ "b.ts": text("3") }, { like: first });
  const walkthrough = await walkOf(s.pr(), await s.page(), `?scope=${full}`);
  assert.deepEqual(outline(walkthrough), [
    ["story", "Since the first", "a.ts"],
    ["new", "New since this walkthrough", "b.ts"],
  ]);
  await s.push({ "a.ts": text("4") }, { like: first, isInstead: true });
  const [other = ""] = s.oids;
  assert.ok(other !== first && other.startsWith(first.slice(0, 4)));
  assert.equal(await read(s.pr(), await s.page(), `?scope=since:${other}`), null);
});

/** Marks all of the file at `path` reviewed, in all changes. */
const reviewOf = async (
  s: Pick<Awaited<ReturnType<typeof change>>, "pr" | "oids">,
  { headers }: Page,
  path: string,
): Promise<void> => {
  const expectedHead = s.oids.at(-1);
  const body = { path, commit: "head", reviewed: true, expectedHead, mode: "shown" };
  const init = { method: "POST", headers, body: JSON.stringify(body) };
  await ok(await fetch(`${s.pr()}/reviewed`, init));
};

void test("a push during the read is told, whether the read worked or not", async (t) => {
  const story = writes(storyOf("One commit", "a.ts", [range(1)], [range(1)]));
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1") }, { "a.ts": text("2") }],
    story,
  );
  const [first = "", second = ""] = s.oids;
  const page = await s.page();
  for (const scope of [first, second]) {
    await written(page, { scope, resolution: page.session.identities?.commits[scope] });
  }
  for (const [scope, exit] of [
    [first, 0],
    [second, 1],
  ] as const) {
    const now = await s.page();
    const held = heldDiff(t, scope, exit);
    const reading = ask(s.pr(), now, `${now.at}&scope=${scope}`);
    await held.reached;
    await s.push({ "b.ts": text(`Push ${String(s.oids.length)}.`) });
    held.release();
    await refusedAs(await reading, 409, "snapshot-changed");
  }
});

void test("what is still open is there when its file has left the diff", async (t) => {
  const NEW = "src/new.ts";
  const s = await change(
    t,
    { "a.ts": text("0") },
    [{ "a.ts": text("1"), [NEW]: text("one();", "two();") }],
    writes(storyOf("All", "a.ts", [range(1)], [range(1)])),
  );
  const page = await s.page();
  await written(page);
  await reviewOf(s, page, NEW);
  await reviewOf(s, page, "a.ts");
  assert.equal((await walkOf(s.pr(), page)).last[0]?.kind, "unplaced");
  await s.push({ [NEW]: null });

  const now = await s.page();
  const { last } = await walkOf(s.pr(), now);
  // What a page marks it by: the review it was in, and its lines there.
  const { changedSinceReview: entries } = now.session.summary;
  assert.deepEqual(last, [
    {
      id: "outstanding",
      kind: "outstanding",
      title: "Still open from your last review",
      files: [{ path: NEW, lines: lines([], []), open: entries }],
    },
  ]);
  assert.deepEqual(
    [entries[0]?.headPath, entries[0]?.groups[0]?.since],
    [null, `since:${s.oids[0]}`],
  );

  // Seen by the page of before, it is gone from the next answer.
  const [group] = entries[0]?.groups ?? [];
  const changes = [{ path: NEW, side: "LEFT", start: 1, end: 2, on: true }];
  const [expectedBase, expectedHead] = s.oids;
  const marked = await fetch(`${s.pr()}/marks/batch`, {
    method: "POST",
    headers: now.headers,
    body: JSON.stringify({
      scope: group?.since,
      expectedBase,
      expectedHead,
      changes,
      mode: "shown",
    }),
  });
  await ok(marked);
  assert.deepEqual((await walkOf(s.pr(), now)).last, []);
});

void test("a line of one file is never taken for one of the file git pairs with it now", async (t) => {
  const code = (name: string): string[] =>
    Array.from({ length: 12 }, (_, nth) => `${name}(${String(nth)}, "${name.repeat(3)}");`);
  const [one, two] = [code("alpha"), code("omega")];
  const sentence = { say: "It calls last().", at: at("c.ts", 10) };
  const s = await change(
    t,
    { "a.ts": text(...one), "b.ts": text(...two) },
    [{ "a.ts": null, "b.ts": null, "c.ts": text(...one.slice(0, 9), "last();", ...one.slice(10)) }],
    writes({
      type: "add_stop",
      data: {
        part: 1,
        stops: [
          {
            kind: "story",
            title: "Calls last",
            files: [{ path: "c.ts", lines: lines([range(10)], [range(10)]), sentence }],
          },
        ],
      },
    }),
  );
  const page = await s.page();
  await written(page);
  const [stop] = (await walkOf(s.pr(), page)).parts[0]?.stops ?? [];
  assert.deepEqual(stop?.files, [
    { path: "c.ts", lines: lines([range(10)], [range(10)]), sentence },
  ]);

  await s.push({ "c.ts": text(...two.slice(0, 9), "last();", ...two.slice(10)) });
  const after = await walkOf(s.pr(), await s.page());
  // The line it took out is one of a.ts, and the one it added is there still. No line of b.ts is.
  assert.deepEqual(outline(after), [
    ["story", "Calls last", "a.ts", "c.ts"],
    ["new", "New since this walkthrough", "a.ts", "c.ts"],
  ]);
  assert.deepEqual(after.parts[0]?.stops[0]?.files, [
    { path: "a.ts", lines: lines([range(10)], []) },
    { path: "c.ts", lines: lines([], [range(10)]), sentence },
  ]);
});

for (const [what, tenth, next] of [
  ["its line is another", "omega", "push"],
  ["its line is the same", "alpha", "push"],
  ["the one before is back", "alpha", "back"],
  ["the base is another", "alpha", "rebase"],
  ["the base edited it", "alpha", "edited"],
] as const) {
  void test(`what is said of an old file is said of the same one when git pairs another, also when ${what}`, async (t) => {
    const code = (name: string, last = name): string[] =>
      Array.from({ length: 12 }, (_, nth) => {
        const its = nth === 9 ? last : name;
        return `${its}(${String(nth)}, "${its.repeat(3)}");`;
      });
    const [one, two] = [code("alpha"), code("omega", tenth)];
    const like = (its: string[]): string => text(...its.slice(0, 9), "last();", ...its.slice(10));
    const s = await change(
      t,
      { "main.ts": text("main();"), "a.ts": text(...one), "b.ts": text(...two) },
      [{ "a.ts": null, "b.ts": null, "c.ts": like(one) }],
      writes(
        storyWith("Calls last", [
          {
            path: "c.ts",
            lines: lines([range(10)], [range(10)]),
            sentence: { say: "It was this.", at: at("a.ts", 10, 10, "before") },
            check: { ask: "Is two there?", at: at("a.ts", 2, 2, "before") },
          },
        ]),
      ),
    );
    await written(await s.page());
    const paired = { "c.ts": like(two) };
    // The base has the file still, and the change leaves it alone: one more line, after the others.
    const longer = { "a.ts": text(...one, "more();") };
    if (next === "rebase") await rewritten(s, {}, { "a.ts": null, "b.ts": null, ...paired });
    else if (next === "edited") await rewritten(s, longer, { "b.ts": null, ...paired });
    else await s.push(next === "back" ? { ...paired, "a.ts": text(...one) } : paired);
    const { parts, push } = await walkOf(s.pr(), await s.page());
    const said = parts[0]?.stops[0]?.files.flatMap(({ sentence, check }) => [
      sentence ?? [],
      check ?? [],
    ]);
    assert.deepEqual(
      said?.flat().map(({ at: place }) => place),
      [at("a.ts", 10, 10, "before"), at("a.ts", 2, 2, "before")],
    );
    assert.equal(push?.gone, 0);
  });
}

void test("what is said of a file the base has no more is gone, whatever the change pairs since", async (t) => {
  const code = (name: string, tenth = "  return false;"): string =>
    text(
      ...Array.from({ length: 12 }, (_, nth) => (nth === 9 ? tenth : `${name}(${String(nth)});`)),
    );
  const s = await change(
    t,
    { "main.ts": text("main();"), "a.ts": code("alpha"), "b.ts": code("omega") },
    [{ "a.ts": null, "b.ts": null, "c.ts": code("alpha", "last();"), "d.ts": text("one();") }],
    writes(
      storyWith("Calls one", [
        {
          path: "d.ts",
          lines: lines([], [range(1)]),
          sentence: { say: "Alpha returns false.", at: at("a.ts", 10, 10, "before") },
          check: { ask: "Is two there?", at: at("a.ts", 2, 2, "before") },
        },
      ]),
    ),
  );
  await written(await s.page());
  await rewritten(
    s,
    { "a.ts": null },
    { "b.ts": null, "c.ts": code("omega", "last();"), "d.ts": text("one();") },
  );
  const { parts, push } = await walkOf(s.pr(), await s.page());
  assert.deepEqual(parts[0]?.stops[0]?.files, [{ path: "d.ts", lines: lines([], [range(1)]) }]);
  assert.equal(push?.gone, 2);
});

void test("a claim on lines a push took back is not one on the file's new mode", async (t) => {
  const [before, after] = [text("one();"), text("two();")];
  const s = await change(
    t,
    { "run.sh": before },
    [{ "run.sh": after }, { "run.sh": { chmod: "+x" } }],
    writes(storyOf("Runs two", "run.sh", [range(1)], [range(1)])),
  );
  const page = await s.page();
  await written(page);
  assert.equal((await walkOf(s.pr(), page)).parts.length, 1);
  // It has no line in the diff then, or none that is on screen.
  for (const [now, query] of [
    [before, ""],
    [`  ${before}`, "?ws=hide"],
  ] as const) {
    await s.push({ "run.sh": now });
    const { parts, last } = await walkOf(s.pr(), await s.page(), query);
    assert.deepEqual(parts, []);
    assert.deepEqual(last[0]?.files, [{ path: "run.sh", lines: lines([], []), isLineless: true }]);
  }
});

void test("after a push, what was said of lines that are gone is gone, and the rest stands", async (t) => {
  const saved = [thePart, closing, timeline("Runs"), testing];
  const s = await change(t, terminalBase, [terminalHead], writes(...saved));
  const old = await s.page();
  await written(old);
  const before = await walkOf(s.pr(), old);
  const review = (page: Page) => reviewOf(s, page, TERMINAL);
  await review(old);

  await s.push({
    [TERMINAL]: text(
      "export const close = async (terminal) => {",
      "  if (await isOurs(terminal)) kill(terminal.pid);",
      "  terminals.delete(terminal.id);",
      "};",
    ),
  });
  await refusedAs(await ask(s.pr(), old, old.at), 409, "snapshot-changed");
  const page = await s.page();
  const after = await walkOf(s.pr(), page, page.at);
  assert.equal(after.conversation, before.conversation);
  assert.deepEqual(after.revs, { left: s.base, right: s.oids[1] });
  assert.deepEqual(outline(after), [
    ["story", "Look who has the number now", TERMINAL],
    ["story", "Another program lives", TERMINAL_TEST],
    ["outstanding", "Still open from your last review", TERMINAL],
    ["new", "New since this walkthrough", TERMINAL],
    ["unplaced", "Unplaced changes", "README.md"],
    ["rest", "Lockfiles", "bun.lock"],
  ]);
  assert.deepEqual(after.parts[0]?.stops[0]?.files, [
    { path: TERMINAL, lines: lines([range(1, 2)], [range(1)]) },
  ]);
  assert.equal(before.push, null);
  // Its sentence and its check are gone, and what the picture opened.
  assert.deepEqual(after.push, { added: 1, gone: 2, old: 1 });
  assert.deepEqual(after.parts[0]?.stops[1], before.parts[0]?.stops[1]);
  assert.deepEqual(sorted(countsIn(after)), sorted(s.counts()));
  const [picture] = after.parts[0]?.pictures ?? [];
  assert.ok(picture?.drawing.kind === "timeline");
  assert.deepEqual(
    picture.drawing.spans.map((span) => [span.text, span.at?.[0]?.path, span.isOld]),
    [
      ["Runs", undefined, true],
      ["Lives", TERMINAL_TEST, undefined],
      ["Is ended", undefined, undefined],
    ],
  );

  await review(page);
  const { last } = await walkOf(s.pr(), page);
  assert.deepEqual(
    last.map(({ kind }) => kind),
    ["new", "unplaced", "rest"],
  );
});

/** Marks exactly the lines of `stop` reviewed. */
const markStop = async (
  s: Pick<Awaited<ReturnType<typeof change>>, "pr" | "oids" | "base">,
  { headers }: Page,
  stop: WalkStop,
): Promise<void> => {
  const changes = stop.files.flatMap(({ path, lines: { before, after } }) => [
    ...before.map((one) => ({ path, side: "LEFT", ...one, on: true })),
    ...after.map((one) => ({ path, side: "RIGHT", ...one, on: true })),
  ]);
  const view = { expectedBase: s.base, expectedHead: s.oids.at(-1), mode: "shown" };
  const body = JSON.stringify({ scope: "head", ...view, changes });
  await ok(await fetch(`${s.pr()}/marks/batch`, { method: "POST", headers, body }));
};

const numbersOf = (ranges: readonly LineRange[]): number[] =>
  ranges.flatMap(({ start, end }) =>
    Array.from({ length: end - start + 1 }, (_, nth) => start + nth),
  );

/** Asserts that what is reviewed is what `stops` have, line by line. */
const isAllThatIsReviewed = async (
  s: Pick<Awaited<ReturnType<typeof change>>, "pr">,
  { headers }: Page,
  stops: readonly WalkStop[],
): Promise<void> => {
  const { coverage } = await ok<MarksPayload>(
    await fetch(`${s.pr()}/marks?scope=head`, { headers }),
  );
  const reviewed = Object.entries(coverage).flatMap(([path, { oldLines, newLines }]) =>
    oldLines.length + newLines.length > 0 ? [[path, oldLines, newLines]] : [],
  );
  const byPath = Map.groupBy(
    stops.flatMap(({ files }) => files),
    ({ path }) => path,
  );
  const inOrder = (numbers: number[]): number[] => numbers.toSorted((one, other) => one - other);
  const theirs = [...byPath].map(([path, its]) => [
    path,
    inOrder(its.flatMap((file) => numbersOf(file.lines.before))),
    inOrder(its.flatMap((file) => numbersOf(file.lines.after))),
  ]);
  const byName = (rows: unknown[][]) =>
    rows.toSorted(([one], [other]) => String(one).localeCompare(String(other)));
  assert.deepEqual(byName(theirs), byName(reviewed));
};

const tenLines = (name: string): string[] =>
  Array.from({ length: 10 }, (_, nth) => `${name}(${String(nth + 1)});`);
/** `tenLines(name)` with some of them, by their numbers, others now; null for none. */
const but = (name: string, changed: Record<number, string | null>): string =>
  text(
    ...tenLines(name).flatMap((line, nth) => {
      const now = changed[nth + 1];
      return now === undefined ? [line] : (now ?? []);
    }),
  );

const pushBase: Commit = {
  "keep.ts": text(...tenLines("keep")),
  "move.ts": text(...tenLines("move")),
  "drop.ts": text("drop();"),
  "main.ts": text(...tenLines("main")),
};
const pushHead: Commit = {
  "keep.ts": but("keep", { 3: "three();", 8: "eight();" }),
  "move.ts": but("move", { 5: "five();" }),
  "drop.ts": text("dropped();"),
};
const wholeStop: Saved = {
  type: "add_stop",
  data: {
    part: 1,
    stops: [
      {
        kind: "story",
        title: "Three files",
        files: [
          {
            path: "keep.ts",
            lines: lines([range(3), range(8)], [range(3), range(8)]),
            look: at("keep.ts", 8),
            sentence: { say: "Eight is new.", at: at("keep.ts", 8) },
            check: { ask: "Does main() care?", at: at("main.ts", 10) },
          },
          {
            path: "move.ts",
            lines: lines([range(5)], [range(5)]),
            sentence: { say: "Five is new.", at: at("move.ts", 4, 6) },
          },
          { path: "drop.ts", lines: lines([range(1)], [range(1)]) },
        ],
      },
    ],
  },
};

void test("after a push, lines stay in their stops with their marks, wherever they went", async (t) => {
  const s = await change(t, pushBase, [pushHead], writes(wholeStop));
  const old = await s.page();
  await written(old);
  const [stop] = stopsOf(await walkOf(s.pr(), old));
  assert.ok(stop);
  await markStop(s, old, stop);
  await isAllThatIsReviewed(s, old, [stop]);

  // One file with a line more above, one renamed, one edited again, one not changed any more.
  await s.push({
    "keep.ts": `// Says why.\n${but("keep", { 3: "THREE();", 8: "eight();" })}`,
    "move.ts": null,
    "moved.ts": but("move", { 5: "five();" }),
    "drop.ts": text("drop();"),
    "fresh.ts": text("fresh();"),
  });
  const page = await s.page();
  const after = await walkOf(s.pr(), page);
  assert.deepEqual(after.parts[0]?.stops, [
    {
      id: stop.id,
      kind: "story",
      title: "Three files",
      files: [
        {
          path: "keep.ts",
          lines: lines([range(3), range(8)], [range(9)]),
          sentence: { say: "Eight is new.", at: at("keep.ts", 9), isOld: true },
          check: { ask: "Does main() care?", at: at("main.ts", 10), isOld: true },
        },
        {
          path: "moved.ts",
          lines: lines([range(5)], [range(5)]),
          sentence: { say: "Five is new.", at: at("moved.ts", 4, 6) },
        },
      ],
    },
  ]);
  assert.equal(after.last[0]?.kind, "outstanding");
  assert.deepEqual(after.last.slice(1), [
    {
      id: `new-${after.conversation}`,
      kind: "new",
      title: "New since this walkthrough",
      files: [
        { path: "fresh.ts", lines: lines([], [range(1)]) },
        { path: "keep.ts", lines: lines([], [range(1), range(4)]) },
      ],
    },
  ]);
  assert.deepEqual(after.push, { added: 3, gone: 0, old: 2 });
  await isAllThatIsReviewed(s, page, after.parts[0]?.stops ?? []);
});

/** The number of the first piece of `path` in what the model was asked. */
const pieceOf = (prompt: string, path: string): { piece: number }[] => {
  const [, piece] = new RegExp(`^== ${path}\\b.*\\n\\[piece (\\d+)`, "m").exec(prompt) ?? [];
  assert.ok(piece, `no piece of ${path} in ${prompt}`);
  return [{ piece: Number(piece) }];
};

const stopOf = (prompt: string, title: string, of: number, ...paths: string[]) => ({
  part: of,
  title,
  files: paths.map((path) => ({ path, pieces: pieceOf(prompt, path) })),
});

/** What purr asks a model, of which nothing is checked that it saves. */
const unchecked: Feature = { ...realFeature, results: walkFeature.results };

/** The walkthrough of `pushHead`, by a model with the tools of a real one. */
const walksThrough: Script = async function* ({ call, prompt }) {
  const saved = [
    await call("add_part", { part: 1, title: "Words for numbers", problem: "They were digits." }),
    await call("add_stop", stopOf(prompt, "Eight is a word", 1, "keep.ts", "move.ts")),
    await call("add_stop", stopOf(prompt, "It is dropped", 1, "drop.ts")),
  ];
  for (const { refused, text: why } of saved) assert.equal(refused, false, why);
  yield says("done");
};

const freshPush: Commit = { "fresh.ts": text("fresh();"), "other.ts": text("other();") };

/** Asks what is new since `after`, in the view on screen. */
const NEW = (after: string) => ({ feature: WALKTHROUGH, subject: { about: "new", after } });

const ALL = { feature: WALKTHROUGH, subject: { about: "all" } };

void test("what is new after a push gets stops of its own, and nothing else is another", async (t) => {
  const refusals: string[] = [];
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    async function* ({ call, prompt }) {
      const { refused, text: why } = await call("add_part", {
        part: 1,
        title: "Everything is new",
        problem: "It was old.",
      });
      if (refused) refusals.push(why);
      await call("add_stop", stopOf(prompt, "Fresh is called", 1, "fresh.ts"));
      await call("add_part", { part: 2, title: "Another thing", problem: "There was none." });
      await call("add_stop", stopOf(prompt, "Other is called", 2, "other.ts"));
      yield says("done");
    },
  );
  const old = await s.page();
  const first = await written(old, ALL);
  const [one] = stopsOf(await walkOf(s.pr(), old));
  assert.ok(one);
  await markStop(s, old, one);

  await s.push(freshPush);
  const page = await s.page();
  const pushed = await walkOf(s.pr(), page);
  assert.equal(pushed.push?.added, 2);
  const second = await written(page, NEW(first));
  const after = await walkOf(s.pr(), page);
  assert.deepEqual([pushed.id, after.id, after.conversation], [first, first, second]);
  assert.equal(after.push, null, "it is about the versions on screen");
  const [part, another] = after.parts;
  const had = pushed.parts[0]?.stops ?? [];
  assert.equal(had.length, 2);
  assert.deepEqual(part?.stops.slice(0, 2), had, "what was there is as it was");
  assert.deepEqual([part?.title, part?.problem], ["Words for numbers", "They were digits."]);
  assert.deepEqual(
    [part?.stops.slice(2), another?.stops].map((stops) => stops?.map(({ title }) => title)),
    [["Fresh is called"], ["Other is called"]],
  );
  assert.ok(!after.last.some(({ kind }) => kind === "new" || kind === "unplaced"));
  const ids = stopsOf(after).map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length, "no stop has the name of another");
  assert.deepEqual(
    stopsOf(after)
      .filter(({ isNew }) => isNew)
      .map(({ title }) => title),
    ["Fresh is called", "Other is called"],
  );
  assert.match(refusals.join(), /Part 1 was there before the push, and keeps its title/);
  await isAllThatIsReviewed(s, page, [one]);

  const prompt = s.ai.prompts[1] ?? "";
  assert.match(prompt, /- stop: Eight is a word\n- stop: It is dropped\n/);
  assert.match(prompt, /^\+1\tfresh\(\);$/m);
  assert.doesNotMatch(prompt, /eight\(\)|dropped\(\)/, "a stop has these");

  // It is a walkthrough like any other: found once purr starts again, and pushed to again.
  await s.restart();
  assert.deepEqual(await walkOf(s.pr(), await s.page()), after);
  await s.push({ "last.ts": text("last();") });
  const later = await walkOf(s.pr(), await s.page());
  assert.deepEqual(later.parts, after.parts);
  assert.equal(later.push?.added, 1);
});

void test("what was said of lines a push changed is still from before it, in the next one too", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    async function* ({ call, prompt }) {
      const { files, ...stop } = stopOf(prompt, "Eight is a word", 1, "keep.ts");
      const sentence = { say: "Both are words.", at: at("keep.ts", 2, 9) };
      const its = files.map((file) => ({ ...file, sentence }));
      const { refused, text: why } = await call("add_stop", { ...stop, files: its });
      assert.equal(refused, false, why);
      await call("add_part", { part: 2, title: "Another thing", problem: "It was there." });
      await call("add_stop", stopOf(prompt, "It is dropped", 2, "drop.ts"));
      yield says("done");
    },
    async function* () {
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push({
    "keep.ts": but("keep", { 3: "THREE();", 8: "eight();" }),
    "drop.ts": text("drop();"),
  });
  const page = await s.page();
  const sentenceIn = ({ parts }: Walkthrough) => parts[0]?.stops[0]?.files[0]?.sentence;
  const pushed = sentenceIn(await walkOf(s.pr(), page));
  assert.equal(pushed?.isOld, true);
  await written(page, NEW(first));
  const after = await walkOf(s.pr(), page);
  assert.equal(after.push, null);
  assert.deepEqual(sentenceIn(after), pushed);
  assert.doesNotMatch(
    s.ai.prompts[1] ?? "",
    /Another thing|It is dropped/,
    "nothing of it is left",
  );
});

void test("what is new is written once: nobody goes on from a walkthrough that was gone on with", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Second", 1, "fresh.ts"));
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push(freshPush);
  const page = await s.page();
  await written(page, NEW(first));
  const after = await walkOf(s.pr(), page);
  await refusedAs(
    await page.send("POST", page.at, page.asking(NEW(first))),
    409,
    "ai-view-changed",
  );
  assert.equal(s.ai.prompts.length, 2, "no model was asked");
  assert.deepEqual(await walkOf(s.pr(), page), after);
});

void test("a walkthrough is where it was last gone on with, whatever else is asked in it", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Fresh", 1, "fresh.ts"));
      yield says("done");
    },
  );
  const old = await s.page();
  const asked = old.asking(ALL);
  const begun = await ok<AiStarted>(await old.send("POST", old.at, asked));
  await recordsOf(await old.stream(begun));
  const first = begun.conversation;
  await s.push(freshPush);
  const second = await written(await s.page(), NEW(first));
  const isSecond = async (page: Page): Promise<void> => {
    for (const query of ["", `?of=${first}`]) {
      const { id, conversation } = await walkOf(s.pr(), page, query);
      assert.deepEqual({ id, conversation }, { id: first, conversation: second }, query);
    }
  };
  const staysSecond = async (page: Page): Promise<void> => {
    await isSecond(page);
    // Another window still shows the first, and asks it to go on.
    for (const more of [{ text: "Go on" }, { goOn: begun.turn }, { moreOn: begun.turn }]) {
      const reply = { start: randomUUID(), ...more };
      await refusedAs(
        await page.send("POST", `/${first}/turns${page.at}`, reply),
        409,
        "ai-view-changed",
      );
    }
    await isSecond(page);
    // The very start that began it is answered as it was, which is a use of it.
    assert.deepEqual(await ok<AiStarted>(await page.send("POST", old.at, asked)), begun);
    await isSecond(page);
    await refusedAs(
      await page.send("POST", page.at, page.asking(NEW(first))),
      409,
      "ai-view-changed",
    );
  };
  await staysSecond(await s.page());
  await s.restart();
  await staysSecond(await s.page());
  assert.equal(s.ai.prompts.length, 2, "no model was asked again");
});

void test("a walkthrough stays where it is when one in the middle of it was deleted", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Second", 1, "fresh.ts"));
      yield says("done");
    },
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Third", 1, "third.ts"));
      yield says("done");
    },
  );
  const old = await s.page();
  const asked = old.asking(ALL);
  const begun = await ok<AiStarted>(await old.send("POST", old.at, asked));
  await recordsOf(await old.stream(begun));
  const first = begun.conversation;
  await s.push(freshPush);
  const second = await written(await s.page(), NEW(first));
  await s.push({ "third.ts": text("third();") });
  const third = await written(await s.page(), NEW(second));
  await ok(await (await s.page()).send("DELETE", `/${second}`));
  await s.restart();
  const page = await s.page();
  // A use of the first, which makes it the last one used.
  assert.deepEqual(await ok<AiStarted>(await page.send("POST", old.at, asked)), begun);
  for (const query of ["", `?of=${first}`]) {
    const { id, conversation, isOlder } = await walkOf(s.pr(), page, query);
    assert.deepEqual([id, conversation, isOlder], [first, third, undefined], query);
  }
  await refusedAs(
    await page.send("POST", page.at, page.asking(NEW(first))),
    409,
    "ai-view-changed",
  );
  assert.equal(s.ai.prompts.length, 3);
});

void test("a reader who holds on to one of two is given what is new in it, and in no other", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    walksThrough,
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Fresh is called", 1, "fresh.ts"));
      yield says("done");
    },
    async function* () {
      yield says("done");
    },
  );
  const old = await s.page();
  const first = await written(old, ALL);
  const other = await written(old, ALL);
  await s.push(freshPush);
  const page = await s.page();
  const named = async (query: string) => {
    const { id, conversation } = await walkOf(s.pr(), page, query);
    return { id, conversation };
  };
  assert.deepEqual(await named(`?of=${first}`), { id: first, conversation: first });
  // The other was asked for later, and is no reason to refuse this one.
  const second = await written(page, NEW(first));
  assert.deepEqual(await named(`?of=${first}`), { id: first, conversation: second });
  assert.deepEqual(await named(`?of=${other}`), { id: other, conversation: other });
  const third = await written(page, NEW(other));
  assert.deepEqual(await named(`?of=${first}`), { id: first, conversation: second });
  assert.deepEqual(await named(`?of=${other}`), { id: other, conversation: third });
  assert.deepEqual(await named(""), { id: other, conversation: third });
  await refusedAs(
    await page.send("POST", page.at, page.asking(NEW(first))),
    409,
    "ai-view-changed",
  );
});

void test("a walkthrough is the same one also when a push leaves none of its stops", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    async function* ({ call, prompt }) {
      const said = await call("add_stop", stopOf(prompt, "Fresh", 1, "fresh.ts"));
      assert.equal(said.refused, false, said.text);
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push({ ...pushBase, "fresh.ts": text("fresh();") });
  const page = await s.page();
  const named = async (): Promise<string[]> => {
    const { id, conversation, parts } = await walkOf(s.pr(), await s.page());
    return [id, conversation, ...parts.flatMap(({ stops }) => stops.map(({ title }) => title))];
  };
  assert.deepEqual(await named(), [first, first]);
  const second = await written(page, NEW(first));
  assert.doesNotMatch(s.ai.prompts[1] ?? "", /<saved>/, "nothing is left to go on from");
  assert.deepEqual(await named(), [first, second, "Fresh"]);
  await s.restart();
  assert.deepEqual(await named(), [first, second, "Fresh"]);
  const again = await s.page();
  await refusedAs(
    await again.send("POST", again.at, again.asking(NEW(first))),
    409,
    "ai-view-changed",
  );
});

void test("one walkthrough of a view is written at a time, whichever way it is asked for", async (t) => {
  // oxlint-disable-next-line require-yield -- it is stopped before it says anything
  const runs: Script = async function* ({ signal }) {
    await aborted(signal);
  };
  const scripts = [walksThrough, ...Array.from({ length: 5 }, () => runs)];
  const s = await changeFor(t, realFeature, pushBase, [pushHead], ...scripts);
  const first = await written(await s.page(), ALL);
  await s.push(freshPush);
  const page = await s.page();
  const stop = async ({ conversation, turn }: AiStarted): Promise<void> => {
    await ok(await page.send("POST", `/${conversation}/turns/${turn}/stop`, {}));
    await recordsOf(await page.stream({ conversation, turn }));
  };
  const begin = (changes: object) => page.send("POST", page.at, page.asking(changes));

  // Of two windows that ask at the same moment, one gets it.
  const both = await Promise.all([begin(ALL), begin(NEW(first))]);
  const [won, lost] = both.toSorted((one, other) => one.status - other.status);
  assert.deepEqual([won?.status, lost?.status], [200, 409]);
  const { error } = await json<{ error: string }>(lost!);
  assert.match(error, /being written already. Wait until it is done, or stop it/);
  await stop(await ok<AiStarted>(won!));

  const stopped = await page.start(ALL);
  await stop(stopped);
  const running = await page.start(ALL);
  await refusedAs(await begin(NEW(first)), 409, "ai-turn-running");
  const goOn = { start: randomUUID(), goOn: stopped.turn };
  const further = `/${stopped.conversation}/turns${page.at}`;
  await refusedAs(await page.send("POST", further, goOn), 409, "ai-turn-running");
  // Another view has its own.
  const [scope = ""] = s.oids;
  const resolution = page.session.identities?.commits[scope];
  await stop(await page.start({ ...ALL, scope, resolution }));
  await stop(running);
  await ok(await page.send("POST", further, goOn));
});

void test("what is new is not told after a walkthrough that is gone on with meanwhile", async (t) => {
  const copied = { begins: Promise.withResolvers<void>(), ends: Promise.withResolvers<void>() };
  const reached = Promise.withResolvers<void>();
  /** Waits right before and right after what was saved is copied. */
  const paused: Feature = {
    ...realFeature,
    read: (raw) => {
      const real = realFeature.read(raw);
      const begin: typeof real.begin = (context, question) => {
        const carried: typeof context.carried = async (of) => {
          reached.resolve();
          await copied.begins.promise;
          const its = await context.carried(of);
          await copied.ends.promise;
          return its;
        };
        return real.begin({ ...context, carried }, question);
      };
      return { ...real, begin };
    },
  };
  const going = { begins: Promise.withResolvers<void>(), ends: Promise.withResolvers<void>() };
  const s = await changeFor(
    t,
    paused,
    pushBase,
    [pushHead],
    async function* ({ call, prompt, signal }) {
      await call("add_part", { part: 1, title: "Numbers", problem: "They were digits." });
      await call("add_stop", stopOf(prompt, "Eight is a word", 1, "keep.ts", "move.ts"));
      yield says("so far");
      await aborted(signal);
    },
    async function* ({ call, prompt }) {
      going.begins.resolve();
      await going.ends.promise;
      await call("add_stop", stopOf(prompt, "It is dropped", 1, "drop.ts"));
      yield says("done");
    },
  );
  const first = await s.page();
  const started = await first.start(ALL);
  const isSaved = async () => (await walkOf(s.pr(), first)).parts.length > 0;
  for (let nth = 0; !(await isSaved().catch(() => false)); nth += 1) {
    assert.ok(nth < 200, "timed out waiting for the first stop");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const turns = `/${started.conversation}/turns`;
  await ok(await first.send("POST", `${turns}/${started.turn}/stop`, {}));
  await recordsOf(await first.stream(started));
  await s.push(freshPush);

  const page = await s.page();
  const asking = page.send("POST", page.at, page.asking(NEW(started.conversation)));
  await reached.promise;
  const goOn = { start: randomUUID(), goOn: started.turn };
  const further = await ok<AiStarted>(await page.send("POST", `${turns}${page.at}`, goOn));
  await going.begins.promise;
  copied.begins.resolve();
  // Copied or refused by now: only then it ends.
  await Promise.race([asking, new Promise((resolve) => setTimeout(resolve, 300))]);
  going.ends.resolve();
  await recordsOf(await page.stream(further));
  copied.ends.resolve();
  await refusedAs(await asking, 409, "ai-turn-running");
  assert.equal(s.ai.prompts.length, 2, "nobody was asked about what is new");
  const { parts, conversation } = await walkOf(s.pr(), page);
  assert.equal(conversation, started.conversation);
  assert.deepEqual(
    parts[0]?.stops.map(({ title }) => title),
    ["Eight is a word", "It is dropped"],
  );
});

void test("the list says which walkthroughs have something to go to, without opening them", async (t) => {
  // oxlint-disable-next-line require-yield -- it fails before it says anything
  const fails: Script = async function* () {
    throw new Error("The model is down");
  };
  // oxlint-disable-next-line require-yield -- it is stopped before it says anything
  const runs: Script = async function* ({ signal }) {
    await aborted(signal);
  };
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    fails,
    runs,
    fails,
    walksThrough,
  );
  const page = await s.page();
  const first = await written(page, ALL);
  const empty = await written(page, ALL);
  const stopped = await page.start(ALL);
  const listed = async () => {
    const now = await s.page();
    const { conversations } = await ok<AiConversationsPayload>(await now.send("GET", ""));
    for (const { turn } of conversations) assert.notEqual(turn, "");
    return Object.fromEntries(conversations.map(({ id, hasContent }) => [id, hasContent]));
  };
  /** Runs `use` while no whole conversation can be read. */
  const closed = async (use: () => Promise<void>): Promise<void> => {
    const files = readdirSync(s.stateDirectory(), { recursive: true, encoding: "utf8" })
      .filter((name) => /conversations.*[0-9a-f]{12}\.json$/.test(name))
      .map((name) => join(s.stateDirectory(), name));
    assert.ok(files.length > 0);
    for (const file of files) chmodSync(file, 0);
    try {
      await use();
    } finally {
      for (const file of files) chmodSync(file, 0o600);
    }
  };
  const turns = `/${stopped.conversation}/turns`;
  assert.deepEqual(await listed(), {
    [first]: true,
    [empty]: false,
    [stopped.conversation]: undefined,
  });
  await ok(await page.send("POST", `${turns}/${stopped.turn}/stop`, {}));
  await recordsOf(await page.stream(stopped));
  await s.push(freshPush);
  // What tells the news of one stands for all of it.
  const news = await written(await s.page(), NEW(first));
  const all = { [first]: true, [empty]: false, [stopped.conversation]: false, [news]: true };
  assert.deepEqual(await listed(), all);
  await s.restart();
  await closed(async () => assert.deepEqual(await listed(), all));

  // Gone on with, the empty one gets its stops.
  const now = await s.page();
  const goOn = { start: randomUUID(), goOn: stopped.turn };
  await recordsOf(
    await now.stream(await ok<AiStarted>(await now.send("POST", `${turns}${now.at}`, goOn))),
  );
  const filled = { ...all, [stopped.conversation]: true };
  assert.deepEqual(await listed(), filled);
  await s.restart();
  await closed(async () => assert.deepEqual(await listed(), filled));
});

/**
 * Makes conversation `id` one that could not be read: `head`, or what a purr wrote that did not say
 * all yet, is no head of its file, and that does not open until the answer is called.
 */
const shut = (stateDirectory: string, id: string, head?: string): (() => void) => {
  const names = readdirSync(stateDirectory, { recursive: true, encoding: "utf8" });
  const pathOf = (name: string): string =>
    join(stateDirectory, names.find((one) => one.endsWith(name)) ?? assert.fail(name));
  const headAt = pathOf(`${id}.head.json`);
  const { content, ...rest } = JSON.parse(readFileSync(headAt, "utf8"));
  assert.ok(content);
  writeFileSync(headAt, head ?? JSON.stringify(rest));
  const file = pathOf(`${id}.json`);
  chmodSync(file, 0);
  return () => chmodSync(file, 0o600);
};

const listOf = async (page: Page) => {
  const { conversations, unread } = await ok<AiConversationsPayload>(await page.send("GET", ""));
  return {
    ids: conversations.map(({ id }) => id),
    unread: unread.map(({ id }) => id),
    running: conversations.flatMap(({ id, running }) => (running === null ? [] : [id])),
  };
};

const isUnread = async (response: Response): Promise<void> => {
  assert.equal(response.status, 500, await response.clone().text());
  assert.match((await json<{ error: string }>(response)).error, /could not read a saved AI/);
};

void test("nothing is said, begun or deleted in a view of which one walkthrough could not be read", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    async function* ({ call, prompt }) {
      await call("add_part", { part: 1, title: "Numbers", problem: "They were digits." });
      await call("add_stop", stopOf(prompt, "Eight is a word", 1, "keep.ts", "move.ts"));
      yield says("so far");
      throw new Error("The model is down");
    },
    walksThrough,
    walksThrough,
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Fresh", 1, "drop.ts", "fresh.ts", "other.ts"));
      yield says("done");
    },
    walksThrough,
  );
  const before = await s.page();
  const started = await before.start(ALL);
  await recordsOf(await before.stream(started));
  const first = started.conversation;
  const other = await written(before, ALL);
  const [scope = ""] = s.oids;
  const inCommit = { ...ALL, scope, resolution: before.session.identities?.commits[scope] };
  const aside = await written(before, inCommit);
  await s.push(freshPush);
  const news = await written(await s.page(), NEW(first));
  const ids = [first, other, aside, news];
  const reopen = shut(s.stateDirectory(), news);
  assert.deepEqual((await listOf(await s.page())).ids, ids, "what is in memory is known");
  reopen();
  await s.restart();
  t.mock.method(console, "error", () => {});

  const page = await s.page();
  const goOn = { start: randomUUID(), goOn: started.turn };
  const further = `/${first}/turns${page.at}`;
  const titlesOf = async (query: string) => {
    const { conversation, parts, last } = await walkOf(s.pr(), page, query);
    const stops = [...parts.flatMap((one) => one.stops), ...last];
    return [conversation, ...stops.map(({ title }) => title)];
  };
  const current = [news, "Eight is a word", "Fresh"];
  assert.deepEqual(await titlesOf(""), current);

  // What went on from the other, and what that went on from.
  for (const one of [news, first]) {
    const open = shut(s.stateDirectory(), one);
    const rest = { ids: ids.filter((id) => id !== one), unread: [one], running: [] };
    assert.deepEqual(await listOf(page), rest);
    const prompts = s.ai.prompts.length;
    for (const query of ["", `?of=${first}`, `?of=${other}`]) {
      await isUnread(await ask(s.pr(), page, query));
    }
    await isUnread(await page.send("GET", `/${first}`));
    await isUnread(await page.send("POST", further, goOn));
    for (const asked of [ALL, NEW(first), NEW(news)]) {
      await isUnread(await page.send("POST", page.at, page.asking(asked)));
    }
    for (const named of ["", "&scope=head"]) {
      await isUnread(await page.send("DELETE", `?feature=${WALKTHROUGH}${named}`));
    }
    assert.equal(s.ai.prompts.length, prompts);
    // Other views and features are not touched by it.
    assert.equal((await titlesOf(`?scope=${scope}`))[0], aside);
    await ok(await page.send("DELETE", "?feature=line"));
    assert.deepEqual(await listOf(page), rest);
    open();
    assert.deepEqual(await titlesOf(""), current);
    assert.deepEqual(await titlesOf(`?of=${first}`), current);
    assert.deepEqual(await listOf(page), { ids, unread: [], running: [] });
  }

  const open = shut(s.stateDirectory(), news);
  await written(page, inCommit);
  await ok(await page.send("DELETE", `?feature=${WALKTHROUGH}&scope=${scope}`));
  assert.deepEqual(await listOf(page), { ids: [first, other], unread: [news], running: [] });
  open();
  await refusedAs(await page.send("POST", further, goOn), 409, "ai-view-changed");
  await ok(await page.send("DELETE", `?feature=${WALKTHROUGH}`));
  assert.deepEqual(await listOf(page), { ids: [], unread: [], running: [] });
  await refusedAs(await page.send("POST", further, goOn), 404, "ai-conversation-gone");
});

void test("one that cannot be read any more as it is about to go on does not run beside another", async (t) => {
  const reached = Promise.withResolvers<void>();
  const goes = Promise.withResolvers<void>();
  const paused: Feature = {
    ...realFeature,
    goOn: async (context) => {
      const prompt = await realFeature.goOn!(context);
      reached.resolve();
      await goes.promise;
      return prompt;
    },
  };
  const s = await changeFor(
    t,
    paused,
    pushBase,
    [pushHead],
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Eight is a word", 1, "keep.ts", "move.ts"));
      yield says("so far");
      throw new Error("The model is down");
    },
    async function* ({ signal }) {
      yield says("Hello");
      await aborted(signal);
    },
  );
  const before = await s.page();
  const started = await before.start(ALL);
  await recordsOf(await before.stream(started));
  const { conversation: first, turn } = started;
  await s.restart();
  t.mock.method(console, "error", () => {});

  const page = await s.page();
  const goOn = { start: randomUUID(), goOn: turn };
  const going = page.send("POST", `/${first}/turns${page.at}`, goOn);
  await reached.promise;
  const other = await page.start(ALL);
  const names = readdirSync(s.stateDirectory(), { recursive: true, encoding: "utf8" });
  const headAt = names.find((name) => name.endsWith(`${first}.head.json`)) ?? assert.fail();
  const head = readFileSync(join(s.stateDirectory(), headAt), "utf8");
  await ok(await page.send("POST", `/${first}/seen`, { turn }));
  const open = shut(s.stateDirectory(), first, head);
  const onlyOther = { ids: [other.conversation], unread: [first], running: [other.conversation] };
  assert.deepEqual(await listOf(page), onlyOther);
  goes.resolve();
  await isUnread(await going);
  assert.equal(s.ai.prompts.length, 2);
  assert.deepEqual(await listOf(page), onlyOther);

  // What runs is known, to follow and to stop.
  const tail = `/${other.conversation}`;
  const { turns } = await ok<AiConversation>(await page.send("GET", tail));
  assert.equal(turns[0]?.state, "running");
  await ok(await page.send("POST", `${tail}/turns/${other.turn}/stop`, {}));
  await recordsOf(await page.stream(other));
  assert.deepEqual((await listOf(page)).running, []);
  open();
  assert.deepEqual((await listOf(page)).unread, []);
});

void test("a model that goes on has the lines the reader sees in no stop", async (t) => {
  const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
  const each = (content: string): Commit =>
    Object.fromEntries(paths.map((path) => [path, text(content)]));
  const swapped = { part: 1, title: "Renamed", swaps: [{ from: "user", to: "client" }] };
  let prompt = "";
  const answers: ToolAnswer[] = [];
  const s = await changeFor(
    t,
    realFeature,
    each("go(user);"),
    [each("go(client);")],
    async function* ({ call }) {
      await call("add_part", { part: 1, title: "Clients", problem: "They were users." });
      await call("add_stop", swapped);
      yield says("so far");
      throw new Error("The model is down");
    },
    async function* ({ call, prompt: asked }) {
      prompt = asked;
      const picture = (...opened: string[]) => ({
        part: 1,
        picture: {
          kind: "table",
          of: "cases",
          columns: ["File", "Order"],
          rows: opened.map((path, nth) => [
            { text: path, at: [at(path, 1)] },
            { text: String(nth) },
          ]),
        },
      });
      for (const [tool, input] of [
        ["list_unplaced", {}],
        ["add_stop", stopOf(prompt, "By hand", 1, "a.ts", "b.ts")],
        ["add_stop", swapped],
        ["add_picture", picture("a.ts", "c.ts")],
        ["add_picture", picture("c.ts", "d.ts")],
      ] as const) {
        answers.push(await call(tool, input));
      }
      yield says("done");
    },
  );
  t.mock.method(console, "error", () => {});
  const before = await s.page();
  const { conversation, turn } = await before.start(ALL);
  await recordsOf(await before.stream({ conversation, turn }));
  const shown = async (page: Page) =>
    stopsOf(await walkOf(s.pr(), page)).map(({ title, files }) => [
      title,
      ...files.map(({ path }) => path),
    ]);
  assert.deepEqual(await shown(before), [["Renamed", ...paths]]);

  // What was saved says of the lines what they do not do, as when a later purr looks closer.
  await s.restart();
  const names = readdirSync(s.stateDirectory(), { recursive: true, encoding: "utf8" });
  const name = names.find((one) => one.endsWith(`${conversation}.json`)) ?? assert.fail();
  const file = join(s.stateDirectory(), name);
  const saved = readFileSync(file, "utf8");
  assert.match(saved, /"to":"client"/);
  writeFileSync(file, saved.replaceAll('"to":"client"', '"to":"someone"'));
  const page = await s.page();
  assert.deepEqual(await shown(page), [["Unplaced changes", ...paths]]);

  const goOn = { start: randomUUID(), goOn: turn };
  const further = await page.send("POST", `/${conversation}/turns${page.at}`, goOn);
  await recordsOf(await page.stream(await ok<AiStarted>(further)));
  assert.match(prompt, /Part 1: Clients\n- no stop yet/);
  for (const path of paths) assert.match(answers[0]?.text ?? "", new RegExp(`of ${path}: `));
  assert.deepEqual(
    answers.map(({ refused }) => refused),
    [false, false, false, false, true],
  );
  assert.match(answers[4]?.text ?? "", /changed lines of the first stop, "By hand"/);
  assert.deepEqual(await shown(page), [
    ["By hand", "a.ts", "b.ts"],
    ["Renamed", "c.ts", "d.ts"],
  ]);
});

void test("what is shown is what was saved last, also when what came before it was lost", async (t) => {
  const isShut = Promise.withResolvers<void>();
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    async function* ({ call, prompt }) {
      await isShut.promise;
      await call("add_stop", stopOf(prompt, "First", 1, "keep.ts"));
      yield says("so far");
    },
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Second", 1, "move.ts"));
      yield says("done");
    },
  );
  t.mock.method(console, "error", () => {});
  const page = await s.page();
  /** The stops as they are saved, and as they are shown. */
  const stops = async (id: string) => {
    const { turns } = await ok<AiConversation>(await page.send("GET", `/${id}`));
    const { parts } = await walkOf(s.pr(), page);
    const titled = (one: { title: string; files: readonly Pick<WalkFile, "path">[] }) => [
      one.title,
      ...one.files.map(({ path }) => path),
    ];
    return {
      saved: savedIn(resultsIn(turns)).claims.map(titled),
      shown: parts.flatMap((part) => part.stops.map(titled)),
    };
  };
  const { conversation, turn } = await page.start(ALL);
  const names = readdirSync(s.stateDirectory(), { recursive: true, encoding: "utf8" });
  const file = names.find((name) => name.endsWith(`${conversation}.json`)) ?? assert.fail();
  const folder = dirname(join(s.stateDirectory(), file));
  chmodSync(folder, 0o500);
  try {
    isShut.resolve();
    await recordsOf(await page.stream({ conversation, turn }));
    const first = [["First", "keep.ts"]];
    assert.deepEqual(await stops(conversation), { saved: first, shown: first });
    // It leaves memory with a stop that is in no file.
    s.ai.standing = false;
    await listOf(page);
  } finally {
    chmodSync(folder, 0o700);
  }
  s.ai.standing = true;
  assert.equal(await read(s.pr(), page), null);
  const goOn = { start: randomUUID(), goOn: turn };
  const further = await page.send("POST", `/${conversation}/turns${page.at}`, goOn);
  await recordsOf(await page.stream(await ok<AiStarted>(further)));
  const second = [["Second", "move.ts"]];
  assert.deepEqual(await stops(conversation), { saved: second, shown: second });
});

void test("what is new can be asked for again when it failed with no stop left from before", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    // oxlint-disable-next-line require-yield -- it fails before it writes anything
    async function* () {
      throw new Error("No credit left.");
    },
    async function* () {
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push({ ...pushBase, "fresh.ts": text("fresh();") });
  const page = await s.page();
  const failed = await written(page, NEW(first));
  const { id, conversation } = await walkOf(s.pr(), page);
  assert.deepEqual([id, conversation], [first, failed]);
  const canGoOn = async (): Promise<boolean> =>
    (await ok<AiConversation>(await page.send("GET", `/${failed}`))).canGoOn;
  assert.equal(await canGoOn(), true);
  const third = await written(page, NEW(conversation));
  assert.equal((await walkOf(s.pr(), page)).conversation, third);
  assert.equal(await canGoOn(), false, "another one went on with it");
});

void test("a model adds to the parts there were, or after them, and draws none again", async (t) => {
  const table = (word: string) => ({
    part: 2,
    picture: {
      kind: "table",
      of: "cases",
      columns: ["In", "Out"],
      rows: [
        [{ text: "3", at: [at("keep.ts", 3)] }, { text: word }],
        [{ text: "8", at: [at("keep.ts", 8)] }, { text: "eight" }],
      ],
    },
  });
  const answers: ToolAnswer[] = [];
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Words", 2, "keep.ts"));
      const { refused, text: why } = await call("add_picture", table("three"));
      assert.equal(refused, false, why);
      yield says("done");
    },
    async function* ({ call, prompt }) {
      const part = { title: "First", problem: "None." };
      const another = { swaps: [{ from: "a", to: "b" }] };
      for (const [tool, input] of [
        ["add_part", { part: 1, ...part }],
        ["add_stop", stopOf(prompt, "Fresh", 1, "fresh.ts")],
        ["add_stop", { part: 1, title: "Swapped", ...another }],
        ["add_picture", table("four")],
        ["add_part", { part: 2, ...part, title: "Its words, which it had none of" }],
        ["add_stop", stopOf(prompt, "Fresh", 3, "fresh.ts")],
      ] as const) {
        answers.push(await call(tool, input));
      }
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push(freshPush);
  const page = await s.page();
  const { parts: before } = await walkOf(s.pr(), page);
  await written(page, NEW(first));
  assert.deepEqual(
    answers.map(({ refused }) => refused),
    [true, true, true, true, false, false],
  );
  for (const { text: why } of answers.slice(0, 3)) assert.match(why, /There is no part 1/);
  assert.match(answers[3]?.text ?? "", /had this picture before the push/);
  const { parts } = await walkOf(s.pr(), page);
  assert.deepEqual(
    parts.map(({ id, stops }) => [id, stops.map(({ title }) => title)]),
    [
      ["part-2", ["Words"]],
      ["part-3", ["Fresh"]],
    ],
  );
  assert.equal(before[0]?.pictures.length, 1);
  assert.deepEqual(parts[0]?.pictures, before[0]?.pictures);
});

void test("a model is shown only the lines that no stop has as changed ones", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    { "a.ts": text("a();"), "f.ts": text("f();") },
    [{ "a.ts": text("b();"), "f.ts": text("g();") }],
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "It is b", 1, "a.ts"));
      yield says("done");
    },
    async function* () {
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push({ "a.ts": text("b();", "added();") });
  await written(await s.page(), NEW(first));
  const prompt = s.ai.prompts[1] ?? "";
  assert.match(prompt, /^ 1\tb\(\);\n\+2\tadded\(\);$/m);
  assert.doesNotMatch(prompt, /^-1\ta\(\);$/m);
  assert.match(prompt, /^-1\tf\(\);\n\+1\tg\(\);$/m, "it was left over");
  assert.match(prompt, /what the push added or edited, and what was left over before/);
});

void test("a walkthrough another purr went on with is shown as this one last read it, and no more", async (t) => {
  const s = await changeFor(t, realFeature, pushBase, [pushHead], walksThrough, async function* () {
    yield says("done");
  });
  const first = await written(await s.page(), ALL);
  await s.push(freshPush);
  const second = await written(await s.page(), NEW(first));
  const root = s.stateDirectory();
  const files = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((name) => join(root, name))
    .filter((file) => basename(file).startsWith(second) && statSync(file).isFile());
  const version = /("type":"carried","version":)1/;
  const file = files.find((one) => version.test(readFileSync(one, "utf8")));
  assert.ok(file);
  await s.restart();
  const theirs = readFileSync(file, "utf8").replace(version, "$12");
  writeFileSync(file, theirs);
  const page = await s.page();
  for (const query of ["", `?of=${first}`]) {
    const { id, conversation, parts, isOlder } = await walkOf(s.pr(), page, query);
    assert.deepEqual({ id, conversation }, { id: first, conversation: first }, query);
    assert.ok(parts.length > 0);
    assert.equal(isOlder, true);
  }
  const isRefused = async (answer: Response): Promise<void> => {
    assert.equal(answer.status, 400);
    const { error } = z.object({ error: z.string() }).parse(await answer.json());
    assert.match(error, /Another version/);
  };
  // Nothing is asked in either: there is more to it than this purr can tell a model.
  for (const id of [first, second]) {
    await isRefused(await page.send("POST", page.at, page.asking(NEW(id))));
    const reply = { start: randomUUID(), text: "Go on" };
    await isRefused(await page.send("POST", `/${id}/turns${page.at}`, reply));
  }
  assert.equal(s.ai.prompts.length, 2);
  assert.equal(readFileSync(file, "utf8"), theirs, "it is there for the purr that reads it");
});

void test("a push while what is new is written keeps all there is, and is asked about after it", async (t) => {
  const writing = Promise.withResolvers<{ save: () => Promise<ToolAnswer> }>();
  const finish = Promise.withResolvers<void>();
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    async function* ({ call, prompt }) {
      writing.resolve({
        save: async () =>
          await call("add_stop", stopOf(prompt, "Fresh", 1, "fresh.ts", "other.ts")),
      });
      await finish.promise;
      yield says("done");
    },
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Last", 1, "last.ts"));
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push(freshPush);
  const middle = await s.page();
  const started = await middle.start(NEW(first));
  await s.push({ "last.ts": text("last();") });
  const page = await s.page();
  const { save: saveFresh } = await writing.promise;
  assert.equal((await saveFresh()).refused, false);
  const now = await walkOf(s.pr(), page);
  const titles = ({ parts }: Walkthrough) =>
    parts.flatMap(({ stops }) => stops.map(({ title }) => title));
  assert.deepEqual(titles(now), ["Eight is a word", "It is dropped", "Fresh"]);
  assert.equal(now.push?.added, 1);

  const early = await page.send("POST", page.at, page.asking(NEW(started.conversation)));
  assert.equal(early.status, 409);
  assert.equal(z.object({ code: z.string() }).parse(await early.json()).code, "ai-turn-running");
  finish.resolve();
  await recordsOf(await middle.stream(started));

  await written(page, NEW(started.conversation));
  const all = await walkOf(s.pr(), page);
  assert.deepEqual(titles(all), ["Eight is a word", "It is dropped", "Fresh", "Last"]);
  // Only what this one wrote is news now.
  const stops = all.parts[0]?.stops ?? [];
  assert.deepEqual(
    stops.map(({ isNew = false }) => isNew),
    [false, false, false, true],
  );
  const asNews = stops
    .slice(0, 3)
    .map((stop, nth) => (nth === 2 ? { ...stop, isNew: true } : stop));
  assert.deepEqual(asNews, now.parts[0]?.stops);
});

void test("a model that fails at what is new loses nothing, and can be asked again", async (t) => {
  const s = await changeFor(
    t,
    realFeature,
    pushBase,
    [pushHead],
    walksThrough,
    // oxlint-disable-next-line require-yield -- it fails before it says anything
    async function* () {
      throw new Error("The model is down");
    },
    async function* ({ call, prompt }) {
      await call("add_stop", stopOf(prompt, "Fresh", 1, "fresh.ts", "other.ts"));
      yield says("done");
    },
  );
  const first = await written(await s.page(), ALL);
  await s.push(freshPush);
  const page = await s.page();
  const pushed = await walkOf(s.pr(), page);
  const failed = await written(page, NEW(first));
  const after = await walkOf(s.pr(), page);
  assert.deepEqual(after.parts, pushed.parts);
  assert.deepEqual(
    after.last.map(({ kind, files }) => [kind, files.map(({ path }) => path)]),
    [["unplaced", ["fresh.ts", "other.ts"]]],
  );
  await written(page, NEW(failed));
  const { id, parts } = await walkOf(s.pr(), page);
  assert.equal(id, first, "it is the same one still");
  assert.deepEqual(parts[0]?.stops.slice(0, 2), pushed.parts[0]?.stops);
  assert.equal(parts[0]?.stops[2]?.title, "Fresh");
});

void test("only a walkthrough of the view on screen is gone on with, and only when lines are new", async (t) => {
  const s = await changeFor(t, realFeature, pushBase, [pushHead], walksThrough);
  const page = await s.page();
  const first = await written(page, ALL);
  const refused = async (changes: object, status: number, why: RegExp): Promise<void> => {
    const answer = await page.send("POST", page.at, page.asking(changes));
    const { error } = z.object({ error: z.string() }).parse(await answer.json());
    assert.equal(answer.status, status, error);
    assert.match(error, why);
  };
  await refused(NEW(first), 400, /nothing is new/);
  await refused(NEW("not-one"), 404, /./);
  const [scope = ""] = s.oids;
  const resolution = page.session.identities?.commits[scope];
  await refused({ ...NEW(first), scope, resolution }, 400, /no walkthrough of what is on/);
  assert.equal(s.ai.prompts.length, 1, "no model was asked");
});

void test("on a new base, lines stay in their stops, and those of the base are in none", async (t) => {
  const s = await change(t, pushBase, [pushHead], writes(wholeStop));
  const old = await s.page();
  await written(old);
  const [stop] = stopsOf(await walkOf(s.pr(), old));
  assert.ok(stop);
  await markStop(s, old, stop);

  const top = "// Of main.\n";
  const base = await s.rebase(
    {
      "keep.ts": `${top}${text(...tenLines("keep"))}`,
      "main.ts": but("main", { 1: "MAIN();", 10: null }),
    },
    { ...pushHead, "keep.ts": `${top}${but("keep", { 3: "three();", 8: "eight();" })}` },
  );
  const page = await s.page();
  const after = await walkOf(s.pr(), page);
  assert.deepEqual(after.revs, { left: base, right: s.oids[0] });
  assert.deepEqual(outline(after), [["story", "Three files", "keep.ts", "move.ts", "drop.ts"]]);
  const keep = after.parts[0]?.stops[0]?.files.find(({ path }) => path === "keep.ts");
  assert.deepEqual(keep, {
    path: "keep.ts",
    lines: lines([range(4), range(9)], [range(4), range(9)]),
    look: at("keep.ts", 9),
    sentence: { say: "Eight is new.", at: at("keep.ts", 9) },
  });
  // The line of main that the check was about is gone.
  assert.deepEqual(after.push, { added: 0, gone: 1, old: 0 });
  assert.deepEqual(sorted(countsIn(after)), sorted(s.counts(base)));
  await isAllThatIsReviewed(s, page, after.parts[0]?.stops ?? []);
});

/** Rewrites the change without the commits before: its new ones have no history with the old. */
const rewritten = (s: Awaited<ReturnType<typeof change>>, main: Commit, ...made: Commit[]) =>
  s.rebase({ "main.ts": text("again();"), ...main }, ...made);

/** One stop with all of these files, of a change that adds or removes them. */
const storyWith = (title: string, files: SavedStops["stops"][number]["files"]): Saved => ({
  type: "add_stop",
  data: { part: 1, stops: [{ kind: "story", title, files }] },
});

const movedOn: readonly [what: string, next: Commit[], kept: LineRange[]][] = [
  ["another file has its name", [{ "a.ts": text(...tenLines("a")) }], [range(1, 10)]],
  [
    "most of it is edited",
    [
      {
        "b.ts": but("a", Object.fromEntries([4, 5, 6, 7, 8, 9].map((nth) => [nth, `n${nth}();`]))),
      },
    ],
    [range(1, 3), range(10)],
  ],
];
for (const [what, next, kept] of movedOn) {
  void test(`on commits made again, lines go with their marks to where a file moved, also when ${what}`, async (t) => {
    const added = { "a.ts": text(...tenLines("a")) };
    const s = await change(
      t,
      { "main.ts": text("main();") },
      [added],
      writes(
        storyWith("One in", [
          {
            path: "a.ts",
            lines: lines([], [range(1, 10)]),
            sentence: { say: "Ten is last.", at: at("a.ts", 10) },
          },
        ]),
      ),
    );
    const old = await s.page();
    await written(old);
    const [stop] = stopsOf(await walkOf(s.pr(), old));
    assert.ok(stop);
    await markStop(s, old, stop);

    await rewritten(s, {}, added, { "a.ts": null, "b.ts": text(...tenLines("a")) }, ...next);
    const page = await s.page();
    const after = await walkOf(s.pr(), page);
    const [file, ...others] = after.parts[0]?.stops[0]?.files ?? [];
    assert.deepEqual([file?.path, file?.lines, others], ["b.ts", lines([], kept), []]);
    const isOld = kept.length > 1 ? { isOld: true } : {};
    assert.deepEqual(file?.sentence, { say: "Ten is last.", at: at("b.ts", 10), ...isOld });
    await isAllThatIsReviewed(s, page, after.parts[0]?.stops ?? []);
  });
}

void test("while commits are still read, no file is taken for another, now or for good", async (t) => {
  const s = await changeFor(t, realFeature, pushBase, [pushHead], walksThrough, async function* () {
    yield says("done");
  });
  const first = await written(await s.page(), ALL);
  await s.push(freshPush);
  const page = await s.page();
  const session = s.session();
  session.commitsPaging = "loading";
  const early = await ask(s.pr(), page);
  assert.equal(early.status, 500);
  const start = await page.send("POST", page.at, page.asking(NEW(first)));
  assert.equal(start.status, 500);
  // Nothing reads them by itself any more: that is another answer than to wait.
  session.commitsPaging = "failed";
  await refusedAs(await ask(s.pr(), page), 409, "ai-commits-unread");
  const again = await page.send("POST", page.at, page.asking(NEW(first)));
  await refusedAs(again, 409, "ai-commits-unread");
  assert.equal(s.ai.prompts.length, 1, "no model was asked");
  session.commitsPaging = undefined;
  assert.equal((await walkOf(s.pr(), page)).push?.added, 2);
  await written(page, NEW(first));
});

void test("a file that became another kind stays in its stop when its commit is made again", async (t) => {
  const kind = { "a.ts": text("one();", "two();") };
  const s = await change(
    t,
    { "main.ts": text("main();"), "a.ts": { link: "main.ts" }, "q.ts": text("q();") },
    [{ ...kind, "q.ts": text("r();") }],
    writes(storyWith("No link", [{ path: "a.ts", lines: lines([range(1)], [range(1, 2)]) }])),
  );
  await written(await s.page());
  await rewritten(s, {}, { ...kind, "q.ts": text("s();") });
  const after = await walkOf(s.pr(), await s.page());
  assert.deepEqual(outline(after)[0], ["story", "No link", "a.ts"]);
  assert.deepEqual(after.parts[0]?.stops[0]?.files[0]?.lines, lines([range(1)], [range(1, 2)]));
});

void test("another picture in place of a link is new, though the link is gone as it was", async (t) => {
  const image = (byte: string): string => `\0${byte}\0`;
  const isNew = async (isClaimed: boolean) => {
    const claimed = [{ path: "a", lines: lines([range(1)], []) }];
    const s = await change(
      t,
      { "main.ts": text("main();"), a: { link: "main.ts" }, "q.ts": text("q();") },
      [{ a: image("1"), "q.ts": text("r();") }],
      writes(
        isClaimed
          ? storyWith("A picture", claimed)
          : storyOf("Another", "q.ts", [range(1)], [range(1)]),
      ),
    );
    await written(await s.page());
    const before = await walkOf(s.pr(), await s.page());
    assert.equal(outline(before)[0]?.at(-1), isClaimed ? "a" : "q.ts");
    await s.push({ a: image("2") });
    const after = await walkOf(s.pr(), await s.page());
    assert.deepEqual(
      outline(after)
        .find(([kind]) => kind === "new")
        ?.slice(2),
      ["a"],
    );
  };
  await isNew(true);
  await isNew(false);
});

void test("two files that became one have one explanation, and the other is gone", async (t) => {
  const lost = text(...tenLines("new"));
  const s = await change(
    t,
    { "a.ts": text(...tenLines("a")), "main.ts": text("main();") },
    [{ "a.ts": null, "b.ts": text(...tenLines("a")) }, { "b.ts": lost }],
    writes(
      storyWith("Written again", [
        {
          path: "a.ts",
          lines: lines([range(1, 10)], []),
          sentence: { say: "It was this.", at: at("a.ts", 1, 1, "before") },
        },
        {
          path: "b.ts",
          lines: lines([], [range(1, 10)]),
          sentence: { say: "It is this.", at: at("b.ts", 1) },
        },
      ]),
    ),
  );
  await written(await s.page());
  await s.push({ "b.ts": but("a", { 1: tenLines("new")[0] ?? "" }) });
  const after = await walkOf(s.pr(), await s.page());
  const [file, ...others] = after.parts[0]?.stops[0]?.files ?? [];
  assert.equal(others.length, 0);
  assert.equal(file?.sentence?.isOld, true);
  assert.deepEqual(after.push, { added: 0, gone: 1, old: 1 });
});

void test("a test is not shown beside a change that is taken back", async (t) => {
  const s = await change(
    t,
    { "a.ts": text("bad();", "two();", "three();"), "a.test.ts": text("test();") },
    [{ "a.ts": text("two();", "THREE();"), "a.test.ts": text("test();", "assertNotBad();") }],
    writes(
      storyWith("Not bad", [
        {
          path: "a.ts",
          lines: lines([range(1), range(3)], [range(2)]),
          test: { change: at("a.ts", 1, 1, "before"), asserted: at("a.test.ts", 2) },
          look: at("a.ts", 2),
        },
      ]),
    ),
  );
  await written(await s.page());
  const [had] = (await walkOf(s.pr(), await s.page())).parts[0]?.stops[0]?.files ?? [];
  assert.ok(had?.test && had.look);
  await s.push({ "a.ts": text("bad();", "two();", "THREE();") });
  const after = await walkOf(s.pr(), await s.page());
  assert.deepEqual(after.parts[0]?.stops[0]?.files, [
    { path: "a.ts", lines: lines([range(3)], [range(3)]) },
  ]);
});

void test("on commits made again, lines go with their marks to a file's new name", async (t) => {
  const s = await change(
    t,
    { "main.ts": text("main();"), "gone.ts": text(...tenLines("gone")) },
    [{ "a.ts": text(...tenLines("a")), "gone.ts": null }],
    writes({
      type: "add_stop",
      data: {
        part: 1,
        stops: [
          {
            kind: "story",
            title: "One in, one out",
            files: [
              { path: "a.ts", lines: lines([], [range(1, 10)]) },
              { path: "gone.ts", lines: lines([range(1, 10)], []) },
            ],
          },
        ],
      },
    }),
  );
  const old = await s.page();
  await written(old);
  const [stop] = stopsOf(await walkOf(s.pr(), old));
  assert.ok(stop);
  await markStop(s, old, stop);

  await rewritten(
    s,
    { "gone.ts": null, "left.ts": text(...tenLines("gone")) },
    { "b.ts": but("a", { 4: "four();" }), "left.ts": null },
  );
  const page = await s.page();
  const after = await walkOf(s.pr(), page);
  assert.deepEqual(after.parts[0]?.stops[0]?.files, [
    { path: "b.ts", lines: lines([], [range(1, 3), range(5, 10)]) },
    { path: "left.ts", lines: lines([range(1, 10)], []) },
  ]);
  assert.deepEqual(after.last.find(({ kind }) => kind === "new")?.files, [
    { path: "b.ts", lines: lines([], [range(4)]) },
  ]);
  await isAllThatIsReviewed(s, page, after.parts[0]?.stops ?? []);
});

/** Takes commit `oid` out of the clone at `root`: one made anew has only what a branch leads to. */
const lose = (root: string, oid: string): void => {
  const refs = builderGit("-C", root, "for-each-ref", "--contains", oid, "--format=%(refname)");
  for (const ref of refs.split("\n").filter(Boolean)) {
    builderGit("-C", root, "update-ref", "-d", ref);
  }
  builderGit("-C", root, "reflog", "expire", "--expire=now", "--all");
  builderGit("-C", root, "prune", "--expire=now");
  assert.throws(() => builderGit("-C", root, "cat-file", "-e", oid));
};

void test("a walkthrough whose versions are not here any more is none", async (t) => {
  const story = storyOf("One", "keep.ts", [range(3)], [range(3)]);
  const s = await change(t, pushBase, [pushHead], writes(story));
  await written(await s.page());
  const [head = ""] = s.oids;
  await rewritten(s, {}, pushHead);
  await s.restart();
  lose(s.root, head);
  assert.equal(await read(s.pr(), await s.page()), null);
});

void test("a walkthrough whose versions are gone hides no other", async (t) => {
  const story = (title: string) => writes(storyOf(title, "keep.ts", [range(3)], [range(3)]));
  const s = await change(t, pushBase, [pushHead], story("Of what is there"), story("Of the lost"));
  const kept = await written(await s.page());
  const [head = ""] = s.oids;
  builderGit("-C", s.root, "branch", "stays", head);
  await rewritten(s, {}, pushHead, { "more.ts": text("more();") });
  const lost = await written(await s.page());
  const gone = s.oids.at(-1) ?? "";
  await rewritten(s, {}, pushHead);
  await s.restart();
  lose(s.root, gone);
  const page = await s.page();
  for (const query of ["", `?of=${kept}`, `?of=${lost}`]) {
    assert.equal((await walkOf(s.pr(), page, query)).conversation, kept, query);
  }
});

void test("a walkthrough whose last versions are gone is shown as it was before them", async (t) => {
  const s = await changeFor(t, realFeature, pushBase, [pushHead], walksThrough, async function* () {
    yield says("done");
  });
  const first = await written(await s.page(), ALL);
  const [head = ""] = s.oids;
  builderGit("-C", s.root, "branch", "stays", head);
  await s.push(freshPush);
  const second = await written(await s.page(), NEW(first));
  const gone = s.oids.at(-1) ?? "";
  await rewritten(s, {}, pushHead);
  await s.restart();
  lose(s.root, gone);
  const page = await s.page();
  for (const query of ["", `?of=${first}`]) {
    const { id, conversation, isOlder, parts } = await walkOf(s.pr(), page, query);
    assert.deepEqual([id, conversation, isOlder], [first, first, true], query);
    assert.ok(parts.length > 0);
  }
  // What there is of it is not all: nothing goes on from there, nor from what nobody can read.
  const refused = await page.send("POST", page.at, page.asking(NEW(second)));
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /not here any more/);
  assert.equal(s.ai.prompts.length, 2);
  await refusedAs(
    await page.send("POST", page.at, page.asking(NEW(first))),
    409,
    "ai-view-changed",
  );
  await ok(await page.send("DELETE", `/${second}`));
  assert.equal((await walkOf(s.pr(), page)).isOlder, undefined);
});

void test("a conversation that names itself among those before it is still the last one", () => {
  const first = { id: "first", subject: { about: "all" } };
  const said = { about: "new", after: "first", line: ["first", "second"] };
  const second = { id: "second", subject: said };
  const all = [first, second];
  assert.equal(laterThan(all, "first"), second);
  assert.equal(laterThan(all, "second"), undefined);
  assert.deepEqual(earlierOf(second), ["first"]);
  assert.equal(walkthroughIdOf(second), "first");
});

void test("a start is of the scope its page meant, also once the commits are others", () => {
  const [one, other] = ["a1b2".repeat(10), "c3d4".repeat(10)];
  const means: readonly [raw: string | null, full: string, does: boolean][] = [
    [null, "head", true],
    ["head", "head", true],
    [null, one, false],
    [one, "head", false],
    [one, one, true],
    [one, other, false],
    [`since:${one}`, `since:${one}`, true],
    ["since:a1b2", `since:${one}`, true],
    ["since:c3d4", `since:${one}`, false],
    ["since:a1b2", one, false],
    [`${one}..${other}`, `${one}..${other}`, true],
    [`${other}..${one}`, `${one}..${other}`, true],
    ["nonsense", "head", false],
  ];
  for (const [raw, full, does] of means) assert.equal(canMean(raw, full), does, `${raw} ${full}`);
});

const swapped = (...paths: string[]): Saved => ({
  type: "add_stop",
  data: {
    part: 1,
    stops: [
      {
        kind: "same",
        title: "Another name",
        files: paths.map(line1),
        swaps: [{ from: "foo", to: "bar" }],
        places: paths.length,
      },
    ],
  },
});

void test("a place of a group that is edited after a push stays beside the group, with its marks", async (t) => {
  const [foo, bar] = [text("foo();"), text("bar();")];
  const s = await change(
    t,
    { "one.ts": foo, "two.ts": foo },
    [{ "one.ts": bar, "two.ts": bar }],
    writes(swapped("one.ts", "two.ts")),
  );
  const old = await s.page();
  await written(old);
  const [group] = stopsOf(await walkOf(s.pr(), old));
  assert.ok(group);
  await markStop(s, old, group);

  const edited = text("bar();", "added();");
  await s.push({ "two.ts": edited });
  const page = await s.page();
  for (const query of ["", "?ws=hide"]) {
    const after = await walkOf(s.pr(), page, query);
    const id = after.parts[0]?.stops[1]?.id ?? "";
    assert.ok(id.startsWith(`${group.id}.edited-`), id);
    assert.deepEqual(after.parts[0]?.stops, [
      { ...group, places: 1, files: [{ ...line1("one.ts"), places: 1 }] },
      {
        id,
        kind: "story",
        title: "Another name, edited since",
        files: [line1("two.ts")],
      },
    ]);
    assert.deepEqual(after.last, [
      {
        id: `new-${after.conversation}`,
        kind: "new",
        title: "New since this walkthrough",
        files: [{ path: "two.ts", lines: lines([], [range(2)]) }],
      },
    ]);
    await isAllThatIsReviewed(s, page, after.parts[0]?.stops ?? []);
  }

  await s.push({ "one.ts": edited });
  const [stop, ...others] = (await walkOf(s.pr(), await s.page())).parts[0]?.stops ?? [];
  assert.deepEqual(stop, {
    id: group.id,
    kind: "story",
    title: "Another name",
    files: [line1("one.ts"), line1("two.ts")],
  });
  assert.deepEqual(others, []);
});

/** A model that saves the swaps of foo for bar, and then one that has nothing to say. */
const swapsFoo: Script[] = [
  async function* ({ call }) {
    const swap = { part: 1, title: "Another name", swaps: [{ from: "foo", to: "bar" }] };
    const { refused, text: why } = await call("add_stop", swap);
    assert.equal(refused, false, why);
    yield says("done");
  },
  async function* () {
    yield says("done");
  },
];

for (const isGoneOnWith of [true, false]) {
  const how = isGoneOnWith ? "each push is written about" : "nothing more is asked";
  void test(`a stop cut from a group has a name of its own when ${how}`, async (t) => {
    const paths = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const all = (line: string): Commit =>
      Object.fromEntries(paths.map((path) => [path, text(line)]));
    const s = await changeFor(t, realFeature, all("foo();"), [all("bar();")], ...swapsFoo);
    const idsNow = async (page: Page) =>
      stopsOf(await walkOf(s.pr(), page))
        .filter(({ kind }) => kind !== "new" && kind !== "unplaced")
        .map(({ id, files }) => [files.map(({ path }) => path).join(), id]);
    let last = await written(await s.page(), ALL);
    const [[, group = ""] = []] = await idsNow(await s.page());
    const edited = text("bar();", "added();");
    const names = new Set([group]);
    // The first is taken back, so its stop is gone when the third is cut.
    for (const [push, cut, left] of [
      [{ "a.ts": edited }, "a.ts", "b.ts,c.ts,d.ts"],
      [{ "a.ts": text("foo();"), "new.ts": text("new();") }, null, "b.ts,c.ts,d.ts"],
      [{ "b.ts": edited }, "b.ts", "c.ts,d.ts"],
    ] as const) {
      await s.push(push);
      const page = await s.page();
      const pushed = await idsNow(page);
      const name = pushed[1]?.[1] ?? "";
      assert.deepEqual(pushed, [[left, group], ...(cut ? [[cut, name]] : [])]);
      assert.ok(cut === null || !names.has(name), name);
      names.add(name);
      if (!isGoneOnWith) continue;
      last = await written(page, NEW(last));
      assert.deepEqual(await idsNow(page), pushed);
      await s.restart();
      assert.deepEqual(await idsNow(await s.page()), pushed);
    }
  });
}

void test("a stop cut from a group keeps its name while more is written", async (t) => {
  const [foo, bar] = [text("foo();"), text("bar();")];
  const model = dictated();
  const s = await change(
    t,
    { "one.ts": foo, "two.ts": foo },
    [{ "one.ts": bar, "two.ts": bar }],
    model.script,
  );
  await (await s.page()).start(ASKED);
  await model.says(swapped("one.ts", "two.ts"));
  await s.push({ "two.ts": text("bar();", "added();") });
  const page = await s.page();
  const { parts } = await walkOf(s.pr(), page);
  assert.equal(parts[0]?.stops.length, 2);
  await model.says(thePart);
  const [part] = (await walkOf(s.pr(), page)).parts;
  assert.equal(part?.title, "Close only your own");
  assert.deepEqual(part?.stops, parts[0]?.stops);
});

void test("a new mode is in no stop when whitespace is hidden, also once what is new was asked for", async (t) => {
  const s = await changeFor(
    t,
    unchecked,
    { "a.sh": text("a();"), "f.ts": text("f();") },
    [{ "a.sh": text("  a();"), "f.ts": text("g();") }],
    writes(
      storyWith(
        "Both",
        ["a.sh", "f.ts"].map((path) => ({ path, lines: lines([range(1)], [range(1)]) })),
      ),
    ),
    writes(),
  );
  const first = await written(await s.page(), ALL);
  await s.push({ "a.sh": { chmod: "+x" }, "q.ts": text("q();") });
  const page = await s.page();
  const outlines = async (now: Page) => [
    outline(await walkOf(s.pr(), now, "?ws=hide")),
    outline(await walkOf(s.pr(), now)),
  ];
  assert.deepEqual(await outlines(page), [
    [
      ["story", "Both", "f.ts"],
      ["new", "New since this walkthrough", "a.sh", "q.ts"],
    ],
    [
      ["story", "Both", "a.sh", "f.ts"],
      ["new", "New since this walkthrough", "q.ts"],
    ],
  ]);
  await written(page, NEW(first));
  const after = [
    [
      ["story", "Both", "f.ts"],
      ["unplaced", "Unplaced changes", "a.sh", "q.ts"],
    ],
    [
      ["story", "Both", "a.sh", "f.ts"],
      ["unplaced", "Unplaced changes", "q.ts"],
    ],
  ];
  assert.deepEqual(await outlines(page), after);
  // Nor does another push give it to them.
  await s.push({ "z.ts": text("z();") });
  const [hidden] = await outlines(await s.page());
  assert.deepEqual(hidden, [
    ["story", "Both", "f.ts"],
    ["new", "New since this walkthrough", "z.ts"],
    ["unplaced", "Unplaced changes", "a.sh", "q.ts"],
  ]);
});

void test("a claim that got nothing gets nothing after a push either", async (t) => {
  // The group has half of an edit, so the story has all of it; then the other half goes.
  const s = await change(
    t,
    { "two.ts": text("foo();", 'say("a b");') },
    [{ "two.ts": text("bar();", 'say("ab");') }],
    writes(swapped("two.ts"), storyOf("All of it", "two.ts", [range(1, 2)], [range(1, 2)])),
  );
  await written(await s.page());
  await s.push({ "two.ts": text("bar();", 'say("a b");') });
  assert.deepEqual(outline(await walkOf(s.pr(), await s.page())), [
    ["story", "All of it", "two.ts"],
  ]);
});

const flowOpening = (...arrow: WalkPlace[]): Saved & { type: "add_picture" } => ({
  type: "add_picture",
  data: {
    part: 1,
    name: "Who calls whom",
    drawing: {
      kind: "flow",
      lanes: ["All"],
      boxes: [
        { id: "a", lane: 0, column: 0, when: "both", text: "A", at: [at("keep.ts", 8)] },
        { id: "b", lane: 0, column: 1, when: "both", text: "B" },
      ],
      arrows: [{ from: "a", to: "b", at: arrow }],
    },
  },
});

const drawnIn = ({ parts }: Walkthrough) => {
  const drawing = parts[0]?.pictures[0]?.drawing;
  assert.ok(drawing?.kind === "flow");
  return drawing;
};

/** Has git fail at what `isIt` says, until it is restored. */
const failing = (t: TestContext, isIt: (args: string) => boolean) => {
  let count = 0;
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      if (!isIt(args.join(" "))) return base.spawn(args, options);
      count += 1;
      return base.spawn(["--no-such-option"], options);
    },
  }));
  t.after(restore);
  return { restore, count: () => count };
};

const failures: readonly [what: string, isIt: (args: string) => boolean][] = [
  ["which files changed", (args) => / diff .*--name-status/.test(args)],
  ["where a line is", (args) => args.includes("-U0")],
  ["what file a sentence is of", (args) => args.includes("cat-file --batch-check=%(objectname) %")],
];
for (const [what, isIt] of failures) {
  void test(`a walkthrough is not guessed when git fails to say ${what}`, async (t) => {
    const s = await change(
      t,
      pushBase,
      [pushHead],
      writes(wholeStop, flowOpening(at("keep.ts", 8), at("main.ts", 10))),
    );
    await written(await s.page());
    await s.push({
      "keep.ts": `// Says why.\n${but("keep", { 3: "three();", 8: "eight();" })}`,
      "main.ts": `// Says why.\n${text(...tenLines("main"))}`,
    });
    const page = await s.page();
    let isAfterDiffs = false;
    const { restore, count } = failing(t, (said) => {
      isAfterDiffs ||= said.includes("--name-status");
      return isAfterDiffs && isIt(said);
    });
    assert.equal((await ask(s.pr(), page)).status, 500);
    assert.ok(count() > 0);
    restore();
    const after = await walkOf(s.pr(), page);
    const [keep] = after.parts[0]?.stops[0]?.files ?? [];
    assert.deepEqual(keep, {
      path: "keep.ts",
      lines: lines([range(3), range(8)], [range(4), range(9)]),
      look: at("keep.ts", 9),
      sentence: { say: "Eight is new.", at: at("keep.ts", 9) },
      check: { ask: "Does main() care?", at: at("main.ts", 11) },
    });
    const { boxes, arrows } = drawnIn(after);
    assert.deepEqual(boxes[0]?.at, [at("keep.ts", 9)]);
    assert.deepEqual(arrows[0]?.at, [at("keep.ts", 9), at("main.ts", 11)]);
    assert.deepEqual(after.push, { added: 2, gone: 0, old: 0 });
  });
}

const added = (path: string, first: string): Commit => ({ [path]: `${first}\n${text("last();")}` });

const rarely: readonly [what: string, path: string, isIt: (args: string) => boolean][] = [
  // A blob with a zero byte has lines only where an attribute says that it is text.
  ["whether a file is text", "a.ts", (args) => args.includes("check-attr diff -- a.ts")],
  ["what a file with a line break in its name is", "e\nx.ts", (args) => args.includes("ls-tree")],
];
for (const [what, path, isIt] of rarely) {
  void test(`a walkthrough is not guessed when git fails to say ${what}, and is right after it`, async (t) => {
    const s = await change(
      t,
      { ".gitattributes": text("*.ts diff"), [path]: text("\0();"), "q.ts": text("q();") },
      [{ ...added(path, "\0first();"), "q.ts": text("r();") }],
      writes(
        storyWith("First", [
          {
            path,
            lines: lines([range(1)], [range(1, 2)]),
            sentence: { say: "It is first.", at: at(path, 1) },
          },
        ]),
        flowOpening(at(path, 1), at(path, 2)),
      ),
    );
    await written(await s.page());
    await s.push({ [path]: `// Says why.\n\0first();\n${text("last();")}` });
    const page = await s.page();
    const { restore, count } = failing(t, isIt);
    assert.equal((await ask(s.pr(), page)).status, 500);
    assert.ok(count() > 0);
    restore();
    const after = await walkOf(s.pr(), page);
    const [file] = after.parts[0]?.stops[0]?.files ?? [];
    assert.deepEqual(file?.lines.after, [range(2, 3)]);
    assert.deepEqual(file?.sentence, { say: "It is first.", at: at(path, 2) });
    assert.deepEqual(after.push, { added: 1, gone: 0, old: 0 });
  });
}

void test("a file with a line break in its name that is gone is gone", async (t) => {
  const path = "e\nx.ts";
  const s = await change(
    t,
    { ...pushBase, [path]: text("e();") },
    [pushHead],
    writes(
      storyWith("Three", [
        {
          path: "keep.ts",
          lines: lines([range(3)], [range(3)]),
          sentence: { say: "As e() has it.", at: at(path, 1) },
        },
      ]),
    ),
  );
  await written(await s.page());
  await s.push({ [path]: null });
  const after = await walkOf(s.pr(), await s.page());
  assert.equal(after.parts[0]?.stops[0]?.files[0]?.sentence, undefined);
  assert.equal(after.push?.gone, 1);
});

void test("a walkthrough is not none because git fails to say what is here", async (t) => {
  const s = await change(t, pushBase, [pushHead], writes(wholeStop));
  await written(await s.page());
  const [old = ""] = s.oids;
  await s.push({ "q.ts": text("q();") });
  await s.restart();
  const page = await s.page();
  // The diff on screen is known already.
  await ok(await fetch(`${s.pr()}/marks?scope=head`, { headers: page.headers }));
  const { restore, count } = failing(
    t,
    (said) =>
      said.endsWith("cat-file --batch-check=%(objectname)") ||
      (said.includes(" diff ") && said.includes(old) && !said.includes("--name-status")),
  );
  assert.equal((await ask(s.pr(), page)).status, 500);
  assert.ok(count() > 1);
  restore();
  assert.equal((await walkOf(s.pr(), page)).parts[0]?.stops.length, 1);
});

void test("marks that git failed to follow are looked for again", async (t) => {
  const s = await change(t, pushBase, [pushHead], writes(wholeStop));
  const old = await s.page();
  await written(old);
  const [stop] = stopsOf(await walkOf(s.pr(), old));
  assert.ok(stop);
  await markStop(s, old, stop);
  const { restore, count } = failing(t, (said) => said.includes("-U0"));
  await s.push({ "keep.ts": `// Says why.\n${but("keep", { 3: "three();", 8: "eight();" })}` });
  const page = await s.page();
  await (await fetch(`${s.pr()}/marks?scope=head`, { headers: page.headers })).text();
  const covered = async () =>
    (await scopeCoverage(s.session(), "head", "shown")).get("keep.ts")?.covered;
  const gap = await covered();
  assert.ok(count() > 0);
  restore();
  assert.notEqual(await covered(), gap);
  await isAllThatIsReviewed(s, page, (await walkOf(s.pr(), page)).parts[0]?.stops ?? []);
});

void test("what is hidden of a file does not make it new after a push of another", async (t) => {
  const saying = (path: string) => ({
    ...line1(path),
    sentence: { say: `Of ${path}.`, at: at(path, 1) },
  });
  const s = await change(
    t,
    { "a.ts": text("a();"), "b.ts": text("b();") },
    [{ "a.ts": text("  a();"), "b.ts": text("  b();") }, { "a.ts": { chmod: "+x" } }],
    writes({
      type: "add_stop",
      data: {
        part: 1,
        stops: [{ kind: "story", title: "Further in", files: [saying("a.ts"), saying("b.ts")] }],
      },
    }),
  );
  await written(await s.page());
  await s.push({ "q.ts": text("q();") });
  const page = await s.page();
  for (const [query, its] of [
    ["", ["a.ts", "b.ts"]],
    ["?ws=hide", ["a.ts"]],
  ] as const) {
    const after = await walkOf(s.pr(), page, query);
    assert.deepEqual(outline(after), [
      ["story", "Further in", ...its],
      ["new", "New since this walkthrough", "q.ts"],
    ]);
    assert.deepEqual(after.push, { added: 1, gone: 0, old: 0 }, query);
  }
});

void test("nothing opens lines a push wrote as if they were those that were meant", async (t) => {
  const s = await change(
    t,
    pushBase,
    [{ ...pushHead, "a.test.ts": text("test(() => {", "  assert.ok(eight());", "});") }],
    writes(
      {
        type: "add_stop",
        data: {
          part: 1,
          stops: [
            {
              kind: "story",
              title: "Its test",
              files: [
                {
                  path: "a.test.ts",
                  lines: lines([], [range(1, 3)]),
                  look: at("a.test.ts", 1, 3),
                  sentence: { say: "Eight is there.", at: at("a.test.ts", 1, 3) },
                  test: { change: at("keep.ts", 8), asserted: at("a.test.ts", 1, 3) },
                },
              ],
            },
          ],
        },
      },
      flowOpening(at("keep.ts", 8), at("a.test.ts", 2)),
    ),
  );
  await written(await s.page());
  await s.push({ "a.test.ts": text("test(() => {", "  assert.ok(true);", "});") });
  const after = await walkOf(s.pr(), await s.page());
  assert.deepEqual(after.parts[0]?.stops[0]?.files, [
    {
      path: "a.test.ts",
      lines: lines([], [range(1), range(3)]),
      sentence: { say: "Eight is there.", at: at("a.test.ts", 1), isOld: true },
    },
  ]);
  const { boxes, arrows } = drawnIn(after);
  assert.deepEqual(boxes[0]?.at, [at("keep.ts", 8)]);
  assert.equal(arrows[0]?.at, undefined);
  assert.deepEqual(after.push, { added: 1, gone: 0, old: 1 });
});

void test("what was said of a change that is taken back is gone, whatever it pointed at", async (t) => {
  const s = await change(
    t,
    pushBase,
    [{ "keep.ts": but("keep", { 3: "three();", 8: "eight();", 9: null }) }],
    writes(
      {
        type: "add_stop",
        data: {
          part: 1,
          stops: [
            {
              kind: "story",
              title: "Three",
              files: [
                {
                  path: "keep.ts",
                  lines: lines([range(3)], [range(3)]),
                  sentence: { say: "As main() has it.", at: at("main.ts", 10) },
                },
              ],
            },
          ],
        },
      },
      {
        type: "add_stop",
        data: {
          part: 1,
          stops: [
            {
              kind: "story",
              title: "Eight and nine",
              files: [
                {
                  path: "keep.ts",
                  lines: lines([range(8, 9)], [range(8)]),
                  sentence: { say: "Eight is new.", at: at("keep.ts", 8) },
                },
              ],
            },
          ],
        },
      },
    ),
  );
  await written(await s.page());
  await s.push({ "keep.ts": but("keep", { 8: "eight();" }) });
  const after = await walkOf(s.pr(), await s.page());
  assert.deepEqual(outline(after)[0], ["story", "Eight and nine", "keep.ts"]);
  // The line that the second stop took out as well is back.
  assert.equal(after.parts[0]?.stops[0]?.files[0]?.sentence?.isOld, true);
  assert.deepEqual(after.push, { added: 0, gone: 1, old: 1 });
});

void test("a place without an end in its file is followed at once", async (t) => {
  const story = storyOf("Moved", "move.ts", [range(5)], [range(5)]);
  const [stop] = story.type === "add_stop" ? story.data.stops : [];
  const [file] = stop?.files ?? [];
  assert.ok(file);
  file.sentence = { say: "All of it.", at: at("move.ts", 1, Number.MAX_SAFE_INTEGER) };
  const s = await change(t, pushBase, [pushHead], writes(story));
  await written(await s.page());
  await s.push({ "move.ts": null, "moved.ts": `// Moved.\n${but("move", { 5: "five();" })}` });
  const after = await walkOf(s.pr(), await s.page());
  const [moved] = after.parts[0]?.stops[0]?.files ?? [];
  assert.deepEqual(moved?.sentence?.at, at("moved.ts", 2, Number.MAX_SAFE_INTEGER));
});

void test("a place without an end takes nothing with it when what is new is written", async (t) => {
  const file = { path: "move.ts", lines: lines([range(5)], [range(5)]) };
  const sentence = { say: "All of it.", at: at("move.ts", 1, Number.MAX_SAFE_INTEGER) };
  const s = await changeFor(
    t,
    unchecked,
    pushBase,
    [pushHead],
    writes(
      storyWith("Moved", [{ ...file, sentence }]),
      storyOf("Dropped", "drop.ts", [range(1)], [range(1)]),
    ),
    writes(),
  );
  const first = await written(await s.page(), ALL);
  await s.push({ "move.ts": `// Moved.\n${but("move", { 5: "five();" })}` });
  const page = await s.page();
  const pushed = await walkOf(s.pr(), page);
  assert.deepEqual(
    pushed.parts[0]?.stops.map(({ title }) => title),
    ["Moved", "Dropped"],
  );
  await written(page, NEW(first));
  assert.deepEqual((await walkOf(s.pr(), page)).parts, pushed.parts);
});

void test("a file without lines stays in its stop until it is another one", async (t) => {
  const image = (byte: string): string => `\0${byte}\0`;
  const s = await change(
    t,
    { "a.png": image("1"), "b.png": image("1") },
    [{ "a.png": image("2"), "b.png": image("2") }],
    writes({
      type: "add_stop",
      data: {
        part: 1,
        stops: [
          {
            kind: "story",
            title: "Pictures",
            files: ["a.png", "b.png"].map((path) => ({ path, lines: lines([], []) })),
          },
        ],
      },
    }),
  );
  await written(await s.page());
  await s.push({ "b.png": image("3"), "c.png": image("1") });
  const after = await walkOf(s.pr(), await s.page());
  assert.deepEqual(outline(after), [
    ["story", "Pictures", "a.png"],
    ["new", "New since this walkthrough", "b.png", "c.png"],
  ]);
  assert.deepEqual(after.push, { added: 0, gone: 0, old: 0 });
});

void test("records that are no part, stop or picture are left out", () => {
  const record = (nth: number, type: string, data: unknown, version = 1) =>
    ({ kind: "result", seq: nth, id: `${type}-${String(nth)}`, type, version, data }) as const;
  const { claims, parts } = savedIn([
    record(1, "add_part", { part: 1 }),
    record(2, "add_part", thePart.data),
    record(3, "add_part", { part: 1, title: "Of a later purr", problem: "" }, 2),
    record(4, "add_stop", null),
    record(5, "add_stop", { part: 1, stops: [] }),
    record(6, "add_stop", {
      part: 1,
      stops: [
        {
          kind: "story",
          title: "Backwards",
          files: [{ path: "a", lines: lines([], [range(3, 1)]) }],
        },
      ],
    }),
    record(7, "add_stop", testing.data),
    record(8, "add_picture", { part: 1, name: "Pie", drawing: { kind: "pie" } }),
    record(9, "add_poem", thePart.data),
  ]);
  assert.deepEqual(claims, [{ part: 1, id: "add_stop-7.1", ...only(testing) }]);
  assert.deepEqual(parts, [{ ...thePart.data, pictures: [] }]);
});

void test("a saved picture that cannot be drawn is left out, and nothing else with it", () => {
  const picture = (nth: number, name: string, drawing: object, part = 1) =>
    ({
      kind: "result",
      seq: nth,
      id: `add_picture-${String(nth)}`,
      type: "add_picture",
      version: 1,
      data: { part, name, drawing },
    }) as const;
  const { drawing } = timeline("Runs on").data;
  assert.ok(drawing.kind === "timeline");
  const box = (id: string, lane: number, column: number) => ({
    id,
    text: id,
    lane,
    column,
    when: "both",
  });
  const flow = { kind: "flow", lanes: ["Server"], arrows: [{ from: "a", to: "b" }] };
  const { parts } = savedIn([
    picture(1, "What happens when", drawing),
    picture(2, "What happens when", {
      ...drawing,
      spans: [...drawing.spans, { lane: 2, start: 0, end: 4, when: "both", text: "Nowhere" }],
    }),
    picture(3, "Where it goes", { ...flow, boxes: [box("a", 0, 0), box("b", 1, 1)] }),
    picture(4, "What decides", { ...flow, boxes: [box("a", 0, 0)] }),
    picture(5, "Case by case", {
      kind: "table",
      columns: ["Who", "Now"],
      rows: [[{ text: "a" }, { text: "b" }], [{ text: "c" }]],
    }),
    picture(6, "Where it goes", { ...flow, boxes: [box("a", 0, 0)] }, 2),
  ]);
  assert.deepEqual(parts, [
    {
      part: 1,
      title: null,
      problem: "",
      pictures: [{ id: "add_picture-1", name: "What happens when", drawing }],
    },
  ]);
});

void test("a picture a push carried that cannot be drawn is left out, and nothing else with it", () => {
  const { drawing } = timeline("Runs on").data;
  assert.ok(drawing.kind === "timeline");
  const nowhere = { lane: 2, start: 0, end: 4, when: "both", text: "Nowhere" };
  const picture = { id: "add_picture-3", name: "What happens when", drawing };
  const claim = { part: 1, id: "add_stop-2.1", ...only(testing) };
  const record = {
    kind: "result",
    seq: 1,
    id: "carried-1",
    type: CARRIED,
    version: 1,
    data: {
      claims: [claim],
      parts: [
        {
          ...thePart.data,
          pictures: [
            {
              id: "add_picture-4",
              name: "Where it goes",
              drawing: { ...drawing, spans: [...drawing.spans, nowhere] },
            },
            picture,
          ],
        },
      ],
    },
  } as const;
  const walk = { claims: [claim], parts: [{ ...thePart.data, pictures: [picture] }] };
  assert.deepEqual(savedIn([record]), walk);
  assert.deepEqual(beforeIn([record]), { kind: "read", walk });
});

void test("a saved picture with more in it than a model may give is left out, and its stops stay", () => {
  const many = <T>(count: number, make: (nth: number) => T): T[] =>
    Array.from({ length: count }, (_, nth) => make(nth));
  // Each can be drawn, whatever `count` is: only that it is too much can leave it out.
  const time = (count: number, lanes: number = MOST.lanes) => ({
    kind: "timeline",
    lanes: many(lanes, String),
    spans: many(count, (nth) => {
      const start = Math.floor(nth / MOST.lanes);
      return { lane: nth % MOST.lanes, start, end: start + 1, when: "both", text: "runs" };
    }),
  });
  const boxes = (count: number) =>
    many(count, (nth) => ({
      id: String(nth),
      text: "runs",
      lane: nth % MOST.lanes,
      column: Math.floor(nth / MOST.lanes),
      when: "both",
    }));
  const flow = (count: number, arrows: number) => ({
    kind: "flow",
    lanes: many(MOST.lanes, String),
    boxes: boxes(count),
    arrows: many(arrows, () => ({ from: "0", to: "1" })),
  });
  const table = (rows: number, columns: number, said = "a") => ({
    kind: "table",
    columns: many(columns, String),
    rows: many(rows, () => many(columns, () => ({ text: said }))),
  });
  const strips = (count: number, cells: number, size = 1) => ({
    kind: "strips",
    unit: "bytes",
    strips: many(count, () => ({
      name: "Header",
      when: "both",
      cells: many(cells, () => ({ text: "kind", size })),
    })),
  });
  const namesOf = (drawings: object[]) => {
    const { claims, parts } = savedIn([
      { kind: "result", seq: 1, id: "add_stop-1", version: 1, ...testing },
      ...drawings.map((drawing, nth) => ({
        kind: "result" as const,
        seq: nth + 2,
        id: `add_picture-${String(nth + 2)}`,
        type: "add_picture",
        version: 1,
        data: { part: 1, name: String(nth), drawing },
      })),
    ]);
    assert.equal(claims.length, 1);
    return parts.flatMap(({ pictures }) => pictures.map(({ name }) => name));
  };
  const { spans, boxes: most, arrows, rows, columns, cells, size } = MOST;
  const letters = MOST.text.cell;
  assert.deepEqual(
    namesOf([
      time(spans),
      flow(most, arrows),
      table(rows, columns, "a".repeat(letters)),
      strips(MOST.strips, cells, size),
    ]),
    ["0", "1", "2", "3"],
  );
  assert.deepEqual(
    namesOf([
      time(spans + 1),
      time(spans, MOST.lanes + 1),
      flow(most + 1, arrows),
      flow(most, arrows + 1),
      table(rows + 1, columns),
      table(rows, columns + 1),
      table(rows, columns, "a".repeat(letters + 1)),
      strips(MOST.strips + 1, cells),
      strips(MOST.strips, cells + 1),
      strips(MOST.strips, cells, size * 2),
      time(spans),
    ]),
    ["10"],
  );
});

const fileTxt: Saved = {
  type: "add_stop",
  data: {
    part: 1,
    stops: [
      {
        kind: "story",
        title: "A second line",
        files: [{ path: "file.txt", lines: lines([], [range(2)]) }],
      },
    ],
  },
};

void test("another account sees none of it, nor does what is no page of purr's", async (t) => {
  const ai = fakeAi(writes(fileTxt));
  const s = await startWith(
    t,
    "purr-walkthrough-accounts-",
    { others: [hubot] },
    { ai: { features: [walkFeature], settings: settingsFor(ai) } },
  );
  const page = await pageOf(s.pr, s.server);
  await written(page);
  assert.deepEqual(outline(await walkOf(s.pr, page)), [["story", "A second line", "file.txt"]]);
  await refusedAs(await fetch(`${s.pr}/ai/walkthrough`), 403, "ai-unknown-page");

  await s.hook.rebind(s.ref, asHubot);
  await eventually(() => ai.closed === 1, "the model let go");
  answerBuildAs(s.gh, s.ref.number, s.head.oid, hubot.login);
  const other = await pageOf(s.pr, s.server);
  assert.equal(await read(s.pr, other), null);
});

void test("a local change has a walkthrough too", async (t) => {
  withEnv(t, {
    PURR_STATE_DIR: tmpDir(t, "purr-walkthrough-state-"),
    PURR_CACHE_DIR: tmpDir(t, "purr-walkthrough-cache-"),
    PURR_GC: "0",
  });
  const dir = localOriginDir(TEST_PROVIDER, "sandbox");
  builderGit("init", "-q", "-b", "main", dir);
  const commit = (content: string): void => {
    writeFileSync(join(dir, "file.txt"), content);
    builderGit("-C", dir, "add", "-A");
    builderGit("-C", dir, "commit", "-qm", "change");
  };
  commit("line1\n");
  builderGit("-C", dir, "checkout", "-q", "-b", "feature");
  commit("line1\nline2\n");
  const gh = fakeGitHub(t, {});
  await gh.account.ready;
  await gh.account.signOut();
  const provider = createLocalProvider({
    repo: dir,
    viewer: "sandbox-reviewer",
    now: () => "2026-12-01T00:00:00Z",
    capabilities: LOCAL_TEST_COLUMN,
  });
  const seed = {
    number: 1,
    title: "Change",
    body: "",
    author: "hubot",
    baseBranch: "main",
    headBranch: "feature",
  };
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
    providers: new Map([[TEST_PROVIDER, localRegistration(provider, { sandbox: [seed] })]]),
    ai: { features: [walkFeature], settings: settingsFor(fakeAi(writes(fileTxt))) },
  });
  t.after(() => new Promise<void>((resolve) => void server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const locator = encodeURIComponent("testlocal:local:sandbox#1");
  const pr = `http://127.0.0.1:${String(address.port)}/api/pr/${locator}`;
  const page = await pageOf(pr, server);
  await written(page);
  const walkthrough = await walkOf(pr, page, page.at);
  assert.deepEqual(outline(walkthrough), [["story", "A second line", "file.txt"]]);
});
