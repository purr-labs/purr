import { describe, expect, it } from "vitest";

import { makeFile } from "../test/fixtures.tsx";
import type { FileView } from "@purr/api-types";

import type { PanelLayout } from "./panels.ts";
import {
  MAX_REMEMBERED_SCOPES,
  parseLocations,
  prune,
  record,
  remember,
  resolvePanels,
  worthRemembering,
  type ScopeLocation,
  type ScopePreference,
} from "./scopeMemory.ts";

const file = (path: string, reviewed = false): FileView => makeFile(path, { reviewed });

/** Four files, the third of them already reviewed. */
const FILES = [
  file("src/one.ts"),
  file("src/two.ts"),
  file("docs/three.md", true),
  file("docs/four.md"),
];

const layout = (
  panels: Array<{ id: string; path: string | null; dir?: string | null }>,
  active = panels[0]?.id ?? "p1",
): PanelLayout => ({
  panels: panels.map((panel) => ({ id: panel.id, path: panel.path, dir: panel.dir ?? null })),
  active,
});

const location = (
  panels: Record<string, { path: string | null; dir?: string | null }>,
  active: string,
): ScopeLocation => ({
  active,
  panels: Object.fromEntries(
    Object.entries(panels).map(([id, panel]) => [id, { path: panel.path, dir: panel.dir ?? null }]),
  ),
});

describe("remember", () => {
  it("snapshots every panel's file and folder root, plus the active panel", () => {
    expect(
      remember(
        layout(
          [
            { id: "p1", path: "src/one.ts" },
            { id: "p2", path: "docs/four.md", dir: "docs" },
          ],
          "p2",
        ),
      ),
    ).toEqual({
      active: "p2",
      panels: {
        p1: { path: "src/one.ts", dir: null },
        p2: { path: "docs/four.md", dir: "docs" },
      },
    });
  });
});

describe("worthRemembering", () => {
  it("is false for a layout with no file open anywhere — nothing to restore", () => {
    expect(worthRemembering(layout([{ id: "p1", path: null }]))).toBe(false);
    expect(
      worthRemembering(
        layout([
          { id: "p1", path: null },
          { id: "p2", path: null },
        ]),
      ),
    ).toBe(false);
  });

  it("is true for a folder view with no visible section — `dir` is a place too", () => {
    // Every file under the document filtered out: `path` is null, but reopening
    // the scope in single-file view would silently lose the document.
    expect(worthRemembering(layout([{ id: "p1", path: null, dir: "src" }]))).toBe(true);
    expect(worthRemembering(layout([{ id: "p1", path: null, dir: "" }]))).toBe(true);
  });

  it("is true as soon as any panel holds a file", () => {
    expect(
      worthRemembering(
        layout([
          { id: "p1", path: null },
          { id: "p2", path: "src/two.ts" },
        ]),
      ),
    ).toBe(true);
  });
});

/** One row of the precedence table: what a panel ends up showing, and why. */
interface Case {
  name: string;
  /** What the scope being entered remembers for this panel, if anything. */
  remembered?: { path: string | null; dir?: string | null };
  /** What the panel is showing right now (in the scope being left). */
  current: { path: string | null; dir?: string | null };
  files?: readonly FileView[];
  prefer?: ScopePreference;
  expect: { path: string | null; dir: string | null };
}

const CASES: Case[] = [
  {
    name: "prefer remembered: remembered wins over the current file when both are visible",
    remembered: { path: "docs/four.md" },
    current: { path: "src/one.ts" },
    prefer: "remembered",
    expect: { path: "docs/four.md", dir: null },
  },
  {
    name: "prefer remembered: a remembered folder view is restored as a folder view",
    remembered: { path: "docs/four.md", dir: "docs" },
    current: { path: "src/one.ts" },
    prefer: "remembered",
    expect: { path: "docs/four.md", dir: "docs" },
  },
  {
    name: "2 → 3. a remembered file the new scope doesn't have falls through to the current one",
    remembered: { path: "gone.ts" },
    current: { path: "src/two.ts" },
    expect: { path: "src/two.ts", dir: null },
  },
  {
    name: "2 → 3. a remembered folder root with nothing visible under it falls through",
    remembered: { path: "vendor/x.ts", dir: "vendor" },
    current: { path: "src/two.ts" },
    expect: { path: "src/two.ts", dir: null },
  },
  {
    name: "prefer remembered: a remembered folder root that survives keeps the document, re-picking its section",
    remembered: { path: "docs/gone.md", dir: "docs" },
    current: { path: "src/one.ts" },
    // First UNREVIEWED under docs/ — docs/three.md is reviewed.
    prefer: "remembered",
    expect: { path: "docs/four.md", dir: "docs" },
  },
  {
    name: "prefer remembered: a remembered file outside its own remembered root re-picks inside the root",
    remembered: { path: "src/one.ts", dir: "docs" },
    current: { path: "src/two.ts" },
    prefer: "remembered",
    expect: { path: "docs/four.md", dir: "docs" },
  },
  {
    name: "2 → 4. a remembered null path is nothing to restore",
    remembered: { path: null },
    current: { path: "gone.ts" },
    expect: { path: "src/one.ts", dir: null },
  },
  {
    name: "3. no memory at all: the current file is kept (follow a file across commits)",
    current: { path: "src/two.ts" },
    expect: { path: "src/two.ts", dir: null },
  },
  {
    name: "3. no memory: a current folder view is kept, its section re-picked when needed",
    current: { path: "docs/gone.md", dir: "docs" },
    expect: { path: "docs/four.md", dir: "docs" },
  },
  {
    name: "4. neither applies: the first UNREVIEWED visible file",
    remembered: { path: "also-gone.ts" },
    current: { path: "gone.ts" },
    expect: { path: "src/one.ts", dir: null },
  },
  {
    name: "4. every file reviewed: the first visible file",
    current: { path: "gone.ts" },
    files: [file("src/one.ts", true), file("src/two.ts", true)],
    expect: { path: "src/one.ts", dir: null },
  },
  {
    name: "4. no visible files at all (an aggressive filter): nothing",
    remembered: { path: "src/one.ts" },
    current: { path: "src/two.ts" },
    files: [],
    expect: { path: null, dir: null },
  },
  {
    name: "by default the file the user is on wins over what the scope remembers",
    remembered: { path: "docs/four.md" },
    current: { path: "src/one.ts" },
    expect: { path: "src/one.ts", dir: null },
  },
  {
    name: "memory still applies when the current file isn't in the new scope",
    remembered: { path: "docs/four.md" },
    current: { path: "gone.ts" },
    expect: { path: "docs/four.md", dir: null },
  },
];

describe("resolvePanels precedence", () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const resolved = resolvePanels(
        testCase.remembered ? location({ p1: testCase.remembered }, "p1") : undefined,
        layout([{ id: "p1", path: testCase.current.path, dir: testCase.current.dir ?? null }]),
        testCase.files ?? FILES,
        testCase.prefer,
      );
      expect(resolved.panels[0]).toEqual({ id: "p1", ...testCase.expect });
    });
  }
});

describe("resolvePanels across a split", () => {
  it("by default keeps each panel's file and the active panel", () => {
    const resolved = resolvePanels(
      location({ p1: { path: "docs/four.md" }, p2: { path: "src/two.ts" } }, "p2"),
      layout(
        [
          { id: "p1", path: "src/one.ts" },
          { id: "p2", path: "gone.ts" },
        ],
        "p1",
      ),
      FILES,
    );
    expect(resolved.panels).toEqual([
      { id: "p1", path: "src/one.ts", dir: null },
      { id: "p2", path: "src/two.ts", dir: null },
    ]);
    expect(resolved.active).toBe("p1");
  });

  it("prefer remembered: resolves each panel independently, and restores the remembered active panel", () => {
    const resolved = resolvePanels(
      location({ p1: { path: "docs/four.md" }, p2: { path: "src/two.ts" } }, "p2"),
      layout(
        [
          { id: "p1", path: "src/one.ts" },
          { id: "p2", path: "src/one.ts" },
        ],
        "p1",
      ),
      FILES,
      "remembered",
    );
    expect(resolved.panels).toEqual([
      { id: "p1", path: "docs/four.md", dir: null },
      { id: "p2", path: "src/two.ts", dir: null },
    ]);
    expect(resolved.active).toBe("p2");
  });

  it("keeps the current active panel when the remembered one is gone", () => {
    const resolved = resolvePanels(
      location({ closed: { path: "src/two.ts" } }, "closed"),
      layout([{ id: "p1", path: "src/one.ts" }], "p1"),
      FILES,
    );
    expect(resolved.active).toBe("p1");
  });

  it("leaves a panel with no memory of its own to keep-current, beside one that has memory", () => {
    const resolved = resolvePanels(
      location({ p1: { path: "docs/four.md" } }, "p1"),
      layout(
        [
          { id: "p1", path: "src/one.ts" },
          { id: "p2", path: "src/two.ts" },
        ],
        "p1",
      ),
      FILES,
      "remembered",
    );
    expect(resolved.panels.map((panel) => panel.path)).toEqual(["docs/four.md", "src/two.ts"]);
  });

  it("leaves pinned and blob panels untouched during scope retargeting", () => {
    const blobPanel = {
      id: "p2",
      kind: "blob" as const,
      path: "historical.ts",
      dir: null,
      rev: "def9999",
      line: 12,
      pinned: true,
    };
    const inputLayout = {
      panels: [{ id: "p1", kind: "diff" as const, path: "src/one.ts", dir: null }, blobPanel],
      active: "p1",
    };
    const resolved = resolvePanels(
      location({ p1: { path: "docs/four.md" }, p2: { path: "src/two.ts" } }, "p1"),
      inputLayout,
      FILES,
      "remembered",
    );
    expect(resolved.panels[0]?.path).toBe("docs/four.md");
    expect(resolved.panels[1]).toEqual(blobPanel);
  });
});

describe("prune", () => {
  const locations = {
    head: location({ p1: { path: "src/one.ts" } }, "p1"),
    aaaa11: location({ p1: { path: "src/two.ts" }, p2: { path: "docs/four.md" } }, "p2"),
    "aaaa11..cccc33": location({ p1: { path: "docs/four.md" } }, "p1"),
  };

  it("drops entries for scopes the session no longer has", () => {
    const pruned = prune(locations, new Set(["head", "aaaa11"]), new Set(["p1", "p2"]));
    expect(Object.keys(pruned)).toEqual(["head", "aaaa11"]);
  });

  it("drops panel ids the layout no longer has", () => {
    const pruned = prune(locations, null, new Set(["p1"]));
    expect(Object.keys(pruned.aaaa11!.panels)).toEqual(["p1"]);
    // The dropped id was the remembered ACTIVE panel; the entry survives and
    // `resolvePanels` falls back to the live layout's active panel.
    expect(pruned.aaaa11!.active).toBe("p2");
  });

  it("drops an entry left with no panels at all", () => {
    const pruned = prune(locations, null, new Set(["p2"]));
    expect(Object.keys(pruned)).toEqual(["aaaa11"]);
  });

  it("keeps every scope when passed a null scope set (only a panel closed)", () => {
    expect(Object.keys(prune(locations, null, new Set(["p1", "p2"])))).toEqual(
      Object.keys(locations),
    );
  });

  it("returns the same object when there is nothing to drop", () => {
    expect(prune(locations, null, new Set(["p1", "p2"]))).toBe(locations);
    expect(prune(locations, new Set(Object.keys(locations)), new Set(["p1", "p2"]))).toBe(
      locations,
    );
  });
});

// `locations` rides the durable ui-state store as opaque JSON, and that store is
// a hand-editable file — so the validator has to survive anything, and must not
// let one bad entry cost the good ones.
describe("parseLocations", () => {
  it("accepts a well-formed map, normalising a missing dir to null", () => {
    expect(
      parseLocations({
        head: { active: "p1", panels: { p1: { path: "a.ts", dir: null } } },
        c1oid: { active: "p1", panels: { p1: { path: "b.ts" } } },
      }),
    ).toEqual({
      head: { active: "p1", panels: { p1: { path: "a.ts", dir: null } } },
      c1oid: { active: "p1", panels: { p1: { path: "b.ts", dir: null } } },
    });
  });

  it("keeps a folder-view location, and a null path", () => {
    expect(
      parseLocations({
        head: {
          active: "p1",
          panels: { p1: { path: "docs/a.md", dir: "docs" }, p2: { path: null } },
        },
      }),
    ).toEqual({
      head: {
        active: "p1",
        panels: { p1: { path: "docs/a.md", dir: "docs" }, p2: { path: null, dir: null } },
      },
    });
  });

  it("drops the entries it cannot trust, keeping the rest", () => {
    expect(
      parseLocations({
        good: { active: "p1", panels: { p1: { path: "a.ts", dir: null } } },
        noActive: { panels: { p1: { path: "a.ts", dir: null } } },
        noPanels: { active: "p1" },
        emptyPanels: { active: "p1", panels: {} },
        wrongPathType: { active: "p1", panels: { p1: { path: 7, dir: null } } },
        wrongDirType: { active: "p1", panels: { p1: { path: "a.ts", dir: [] } } },
        notAnObject: "nope",
      }),
    ).toEqual({ good: { active: "p1", panels: { p1: { path: "a.ts", dir: null } } } });
  });

  it("is undefined for a value that isn't a map at all", () => {
    expect(parseLocations(undefined)).toBeUndefined();
    expect(parseLocations(null)).toBeUndefined();
    expect(parseLocations([])).toBeUndefined();
    expect(parseLocations("head")).toBeUndefined();
  });

  it("is an empty map for an empty one — nothing saved, not nothing valid", () => {
    expect(parseLocations({})).toEqual({});
  });
});

// `locations` is PERSISTED, behind a 128KB per-value cap on the server that
// rejects the whole coalesced per-PR patch when it trips — and every commit oid
// is a legitimate scope, so nothing else bounds this map.
/** One panel's location, for the recency cases below. */
const at = (path: string): ScopeLocation => ({
  active: "p1",
  panels: { p1: { path, dir: null } },
});

/** A 40-char oid, for the size case. */
const oid = (index: number): string => `${index}`.padStart(40, "0");

describe("record: bounded, least-recently-left first", () => {
  it("appends a new scope, and moves an existing one to the end", () => {
    const one = record({}, "head", at("a.ts"));
    const two = record(one, "c1", at("b.ts"));
    expect(Object.keys(two)).toEqual(["head", "c1"]);
    // Re-recording `head` makes it the most recent, not the oldest.
    expect(Object.keys(record(two, "head", at("c.ts")))).toEqual(["c1", "head"]);
  });

  it("keeps the newest MAX_REMEMBERED_SCOPES and drops the oldest", () => {
    let locations: Readonly<Record<string, ScopeLocation>> = {};
    for (let index = 0; index < MAX_REMEMBERED_SCOPES + 5; index++) {
      locations = record(locations, `scope-${index}`, at(`file-${index}.ts`));
    }
    const keys = Object.keys(locations);
    expect(keys).toHaveLength(MAX_REMEMBERED_SCOPES);
    // The five oldest fell off the front; the newest is last.
    expect(keys[0]).toBe("scope-5");
    expect(keys.at(-1)).toBe(`scope-${MAX_REMEMBERED_SCOPES + 4}`);
  });

  it("stays two orders of magnitude under the persisted-value size cap when full", () => {
    // A full map of realistic worst-case entries: 40-char oids, four split
    // panels each, long paths.
    const panels = Object.fromEntries(
      [1, 2, 3, 4].map((panel) => [
        `panel-${panel}`,
        { path: `web/src/components/some/deeply/nested/Component${panel}.test.tsx`, dir: null },
      ]),
    );
    let locations: Readonly<Record<string, ScopeLocation>> = {};
    for (let index = 0; index < MAX_REMEMBERED_SCOPES * 2; index++) {
      locations = record(locations, oid(index), { active: "panel-1", panels });
    }
    expect(Object.keys(locations)).toHaveLength(MAX_REMEMBERED_SCOPES);
    // MAX_VALUE_BYTES in src/uiState.ts is 128KB.
    expect(JSON.stringify(locations).length).toBeLessThan(16 * 1024);
  });

  it("survives a JSON round trip with its recency order intact", () => {
    let locations: Readonly<Record<string, ScopeLocation>> = {};
    for (const scope of ["head", "c1", "c2"])
      locations = record(locations, scope, at(`${scope}.ts`));
    const parsed = parseLocations(JSON.parse(JSON.stringify(locations)));
    expect(Object.keys(parsed!)).toEqual(["head", "c1", "c2"]);
    // …and the next write still evicts from the front.
    expect(Object.keys(record(parsed!, "c3", at("c3.ts")))).toEqual(["head", "c1", "c2", "c3"]);
  });
});

describe("a stop of a walkthrough", () => {
  const inStop = {
    active: "p1",
    panels: [{ id: "p1", path: "src/two.ts", dir: "", stop: { walk: "c1", id: "one" } }],
  };

  it("comes back with its scope, after a reload too", () => {
    const parsed = parseLocations(JSON.parse(JSON.stringify({ head: remember(inStop) })));
    const { panels } = resolvePanels(
      parsed!["head"],
      layout([{ id: "p1", path: "src/one.ts" }]),
      FILES,
      "remembered",
    );
    expect(panels[0]).toMatchObject({
      path: "src/two.ts",
      dir: "",
      stop: { walk: "c1", id: "one" },
    });
  });

  it("is only its file when it was saved without its walkthrough", () => {
    const saved = { active: "p1", panels: { p1: { path: "src/two.ts", dir: "", stop: "one" } } };
    expect(parseLocations({ head: saved })).toEqual({
      head: { active: "p1", panels: { p1: { path: "src/two.ts", dir: null } } },
    });
  });

  it("is not kept where its file is not shown", () => {
    const { panels } = resolvePanels(undefined, inStop, [FILES[0]!], "current");
    expect(panels[0]).toMatchObject({ path: "src/one.ts", dir: null });
    expect(panels[0]!.stop).toBeUndefined();
  });
});
