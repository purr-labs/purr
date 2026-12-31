import { describe, expect, it } from "vitest";

import { parseSavedLayout, type SavedLayout } from "./layoutStorage.ts";

describe("layoutStorage versioning", () => {
  const v1WithoutVersion = {
    dock: null,
    panels: [{ id: "panel-1", path: "a.ts", dir: null }],
    active: "panel-1",
  };

  const v1WithExplicitVersion = {
    version: 1,
    dock: null,
    panels: [{ id: "panel-1", path: "a.ts", dir: null }],
    active: "panel-1",
  };

  const v2Layout: SavedLayout = {
    version: 2,
    dock: null,
    panels: [{ id: "panel-1", path: "a.ts", dir: null }],
    active: "panel-1",
  };

  it("accepts a version-less v1 record and upgrades it to version 2", () => {
    const parsed = parseSavedLayout(v1WithoutVersion);
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(2);
    expect(parsed?.panels).toEqual([{ id: "panel-1", path: "a.ts", dir: null }]);
    expect(parsed?.active).toBe("panel-1");
  });

  it("accepts an explicit version: 1 record and upgrades it to version 2", () => {
    const parsed = parseSavedLayout(v1WithExplicitVersion);
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(2);
    expect(parsed?.panels).toEqual([{ id: "panel-1", path: "a.ts", dir: null }]);
    expect(parsed?.active).toBe("panel-1");
  });

  it("accepts a valid version: 2 record", () => {
    const parsed = parseSavedLayout(v2Layout);
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(2);
    expect(parsed?.panels).toEqual([{ id: "panel-1", path: "a.ts", dir: null }]);
    expect(parsed?.active).toBe("panel-1");
  });

  it("rejects unknown or incompatible versions (e.g. version 3, 0, -1)", () => {
    expect(parseSavedLayout({ ...v2Layout, version: 3 })).toBeNull();
    expect(parseSavedLayout({ ...v2Layout, version: 0 })).toBeNull();
    expect(parseSavedLayout({ ...v2Layout, version: -1 })).toBeNull();
    expect(parseSavedLayout({ ...v2Layout, version: "2" })).toBeNull();
  });

  it("fills in null dir for older layouts where dir was omitted", () => {
    const older = {
      panels: [{ id: "panel-1", path: "a.ts" }],
      active: "panel-1",
    };
    const parsed = parseSavedLayout(older);
    expect(parsed?.version).toBe(2);
    expect(parsed?.panels[0]?.dir).toBeNull();
  });

  it("keeps the stop a panel shows with its walkthrough, and only the file without that", () => {
    const saved = (stop: unknown): unknown => ({
      ...v2Layout,
      panels: [{ id: "panel-1", path: "a.ts", dir: "", stop }],
    });
    const stop = { walk: "c1", id: "one" };
    const panel = { id: "panel-1", path: "a.ts" };
    expect(parseSavedLayout(saved(stop))?.panels[0]).toEqual({ ...panel, dir: "", stop });
    for (const other of ["one", 3, { id: "one" }, { walk: "c1" }]) {
      expect(parseSavedLayout(saved(other))?.panels[0]).toEqual({ ...panel, dir: null });
    }
  });
});
