// The walkthrough of a view as a page reads it (`GET ai/walkthrough`): a scripted model saves its
// parts, stops and pictures, by hand here, and the server lays them over the change.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type {
  AiConversation,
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

import { defineFeature, defineResult } from "../src/ai/features/feature.ts";
import { setGitLauncherForTests } from "../src/git.ts";
import { localOriginDir } from "../src/providers/local/namespace.ts";
import { resolvedHeadScope } from "../src/scopeResolver.ts";
import { startServer } from "../src/server.ts";
import { MOST } from "../src/walkthrough/pictures.ts";
import {
  SAVED,
  savedIn,
  WALKTHROUGH,
  type SavedPart,
  type SavedPicture,
  type SavedStops,
} from "../src/walkthrough/saved.ts";
import { walkthroughFor } from "../src/walkthrough/service.ts";
import { ok, pageOf, recordsOf, refusedAs } from "./helpers/aiPage.ts";
import { withEnv } from "./helpers/env.ts";
import {
  aborted,
  fakeAi,
  says,
  settingsFor,
  type FakeAi,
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

const aiOf = (ai: FakeAi) => ({ features: [walkFeature], settings: settingsFor(ai) });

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
const change = async (t: TestContext, base: Commit, commits: Commit[], ...scripts: Script[]) => {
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
      ai: aiOf(ai),
      ...(stateDirectory === undefined ? {} : { stateDirectory }),
    });
  let s = await start();
  return {
    base: from,
    oids,
    pr: () => s.pr,
    page: () => pageOf(s.pr, s.server),
    session: () => {
      const session = hooksOf(s.server).sessions.peek(s.ref);
      assert.ok(session);
      return session;
    },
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
    ["unplaced", "Unplaced changes", "b.ts"],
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
  const s = await change(
    t,
    { "a.ts": text(...one), "b.ts": text(...two) },
    [{ "a.ts": null, "b.ts": null, "c.ts": text(...one.slice(0, 9), "last();", ...one.slice(10)) }],
    writes(storyOf("Calls last", "c.ts", [range(10)], [range(10)])),
  );
  const page = await s.page();
  await written(page);
  const [stop] = (await walkOf(s.pr(), page)).parts[0]?.stops ?? [];
  assert.deepEqual(stop?.files, [{ path: "c.ts", lines: lines([range(10)], [range(10)]) }]);

  await s.push({ "c.ts": text(...two.slice(0, 9), "last();", ...two.slice(10)) });
  const after = await walkOf(s.pr(), await s.page());
  assert.deepEqual(after.parts, []);
  assert.deepEqual(outline(after), [["unplaced", "Unplaced changes", "a.ts", "c.ts"]]);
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

void test("after a push, what was said of a file that changed is gone, and the rest stands", async (t) => {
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
    ["unplaced", "Unplaced changes", "README.md", TERMINAL],
    ["rest", "Lockfiles", "bun.lock"],
  ]);
  // The lines it removes are of the base, which is the same.
  assert.deepEqual(after.parts[0]?.stops[0]?.files, [
    { path: TERMINAL, lines: lines([range(1, 2)], []) },
  ]);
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
    ["unplaced", "rest"],
  );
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
  const s = await startWith(t, "purr-walkthrough-accounts-", { others: [hubot] }, { ai: aiOf(ai) });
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
    ai: aiOf(fakeAi(writes(fileTxt))),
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
