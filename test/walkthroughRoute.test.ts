// The walkthrough of a view as a page reads it (`GET ai/walkthrough`): a scripted model saves its
// parts, stops and pictures, by hand here, and the server lays them over the change.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type {
  AiConversation,
  LineRange,
  Walkthrough,
  WalkthroughPayload,
  WalkFile,
  WalkPlace,
  WalkStop,
} from "@purr/api-types";
import { z } from "zod";

import { defineFeature, defineResult } from "../src/ai/features/feature.ts";
import { localOriginDir } from "../src/providers/local/namespace.ts";
import { resolvedHeadScope } from "../src/scopeResolver.ts";
import { startServer } from "../src/server.ts";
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
    push: async (files: Commit) => {
      oids.push(commitTree(root, files, "push"));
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
  "src/cleanup.ts": text("export const cleanUp = (folder) => {", "  remove(folder);", "};"),
  "src/list.ts": text("export const list = (folder) => read(folder);"),
  "src/size.ts": text("export const size = (folder) => sum(folder);"),
  "src/show.ts": text("export const show = (folder) => print(folder);"),
  "src/old.ts": text("export const one = 1;", "export const two = 2;", "export const three = 3;"),
  "src/run.ts": text("start();", "work();", "stop();"),
};
const cleanupHead: Commit = {
  "src/cleanup.ts": text(
    "export const cleanUp = (place) => {",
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
          files: [{ path: "src/cleanup.ts", lines: lines([range(1, 3)], [range(1, 900)]) }],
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
  assert.deepEqual(ours?.stops[0]?.files[0]?.lines, lines([range(2)], [range(2, 3)]));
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
  assert.deepEqual((await now()).parts, []);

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
  const again = { scope: resolvedHeadScope(session), mode: "shown", conversation } as const;
  const spawned = recordGitSpawns(t);
  const { walkthrough } = await walkthroughFor(session, again);
  assert.equal((await walkthroughFor(session, again)).walkthrough, walkthrough, "the same one");
  assert.deepEqual(walkthrough, after);
  assert.deepEqual(spawned, []);
  await s.restart();
  assert.deepEqual(await walkOf(s.pr(), await s.page()), after);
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

void test("after a push, what was said of a file that changed is gone, and the rest stands", async (t) => {
  const saved = [thePart, closing, timeline("Runs"), testing];
  const s = await change(t, terminalBase, [terminalHead], writes(...saved));
  const old = await s.page();
  await written(old);
  const before = await walkOf(s.pr(), old);
  const review = async ({ headers }: Page): Promise<void> => {
    const [expectedHead] = s.oids.slice(-1);
    const body = { path: TERMINAL, commit: "head", reviewed: true, expectedHead, mode: "shown" };
    const init = { method: "POST", headers, body: JSON.stringify(body) };
    await ok(await fetch(`${s.pr()}/reviewed`, init));
  };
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
  assert.deepEqual(outline(await walkOf(pr, page)), [["story", "A second line", "file.txt"]]);
});
