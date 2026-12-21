// The move lane in a real browser (headless Chrome over CDP), from the markup DiffPane renders:
// - every arrow piece in all three lanes, a straight arrow and the arrowheads take their own
//   hits, and the split resize handle keeps its own strip beside the lane, overlapping none;
// - the frozen unified lane stays opaque under a moved line's tint;
// - moves arriving late change no mounted row's height, no cell's place or width, and do not
//   move the reader's anchor.
// The markup is rendered here (jsdom) and loaded into Chrome with purr's own stylesheets.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CodeMove, DiffFile, DiffLine } from "@purr/api-types";
import { ChromeClient } from "../../../.smoke/cdp.mjs";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { queryClient } from "../queryClient.ts";
import {
  moveDiffFile,
  renderDiffPaneWithMoves,
  sameFileMove,
  setMovesFor,
} from "../test/moveFixtures.tsx";

const PATH = "src/lanes.ts";

/**
 * One hunk, context between every change so split view never pairs them, except the last
 * deletion and addition, which split pairs side by side: three nested same-file moves (one per
 * lane) and a fourth whose ends share a split row (a straight arrow).
 */
const lanesFile = (): { file: DiffFile; moves: CodeMove[] } => {
  type Entry = ["ctx" | "del" | "add", string];
  const entries: Entry[] = [
    ["ctx", "start();"],
    ["del", "outer();"],
    ["ctx", "a();"],
    ["del", "middle();"],
    ["ctx", "b();"],
    ["del", "inner();"],
    ...Array.from({ length: 6 }, (_, i): Entry => ["ctx", `keep${i}();`]),
    ["add", "inner();"],
    ["ctx", "c();"],
    ["add", "middle();"],
    ["ctx", "d();"],
    ["add", "outer();"],
    ["ctx", "e();"],
    ["del", "swapped();"],
    ["add", "swapped();"],
    ["ctx", "end();"],
  ];
  let oldNumber = 1;
  let newNumber = 1;
  const at = new Map<string, { old?: number; now?: number }>();
  const lines: DiffLine[] = entries.map(([type, text]) => {
    const line: DiffLine =
      type === "ctx"
        ? { type: "context", oldNumber: oldNumber++, newNumber: newNumber++, text }
        : type === "del"
          ? { type: "del", oldNumber: oldNumber++, newNumber: null, text }
          : { type: "add", oldNumber: null, newNumber: newNumber++, text };
    if (type !== "ctx") {
      const ends = at.get(text) ?? {};
      if (type === "del") ends.old = line.oldNumber!;
      else ends.now = line.newNumber!;
      at.set(text, ends);
    }
    return line;
  });
  const file: DiffFile = {
    ...moveDiffFile,
    oldPath: PATH,
    path: PATH,
    displayPath: PATH,
    additions: 4,
    deletions: 4,
    hunks: [
      {
        header: `@@ -1,${oldNumber - 1} +1,${newNumber - 1} @@`,
        oldStart: 1,
        newStart: 1,
        lines,
      },
    ],
  };
  const moves = [...at].map(([text, ends]): CodeMove => {
    const id = text.replace("();", "");
    return {
      id,
      kind: "exact",
      source: { path: PATH, startLine: ends.old!, endLine: ends.old! },
      target: { path: PATH, startLine: ends.now!, endLine: ends.now! },
    };
  });
  return { file, moves };
};

const stylesDir = join(dirname(__filename), "..", "styles");
const css = ["reset.css", "tokens.css", "families.css", "diff-canvas.css"]
  .map((name) => readFileSync(join(stylesDir, name), "utf8"))
  .join("\n");

const page = (markup: string): string => `<!doctype html><html data-theme="light"><head>
<meta charset="utf-8" /><style>${css}</style><style>body { margin: 0; width: 1000px; }</style>
</head><body>${markup}</body></html>`;

/** The rendered table and the resize handle, under their nearest common ancestor. */
const tableMarkup = (): string => {
  const table = document.querySelector("table[data-path]")!;
  const handle = document.querySelector('[role="separator"]');
  let root: Element = table.parentElement!;
  if (handle) while (!root.contains(handle)) root = root.parentElement!;
  return root.outerHTML;
};

let chrome: ChromeClient;
let sessionId: string;
let frameId: string;
let profileDir: string;

beforeAll(async () => {
  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  profileDir = mkdtempSync(join(scratchRoot, "purr-move-lane-"));
  chrome = await ChromeClient.launch(profileDir, { extraArgs: ["--remote-allow-origins=*"] });
  ({ sessionId } = await chrome.createTarget());
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  const { frameTree } = await chrome.send<{ frameTree: { frame: { id: string } } }>(
    "Page.getFrameTree",
    {},
    sessionId,
  );
  frameId = frameTree.frame.id;
}, 60_000);

afterAll(async () => {
  await chrome?.close();
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
});

afterEach(() => {
  cleanup();
  resetDismissStackForTests();
  queryClient.clear();
  vi.unstubAllGlobals();
});

/** Loads `markup` into Chrome and returns what `expression` (a function's source) gives. */
const measure = async <T,>(markup: string, expression: string): Promise<T> => {
  await chrome.send("Page.setDocumentContent", { frameId, html: page(markup) }, sessionId);
  const { result, exceptionDetails } = await chrome.send<{
    result: { value: T };
    exceptionDetails?: { exception?: { description?: string } };
  }>("Runtime.evaluate", { returnByValue: true, expression: `(${expression})()` }, sessionId);
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "evaluate");
  return result.value;
};

type Hit = { what: string; at: [number, number]; hit: string };

describe("the move lane in a real browser", () => {
  it("every lane's runs and elbows, a straight arrow and the arrowheads take their own hits, and the resize handle keeps its strip", async () => {
    const { file, moves } = lanesFile();
    renderDiffPaneWithMoves(moves, "split", { file });
    // The fixture's arrows: one per lane, and the straight one.
    await waitFor(() =>
      expect(document.querySelector('[data-move-piece="straight"]')).not.toBeNull(),
    );
    for (const lane of ["0", "1", "2"]) {
      expect(document.querySelector(`[data-move-piece="in"][data-lane="${lane}"]`)).not.toBeNull();
    }
    expect(screen.getByRole("separator")).toBeTruthy();

    const result = await measure<{ misses: Hit[]; checked: number; overlap: number }>(
      tableMarkup(),
      `() => {
        const name = (el) => {
          if (!el) return "nothing";
          const piece = el.closest("[data-move-piece]");
          if (piece) return piece.dataset.movePiece + ":" + (piece.dataset.lane ?? "-") + ":" + (piece.dataset.dir ?? "-");
          if (el.closest('[role="separator"]')) return "handle";
          return el.tagName.toLowerCase();
        };
        const misses = [];
        let checked = 0;
        const expectHit = (what, x, y, want) => {
          checked++;
          const hit = name(document.elementFromPoint(x, y));
          if (hit !== want) misses.push({ what, at: [x, y], hit });
        };
        for (const piece of document.querySelectorAll("td [data-move-piece]")) {
          const id = name(piece);
          const box = piece.getBoundingClientRect();
          const cell = piece.closest("td").getBoundingClientRect();
          const mid = cell.top + 10;
          const kind = piece.dataset.movePiece;
          if (kind === "through") {
            // The 2px stroke, at its middle and near both ends of the row.
            for (const y of [cell.top + 1, mid, cell.bottom - 1]) expectHit(id, box.left + 1, y, id);
          } else if (kind === "straight") {
            for (const x of [cell.left + 1, cell.left + 8, cell.right - 1]) expectHit(id, x, mid, id);
          } else {
            // The elbow's corner on the row's middle and (in) the arrowhead's tip are its own;
            // along its turn, any pixel is its own or another lane's run crossing it, never
            // anything else (the resize handle, a neighbouring cell).
            const corner = kind === "out" ? box.right - 1 : box.left + 1;
            expectHit(id + " corner", corner, mid, id);
            if (kind === "in") expectHit(id + " head", cell.right - 1, mid, id);
            for (let x = box.left + 0.5; x < box.right - 0.5; x++) {
              checked++;
              const hit = name(document.elementFromPoint(x, mid));
              const crossing = hit.startsWith("through:") && hit.split(":")[1] !== piece.dataset.lane;
              if (hit !== id && !crossing) misses.push({ what: id + " turn", at: [x, mid], hit });
            }
          }
          // Nothing the piece draws leaves its lane cell.
          if (box.left < cell.left || box.right > cell.right) misses.push({ what: id + " outside", at: [box.left, box.right], hit: "" });
          if (kind === "in" || kind === "straight") {
            const head = getComputedStyle(piece, "::after");
            const right = box.right - parseFloat(head.right);
            if (right > cell.right) misses.push({ what: id + " head outside", at: [right, cell.right], hit: "" });
          }
        }
        // The handle: its whole strip is its own, and it overlaps no lane cell.
        const handle = document.querySelector('[role="separator"]').getBoundingClientRect();
        const lane = document.querySelector("td[data-move-lane]").getBoundingClientRect();
        for (const x of [handle.left + 1, handle.left + handle.width / 2, handle.right - 1]) {
          expectHit("handle", x, lane.top + 10, "handle");
        }
        const overlap = Math.max(0, Math.min(handle.right, lane.right) - Math.max(handle.left, lane.left));
        return { misses, checked, overlap };
      }`,
    );
    expect(result.checked).toBeGreaterThan(20);
    expect(result.misses).toEqual([]);
    expect(result.overlap).toBe(0);
  }, 60_000);

  it("the frozen unified lane stays opaque under a moved line's tint", async () => {
    renderDiffPaneWithMoves([sameFileMove], "unified");
    await waitFor(() => expect(document.querySelector("[data-move-piece]")).not.toBeNull());
    // Moved source line 10 and target line 40: their rows' lane cells.
    const laneOf = (key: string) =>
      document.querySelector(`[data-line-key="${key}"]`)!.closest("tr")!;
    laneOf("LEFT:10").setAttribute("data-probe", "source");
    laneOf("RIGHT:40").setAttribute("data-probe", "target");
    const colours = await measure<string[]>(
      tableMarkup(),
      `() => [...document.querySelectorAll("tr[data-probe] > td[data-move-lane]")].map(
        (cell) => getComputedStyle(cell).backgroundColor,
      )`,
    );
    expect(colours).toHaveLength(2);
    for (const colour of colours) {
      // Chrome writes a translucent colour with an alpha: rgba(…, a) or color(srgb … / a).
      expect(colour, colour).not.toMatch(/rgba\(|\/\s*0?\.\d/);
      expect(colour).not.toBe("rgba(0, 0, 0, 0)");
    }
  }, 60_000);

  type Geometry = {
    anchorTop: number;
    rows: Record<string, { height: number; cells: [number, number][] }>;
  };
  const geometry = `() => {
    const rows = {};
    for (const row of document.querySelectorAll("tr")) {
      const key = row.querySelector("[data-line-key]")?.dataset.lineKey;
      if (!key) continue;
      rows[key] = {
        height: row.getBoundingClientRect().height,
        cells: [...row.cells].map((cell) => {
          const box = cell.getBoundingClientRect();
          return [box.left, box.width];
        }),
      };
    }
    // The reader's anchor: the first line, above every moved block and its banner.
    const anchor = document
      .querySelector('[data-line-key="LEFT:9"], [data-line-key="RIGHT:9"]')
      .getBoundingClientRect().top;
    return { anchorTop: anchor, rows };
  }`;

  it.each(["split", "unified"] as const)(
    "moves arriving late change no mounted row's height, no cell's place or width, and keep the anchor (%s)",
    async (view) => {
      const { client } = renderDiffPaneWithMoves([], view);
      expect(document.querySelector("[data-move-key]")).toBeNull();
      const before = tableMarkup();
      act(() => setMovesFor(client, [sameFileMove]));
      await waitFor(() => expect(document.querySelector("[data-move-piece]")).not.toBeNull());
      const after = tableMarkup();

      const was = await measure<Geometry>(before, geometry);
      const now = await measure<Geometry>(after, geometry);
      expect(Object.keys(was.rows).length).toBeGreaterThan(8);
      expect(Object.keys(now.rows)).toEqual(Object.keys(was.rows));
      for (const [key, row] of Object.entries(was.rows)) {
        expect(now.rows[key], key).toEqual(row);
      }
      expect(now.anchorTop).toBe(was.anchorTop);
    },
    60_000,
  );
});
