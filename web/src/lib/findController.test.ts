import { useUi } from "../store.ts";
import { resetUi } from "../test/fixtures.tsx";
import { COMMIT_MAIN_PANEL_ID, registerFindSurface } from "./findSources.ts";
import { findController, peekFindController, disposeFindController } from "./findController.ts";
import { describe, expect, it, vi } from "vitest";
import type { FindIndex } from "./find.ts";
import type { FindSources } from "./findSources.ts";
import {
  createFindController,
  lastAboveRow,
  type FindEnv,
  type FindProjection,
} from "./findController.ts";

const line = (n: number, text: string) => ({
  type: "add" as const,
  text,
  oldNumber: null,
  newNumber: n,
});
const sourcesOf = (
  texts: string[],
  path = "a.ts",
  view: "unified" | "split" = "unified",
): FindSources => {
  const hunks = [
    { header: "", oldStart: 0, newStart: 1, lines: texts.map((t, i) => line(i + 1, t)) },
  ];
  return {
    view,
    files: [
      { path, eligibility: "loaded", response: null, file: null, hunks, whitespace: undefined },
    ],
  };
};

const noop = () => {};

/** A hand-driven environment: frames, timers and gestures run when the test says. */
const fakeEnv = (initial: FindSources) => {
  let sources = initial;
  let docId: string | null = "doc-1";
  let gesture = false;
  let anchor = 0;
  const frames: (() => void)[] = [];
  const timers: { cb: () => void; ms: number; live: boolean }[] = [];
  const idle: (() => void)[] = [];
  let onInputs: () => void = noop;
  const projections: FindProjection[] = [];
  const tail = { close: vi.fn(), clear: vi.fn() };
  const handOff = vi.fn();
  const env: FindEnv = {
    docId: () => docId,
    sources: () => sources,
    anchorRow: () => anchor,
    activePath: () => "a.ts",
    watch: (cb) => {
      onInputs = cb;
      return () => {};
    },
    frame: (cb) => {
      frames.push(cb);
      return () => {
        const i = frames.indexOf(cb);
        if (i !== -1) frames.splice(i, 1);
      };
    },
    timer: (cb, ms) => {
      const t = { cb, ms, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
    isGestureActive: () => gesture,
    onGestureIdle: (cb) => {
      idle.push(cb);
      return () => {
        const i = idle.indexOf(cb);
        if (i !== -1) idle.splice(i, 1);
      };
    },
    project: (p) => projections.push(p),
    handOff,
    tail,
    landingDeadlineMs: 3000,
  };
  return {
    env,
    projections,
    tail,
    handOff,
    setSources: (s: FindSources) => {
      sources = s;
      onInputs();
    },
    setDoc: (id: string | null) => {
      docId = id;
      onInputs();
    },
    setAnchor: (row: number) => {
      anchor = row;
    },
    setGesture: (on: boolean) => {
      gesture = on;
      if (!on) idle.splice(0).forEach((cb) => cb());
    },
    runFrames: () => frames.splice(0).forEach((cb) => cb()),
    fireTimers: (ms?: number) =>
      timers.splice(0).forEach((t) => {
        if (t.live && (ms === undefined || t.ms === ms)) t.cb();
      }),
  };
};

describe("findController", () => {
  it("typed publishes the draft only: no query, no index work, no projection write", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open();
    const writes = f.projections.length;
    c.typed("nee");
    expect(c.getSnapshot().draft).toBe("nee");
    expect(c.getSnapshot().query).toBe("");
    expect(c.getSnapshot().index.matches).toHaveLength(0);
    expect(f.projections.length).toBe(writes);
  });

  it("timer expiry commits through the scheduler and issues a reveal", () => {
    const f = fakeEnv(sourcesOf(["x", "needle"]));
    const c = createFindController(f.env);
    c.open();
    c.typed("needle");
    f.fireTimers(100);
    expect(c.getSnapshot().query).toBe("");
    f.runFrames();
    const s = c.getSnapshot();
    expect(s.query).toBe("needle");
    expect(s.current?.line).toBe(2);
    expect(s.reveal?.state).toBe("pending");
    expect(f.projections.at(-1)?.current?.line).toBe(2);
  });

  it("the scheduler waits out a gesture before publishing", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open();
    c.typed("needle");
    f.fireTimers(100);
    f.setGesture(true);
    f.runFrames();
    expect(c.getSnapshot().query).toBe("");
    f.setGesture(false);
    f.runFrames();
    expect(c.getSnapshot().query).toBe("needle");
  });

  it("composition never commits mid-composition", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open();
    c.compositionStart();
    c.typed("ne");
    f.fireTimers();
    f.runFrames();
    expect(c.getSnapshot().query).toBe("");
    c.next();
    expect(c.getSnapshot().query).toBe("");
    c.compositionEnd("needle");
    f.fireTimers(100);
    f.runFrames();
    expect(c.getSnapshot().query).toBe("needle");
  });

  it("next with a pending draft lands on its first match at or below the anchor, with no extra step", () => {
    const f = fakeEnv(sourcesOf(["needle", "x", "needle", "needle"]));
    const c = createFindController(f.env);
    c.open();
    f.setAnchor(1);
    c.typed("needle");
    c.next();
    expect(c.getSnapshot().query).toBe("needle");
    expect(c.getSnapshot().current?.line).toBe(3);
  });

  it("prev with a pending draft lands on the last match above the anchor", () => {
    const f = fakeEnv(sourcesOf(["needle", "x", "needle", "needle"]));
    const c = createFindController(f.env);
    c.open();
    f.setAnchor(2);
    c.typed("needle");
    c.prev();
    expect(c.getSnapshot().current?.line).toBe(1);
  });

  it("next steps and wraps in the validated index", () => {
    const f = fakeEnv(sourcesOf(["needle", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    expect(c.getSnapshot().current?.line).toBe(1);
    c.next();
    expect(c.getSnapshot().current?.line).toBe(2);
    c.next();
    expect(c.getSnapshot().current?.line).toBe(1);
  });

  it("next validates the sources first: a source change queued but not yet published is seen", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    f.setSources(sourcesOf(["needle", "needle"]));
    c.next();
    expect(c.getSnapshot().index.matches).toHaveLength(2);
    expect(c.getSnapshot().current?.line).toBe(2);
  });

  it("open() restores the last query with marks and no reveal", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    c.close();
    c.open();
    const s = c.getSnapshot();
    expect(s.draft).toBe("needle");
    expect(s.current?.line).toBe(1);
    expect(s.reveal?.state).not.toBe("pending");
  });

  it("close drops unfinished typing and reopening shows the last query", () => {
    const f = fakeEnv(sourcesOf(["needle", "other"]));
    const c = createFindController(f.env);
    c.open("needle");
    c.typed("oth");
    c.close();
    expect(f.tail.close).toHaveBeenCalledTimes(1);
    expect(f.projections.at(-1)).toEqual({ open: false, query: "needle", current: null });
    c.open();
    expect(c.getSnapshot().draft).toBe("needle");
    expect(c.getSnapshot().query).toBe("needle");
  });

  it("open(prefill) on a closed bar opens it, commits, reveals and selects", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const s = c.getSnapshot();
    expect(s.open).toBe(true);
    expect(s.draft).toBe("needle");
    expect(s.query).toBe("needle");
    expect(s.reveal?.state).toBe("pending");
    expect(s.selectSeq).toBe(1);
  });

  it("refocus keeps the pending draft", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open();
    c.typed("nee");
    c.open();
    expect(c.getSnapshot().draft).toBe("nee");
    expect(c.getSnapshot().focusSeq).toBe(2);
  });

  it("a gesture revokes a pending reveal at once and publishes later", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const id = c.getSnapshot().reveal!.id;
    f.setGesture(true);
    c.gesture();
    expect(c.isPending(id, "doc-1")).toBe(false);
    expect(c.getSnapshot().reveal?.state).toBe("pending");
    f.runFrames();
    f.setGesture(false);
    f.runFrames();
    expect(c.getSnapshot().reveal?.state).toBe("revoked");
  });

  it("ackReveal applies once; an applied request is never pending again", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const id = c.getSnapshot().reveal!.id;
    c.ackReveal(id);
    expect(c.isPending(id, "doc-1")).toBe(false);
    f.runFrames();
    expect(c.getSnapshot().reveal?.state).toBe("applied");
  });

  it("a row-source change keeps current when it still exists and issues no reveal", () => {
    const f = fakeEnv(sourcesOf(["needle", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    c.next();
    const id = c.getSnapshot().reveal!.id;
    c.ackReveal(id);
    f.setSources(sourcesOf(["needle", "needle"], "a.ts", "split"));
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(2);
    expect(c.getSnapshot().reveal?.id).toBe(id);
  });

  it("a removed current moves to the first match at or after its old row, and a pending reveal for it is revoked", () => {
    const f = fakeEnv(sourcesOf(["needle", "needle", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    c.next();
    f.setSources(sourcesOf(["needle", "x", "needle"]));
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(3);
    expect(c.getSnapshot().reveal?.state).toBe("revoked");
  });

  it("replacement waits for placeRestored, and readiness for a stale document is ignored", () => {
    const f = fakeEnv(sourcesOf(["needle", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    f.setDoc("doc-2");
    f.runFrames();
    expect(c.getSnapshot().current).toBeNull();
    expect(c.getSnapshot().index.matches).toHaveLength(2);
    c.placeRestored("doc-1");
    f.runFrames();
    expect(c.getSnapshot().current).toBeNull();
    f.setAnchor(1);
    c.placeRestored("doc-2");
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(2);
    expect(c.getSnapshot().reveal?.state).not.toBe("pending");
    expect(f.tail.clear).toHaveBeenCalled();
  });

  it("next before readiness wins; readiness after it is ignored", () => {
    const f = fakeEnv(sourcesOf(["needle", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    f.setDoc("doc-2");
    f.runFrames();
    c.next();
    expect(c.getSnapshot().current?.line).toBe(1);
    f.setAnchor(1);
    c.placeRestored("doc-2");
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(1);
  });

  it("the deadline seats the first match even with a nonzero anchor; readiness after it is ignored", () => {
    const f = fakeEnv(sourcesOf(["needle", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    f.setDoc("doc-2");
    f.setAnchor(1);
    f.fireTimers(3000);
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(1);
    c.placeRestored("doc-2");
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(1);
  });

  it("a changed line in a present section invalidates the pending request immediately", () => {
    const f = fakeEnv(sourcesOf(["x", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const id = c.getSnapshot().reveal!.id;
    f.setSources(sourcesOf(["x", "gone"]));
    expect(c.isPending(id, "doc-1")).toBe(false);
  });

  it("a pending LEFT context target is revoked at once when the view turns unified", () => {
    const hunks = [
      {
        header: "",
        oldStart: 1,
        newStart: 1,
        lines: [{ type: "context" as const, text: "needle", oldNumber: 1, newNumber: 1 }],
      },
    ];
    const at = (view: "unified" | "split"): FindSources => ({
      view,
      files: [
        {
          path: "a.ts",
          eligibility: "loaded",
          response: null,
          file: null,
          hunks,
          whitespace: undefined,
        },
      ],
    });
    const f = fakeEnv(at("split"));
    const c = createFindController(f.env);
    c.open("needle"); // split: LEFT:1 is the first cell
    const { id, target } = c.getSnapshot().reveal!;
    expect(target.side).toBe("LEFT");
    f.setSources(at("unified"));
    expect(c.isPending(id, "doc-1")).toBe(false);
  });

  it("an identical source notification keeps the index object", () => {
    const sources = sourcesOf(["needle"]);
    const f = fakeEnv(sources);
    const c = createFindController(f.env);
    c.open("needle");
    const before = c.getSnapshot().index;
    f.setSources(sources);
    f.runFrames();
    expect(c.getSnapshot().index).toBe(before);
  });

  it("next with no matches still consumes initialization", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    f.setDoc("doc-2");
    f.setSources(sourcesOf(["gone"]));
    f.runFrames();
    c.next();
    f.setSources(sourcesOf(["needle"]));
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(1);
  });

  it("isPending checks the document", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const id = c.getSnapshot().reveal!.id;
    expect(c.isPending(id, "doc-1")).toBe(true);
    f.setDoc("doc-2");
    expect(c.isPending(id, "doc-1")).toBe(false);
  });

  it("the hand-off cancels the debounce and uses the active file without a current match", () => {
    const f = fakeEnv(sourcesOf(["x"]));
    const c = createFindController(f.env);
    c.open();
    c.typed("zzz");
    c.searchWholeFile();
    f.fireTimers();
    f.runFrames();
    expect(c.getSnapshot().query).toBe("");
    expect(f.handOff).toHaveBeenCalledWith({ query: "zzz", path: "a.ts" });
  });

  it("a newer navigation cancels the pending reveal, and the one a pause in typing would start", () => {
    const f = fakeEnv(sourcesOf(["needle", "other"]));
    const c = createFindController(f.env);
    c.open("needle");
    const { id } = c.getSnapshot().reveal!;
    c.navigated();
    expect(c.isPending(id, "doc-1")).toBe(false);

    c.typed("other");
    c.navigated();
    f.fireTimers();
    f.runFrames();
    // The query still runs, and the bar stays: only the diff isn't moved.
    expect(c.getSnapshot()).toMatchObject({ open: true, query: "other" });
    expect(c.getSnapshot().current?.line).toBe(2);
    expect(c.getSnapshot().reveal?.state).not.toBe("pending");

    c.typed("needle");
    f.fireTimers();
    f.runFrames();
    expect(c.getSnapshot().reveal?.state).toBe("pending");
  });

  it("dispose revokes, clears the tail and cancels scheduled work", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const id = c.getSnapshot().reveal!.id;
    c.typed("other");
    c.dispose();
    f.fireTimers();
    f.runFrames();
    expect(c.isPending(id, "doc-1")).toBe(false);
    expect(c.getSnapshot().query).toBe("needle");
    expect(f.tail.clear).toHaveBeenCalled();
  });

  it("a pending target whose section disappears is revoked immediately", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const id = c.getSnapshot().reveal!.id;
    f.setSources(sourcesOf(["needle"], "b.ts"));
    expect(c.isPending(id, "doc-1")).toBe(false);
  });

  it("typing publishes only the draft while a document reconciliation is queued", () => {
    const f = fakeEnv(sourcesOf(["needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    const writes = f.projections.length;
    f.setGesture(true);
    f.setDoc("doc-2");
    c.typed("needles");
    expect(c.getSnapshot().draft).toBe("needles");
    expect(f.projections.length).toBe(writes);
    expect(c.getSnapshot().docId).toBe("doc-1");
  });

  it("next consumes an armed debounce even when the draft equals the query", () => {
    const f = fakeEnv(sourcesOf(["needle", "needle"]));
    const c = createFindController(f.env);
    c.open("needle");
    c.typed("needl");
    c.typed("needle");
    c.next();
    expect(c.getSnapshot().current?.line).toBe(2);
    const id = c.getSnapshot().reveal!.id;
    f.fireTimers(100);
    f.runFrames();
    expect(c.getSnapshot().current?.line).toBe(2);
    expect(c.getSnapshot().reveal?.id).toBe(id);
  });
});

const index = (rows: number[]): FindIndex => ({
  matches: rows.map((row) => ({ section: "a", side: "RIGHT", line: row, start: 0, end: 1, row })),
  capped: false,
  rowOfKey: () => undefined,
});

describe("lastAboveRow", () => {
  it("finds the last match strictly above, wrapping to the last", () => {
    expect(lastAboveRow(index([0, 2, 4]), 3)).toBe(1);
    expect(lastAboveRow(index([0, 2, 4]), 0)).toBe(2);
    expect(lastAboveRow(index([0, 2, 4]), 9)).toBe(2);
    expect(lastAboveRow(index([]), 1)).toBe(-1);
  });
});

it("keeps the standalone commit controller through panel changes and disposes it on exit", () => {
  resetUi({ activeCommit: { repoPath: "octo/purr", oid: "abc", tab: "commit" } });
  const controller = findController(COMMIT_MAIN_PANEL_ID);
  useUi.setState({ panels: { ...useUi.getState().panels, active: "blob" } });
  expect(peekFindController(COMMIT_MAIN_PANEL_ID)).toBe(controller);
  useUi.setState({ activeCommit: null });
  expect(peekFindController(COMMIT_MAIN_PANEL_ID)).toBeUndefined();
  disposeFindController(COMMIT_MAIN_PANEL_ID);
});

it("disposes an unmounted commit surface after allowing Strict Mode to remount", async () => {
  resetUi({ activeCommit: { repoPath: "octo/purr", oid: "abc", tab: "commit" } });
  const surface = {
    docId: () => "commit",
    activePath: () => null,
    readSources: () => ({ view: "unified" as const, files: [] }),
  };
  const off = registerFindSurface(COMMIT_MAIN_PANEL_ID, surface);
  const controller = findController(COMMIT_MAIN_PANEL_ID);
  controller.open("needle");
  off();
  const remounted = registerFindSurface(COMMIT_MAIN_PANEL_ID, surface);
  await Promise.resolve();
  expect(peekFindController(COMMIT_MAIN_PANEL_ID)).toBe(controller);
  remounted();
  await Promise.resolve();
  expect(peekFindController(COMMIT_MAIN_PANEL_ID)).toBeUndefined();
  expect(useUi.getState().find[COMMIT_MAIN_PANEL_ID]?.open).toBe(false);
});
