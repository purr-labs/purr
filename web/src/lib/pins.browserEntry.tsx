// Test-only (pins.browser.test.ts builds it as the `purrPinsTest` script): the real diff pane, over
// a cache that holds its answers, and what is painted in it.
import type { BlocksPayload, CodeBlock, DiffFile, HighlightPayload, Side } from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { Profiler } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import "../styles/panda.css";

import { DiffPane } from "../components/DiffPane.tsx";
import type { PinnedRows } from "../components/PinnedOverlay.tsx";
import {
  blocksKey,
  diffKey,
  highlightKey,
  marksKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { goBack, jump } from "../reviewNavigation.ts";
import { queryClient } from "../queryClient.ts";
import { useUi, type UiState } from "../store.ts";
import {
  diffAt,
  emptyNotes,
  fixtureRef,
  makeFile,
  makeMarks,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { findController } from "./findController.ts";
import { decodeHtmlText } from "./markRanges.ts";
import { createPinGeometry } from "./pinGeometry.ts";

const REVS = { left: "base-sha", right: "head-sha" };

const WIDER = 25;

export interface TestFile {
  file: DiffFile;
  /** Every line, as HTML, and the blocks. */
  sides: Record<Side, { lines: string[]; blocks: CodeBlock[] }>;
  /** Its diff with more context, and with whitespace changes hidden. */
  wider?: DiffFile;
  withoutWhitespace?: DiffFile;
}

export interface TestPage {
  files: TestFile[];
  dir?: string;
  width?: number;
  height?: number;
  theme?: "light" | "dark";
  ui?: Partial<UiState>;
  /** The lines of the first file that have a thread. */
  threads?: number[];
  /** The blocks are left out until `answerBlocks`. */
  late?: boolean;
  /** Asking for this side's failed before the page is opened, and works after `answerBlocks`. */
  failed?: Side;
}

let answerAll: () => void = () => undefined;
/** The server has the blocks that were asked for. */
export const answerBlocks = (): void => answerAll();

const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

let asked: string[] = [];
/** The lines asked for since the page was mounted. */
export const askedLines = (): string[] => asked;

let root: Root | null = null;
let commits = 0;
/** How many times React has changed the pane since it was mounted. */
export const reactCommits = (): number => commits;

export const mount = async (page: TestPage): Promise<void> => {
  root?.unmount();
  queryClient.clear();
  asked = [];
  const { files, dir = null, theme = "light", late = false, failed } = page;
  document.documentElement.dataset.theme = theme;
  const path = files[0]!.file.displayPath!;
  const blocksOf = new Map<string, BlocksPayload>();
  const answered = new Promise<void>((resolve) => {
    answerAll = resolve;
  });
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.pathname.endsWith("/blocks")) {
      await answered;
      return json(blocksOf.get(`${url.searchParams.get("rev")} ${url.searchParams.get("path")}`));
    }
    if (url.pathname.endsWith("/lines")) {
      const of = (name: string): string => url.searchParams.get(name)!;
      const [from, to] = [Number(of("from")), Number(of("to"))];
      asked.push(`${from}-${to}`);
      const own = files.find(({ file }) => file.path === of("path"))!.sides.RIGHT.lines;
      const lines = own.slice(from - 1, to).map(decodeHtmlText);
      return json({ rev: of("rev"), path: of("path"), from, to, lines });
    }
    // Everything else the page asks for is in the cache, or nothing these tests look at.
    return new Promise(() => undefined);
  };
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path,
    dir,
    view: "unified",
    hideWhitespace: false,
    wrap: true,
    blameGutterOpen: false,
    booted: true,
    panels: { active: "main", panels: [{ id: "main", path, dir }] },
    ...page.ui,
  });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    makeSession({ headFiles: files.map(({ file }) => makeFile(file.displayPath!)) }),
  );
  const threads = (page.threads ?? []).map((line) =>
    makeThread({ id: `thread-${line}`, path, line, originalLine: line }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(
    marksKey(fixtureRef, "unbound", "head", "shown"),
    makeMarks({}, { base: REVS.left, head: REVS.right }),
  );
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  for (const { file, sides, wider, withoutWhitespace } of files) {
    const at = file.displayPath!;
    for (const [shown, context, hideWhitespace] of [
      [file, 3, false],
      [wider, WIDER, false],
      [withoutWhitespace, 3, true],
    ] as const)
      if (shown)
        queryClient.setQueryData(
          diffKey(fixtureRef, "unbound", "head", at, context, hideWhitespace),
          diffAt(queryClient, "head", { files: [shown], revs: REVS, whitespaceOnly: false }),
        );
    for (const [side, blob, rev] of [
      ["LEFT", file.oldBlob, REVS.left],
      ["RIGHT", file.newBlob, REVS.right],
    ] as const) {
      if (!blob) continue;
      const { lines, blocks } = sides[side];
      const highlighting: HighlightPayload = { blob, language: "typescript", lines };
      queryClient.setQueryData(highlightKey(fixtureRef, blob, rev, at), highlighting);
      const answer: BlocksPayload = { blob, language: "typescript", blocks };
      blocksOf.set(`${rev} ${at}`, answer);
      const queryKey = blocksKey(fixtureRef, blob, rev, at);
      const fail = (): Promise<never> => Promise.reject(new Error("no blocks"));
      if (side === failed)
        await queryClient.prefetchQuery({ queryKey, queryFn: fail, retry: false });
      else if (!late) queryClient.setQueryData(queryKey, answer);
    }
  }
  document.body.replaceChildren(document.createElement("div"));
  const host = document.body.firstElementChild!;
  host.setAttribute(
    "style",
    `display: flex; width: ${page.width ?? 900}px; height: ${page.height ?? 600}px; overflow: hidden`,
  );
  host.setAttribute("data-test-host", "");
  commits = 0;
  root = createRoot(host);
  flushSync(() =>
    root!.render(
      <QueryClientProvider client={queryClient}>
        <Profiler id="pane" onRender={() => void commits++}>
          <DiffPane panelId="main" />
        </Profiler>
      </QueryClientProvider>,
    ),
  );
  await document.fonts.ready;
  await frames(6);
};

export const frames = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await new Promise(requestAnimationFrame);
};

export const pane = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;

export const setUi = async (ui: Partial<UiState>): Promise<void> => {
  useUi.setState(ui);
  await frames(6);
};

export const resize = async (width: number, height: number): Promise<void> => {
  const host = document.querySelector<HTMLElement>("[data-test-host]")!;
  host.style.width = `${width}px`;
  host.style.height = `${height}px`;
  await frames(6);
};

export const scrollEnd = (): number => pane().scrollHeight - pane().clientHeight;

/** Scrolls, and has the pane hear of it at once instead of at the next frame. */
const scrollNow = (top: number): void => {
  pane().scrollTop = top;
  pane().dispatchEvent(new Event("scroll"));
};

export const scrollTo = async (top: number): Promise<number> => {
  scrollNow(top);
  await frames(3);
  return pane().scrollTop;
};

/** What is painted at a place in the code: a line, pinned or its own row, or a header. */
interface Painted {
  kind: "row" | "pin" | "head" | "file" | "other";
  path: string | null;
  /** `RIGHT:12`. */
  line: string | null;
}

const paintedAt = (x: number, y: number): Painted => {
  const el = document.elementFromPoint(x, y);
  const pin = el?.closest<HTMLElement>("[data-pin-line]");
  const path =
    el?.closest<HTMLElement>("table[data-path]")?.dataset.path ??
    el?.closest<HTMLElement>("[data-pin-path]")?.dataset.pinPath ??
    null;
  if (pin) return { kind: "pin", path, line: `${pin.dataset.pinSide}:${pin.dataset.pinLine}` };
  if (el?.closest("[data-section-head]")) return { kind: "file", path, line: null };
  const row = el?.closest("tr");
  if (el?.closest("[data-blank-cell]")) return { kind: "other", path, line: null };
  if (row?.hasAttribute("data-hunk-head")) return { kind: "head", path, line: null };
  const isLeft = el?.closest<HTMLElement>("td[data-side]")?.dataset.side === "LEFT";
  const line = isLeft
    ? row?.getAttribute("data-left-key")
    : (row?.getAttribute("data-right-key") ?? row?.getAttribute("data-left-key"));
  return line ? { kind: "row", path, line } : { kind: "other", path, line: null };
};

export interface Strip extends Painted {
  top: number;
  /** How many px of it are painted, in one piece. */
  height: number;
  /** Where its row's top would be, for an own row. */
  rowTop: number | null;
}

/**
 * What is painted down the pane, `depth` px from its top, at `x` px from its left. Asked at every
 * fourth px, others at each scroll position, and then at each px between two that differ.
 */
export const strips = (x: number, depth = 170): Strip[] => {
  const box = pane().getBoundingClientRect();
  const found: Strip[] = [];
  const at = (y: number): Painted => paintedAt(box.left + x, box.top + y);
  const isSame = (a: Painted, b: Painted): boolean =>
    a.kind === b.kind && a.line === b.line && a.path === b.path;
  const add = (painted: Painted, top: number, height: number): void => {
    const last = found.at(-1);
    if (last && isSame(last, painted)) {
      last.height += height;
      return;
    }
    const row = painted.kind === "row" && rowOf(painted.line!, painted.path!);
    const rowTop = row ? row.getBoundingClientRect().top - box.top : null;
    found.push({ ...painted, top, height, rowTop });
  };
  let before = at(0);
  let y = 1;
  add(before, 0, 1);
  for (let next = 1 + (Math.round(pane().scrollTop) % 4); y < depth; next += 4) {
    const to = Math.min(next, depth - 1);
    const painted = at(to);
    if (isSame(before, painted)) add(painted, y, to + 1 - y);
    else for (let each = y; each <= to; each++) add(at(each), each, 1);
    before = painted;
    y = to + 1;
  }
  return found;
};

const rowOf = (line: string, path: string): HTMLTableRowElement | null =>
  document.querySelector<HTMLTableRowElement>(
    `table[data-path="${path}"] tr[data-${line.startsWith("LEFT") ? "left" : "right"}-key="${line}"]`,
  );

/** The headers in view that a pinned row is painted over. */
const coveredHeads = (x: number): string[] => {
  const box = pane().getBoundingClientRect();
  return [
    ...pane().querySelectorAll<HTMLElement>("tr[data-hunk-head], [data-section-head]"),
  ].flatMap((head) => {
    const { top, bottom } = head.getBoundingClientRect();
    return [top + 1, (top + bottom) / 2, bottom - 1].some(
      (y) =>
        y > box.top &&
        y < box.bottom &&
        document.elementFromPoint(box.left + x, y)?.closest("[data-pin-overlay]"),
    )
      ? [head.textContent]
      : [];
  });
};

/** The same right after the browser scrolled, when the pane hasn't heard of it. */
export const coveredAhead = (top: number, x: number): string[] => {
  pane().scrollTop = top;
  return coveredHeads(x);
};

export interface Seen {
  top: number;
  x: number;
  strips: Strip[];
  covered: string[];
}

/** Each place in turn, without waiting for frames but now and then, as chunks mount in them. */
export const sweep = async (
  from: number,
  to: number,
  x: number | readonly number[],
  step = 1,
): Promise<Seen[]> => {
  const seen: Seen[] = [];
  const way = from <= to ? step : -step;
  await scrollTo(from);
  for (let top = from, count = 0; way > 0 ? top <= to : top >= to; top += way, count++) {
    scrollNow(top);
    if (count % 50 === 49) await frames(2);
    for (const at of [x].flat())
      seen.push({ top, x: at, strips: strips(at), covered: coveredHeads(at) });
  }
  return seen;
};

/** Every row's top in the document, by its line on the right, else the left. */
export const rowPlaces = (): Record<string, number> => {
  const { scrollTop } = pane();
  const places: Record<string, number> = {};
  for (const row of document.querySelectorAll<HTMLElement>("tr[data-right-key], tr[data-left-key]"))
    places[`${row.closest("table")!.dataset.path} ${row.dataset.rightKey ?? row.dataset.leftKey}`] =
      row.getBoundingClientRect().top + scrollTop;
  return places;
};

/** Where each hunk's header sticks. */
export const hunkStarts = (): number[] => {
  const box = pane().getBoundingClientRect();
  return [...document.querySelectorAll<HTMLElement>("tr[data-hunk-head]")].map(
    (head) =>
      head.parentElement!.getBoundingClientRect().top -
      box.top +
      pane().scrollTop -
      Number.parseFloat(getComputedStyle(head).top),
  );
};

export interface PinBox {
  slot: number;
  line: string;
  top: number;
  height: number;
  number: number;
  code: number;
  cells: number[];
}

/**
 * The lines whose rows have the 1 px at their bottom that ends the pinned ones: in all of their
 * cells, or it is said.
 */
export const lastPins = (isRoom = false): string[] => {
  const ends: string[] = [];
  for (const row of document.querySelectorAll(
    isRoom ? "tr[data-pin-room]" : "[data-pin-overlay] tr",
  ))
    for (const side of ["LEFT", "RIGHT"]) {
      const cells = [...row.querySelectorAll<HTMLElement>(`td[data-pin-side="${side}"]`)];
      const ended = cells.filter((cell) => getComputedStyle(cell).boxShadow.includes("inset"));
      if (ended.length > 0)
        ends.push(
          `${side}:${cells[0]!.dataset.pinLine}${ended.length < cells.length ? " in part" : ""}`,
        );
    }
  return ends;
};

const textLeft = (node: Element, edge: "left" | "right"): number => {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const at = text.textContent!.search(/\S/);
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, edge === "left" ? at + 1 : text.textContent!.trimEnd().length);
    return range.getBoundingClientRect()[edge];
  }
  return NaN;
};

/** Where the code of a side is looked at. */
const codeX = (side: Side): number =>
  useUi.getState().view === "split" ? pane().clientWidth * (side === "LEFT" ? 0.3 : 0.8) : 260;

/** The first line of a side below the headers and pinned rows that is all there, as it is painted. */
export const readLine = (
  side: Side = "RIGHT",
): { line: string; top: number; isUnderPin: boolean } | null => {
  const seen = strips(codeX(side), pane().clientHeight);
  const at = seen.findIndex(
    ({ kind, top, height, rowTop }) =>
      kind === "row" && Math.abs(rowTop! - top) < 1 && height >= 19,
  );
  return at < 0
    ? null
    : { line: seen[at]!.line!, top: seen[at]!.rowTop!, isUnderPin: seen[at - 1]?.kind === "pin" };
};

/** Where a line is, and how much of its top is painted, of 20 px. */
export const lineAt = (line: string, path = "src/a.ts"): { top: number; painted: number } => {
  const box = pane().getBoundingClientRect();
  const top = rowOf(line, path)!.getBoundingClientRect().top - box.top;
  const side = line.startsWith("LEFT") ? "LEFT" : "RIGHT";
  const painted = strips(codeX(side), pane().clientHeight)
    .filter((strip) => strip.kind === "row" && strip.line === line)
    .map((strip) => top + 20 - Math.max(top, strip.top));
  return { top, painted: Math.max(0, ...painted) };
};

const overlay = (): HTMLElement | null => document.querySelector("[data-pin-overlay]");

/** The pinned rows that follow scrolling, one for each side that has a line. */
export const pins = (): PinBox[] =>
  [...(overlay()?.querySelectorAll<HTMLTableRowElement>("tr") ?? [])].flatMap((row, slot) =>
    row.hidden || row.getClientRects().length === 0
      ? []
      : [...row.querySelectorAll<HTMLElement>('[data-pin-cell="code"][data-pin-line]')].map(
          (cell) => {
            const box = cell.getBoundingClientRect();
            const side = cell.dataset.pinSide!;
            const gutter = [...row.querySelectorAll<HTMLElement>('[data-pin-cell="gutter"]')].find(
              (each) => each.dataset.pinSide === side && /\d/.test(each.textContent),
            )!;
            return {
              slot,
              line: `${side}:${cell.dataset.pinLine}`,
              top: box.top - pane().getBoundingClientRect().top,
              height: box.height,
              number: textLeft(gutter, "right"),
              code: textLeft(cell.querySelector("[data-pin-code]")!, "left"),
              cells: [...row.cells].map((each) => each.getBoundingClientRect().left),
            };
          },
        ),
  );

/** The same of a line's own row, wherever it is under the pinned ones. */
export const ownRow = (
  line: string,
  path: string,
): { number: number; code: number; cells: number[] } => {
  const row = rowOf(line, path)!;
  const side = line.split(":")[0]!;
  const number = [
    // After the blame, when that is open.
    ...row.querySelectorAll(`td[data-side="${side}"]:not([data-code-cell])`),
  ].at(-1)!;
  const code =
    row.querySelector<HTMLElement>(`[data-code-cell][data-side="${side}"]`) ??
    row.querySelector<HTMLElement>("[data-code-cell]")!;
  // After the marker, which unified has.
  const text = code.dataset.side ? code : code.firstElementChild!.children[1]!;
  return {
    number: textLeft(number, "right"),
    code: textLeft(text, "left"),
    cells: [...row.querySelectorAll<HTMLElement>(":scope > td")].map(
      (each) => each.getBoundingClientRect().left,
    ),
  };
};

/** Shows the room instead of the pinned rows, or those again. */
export const showRoom = (isShown: boolean): void => {
  overlay()!.style.display = isShown ? "none" : "";
  for (const row of document.querySelectorAll<HTMLElement>("tr[data-pin-room]"))
    row.style.visibility = isShown ? "visible" : "";
};

/** Paints everything in the files' own tables in one loud colour. */
export const paintUnder = (isPainted: boolean): void => {
  document.querySelector("[data-test-paint]")?.remove();
  if (!isPainted) return;
  const style = document.createElement("style");
  style.setAttribute("data-test-paint", "");
  style.textContent = `table[data-path] tr:not([data-hunk-head]) * , table[data-path] tr:not([data-hunk-head]) { background: magenta !important; color: lime !important; }`;
  document.head.append(style);
};

const pixelsOf = async (png: string): Promise<Uint8ClampedArray> => {
  const image = new Image();
  image.src = `data:image/png;base64,${png}`;
  await image.decode();
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, image.width, image.height).data;
};

/** How far apart two screenshots are where they differ most, of 255. */
export const difference = async (one: string, other: string): Promise<number> => {
  const [a, b] = await Promise.all([pixelsOf(one), pixelsOf(other)]);
  let most = a.length === b.length ? 0 : 255;
  for (const [at, value] of a.entries()) most = Math.max(most, Math.abs(value - b[at]!));
  return most;
};

/** Scrolls and counts what is written to the pinned rows' elements. */
export const writesDuring = async (tops: readonly number[]): Promise<number[]> => {
  const observer = new MutationObserver(() => undefined);
  observer.observe(overlay()!, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  const counts: number[] = [];
  for (const top of tops) {
    await scrollTo(top);
    counts.push(observer.takeRecords().length);
  }
  observer.disconnect();
  return counts;
};

interface Fiber {
  memoizedProps: { ref?: { current: PinnedRows | null } } | null;
  return: Fiber | null;
}

/** The pinned rows' handle, which the pane has. */
const pinnedRows = (): PinnedRows => {
  const element = overlay()!;
  const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"))!;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- React's own, which has no type
  let fiber = (element as unknown as Record<string, Fiber | null>)[key]!.return;
  while (fiber && !fiber.memoizedProps?.ref) fiber = fiber.return;
  return fiber!.memoizedProps!.ref!.current!;
};
export const clearTop = (line: string, path: string, wanted: number): number =>
  pinnedRows().over(rowOf(line, path)!, wanted).clear;
/** The same of the comment under a line. */
export const clearTopOfComment = (line: string, path: string, wanted: number): number =>
  pinnedRows().over(rowOf(line, path)!.nextElementSibling!, wanted).clear;

/** Goes to a line as every jump does, and waits until it is there. */
export const jumpTo = async (line: number, path: string): Promise<void> => {
  await jump(() => ({ kind: "diff", path, target: { kind: "line", side: "RIGHT", line } }), {
    waitForAck: true,
  });
  await frames(6);
};
export const back = async (): Promise<void> => {
  await goBack();
  await frames(6);
};
/** Searches the pane, or goes to the next match, and waits until it is there. */
export const find = async (text?: string): Promise<void> => {
  const controller = findController("main");
  if (text === undefined) controller.next();
  else {
    controller.open();
    controller.typed(text);
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  await frames(6);
};

export const foundLine = (): number => findController("main").getSnapshot().current!.line;

/** What each of the next frames paints while `ui` takes effect. */
export const framesDuring = async (
  ui: Partial<UiState>,
  x: number,
  count: number,
): Promise<Seen[]> => {
  const seen: Seen[] = [];
  useUi.setState(ui);
  for (let i = 0; i < count; i++) {
    // The last thing before a frame is painted: a new observer's answer comes after the pane's own.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          seen.push({ top: pane().scrollTop, x, strips: strips(x), covered: coveredHeads(x) });
          resolve();
        });
        observer.observe(pane());
      }),
    );
  }
  return seen;
};

/** The marked brackets in the pinned rows, by what the rows say. */
export const markedPins = (): string[] =>
  [...(overlay()?.querySelectorAll("[data-pin-bracket][data-scope-pin]") ?? [])].map(
    (mark) => `${mark.textContent} ${mark.closest("[data-pin-code]")!.textContent.trim()}`,
  );

/** Where a pinned line is in the window: the one that is drawn. */
export const pinPlace = (line: string): { x: number; y: number } => {
  const [side, number] = line.split(":");
  const found = [
    ...document.querySelectorAll<HTMLElement>(
      `[data-pin-cell="code"][data-pin-side="${side}"][data-pin-line="${number}"]`,
    ),
  ].find((cell) => getComputedStyle(cell).visibility === "visible")!;
  const box = found.getBoundingClientRect();
  return { x: box.left + 150, y: box.top + box.height / 2 };
};
export const focusPin = (line: string): void => {
  const { x, y } = pinPlace(line);
  document.elementFromPoint(x, y)!.closest("button")!.focus();
};
/** What the focus is on. */
export const focusedOn = (): string => {
  const element = document.activeElement!;
  if (element === pane()) return "the pane";
  const cell = element.closest<HTMLElement>("[data-pin-line]");
  return cell ? `${cell.dataset.pinSide}:${cell.dataset.pinLine}` : element.tagName;
};

/** The cells and buttons of a line's row that something else is over. */
export const outOfReach = (line: string, path: string): string[] => {
  const row = rowOf(line, path)!;
  const buttons = [...row.querySelectorAll("button")];
  if (buttons.length === 0) return ["it has no buttons"];
  return [...row.cells, ...buttons].flatMap((each) => {
    const { left, top, width, height } = each.getBoundingClientRect();
    if (width === 0) return [];
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    return hit?.closest("tr") === row ? [] : [each.getAttribute("aria-label") ?? each.tagName];
  });
};

/** Where a line's row is in the window. */
export const placeOf = (line: string, path: string): { x: number; y: number } => {
  const box = rowOf(line, path)!.getBoundingClientRect();
  return { x: box.left + 200, y: box.top + box.height / 2 };
};

/** The live place of the hunk a header is stuck for, from the page itself. */
const liveStuck = (): { path: string; hunk: number; top: number; offset: number } | null => {
  const box = pane().getBoundingClientRect();
  for (const head of document.querySelectorAll<HTMLElement>("tr[data-hunk-head]")) {
    const chunk = head.parentElement!;
    const table = chunk.closest("table")!;
    const rect = head.getBoundingClientRect();
    const natural = chunk.getBoundingClientRect().top;
    const rows = [
      ...chunk.querySelectorAll<HTMLElement>(
        ":scope > tr:has(> :is([data-code-cell], [data-blank-cell]))",
      ),
    ];
    if (rows.length === 0 || table.hasAttribute("data-md-rendered")) continue;
    const heads = [...table.querySelectorAll("tr[data-hunk-head]")];
    const next = heads[heads.indexOf(head) + 1]?.parentElement;
    const end = next ? next.getBoundingClientRect().top : table.getBoundingClientRect().bottom;
    const inset = Number.parseFloat(getComputedStyle(head).top);
    if (natural > box.top + inset || end <= box.top + inset) continue;
    return {
      path: table.dataset.path!,
      hunk: heads.indexOf(head),
      top: inset + rect.height,
      offset: box.top + inset + rect.height - rows[0]!.getBoundingClientRect().top,
    };
  }
  return null;
};

/**
 * Asks the geometry everywhere within reach of where it has read, at `reads`, and compares with the
 * page. Answers how many places it compared in each file, and where the two differ.
 */
export const compareGeometry = async (
  reads: readonly number[],
  step: number,
): Promise<{ stuck: Record<string, number>; wrong: unknown[] }> => {
  const geometry = createPinGeometry(pane());
  const wrong: unknown[] = [];
  const stuck: Record<string, number> = {};
  const max = pane().scrollHeight - pane().clientHeight;
  for (const read of reads) {
    await scrollTo(read);
    // After a long way, a file's rows take a few more frames to be there.
    await frames(6);
    geometry.stale();
    geometry.at(pane().scrollTop);
    for (let top = Math.max(0, read - 1100); top <= Math.min(max, read + 1100); top += step) {
      pane().scrollTop = top;
      const live = liveStuck();
      const found = geometry.at(pane().scrollTop);
      if (live) stuck[live.path] = (stuck[live.path] ?? 0) + 1;
      const isSame =
        live === null || found === null
          ? live === found
          : live.path === found.path &&
            live.hunk === found.hunk &&
            Math.abs(live.top - found.top) < 0.05 &&
            Math.abs(live.offset - found.offset) < 0.05;
      if (!isSame)
        wrong.push({
          read,
          top,
          live,
          found: found && {
            path: found.path,
            hunk: found.hunk,
            top: found.top,
            offset: found.offset,
          },
        });
    }
  }
  return { stuck, wrong: wrong.slice(0, 5) };
};
