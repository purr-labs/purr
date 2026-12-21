// The move lane in a real browser (headless Chrome over CDP), from the markup DiffPane renders:
// - every arrow piece in all three lanes, a straight arrow and the arrowheads take their own
//   hits, and the split resize handle keeps its own strip beside the lane, overlapping none;
// - an elbow takes hits only on its strokes, so another arrow's run crossing its box keeps its own;
// - a split annotation row's strokes take none, so a control under one keeps its click; unified
//   draws none on its full-width rows: the arrow passes under them;
// - the frozen unified lane is opaque and matches a moved line's code colour under scroll;
// - moves arriving late change no line row's height and no cell's place or width (snapshots
//   measured separately: a geometry check, not scroll preservation).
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
import { makeReview, makeThread } from "../test/fixtures.tsx";
import {
  MOVE_FIXTURE_PATH,
  codeCellAt,
  moveDiffFile,
  numCellAt,
  renderDiffPaneWithMoves,
  sameFileMove,
  setMovesFor,
} from "../test/moveFixtures.tsx";

const PATH = "src/lanes.ts";

type Entry = ["ctx" | "del" | "add", string];

/**
 * One hunk of `entries`; every deleted text that is added again is a one-line same-file move
 * (its id is the text without "();"). A deletion and an addition next to each other are a pair
 * in split view; context between them keeps them apart.
 */
const fileOf = (entries: readonly Entry[]): { file: DiffFile; moves: CodeMove[] } => {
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
    additions: at.size,
    deletions: at.size,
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

/**
 * Three nested same-file moves (one per lane), and a fourth whose ends split pairs side by side
 * (a straight arrow).
 */
const lanesFile = (): { file: DiffFile; moves: CodeMove[] } =>
  fileOf([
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
  ]);

/**
 * Two moves over crossing rows, not nested: `short` (lane 0) runs past a row where `long` (lane 1)
 * turns. `at` says which of long's ends shares that row: its in (long ends inside short's span) or
 * its out (long starts inside it); `dir` which way both arrows run.
 */
const crossingFile = (
  at: "in" | "out",
  dir: "down" | "up",
): { file: DiffFile; moves: CodeMove[] } => {
  const [from, to] = dir === "down" ? (["del", "add"] as const) : (["add", "del"] as const);
  // Display rows after the first (one per line, split pairing none of them): long [0, 5] and
  // short [2, 6], or short [0, 4] and long [2, 7].
  const rows: Entry[] =
    (at === "in") === (dir === "down")
      ? [
          [from, "long();"],
          ["ctx", "a();"],
          [from, "short();"],
          ["ctx", "b();"],
          ["ctx", "c();"],
          [to, "long();"],
          [to, "short();"],
        ]
      : [
          [from, "short();"],
          ["ctx", "a();"],
          [from, "long();"],
          ["ctx", "b();"],
          [to, "short();"],
          ["ctx", "c();"],
          ["ctx", "d();"],
          [to, "long();"],
        ];
  return fileOf([["ctx", "start();"], ...rows, ["ctx", "end();"]]);
};

const stylesDir = join(dirname(__filename), "..", "styles");
const css = ["reset.css", "tokens.css", "families.css", "diff-canvas.css"]
  .map((name) => readFileSync(join(stylesDir, name), "utf8"))
  .join("\n");

type Theme = "light" | "dark";

const page = (
  markup: string,
  theme: Theme,
): string => `<!doctype html><html data-theme="${theme}"><head>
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
const measure = async <T,>(
  markup: string,
  expression: string,
  theme: Theme = "light",
): Promise<T> => {
  await chrome.send("Page.setDocumentContent", { frameId, html: page(markup, theme) }, sessionId);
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

  /**
   * An elbow's box spans its corner, so on a row where one arrow turns and another runs past
   * inside that box (crossing spans, not nested), the box's empty corner must not take the
   * other arrow's hits: only an elbow's two legs and its arrowhead are its own.
   */
  describe.each(["split", "unified"] as const)("crossing arrows (%s)", (view) => {
    it.each([
      ["in", "down"],
      ["in", "up"],
      ["out", "down"],
      ["out", "up"],
    ] as const)(
      "a run past %s elbow's box takes its own hits (%s)",
      async (at, dir) => {
        const { file, moves } = crossingFile(at, dir);
        renderDiffPaneWithMoves(moves, view, { file });
        await waitFor(() =>
          expect(document.querySelectorAll('[data-move-piece="in"]')).toHaveLength(2),
        );
        // The row the fixture is about: long's elbow there, beside short's run.
        const row = document
          .querySelector(`[data-move-piece="${at}"][data-move-id="long"]`)!
          .closest("tr")!;
        expect(row.querySelector('[data-move-piece="through"][data-lane="0"]')).not.toBeNull();

        const result = await measure<{ misses: Hit[]; checked: number; covered: number }>(
          tableMarkup(),
          `() => {
          const name = (el) => {
            const piece = el?.closest("[data-move-piece]");
            if (!piece) return el ? el.tagName.toLowerCase() : "nothing";
            return [piece.dataset.movePiece, piece.dataset.lane, piece.dataset.moveKey].join(":");
          };
          const misses = [];
          let checked = 0;
          let covered = 0;
          // Line rows' lane cells (a full-width row's layer takes no hits at all: see below).
          for (const run of document.querySelectorAll('td[data-move-lane] > [data-move-piece="through"]')) {
            const id = name(run);
            const box = run.getBoundingClientRect();
            const cell = run.closest("td").getBoundingClientRect();
            // Another arrow's elbow box over this stroke: the case under test.
            for (const elbow of run.closest("td").querySelectorAll('[data-move-piece="in"], [data-move-piece="out"]')) {
              const e = elbow.getBoundingClientRect();
              if (e.left < box.right && e.right > box.left) covered++;
            }
            // Down the 2px stroke, clear of the row's middle (where a turn crosses it).
            for (const dy of [1, 2, 4, 8, 13, 16, 19]) {
              checked++;
              const hit = name(document.elementFromPoint(box.left + 1, cell.top + dy));
              if (hit !== id) misses.push({ what: id, at: [box.left + 1, dy], hit });
            }
          }
          return { misses, checked, covered };
        }`,
        );
        // Split's out turns left, away from lane 0, so there long's elbow covers nothing; every
        // other arrangement has an elbow box over the other arrow's run.
        if (view === "unified" || at === "in") {
          expect(result.covered, "an elbow box lies over a run").toBeGreaterThan(0);
        }
        expect(result.checked).toBeGreaterThan(20);
        expect(result.misses).toEqual([]);
      },
      60_000,
    );
  });

  /**
   * A split annotation row spans the table, lane included, so it draws the arrow passing it in a
   * layer above its card, but the layer takes no hits, its strokes included: a button or a link
   * under a stroke keeps its click there. (Unified draws no layer at all: there the arrow passes
   * under the full-width rows, see the next case.)
   */
  it("split: a button and a link under an annotation row's stroke keep their clicks", async () => {
    renderDiffPaneWithMoves([sameFileMove], "split", {
      // On new line 39, between the move's ends.
      annotations: {
        scope: "head",
        view: "head-sha",
        head: "head-sha",
        items: [
          {
            annotation: {
              id: "a1",
              checkKey: "CI / lint",
              checkName: "CI / lint",
              workflowName: null,
              checkUrl: "https://github.com/octo/purr/actions/runs/1",
              path: MOVE_FIXTURE_PATH,
              startLine: 39,
              endLine: 39,
              startColumn: null,
              endColumn: null,
              level: "FAILURE",
              title: "SyntaxError",
              message: "Unexpected token",
              rawDetails: null,
            },
            sourceRev: "head-sha",
            provenance: null,
          },
        ],
        runs: [],
        truncated: [],
        loading: false,
      },
    });
    await waitFor(() =>
      expect(
        screen
          .getByText("SyntaxError")
          .closest("td")!
          .querySelector(':scope > [data-move-overlay] [data-move-piece="through"]'),
      ).not.toBeNull(),
    );
    const host = document.querySelector("[data-move-overlay]")!.parentElement!;
    // Controls across the whole row, under the stroke wherever the lane is.
    host.insertAdjacentHTML(
      "afterbegin",
      '<button type="button" data-probe="button" style="display:block;width:100%;height:12px">b</button>' +
        '<a href="#x" data-probe="link" style="display:block;width:100%;height:12px">l</a>',
    );
    const result = await measure<{ under: number; hits: [string, string][] }>(
      tableMarkup(),
      `() => {
        // The pane publishes the split lane's offset once it measures the table (paintSplitWidth),
        // which the static markup cannot: publish it from the line rows' lane cell, as it does.
        const table = document.querySelector("table[data-path]");
        const laneCell = table.querySelector("tr[data-left-key] > td[data-move-lane]");
        table.parentElement.style.setProperty(
          "--move-lane-x",
          laneCell.getBoundingClientRect().left - table.getBoundingClientRect().left + "px",
        );
        const stroke = document
          .querySelector('[data-move-overlay] [data-move-piece="through"]')
          .getBoundingClientRect();
        // The stroke is drawn in the lane, exactly over the line rows' lane column.
        const lane = laneCell.getBoundingClientRect();
        if (stroke.left < lane.left || stroke.right > lane.right) throw new Error("stroke off the lane");
        // ... and spans exactly its own row (the cell is the layer's containing block).
        const row = document.querySelector("[data-move-overlay]").closest("tr").getBoundingClientRect();
        if (stroke.top !== row.top || stroke.bottom !== row.bottom) {
          throw new Error("stroke " + stroke.top + "-" + stroke.bottom + " off its row " + row.top + "-" + row.bottom);
        }
        let under = 0;
        const hits = [];
        for (const probe of document.querySelectorAll("[data-probe]")) {
          const box = probe.getBoundingClientRect();
          const y = box.top + box.height / 2;
          // The stroke really lies over the control here.
          if (stroke.left >= box.left && stroke.right <= box.right && stroke.top <= y && stroke.bottom >= y) under++;
          for (const x of [stroke.left + 0.5, stroke.left + 1.5]) {
            const hit = document.elementFromPoint(x, y);
            hits.push([probe.dataset.probe, hit?.closest("[data-probe]")?.dataset.probe ?? hit?.tagName ?? "nothing"]);
          }
        }
        return { under, hits };
      }`,
    );
    expect(result.under).toBe(2);
    expect(result.hits).toEqual([
      ["button", "button"],
      ["button", "button"],
      ["link", "link"],
      ["link", "link"],
    ]);
  }, 60_000);

  /**
   * Unified: the arrow passes under the full-width rows between its ends (the moved block's
   * banner, a comment thread), as under a hunk header: nothing is drawn over their text, and the
   * line rows on either side carry the arrow up to them.
   */
  it("unified: the arrow passes under the banner and thread rows, nothing drawn over their text", async () => {
    renderDiffPaneWithMoves([sameFileMove], "unified", {
      review: makeReview({
        threads: [
          makeThread({ id: "T-between", path: MOVE_FIXTURE_PATH, line: 38, side: "RIGHT" }),
        ],
      }),
    });
    await waitFor(() =>
      expect(document.querySelector('[data-thread-id="T-between"]')).not.toBeNull(),
    );
    const result = await measure<{
      spans: number;
      covering: string[];
      above: number;
      below: number;
    }>(
      tableMarkup(),
      `() => {
        const rows = [
          // The target's banner, between the ends (the source's sits above them).
          document.querySelector('tr[data-move-marker-row] [data-move-role="target"]').closest('tr'),
          document.querySelector('[data-thread-id="T-between"]').closest('tr'),
        ];
        const pieces = [...document.querySelectorAll('[data-move-piece], [data-move-leg]')];
        // Any stroke painted over a full-width row (overlapping it by more than a hairline).
        const covering = [];
        for (const row of rows) {
          const r = row.getBoundingClientRect();
          for (const piece of pieces) {
            const p = piece.getBoundingClientRect();
            const w = Math.min(r.right, p.right) - Math.max(r.left, p.left);
            const h = Math.min(r.bottom, p.bottom) - Math.max(r.top, p.top);
            if (p.width > 0 && p.height > 0 && w > 0.5 && h > 0.5) {
              covering.push(row.getAttribute('data-move-marker-row') !== null ? 'banner' : 'thread');
            }
          }
        }
        // The line rows right above and below the banner carry the arrow up to its edges.
        const banner = rows[0];
        const lanePieces = (tr) => tr ? tr.querySelectorAll('td[data-move-lane] [data-move-piece]').length : 0;
        return {
          spans: rows.filter((row) => row.children.length === 1).length,
          covering,
          above: lanePieces(banner.previousElementSibling),
          below: lanePieces(banner.nextElementSibling),
        };
      }`,
    );
    expect(result.spans).toBe(2);
    expect(result.covering).toEqual([]);
    expect(result.above).toBeGreaterThan(0);
    expect(result.below).toBeGreaterThan(0);
  }, 60_000);

  /**
   * Nowrap freezes the unified lane over code scrolling under it, so it must be opaque, and it
   * must show exactly what its row's code cell shows: that cell's tint lies over the row's own
   * (the row carries the moved-line class too), so the lane composites both.
   */
  it.each(["light", "dark"] as const)(
    "the frozen unified lane matches a moved line's code colour, opaque, under horizontal scroll (%s)",
    async (theme) => {
      renderDiffPaneWithMoves([sameFileMove], "unified", { ui: { wrap: false } });
      await waitFor(() => expect(document.querySelector("[data-move-piece]")).not.toBeNull());
      expect(document.querySelector("table[data-path]")!.classList.contains("nowrap")).toBe(true);
      // Moved source line 10 and target line 40: their rows.
      numCellAt("LEFT", 10).closest("tr")!.setAttribute("data-probe", "source");
      numCellAt("RIGHT", 40).closest("tr")!.setAttribute("data-probe", "target");
      // A line long enough that the table scrolls sideways.
      codeCellAt("RIGHT", 39).append("x".repeat(400));
      const result = await measure<{
        scrolled: number;
        rows: { probe: string; lane: number[]; code: number[]; frozen: boolean; top: string }[];
      }>(
        `<div data-scroller style="overflow: auto; width: 600px">${tableMarkup()}</div>`,
        `() => {
          // A computed colour as [r, g, b, a], 0–255 (alpha 0–1).
          const rgba = (text) => {
            const srgb = /color\\(srgb ([\\d.e-]+) ([\\d.e-]+) ([\\d.e-]+)(?: \\/ ([\\d.e-]+))?\\)/.exec(text);
            if (srgb) return [+srgb[1] * 255, +srgb[2] * 255, +srgb[3] * 255, srgb[4] === undefined ? 1 : +srgb[4]];
            const rgb = /rgba?\\(([\\d.]+), ([\\d.]+), ([\\d.]+)(?:, ([\\d.]+))?\\)/.exec(text);
            if (rgb) return [+rgb[1], +rgb[2], +rgb[3], rgb[4] === undefined ? 1 : +rgb[4]];
            throw new Error("colour " + text);
          };
          // What an element shows: its background over each ancestor's, over a white canvas.
          const shown = (el) => {
            const layers = [];
            for (let at = el; at; at = at.parentElement) layers.unshift(rgba(getComputedStyle(at).backgroundColor));
            let colour = [255, 255, 255];
            for (const [r, g, b, a] of layers) colour = [r, g, b].map((c, i) => a * c + (1 - a) * colour[i]);
            return colour.map((c) => Math.round(c));
          };
          const scroller = document.querySelector("[data-scroller]");
          const lanesBefore = [...document.querySelectorAll("tr[data-probe] > td[data-move-lane]")].map((lane) => lane.getBoundingClientRect().left);
          scroller.scrollLeft = 200;
          const rows = [...document.querySelectorAll("tr[data-probe]")].map((row, i) => {
            const lane = row.querySelector("td[data-move-lane]");
            const box = lane.getBoundingClientRect();
            // Clear of every stroke: the 2px gaps' right end, above the row's middle.
            const top = document.elementFromPoint(box.left + 14, box.top + 3);
            const [r, g, b, a] = rgba(getComputedStyle(lane).backgroundColor);
            return {
              probe: row.dataset.probe,
              lane: [Math.round(r), Math.round(g), Math.round(b), a],
              code: shown(row.querySelector("[data-code-cell]")),
              frozen: box.left === lanesBefore[i],
              top: top === lane ? "lane" : top?.tagName ?? "nothing",
            };
          });
          return { scrolled: scroller.scrollLeft, rows };
        }`,
        theme,
      );
      expect(result.scrolled, "the table scrolls sideways").toBe(200);
      expect(result.rows.map(({ probe }) => probe)).toEqual(["source", "target"]);
      for (const { probe, lane, code, frozen, top } of result.rows) {
        expect(frozen, `${probe}: the lane stays put`).toBe(true);
        expect(top, `${probe}: the lane paints over the scrolled code`).toBe("lane");
        expect(lane[3], `${probe}: opaque`).toBe(1);
        for (const channel of [0, 1, 2]) {
          expect(
            Math.abs(lane[channel]! - code[channel]!),
            `${probe}: lane ${lane.join(",")} vs code ${code.join(",")}`,
          ).toBeLessThanOrEqual(1);
        }
      }
    },
    60_000,
  );

  type Geometry = {
    firstLineTop: number;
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
    // The first line, above every moved block and its banner.
    const firstLine = document
      .querySelector('[data-line-key="LEFT:9"], [data-line-key="RIGHT:9"]')
      .getBoundingClientRect().top;
    return { firstLineTop: firstLine, rows };
  }`;

  /**
   * A geometry regression, not a scroll-preservation test: the markup before and after moves
   * arrive is loaded separately and measured from the top, so it shows that no line row changes
   * height and no cell moves or resizes. The first line, above every banner moves insert, sits
   * where it did; rows below a banner move by that banner (#99's accepted behaviour, unmeasured
   * here, as is the reader's scroll position).
   */
  it.each(["split", "unified"] as const)(
    "moves arriving late change no line row's height or cell geometry, measured snapshot to snapshot (%s)",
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
      expect(now.firstLineTop).toBe(was.firstLineTop);
    },
    60_000,
  );
});
