// @vitest-environment node
// The reader's line in a stop of a walkthrough, in a real browser (headless Chrome over CDP): what
// Show, the context, wrap, the split view and going between a stop and the whole file do above it
// must not move it. The page is the real pane (`WalkStop.browserEntry.tsx`) with purr's styles.

import { dehydrate, QueryClient } from "@tanstack/react-query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  BlobPayload,
  ChangedSinceReviewEntry,
  DiffLine,
  WalkFile,
  WalkPart,
  WalkStop,
  Walkthrough,
} from "@purr/api-types";

import { incarnationOf } from "../api.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { diffKey, marksKey, notesKey, prBlobQuery, reviewKey, sessionKey } from "../queries.ts";
import { aiConversationsKey, aiWalkthroughKey } from "../queries/keys.ts";
import { HUNK_HEAD_HEIGHT } from "../lib/sectionVirtualizer.ts";
import type { UiState } from "../store.ts";
import { makeConversation } from "../test/aiFixtures.ts";
import { diffOf, fileRows, hunksAt } from "../test/diffRows.ts";
import {
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
} from "../test/fixtures.tsx";
import { openStopPage, type StopPage } from "../test/stopPage.ts";
import type { headParts, Place } from "./WalkStop.browserEntry.tsx";
import {
  atStop,
  makeWalkthrough,
  walkFile,
  walkPart,
  walkPayload,
  walkStop,
} from "../test/walkFixtures.ts";

const [FIRST, SECOND] = ["src/first.ts", "src/second.ts"];
/** As long as names of files get. */
const LONG = "src/components/conversation/PullRequestConversationThreadComposer.browser.test.tsx";
/** A file of the first stop alone where it is in one, and so shown rendered. */
const DOC = "docs/guide.md";
const FILES = [FIRST, SECOND, LONG];
const REVS = { left: "base-sha", right: "head-sha" };

/** A stretch of a file: what git would show of it, and the stop its changes are in. */
const STRETCH: [run: string, stop?: string][] = [
  [" 8"],
  ["+2", "one"],
  [" 2"],
  ["+1", "three"],
  [" 7"],
  ["-2", "two"],
  ["+9", "two"],
  [" 6"],
  ["-1", "one"],
  ["+2", "one"],
  [" 22"],
  ["+6", "three"],
  [" 5"],
];
const RUNS = Array.from({ length: 12 }, () => STRETCH).flat();

/** Every fifth line is too long for the pane. */
const rows: DiffLine[] = fileRows(RUNS.map(([run]) => run)).map((row, index) =>
  index % 5 === 0
    ? {
        ...row,
        text: `${row.text} // ${"and so on, unquestionablyAndWithoutException ".repeat(7)}`,
      }
    : row,
);

/** The lines of `path` that are of `stop`. */
const partOfStop = (path: string, stop: string): WalkFile => {
  const before: [number, number][] = [];
  const after: [number, number][] = [];
  let index = 0;
  for (const [run, owner] of RUNS) {
    const own = rows.slice(index, (index += Number(run.slice(1))));
    if (owner !== stop) continue;
    const [first, last] = [own[0]!, own.at(-1)!];
    if (first.type === "del") before.push([first.oldNumber!, last.oldNumber!]);
    else after.push([first.newNumber!, last.newNumber!]);
  }
  return walkFile(path, after, before);
};

const STOPS = makeWalkthrough(
  [
    walkPart(
      "p",
      ["one", "two", "three"].map((id) =>
        walkStop(
          id,
          [FIRST, SECOND].map((path) => partOfStop(path, id)),
        ),
      ),
    ),
  ],
  { revs: REVS },
);

/** What is open since the last review in the walkthroughs that have any. */
const openIn = (path: string): ChangedSinceReviewEntry => ({
  path,
  headPath: path,
  status: "changed",
  lines: 0,
  groups: [],
  modeFrom: "100644",
  headMode: "100755",
});

/** The lines of `DOC`: a list, with the changes of `RUNS`. */
const docRows: DiffLine[] = fileRows(RUNS.map(([run]) => run)).map((row) => ({
  ...row,
  text: `- ${row.text}`,
}));
const docWalk = (revs: typeof REVS): Walkthrough => {
  const linesOf = (type: "add" | "del"): [number, number][] =>
    docRows.flatMap((row) => {
      const line = type === "add" ? row.newNumber : row.oldNumber;
      return row.type === type && line !== null ? [[line, line]] : [];
    });
  const file = walkFile(DOC, linesOf("add"), linesOf("del"));
  return makeWalkthrough([walkPart("p", [walkStop("one", [file])])], { revs });
};
const docBlob = (rev: string, gone: "add" | "del"): BlobPayload => {
  const lines = docRows.flatMap(({ type, text }) => (type === gone ? [] : [text]));
  return {
    owner: "octo",
    repo: "purr",
    rev,
    oid: `blob-${rev}`,
    path: DOC,
    content: lines.join("\n"),
    lines,
    totalLines: lines.length,
    binary: false,
    size: lines.join("\n").length,
  };
};

interface Known {
  /** What is open since the last review. */
  open?: ChangedSinceReviewEntry[];
  /** More of the walkthrough is being written. */
  isWriting?: boolean;
  /** The versions the change is at, which a push moves before the walkthrough follows. */
  revs?: { left: string; right: string };
}

/** What the page knows of a change with `walk`. */
const seeded = (
  walk = STOPS,
  { open = [], isWriting = false, revs = REVS }: Known = {},
): unknown => {
  const client = new QueryClient();
  const base = makeSession();
  const session = makeSession({
    summary: { ...base.summary, changedSinceReview: open },
    snapshotId: "snap-1",
    base: revs.left,
    head: revs.right,
    headFiles: [...FILES, DOC].map((path) =>
      makeFile(path, {
        additions: 240,
        deletions: 36,
        ...(open.some((one) => one.path === path)
          ? { coverage: { covered: 0, total: 276, outstanding: 1 } }
          : {}),
      }),
    ),
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  client.setQueryData(notesKey(fixtureRef, "snap-1"), emptyNotes);
  client.setQueryData(marksKey(fixtureRef, "snap-1", "head", "shown"), {
    ...emptyMarks,
    base: revs.left,
    head: revs.right,
  });
  // As the one the server picks, and by its name for a reader who is in it.
  for (const of of [null, walk.id]) {
    client.setQueryData(
      aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown", of),
      walkPayload({ ...walk, ...(isWriting && { isWriting }) }),
    );
  }
  if (isWriting) {
    const { turns: _, ...its } = makeConversation({
      id: walk.conversation,
      subject: walk.conversation === walk.id ? { about: "all" } : { about: "new", line: [walk.id] },
      feature: "walkthrough",
      scope: "head",
      last: null,
    });
    client.setQueryData(aiConversationsKey(fixtureRef, incarnationOf(session)), {
      conversations: [{ ...its, running: "t1" }],
      unread: [],
    });
  }
  for (const path of [...FILES, DOC]) {
    for (const context of [3, 12, FULL_CONTEXT]) {
      client.setQueryData(diffKey(fixtureRef, "snap-1", "head", path, context, false), {
        ...diffOf(path, hunksAt(path === DOC ? docRows : rows, context)),
        revs,
      });
    }
  }
  for (const [rev, gone] of [
    [revs.left, "add"],
    [revs.right, "del"],
  ] as const) {
    const { queryKey } = prBlobQuery(fixtureRef, "snap-1", DOC, rev);
    client.setQueryData(queryKey, docBlob(rev, gone));
  }
  return dehydrate(client);
};

const UI: Partial<UiState> = {
  pr: fixtureRef,
  scope: "head",
  booted: true,
  routeSettled: true,
  path: FIRST,
  dir: "",
  panels: { active: "main", panels: [{ id: "main", path: FIRST, dir: "", stop: atStop("one") }] },
  hideWhitespace: false,
  view: "unified",
  wrap: false,
  context: 3,
};

let page: StopPage;
const call = <T,>(name: string, ...args: unknown[]): Promise<T> => page.call<T>(name, ...args);

const mount = async (
  name = "mount",
  walk = STOPS,
  ui = UI,
  known: Known = {},
  panel?: number,
): Promise<void> => {
  await page.load();
  await call(name, seeded(walk, known), ui, panel);
};

beforeAll(async () => {
  page = await openStopPage();
}, 240_000);

afterAll(() => page?.close());

type HeadParts = ReturnType<typeof headParts>;

interface Seen extends Place {
  top: number;
}

/** Own line `at` of the stop in `path`, which every setting shows. */
const own = (path: string, at: number): Place => ({
  path,
  key: `RIGHT:${String(partOfStop(path, "one").lines.after[at]!.start)}`,
});

const PLACES = [own(FIRST, 2), own(FIRST, 5), own(FIRST, 9), own(SECOND, 1), own(SECOND, 5)];
const NAMED = PLACES.map((place) => [`${place.key} of ${place.path ?? ""}`, place] as const);

/** Puts the row of `place` right under the headers, so it is the first line a reader sees. */
const readFrom = async (place: Place): Promise<Seen> => {
  await call("scrollTo", place, 74);
  const seen = await call<Seen>("first");
  expect(seen).toMatchObject(place);
  return seen;
};

const driftFrom = async ({ top, ...place }: Seen): Promise<number | null> => {
  const now = await call<number | null>("topOf", place);
  return now === null ? null : Math.abs(now - top);
};

it("draws the head of a hunk and a fold as high as a section is guessed with", async () => {
  await mount();
  expect(await call("headHeights")).toEqual({
    heads: [HUNK_HEAD_HEIGHT],
    folds: [HUNK_HEAD_HEIGHT],
  });
});

it("stays in the middle of a file whose rows come after the scroll to it", async () => {
  await mount();
  expect(await call("goInto", SECOND, 1400)).toBe(0);
});

describe("the first line on screen in a stop", () => {
  it.each(NAMED)(
    "stays where it is at %s through every setting",
    async (_, place) => {
      await mount();
      let before = await readFrom(place);
      const moved: unknown[] = [];
      const gestures = [
        "x",
        "x",
        "x",
        "wrap",
        "x",
        "x",
        "x",
        "split",
        "x",
        "x",
        "x",
        "wrap",
        "split",
      ];
      for (const gesture of gestures) {
        await call("press", gesture);
        const drift = await driftFrom(before);
        if (drift === null || drift > 0.5) {
          moved.push({ gesture, drift, now: await call("setting") });
          before = { ...place, top: (await call<number | null>("topOf", place)) ?? before.top };
        }
      }
      expect(moved).toEqual([]);
    },
    120_000,
  );

  it.each(["below", "above"])(
    "stays where it is when Show opens lines %s it",
    async (where) => {
      await mount();
      for (const place of PLACES) {
        // With a fold above in sight, the first line is one of those that come after it.
        await call("scrollTo", place, where === "above" ? 150 : 74);
        const before = await call<Seen>("first");
        expect(before.path).toBe(place.path);
        expect(await call("show", where, before)).toBe(true);
        expect(await driftFrom(before)).toBeLessThanOrEqual(0.5);
      }
    },
    120_000,
  );

  it.each(NAMED)(
    "is there again at %s after a look at the whole file",
    async (_, place) => {
      await mount();
      const inStop = await readFrom(place);
      await call("go", place.path);
      await call("scrollTo", { ...PLACES[1]!, path: null }, 74);
      const whole = await call<Seen>("first");
      await call("go", place.path, "one");
      expect(await driftFrom(inStop)).toBeLessThanOrEqual(0.5);
      await call("go", place.path);
      expect(await driftFrom(whole)).toBeLessThanOrEqual(0.5);
    },
    120_000,
  );
});

describe("the page of a walkthrough", () => {
  const LONGEST = makeWalkthrough(
    [walkPart("p", [walkStop("one", [partOfStop(LONG, "one"), partOfStop(SECOND, "one")])])],
    { revs: REVS },
  );
  const at = (path: string, stop: string): UiState["panels"] => ({
    active: "main",
    panels: [{ id: "main", path, dir: "", stop: atStop(stop) }],
  });
  const AT_LONG: Partial<UiState> = { ...UI, path: LONG, panels: at(LONG, "one") };
  const widen = (width: number): Promise<unknown> => page.resize(width, 800);
  afterAll(() => page.send("Emulation.clearDeviceMetricsOverride", {}));

  it.each([1360, 1024, 860])(
    "keeps the whole name of what its bar marks at %i px",
    async (width) => {
      await widen(width);
      await mount("mountWalk", LONGEST, AT_LONG);
      const { text, cut } = await call<{ text: string; cut: string[] }>("bar");
      expect(text).toContain(
        "Mark PullRequestConversationThreadComposer.browser.test.tsx reviewed",
      );
      expect(cut).toEqual([]);
    },
  );

  it.each([
    [860, undefined, true],
    [1360, 380, true],
    [1360, undefined, false],
  ])(
    "has all the words of a tick that closes more, at %i px with %s for the panel, also folded",
    async (width, panel, isUnder) => {
      await widen(width);
      const mode = walkStop("one", [walkFile(LONG, [], [], { isLineless: true })]);
      const walk = makeWalkthrough([walkPart("p", [mode])], { revs: REVS });
      await mount("mountWalk", walk, AT_LONG, { open: [openIn(LONG)] }, panel);
      for (const isFolded of [false, true]) {
        if (isFolded) await call("foldFirst");
        const { name, tick, head, under } = await call<HeadParts>("headParts");
        expect(tick).toMatchObject({ words: "Reviewed, with what is still open", isCut: false });
        expect(tick.right).toBeLessThanOrEqual(head.right);
        expect(tick.bottom).toBeLessThanOrEqual(head.bottom);
        expect(tick.top >= name.bottom).toBe(isUnder);
        expect(under).toBeGreaterThanOrEqual(head.bottom);
      }
    },
  );

  describe("with a long word on what it is for", () => {
    const words = "Every request checks who asks before it reads what was asked for. ".repeat(40);
    const titled = makeWalkthrough(
      [
        {
          ...walkPart("p", [
            ...Array.from({ length: 30 }, (_, index) =>
              walkStop(`early${String(index)}`, [walkFile(FIRST, [[1, 1]])]),
            ),
            walkStop(
              "middle",
              [FIRST, SECOND].map((path) => partOfStop(path, "one")),
              {
                title: "Ask the new function in every place that asked the old one before",
              },
            ),
            ...Array.from({ length: 30 }, (_, index) =>
              walkStop(`late${String(index)}`, [walkFile(FIRST, [[2, 2]])]),
            ),
          ]),
          problem: words,
        },
      ],
      { revs: REVS },
    );
    const { title } = titled.parts[0]!.stops[30]!;

    it.each([1360, 1024, 860])(
      "has the whole title of the stop in sight, and its rows in the list, at %i px",
      async (width) => {
        await widen(width);
        await mount("mountWalk", titled);
        // From above it in the list, and from below.
        for (const [from, file] of [
          ["early0", 0],
          ["early0", 1],
          ["late29", 0],
          ["late29", 1],
        ] as const) {
          await call("walkTo", from);
          await call("walkTo", "middle", file);
          expect(await call("inSight")).toEqual({ title, stopRow: true, fileRow: true });
        }
      },
      30_000,
    );

    it("leaves the list where the reader scrolled it", async () => {
      await widen(1024);
      await mount("mountWalk", titled);
      await call("walkTo", "middle", 1);
      expect(await call("scrollListAway")).toBe(0);
    });
  });

  it("opens a stop at its start again after it was read further down", async () => {
    await widen(1360);
    await mount("mountWalk");
    await call("drawnInScroll", 900, 10);
    expect(await call("clickRow", "Stop two")).toEqual({ path: FIRST, top: 0 });
    expect(await call("clickRow", "Stop one")).toEqual({ path: FIRST, top: 0 });
  });

  it("opens what was put aside at its first file, once its files are shown", async () => {
    await widen(1360);
    const aside = walkStop(
      "aside",
      [FIRST, SECOND].map((path) => partOfStop(path, "one")),
      { kind: "rest", title: "Put aside" },
    );
    const { parts } = STOPS;
    const others = parts[0]!.stops.filter(({ id }) => id !== "one");
    const walk = makeWalkthrough([{ ...parts[0]!, stops: others }], { revs: REVS, last: [aside] });
    await mount("mountWalk", walk, { ...UI, panels: at(FIRST, "two") });
    await call("clickRow", "Put aside");
    expect(await call("clickRow", "second.ts")).toMatchObject({ path: SECOND });
    await call("clickRow", "Stop two");
    expect(await call("clickRow", "Put aside")).toEqual({ path: FIRST, top: 0 });
  });

  it("comes back to the same line and offset from a jump, at every step", async () => {
    await widen(1360);
    await mount("mountWalk");
    for (const [title, away] of [
      ["Stop one", "Stop two"],
      ["Stop two", "Stop three"],
      ["Stop three", "Stop one"],
    ] as const) {
      // Taken up as the path, from the first file to well into the second.
      await call("walkTo", title.slice("Stop ".length));
      for (const down of [137, 1900, 3301]) {
        await call("drawnInScroll", down, 12);
        const before = await call<Seen>("first");
        const { path } = await call<{ path: string }>("bar");
        await call("clickRow", away);
        expect((await call<{ text: string }>("bar")).text).toContain("You left the path");
        await call("comeBack");
        expect(await driftFrom(before)).toBeLessThanOrEqual(0.5);
        expect((await call<{ path: string }>("bar")).path).toBe(path);
        expect((await call<{ text: string }>("bar")).text).not.toContain("You left the path");
      }
    }
  }, 120_000);

  it("says which file with something open is read, once it was scrolled to", async () => {
    await widen(1360);
    const mode = walkStop(
      "one",
      FILES.map((path) => walkFile(path, [], [], { open: [] })),
      { kind: "outstanding", title: "Still open" },
    );
    const walk = makeWalkthrough([], { revs: REVS, last: [mode] });
    await mount("mountWalk", walk, UI, { open: FILES.map(openIn) });
    expect((await call<{ text: string }>("bar")).text).toContain("Mark first.ts reviewed");
    const { during } = await call<{ during: number }>("scrollToFile", LONG);
    expect(during).toBe(0);
    expect((await call<{ text: string }>("bar")).text).toContain(
      "Mark PullRequestConversationThreadComposer.browser.test.tsx reviewed",
    );
  });

  it("draws nothing but the lines while it is scrolled, and then says which file is read", async () => {
    await widen(1360);
    await mount("mountWalk");
    expect((await call<{ path: string }>("bar")).path).toBe(FIRST);
    // From the first file well into the second.
    const { during, after } = await call<{ during: number; after: number }>(
      "drawnInScroll",
      9000,
      60,
    );
    expect(during).toBe(0);
    expect(after).toBeGreaterThan(0);
    const { path, text } = await call<{ path: string; text: string }>("bar");
    expect(path).toBe(SECOND);
    expect(text).toContain("Mark second.ts reviewed");
  });

  describe("while more of it is written", () => {
    type Listed = { title: string; top: number }[];
    const files = (id: string): WalkFile[] => [FIRST, SECOND].map((path) => partOfStop(path, id));
    const leftOf = (...ids: string[]): WalkStop[] => [
      walkStop("left", ids.flatMap(files), { kind: "unplaced" }),
    ];
    /** Its title takes nearly a line, so whatever is said beside it would take another. */
    const begun = (...ids: string[]): WalkPart => ({
      ...walkPart(
        "p",
        ids.map((id) => walkStop(id, files(id))),
      ),
      title: "One place decides when a token is refreshed, and all that ask for one wait for it",
    });
    /** The first stop alone, as a reader who starts at once has it. */
    const EARLY = makeWalkthrough([begun("one")], { revs: REVS, last: leftOf("two", "three") });
    const LATER = [
      // One more in the same part, and then the next part.
      makeWalkthrough([begun("one", "two")], { revs: REVS, last: leftOf("three") }),
      makeWalkthrough([begun("one", "two"), walkPart("q", [walkStop("three", files("three"))])], {
        revs: REVS,
      }),
    ];

    it("keeps the line that is read and its row where they are, at every width", async () => {
      for (const width of [1360, 1024, 860]) {
        await widen(width);
        await mount("mountWalk", EARLY, UI, { isWriting: true });
        for (const down of [0, 1900]) {
          await call("drawnInScroll", down, 12);
          const { path, key } = await call<Seen>("first");
          const before = await call<number>("topInWindow", { path, key });
          const rowsBefore = await call<Listed>("listed");
          for (const [index, walk] of LATER.entries()) {
            await call("learn", seeded(walk, { isWriting: index < LATER.length - 1 }));
            const now = await call<Listed>("listed");
            expect(now.map(({ title }) => title)).toContain(["Stop two", "Part q"][index]);
            expect(now.slice(0, rowsBefore.length)).toEqual(rowsBefore);
            expect(await call("topInWindow", { path, key })).toBe(before);
          }
          await call("learn", seeded(EARLY, { isWriting: true }));
        }
      }
    }, 120_000);

    it("keeps the line and its row where they are when a push is told", async () => {
      const parts = [begun("one", "two")];
      const added = { parts, last: [walkStop("new", files("three"), { kind: "new" })] };
      const push = { added: 9, gone: 1, old: 2 };
      const whole = [...parts, walkPart("q", [walkStop("three", files("three"))])];
      const next = { revs: REVS, conversation: "c2" };
      const steps: [walk: Walkthrough, isWriting: boolean][] = [
        [makeWalkthrough(parts, { revs: REVS, ...added, push }), false],
        [makeWalkthrough(parts, { ...next, last: leftOf("three") }), true],
        [makeWalkthrough(whole, next), true],
        [makeWalkthrough(whole, next), false],
      ];
      for (const width of [1360, 1024, 860]) {
        await widen(width);
        await mount("mountWalk", makeWalkthrough(parts, { revs: REVS }));
        await call("drawnInScroll", 1900, 12);
        const { path, key } = await call<Seen>("first");
        const before = await call<number>("topInWindow", { path, key });
        const rowsBefore = await call<Listed>("listed");
        for (const [walk, isWriting] of steps) {
          await call("learn", seeded(walk, { isWriting }));
          expect(await call("topInWindow", { path, key })).toBe(before);
          expect((await call<Listed>("listed")).slice(0, rowsBefore.length)).toEqual(rowsBefore);
          const said = await call<string | null>("noticed");
          if (walk.push === null) expect(said).toBeNull();
          else expect(said).toContain("9 lines are new");
        }
      }
    }, 120_000);

    it("keeps the line that is read where it is while a push is followed", async () => {
      const parts = [begun("one", "two")];
      const pushed = { left: "base-sha", right: "pushed-sha" };
      const told = makeWalkthrough(parts, { revs: REVS });
      for (const width of [1360, 1024, 860]) {
        await widen(width);
        await mount("mountWalk", told, { ...UI, wrap: true });
        await call("drawnInScroll", 1900, 12);
        const { path, key } = await call<Seen>("first");
        const before = await call<number>("topInWindow", { path, key });
        // The rows of the new version are there before it is known which are the stop's.
        await call("learn", seeded(told, { revs: pushed }));
        expect(await call("topInWindow", { path, key })).toBeNull();
        await call("learn", seeded({ ...told, revs: pushed }, { revs: pushed }));
        expect(await call("topInWindow", { path, key })).toBe(before);
      }
    }, 120_000);

    it("keeps the line that is read in a rendered file where it is while a push is followed", async () => {
      const pushed = { left: "base-sha", right: "pushed-sha" };
      const told = docWalk(REVS);
      const panels = {
        active: "main",
        panels: [{ id: "main", path: DOC, dir: "", stop: atStop("one") }],
      };
      for (const width of [1360, 860]) {
        await widen(width);
        await mount("mountWalk", told, { ...UI, markdownDiffMode: "rendered", path: DOC, panels });
        await call("drawnInScroll", 1900, 12);
        const { path, key } = await call<Seen>("first");
        const before = await call<number>("topInWindow", { path, key });
        await call("learn", seeded(told, { revs: pushed }));
        expect(await call("topInWindow", { path, key })).toBeNull();
        await call("learn", seeded(docWalk(pushed), { revs: pushed }));
        expect(await call("topInWindow", { path, key })).toBe(before);
      }
    }, 120_000);

    it("keeps the line that is read where it is when the words over the code change", async () => {
      const long =
        "A token that ran out was asked for by every request at once, and the last answer won. ";
      const worded = (title: string, problem: string): Walkthrough =>
        makeWalkthrough([{ ...walkPart("p", [walkStop("one", files("one"))]), title, problem }], {
          revs: REVS,
          last: leftOf("two", "three"),
        });
      for (const width of [1360, 860]) {
        await widen(width);
        await mount("mountWalk", worded("Stop one", ""), UI, { isWriting: true });
        await call("drawnInScroll", 1900, 12);
        const { path, key } = await call<Place>("firstSeen");
        const before = await call<number>("topInWindow", { path, key });
        expect(await call("isRowSeen", { path, key })).toBe(true);
        for (const walk of [
          worded("Stop one", long.repeat(2)),
          worded("One place decides when a token is refreshed", long.repeat(2)),
          worded("One place decides when a token is refreshed", long),
          worded("Stop one", ""),
        ]) {
          await call("learn", seeded(walk, { isWriting: true }));
          const drift = Math.abs((await call<number>("topInWindow", { path, key })) - before);
          expect(drift).toBeLessThanOrEqual(0.5);
          // It is at the same place, and nothing came over it there.
          expect(await call("isRowSeen", { path, key })).toBe(true);
        }
      }
    }, 120_000);

    it("keeps the row that is read where it is when what is above it comes later", async () => {
      const three = walkStop("three", files("three"));
      const only = (title: string): Walkthrough =>
        makeWalkthrough([{ ...walkPart("q", [three]), title }], {
          revs: REVS,
          last: leftOf("one", "two"),
        });
      const long = "What is asked again waits for the token that is on its way, wherever it began";
      const both = makeWalkthrough(
        [begun("one", "two"), { ...walkPart("q", [three]), title: long }],
        { revs: REVS },
      );
      for (const width of [1360, 1024, 860]) {
        await widen(width);
        await mount(
          "mountWalk",
          only("Stop three"),
          { ...UI, panels: at(FIRST, "three") },
          { isWriting: true },
        );
        const row = async (): Promise<number> =>
          (await call<Listed>("listed")).findLast(({ title }) => title === "Stop three")!.top;
        const before = await row();
        // The title of its part, which has that of the stop until then, and the part before that.
        for (const [walk, isWriting] of [
          [only(long), true],
          [both, true],
          [both, false],
        ] as const) {
          await call("learn", seeded(walk, { isWriting }));
          expect(Math.abs((await row()) - before)).toBeLessThanOrEqual(0.5);
        }
        expect((await call<Listed>("listed")).length).toBeGreaterThan(3);
      }
    }, 120_000);

    it("keeps the rows of the list where they are, however far it is scrolled", async () => {
      await widen(1360);
      const lines = partOfStop(LONG, "two").lines.after;
      const many = (count: number): WalkStop[] =>
        Array.from({ length: count }, (_, index) => {
          const { start } = lines[index % lines.length]!;
          const line = start + Math.floor(index / lines.length);
          return walkStop(`s${String(index)}`, [walkFile(LONG, [[line, line]])]);
        });
      const all = many(60);
      const written = (count: number, isWhole = false): Walkthrough =>
        makeWalkthrough([walkPart("p", all.slice(0, count))], {
          revs: REVS,
          last: isWhole ? [] : leftOf("one"),
        });
      await mount(
        "mountWalk",
        written(40),
        { ...UI, path: LONG, panels: at(LONG, "s0") },
        { isWriting: true },
      );
      for (const down of [0, 300, 100_000]) {
        await call("scrollList", down);
        const before = await call<Listed>("listed");
        expect(before.length).toBeGreaterThanOrEqual(40);
        for (const [walk, isWriting] of [
          [written(41), true],
          [written(55), true],
          [written(60, true), false],
        ] as const) {
          await call("learn", seeded(walk, { isWriting }));
          const now = await call<Listed>("listed");
          expect(now.slice(0, before.length)).toEqual(before);
          expect(now.length).toBeGreaterThan(before.length);
        }
        await call("learn", seeded(written(40), { isWriting: true }));
      }
    }, 120_000);
  });
});
