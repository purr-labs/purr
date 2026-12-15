// The split layout's round trip through the durable ui-state store.
//
// This is the one persisted value that is not a scalar: Dockview's own
// serialized geometry, which purr treats as an opaque blob and the server
// treats as opaque JSON. So the risk is not logic, it is FIDELITY — the blob
// has to survive `toJSON` -> `persistPr` -> the PUT body -> the state file ->
// `GET /api/ui-state` -> `readPr` -> `fromJSON` and come back describing the
// same dock. Anything that quietly reshapes it (a validator that drops unknown
// fields, a cap, a re-serialisation) would show up here as different widths.
//
// Driven against a REAL dockview instance, like PrDock.sizing.test.tsx: jsdom
// has no layout engine, but dockview's splitview math is pure bookkeeping off
// explicit `layout(width, height)` calls.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockviewApi, DockviewComponent } from "dockview";
import type { PrRefPayload } from "@purr/api-types";

import { panelLayoutOf, type SavedLayout } from "../lib/layoutStorage.ts";
import { newPanelId } from "../lib/panels.ts";
import {
  flushUiState,
  loadUiState,
  persistPr,
  readPr,
  resetUiState,
  restoreUiStateTransport,
} from "../lib/uiState.ts";

const ref: PrRefPayload = {
  locator: "L1",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
};
const key = ref.locator;

const makeDock = (width = 1200, height = 600): { dock: DockviewComponent; api: DockviewApi } => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const dock = new DockviewComponent(container, {
    createComponent: () => {
      const element = document.createElement("div");
      return { element, init: () => {}, update: () => {}, dispose: () => {} };
    },
    disableAutoResizing: true,
  });
  dock.layout(width, height);
  return { dock, api: new DockviewApi(dock) };
};

const widths = (api: DockviewApi): number[] => api.groups.map((group) => group.width);

/** Every PUT body the store sent, so a "relaunch" can be replayed off the wire. */
let sent: unknown[] = [];

const stubFetch = (served: unknown): void => {
  restoreUiStateTransport();
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, options?: RequestInit) => {
      if (options?.method === "PUT" && typeof options.body === "string") {
        sent.push(JSON.parse(options.body));
      }
      return Promise.resolve(new Response(JSON.stringify(served)));
    }),
  );
};

/** Three panels in a row, with the middle one dragged wider (an uneven 1:2:1). */
const seedUnevenDock = (): { api: DockviewApi; saved: SavedLayout } => {
  const { api } = makeDock();
  const ids = ["panel-1", "panel-2", "panel-3"];
  api.addPanel({ id: ids[0]!, component: "diff", title: "a" });
  api.addPanel({
    id: ids[1]!,
    component: "diff",
    title: "b",
    position: { referencePanel: ids[0]!, direction: "right" },
  });
  api.addPanel({
    id: ids[2]!,
    component: "diff",
    title: "c",
    position: { referencePanel: ids[1]!, direction: "right" },
  });
  // A deliberate, uneven arrangement — equal thirds would round-trip even if
  // the geometry blob were silently discarded and re-seeded from scratch.
  api.getPanel(ids[1]!)?.group.api.setSize({ width: 600 });
  return {
    api,
    saved: {
      dock: api.toJSON(),
      panels: [
        { id: ids[0]!, path: "a.ts", dir: null },
        { id: ids[1]!, path: "b.ts", dir: null },
        { id: ids[2]!, path: "c.ts", dir: null },
      ],
      active: ids[1]!,
    },
  };
};

beforeEach(() => {
  sent = [];
  resetUiState();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the split layout's round trip through the ui-state store", () => {
  it("comes back off the wire describing the same dock, geometry included", async () => {
    stubFetch({ global: {}, prs: {} });
    const { api, saved } = seedUnevenDock();
    const before = widths(api);
    expect(before).not.toEqual([400, 400, 400]); // the arrangement really is uneven

    persistPr(ref, { layout: saved });
    await flushUiState();
    const body = sent.at(-1);

    // The relaunch: a NEW server, on a new port, serving what was written.
    resetUiState();
    stubFetch({ global: {}, prs: { [key]: body } });
    await loadUiState();

    const restored = readPr(key).layout;
    expect(restored).toBeDefined();
    expect(restored?.active).toBe("panel-2");
    expect(restored?.panels.map((panel) => panel.path)).toEqual(["a.ts", "b.ts", "c.ts"]);

    // The geometry: hand the restored blob to a fresh dock of the same size.
    const { api: reopened } = makeDock();
    reopened.fromJSON(restored!.dock!);
    expect(widths(reopened)).toEqual(before);
    expect(reopened.panels.map((panel) => panel.id)).toEqual(["panel-1", "panel-2", "panel-3"]);
  });

  it("restores its proportions at a DIFFERENT window size", async () => {
    stubFetch({ global: {}, prs: {} });
    const { saved } = seedUnevenDock();
    persistPr(ref, { layout: saved });
    await flushUiState();

    resetUiState();
    stubFetch({ global: {}, prs: { [key]: sent.at(-1) } });
    await loadUiState();

    // A relaunch into a narrower window: dockview rescales, and the widths must
    // still sum to the container rather than overflowing it.
    const { api: reopened } = makeDock(900, 600);
    reopened.fromJSON(readPr(key).layout!.dock!);
    const restoredWidths = widths(reopened);
    expect(restoredWidths.reduce((total, value) => total + value, 0)).toBe(reopened.width);
    expect(restoredWidths[1]).toBeGreaterThan(restoredWidths[0]!);
  });

  it("claims restored panel ids, so a new split can never collide with one", () => {
    const layout = panelLayoutOf({
      dock: null,
      panels: [
        { id: "panel-1", path: "a.ts", dir: null },
        { id: "panel-9", path: "b.ts", dir: null },
      ],
      active: "panel-9",
    });
    expect(layout.active).toBe("panel-9");
    expect(newPanelId()).toBe("panel-10");
  });

  it("a layout value the schema doesn't recognise is dropped, not half-applied", async () => {
    stubFetch({
      global: {},
      prs: {
        [key]: {
          // `active` naming a panel that isn't in the list: dockview would have
          // nothing to focus, so the whole layout is refused and the tab opens
          // with a fresh single panel instead.
          layout: { dock: { grid: {} }, panels: [{ id: "panel-1", path: "a.ts" }], active: "gone" },
          path: "a.ts",
        },
      },
    });
    await loadUiState();
    expect(readPr(key).layout).toBeUndefined();
    // The scalar keys beside it are unaffected — one bad value is not a bad bucket.
    expect(readPr(key).path).toBe("a.ts");
  });
});
