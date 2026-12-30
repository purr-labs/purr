// Test-only (WalkStop.browser.test.tsx builds it as the `purrStopTest` script): the real diff pane
// over the data the test gives, which is all there is: nothing more is ever read.

import type { MarkChange } from "@purr/api-types";
import { walkNow } from "../shownStop.ts";
import { hydrate, QueryClientProvider, type DehydratedState } from "@tanstack/react-query";
import { Profiler, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { cycleContext, toggleView, toggleWrap } from "../actions.ts";
import { captureContextAnchors, queryLineElement } from "../lib/panels.ts";
import { queryClient } from "../queryClient.ts";
import { setActivePanelLocation, setFileFilterQuery, useUi, type UiState } from "../store.ts";
import { backToPlace, goToStep, markStep, walkViewNow } from "../walk.ts";
import { showPicture } from "../walkPictures.ts";
import { DiffPane } from "./DiffPane.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { GuideBar } from "./walk/GuideBar.tsx";
import { BesideArea } from "./walk/WalkBeside.tsx";
import { WalkHeader } from "./walk/WalkHeader.tsx";
import { WalkNotice } from "./walk/WalkNotice.tsx";
import { WalkProvider } from "./walk/WalkProvider.tsx";

export const frames = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
};

/** Lines of any file, as long as it is asked for; nothing else is answered. */
const answer = (url: string): Promise<Response> => {
  const asked = new URL(url, location.href);
  if (!asked.pathname.endsWith("/lines")) return new Promise(() => {});
  const { path, rev, from = "1", to = "1" } = Object.fromEntries(asked.searchParams);
  const lines = Array.from(
    { length: Number(to) - Number(from) + 1 },
    (_, index) => `const line = ${String(Number(from) + index)}; // as it is in ${path ?? ""}`,
  );
  return Promise.resolve(Response.json({ path, rev, from: Number(from), to: Number(to), lines }));
};

const sent: string[] = [];

/** All that was sent to be marked. */
export const marked = (): MarkChange[] =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own requests
  sent.flatMap((body) => (JSON.parse(body) as { changes?: MarkChange[] }).changes ?? []);

/** The files that were sent to be checked whole. */
export const checked = (): string[] =>
  sent.flatMap((body) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own requests
    const { path, reviewed } = JSON.parse(body) as { path?: string; reviewed?: boolean };
    return path !== undefined && reviewed === true ? [path] : [];
  });

const showPage = async (
  state: DehydratedState,
  ui: Partial<UiState>,
  { page, style }: { page: ReactNode; style: string },
): Promise<void> => {
  window.fetch = (input, init) => {
    if (typeof init?.body === "string") sent.push(init.body);
    return answer(typeof input === "string" ? input : "");
  };
  hydrate(queryClient, state);
  useUi.setState(ui);
  document.body.innerHTML = `<div style="${style}"></div>`;
  createRoot(document.body.firstElementChild!).render(
    <QueryClientProvider client={queryClient}>
      <WalkProvider>{page}</WalkProvider>
    </QueryClientProvider>,
  );
  await frames(10);
};

export const mount = (state: DehydratedState, ui: Partial<UiState>): Promise<void> =>
  showPage(state, ui, {
    page: <DiffPane panelId="main" />,
    style: "display: flex; flex-direction: column; height: 600px",
  });

let commits = 0;
const counted = (part: ReactNode): ReactNode => (
  <Profiler id="walk" onRender={() => commits++}>
    {part}
  </Profiler>
);

/**
 * The page of a walkthrough: the list, the header, the diff and the bar, as the app lays them out;
 * `width` px of the window for the panel, which has all that the list leaves without it.
 */
export const mountWalk = (
  state: DehydratedState,
  ui: Partial<UiState>,
  width?: number,
): Promise<void> =>
  showPage(state, ui, {
    page: (
      <>
        {counted(<Sidebar />)}
        <div
          style={{
            flex: width === undefined ? "1" : `0 0 ${String(width)}px`,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <div style={{ flex: "1 1 0", minHeight: 0, display: "flex", flexDirection: "column" }}>
            {counted(<WalkHeader panelId="main" />)}
            <BesideArea panelId="main">
              <DiffPane panelId="main" />
            </BesideArea>
          </div>
          {counted(<GuideBar />)}
        </div>
        <WalkNotice />
      </>
    ),
    style: "display: flex; height: 100vh",
  });

/**
 * How often the list, the header and the bar were drawn while the page was scrolled `by` in one go
 * of `turns` frames, and how often once it was at rest.
 */
export const drawnInScroll = async (
  by: number,
  turns: number,
): Promise<{ during: number; after: number }> => {
  const before = commits;
  for (let turn = 0; turn < turns; turn++) {
    pane().dispatchEvent(new WheelEvent("wheel", { deltaY: by / turns, bubbles: true }));
    pane().scrollTop += by / turns;
    await frames(1);
  }
  const during = commits - before;
  await frames(60);
  return { during, after: commits - before - during };
};

/** `drawnInScroll`, to where the section of `path` is the first thing on the page. */
export const scrollToFile = (path: string): Promise<{ during: number; after: number }> => {
  const section = [...pane().querySelectorAll<HTMLElement>("[data-section-path]")].find(
    ({ dataset }) => dataset.sectionPath === path,
  )!;
  return drawnInScroll(section.getBoundingClientRect().top - paneTop(), 10);
};

/** Clicks the row of the list that begins with `title`; the file and the scroll of the page after. */
export const clickRow = async (title: string): Promise<{ path: string | null; top: number }> => {
  [...document.querySelectorAll<HTMLElement>("[data-walk-row] button")]
    .find(({ textContent }) => textContent.startsWith(title))!
    .click();
  await frames(30);
  return { path: useUi.getState().path, top: pane().scrollTop };
};

const isInside = (one: HTMLElement | null, box: HTMLElement | null): boolean => {
  if (one === null || box === null) return false;
  const [its, view] = [one.getBoundingClientRect(), box.getBoundingClientRect()];
  return its.height > 0 && its.top >= view.top - 0.5 && its.bottom <= view.bottom + 0.5;
};
const listOf = (): HTMLElement => document.querySelector<HTMLElement>("[data-walk-list]")!;

/** What of the place of the reader is in sight, as it is: the titles, and the rows of the list. */
export const inSight = (): { title: string | null; stopRow: boolean; fileRow: boolean } => {
  const header = document.querySelector<HTMLElement>("[data-walk-header]");
  const title = header?.querySelector("h3") ?? null;
  const row = listOf().querySelector<HTMLElement>("[data-current]");
  const stop = row?.closest("[data-walk-stop]")?.querySelector<HTMLElement>("[data-walk-row]");
  return {
    title: isInside(title, header) ? title!.textContent : null,
    stopRow: isInside(stop ?? null, listOf()),
    fileRow: isInside(row, listOf()),
  };
};

/** Scrolls the list to its top, as a reader does; where it is once the page was drawn again. */
export const scrollListAway = async (): Promise<number> => {
  listOf().scrollTop = 0;
  await frames(4);
  useUi.setState({ filter: { ...useUi.getState().filter } });
  await frames(12);
  return listOf().scrollTop;
};

/** Has the page know what is in `state` too, as a read that ends does. */
export const learn = async (state: DehydratedState): Promise<void> => {
  hydrate(queryClient, state);
  await frames(30);
};

/** Where a reader is, by all that says so, and how far down the pane the row of a line is. */
export interface Painted {
  /** The files on the page. */
  files: string[];
  path: string | null;
  bar: string;
  here: string | null;
  top: number | null;
}

/** `learn`, with each different thing that was painted meanwhile; `row` is the one to look at. */
export const paintedWhile = async (state: DehydratedState, row: Place): Promise<Painted[]> => {
  const painted: Painted[] = [];
  const look = (): void => {
    const now: Painted = {
      files: [...pane().querySelectorAll<HTMLElement>("[data-section-path]")].map(
        ({ dataset }) => dataset.sectionPath!,
      ),
      path: useUi.getState().path,
      bar: bar().text,
      here: pictureNow().here?.words ?? null,
      top: (rowOf(row)?.getBoundingClientRect().top ?? NaN) - paneTop(),
    };
    if (JSON.stringify(now) !== JSON.stringify(painted.at(-1))) painted.push(now);
  };
  hydrate(queryClient, state);
  for (let turn = 0; turn < 60; turn++) {
    await frames(1);
    // The last thing before a frame is painted: it is told after every observer there was.
    await new Promise<void>((resolve) => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        look();
        resolve();
      });
      observer.observe(pane());
    });
  }
  return painted;
};

/** Scrolls the list of stops to `top`; where it is then. */
export const scrollList = async (top: number): Promise<number> => {
  const list = listOf();
  list.scrollTop = top;
  await frames(12);
  return list.scrollTop;
};

/** The rows of the list of stops: what each says first, and where it is on the page. */
export const listed = (): { title: string; top: number }[] =>
  [...document.querySelectorAll<HTMLElement>("[data-walk-row]")].map((row) => ({
    title: row.innerText.split("\n")[0]!,
    top: row.getBoundingClientRect().top,
  }));

/** What the notice says; null without one. */
export const noticed = (): string | null =>
  document.querySelector<HTMLElement>("[data-walk-notice]")?.innerText ?? null;

/** Goes to a file of `stop` on the path, the first unless another is asked for. */
export const walkTo = async (stop: string, file = 0): Promise<void> => {
  const steps = walkViewNow()!.steps.filter((one) => one.stop.id === stop);
  const step = steps.at(file)!;
  goToStep(step.id);
  await frames(30);
};

/** Back to the place where the reader left the path, as Escape does. */
export const comeBack = async (): Promise<void> => {
  backToPlace();
  await frames(30);
};

/** What the bar has, and which of its words are cut or outside of it. */
export const bar = (): { text: string; height: number; cut: string[]; path: string | null } => {
  const root = document.querySelector<HTMLElement>("[data-guide-bar]")!;
  const box = root.getBoundingClientRect();
  const cut = [...root.querySelectorAll<HTMLElement>("*")].filter((one) => {
    const { left, right, top, bottom, width } = one.getBoundingClientRect();
    if (width === 0 || one.textContent === "") return false;
    return one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== "inline"
      ? true
      : left < box.left - 0.5 ||
          right > box.right + 0.5 ||
          top < box.top - 0.5 ||
          bottom > box.bottom + 0.5;
  });
  return {
    text: root.innerText.replaceAll("\n", " "),
    height: box.height,
    cut: cut.map(({ textContent }) => textContent),
    path: useUi.getState().path,
  };
};

/** Marks what the reader is at, as `r` does. */
export const markIt = async (): Promise<void> => {
  markStep();
  await frames(6);
};

/** What a reader does to the page, by name. */
const GESTURES = { x: cycleContext, split: toggleView, wrap: toggleWrap };

export const press = async (name: keyof typeof GESTURES): Promise<void> => {
  GESTURES[name]();
  await frames(12);
};

export const setting = (): Pick<UiState, "context" | "view" | "wrap"> => {
  const { context, view, wrap } = useUi.getState();
  return { context, view, wrap };
};

/** Shows `path` on its own, or in a stop of the walkthrough. */
export const go = async (path: string, stop?: string): Promise<void> => {
  const at = stop === undefined ? undefined : { walk: walkNow()!.id, id: stop };
  setActivePanelLocation(path, at === undefined ? null : "", at);
  await frames(12);
};

const pane = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;

/** A line, by its file too: two files have the same numbers. No file for the one that is shown whole. */
export interface Place {
  path: string | null;
  key: string;
}

const rowOf = ({ path, key }: Place): HTMLElement | null =>
  queryLineElement(pane(), key, path)?.closest("tr") ?? null;

const paneTop = (): number => pane().getBoundingClientRect().top;

/** How far below the pane's top the row of `place` is; null when it has none, also a while later. */
export const topOf = async (place: Place): Promise<number | null> => {
  // Rows are mounted some frames after a page or a scroll that brings them near.
  for (let turn = 0; turn < 60 && rowOf(place) === null; turn++) await frames(1);
  const row = rowOf(place);
  return row === null ? null : row.getBoundingClientRect().top - paneTop();
};

/** The same from the top of the window: what grows above the pane moves the row too. */
export const topInWindow = async (place: Place): Promise<number | null> => {
  const top = await topOf(place);
  return top === null ? null : top + paneTop();
};

/** Scrolls to `below` the start of the section of `path`; how far the page went on from there. */
export const goInto = async (path: string | null, below: number): Promise<number> => {
  const section = [...pane().querySelectorAll<HTMLElement>("[data-section-path]")].find(
    ({ dataset }) => dataset.sectionPath === path,
  );
  if (section === undefined) pane().scrollTop = below;
  else pane().scrollTop += section.getBoundingClientRect().top - paneTop() + below;
  const from = pane().scrollTop;
  await frames(40);
  return pane().scrollTop - from;
};

/** Scrolls until the row of `place` is `top` below the pane's top, as far as the page goes. */
export const scrollTo = async (place: Place, top: number): Promise<void> => {
  // Down from the start of its file, a screen at a time, until the row is mounted.
  if (rowOf(place) === null) await goInto(place.path, 0);
  for (let turn = 0; turn < 40; turn++) {
    const at = await topOf(place);
    if (at !== null && Math.abs(at - top) < 0.5) return;
    pane().scrollTop += at === null ? pane().clientHeight : at - top;
    await frames(6);
  }
};

/** Scrolls to that row as a reader does, and waits until the page is at rest. */
export const scrollAsReader = async (place: Place): Promise<void> => {
  pane().dispatchEvent(new WheelEvent("wheel", { deltaY: 1, bubbles: true }));
  await scrollTo(place, 80);
  await frames(30);
};

/** The first line a reader sees, and where it is. */
export const first = async (): Promise<(Place & { top: number }) | null> => {
  const [anchor] = captureContextAnchors(pane(), null).anchors;
  if (anchor === undefined) return null;
  const place = { path: anchor.sectionPath, key: anchor.key };
  return { ...place, top: (await topOf(place))! };
};

/** Presses the Show nearest to the row of `place` on that side of it, if it is on screen. */
export const show = async (where: "above" | "below", place: Place): Promise<boolean> => {
  const row = rowOf(place)!;
  const { top: rowTop } = row.getBoundingClientRect();
  const { top: paneStart, bottom: paneEnd } = pane().getBoundingClientRect();
  const folds = [
    ...row.closest("table")!.querySelectorAll<HTMLElement>("[data-elsewhere-fold]"),
  ].filter((each) => {
    const { top, bottom } = each.getBoundingClientRect();
    return bottom > paneStart && top < paneEnd && (where === "above" ? top < rowTop : top > rowTop);
  });
  const fold = where === "above" ? folds.at(-1) : folds[0];
  const button = [...(fold?.querySelectorAll("button") ?? [])].find(({ textContent }) =>
    textContent.startsWith("Show"),
  );
  button?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  button?.click();
  await frames(12);
  return button !== undefined;
};

/** The heights there are of the rows that begin a hunk, and of those that fold lines away. */
export const headHeights = (): { heads: number[]; folds: number[] } => {
  const heights = (rows: string): number[] => [
    ...new Set([...pane().querySelectorAll(rows)].map((row) => row.getBoundingClientRect().height)),
  ];
  return { heads: heights("[data-hunk-head]"), folds: heights("[data-elsewhere-fold]") };
};

/** Where the parts of the first head of a file are, by their words, and what of them is cut. */
export const headParts = (): {
  name: { left: number; top: number; bottom: number };
  tick: { left: number; right: number; top: number; bottom: number; words: string; isCut: boolean };
  head: { right: number; bottom: number };
  under: number;
} => {
  const head = pane().querySelector<HTMLElement>("[data-section-head]")!;
  const box = (one: Element) => {
    const { left, right, top, bottom } = one.getBoundingClientRect();
    return { left, right, top, bottom };
  };
  const tick = head.querySelector("label")!;
  return {
    name: box(head.querySelector("[data-section-path-title]")!),
    tick: {
      ...box(tick),
      words: tick.innerText,
      isCut: tick.scrollWidth > tick.clientWidth + 1 || tick.scrollHeight > tick.clientHeight + 1,
    },
    head: box(head),
    under: head.closest("section")!.querySelector("[data-also-open]")!.getBoundingClientRect().top,
  };
};

/** Folds the first file, or shows it again. */
export const foldFirst = async (): Promise<void> => {
  pane().querySelector<HTMLElement>("[data-section-head] button")!.click();
  await frames(12);
};

/** More of what the server has, once the page is there. */
export const arrive = async (state: DehydratedState): Promise<void> => {
  hydrate(queryClient, state);
  await frames(12);
};

export const setTheme = (theme: "light" | "dark"): void => {
  document.documentElement.dataset.theme = theme;
};

const buttonOf = (name: string): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>("button")].find(
    (one) => one.textContent === name && one.closest("[inert]") === null,
  );

export const pressButton = async (name: string): Promise<void> => {
  buttonOf(name)!.click();
  await frames(12);
};

/** How far down the window the row of `place` is, whatever is over the pane. */
export const onScreen = async (place: Place): Promise<number | null> => {
  const top = await topOf(place);
  return top === null ? null : top + paneTop();
};

const pictureRoot = (): HTMLElement | null =>
  document.querySelector<HTMLElement>("[data-walk-header] [data-picture]");

export interface PictureNow {
  /** The name of the picture that can be seen; null while it is folded or hidden. */
  name: string | null;
  /** The line in the place of a folded one. */
  line: string | null;
  /** What the mark of the lines on screen says, and whether all of it can be seen. */
  here: { words: string; inSight: boolean } | null;
  /** How much of the panel the header takes. */
  share: number;
  /** What the head of each file says of it, by its path. */
  files: Record<string, string>;
  /** The scroll of the page, and the first of its stop. */
  top: number;
}

export const pictureNow = (): PictureNow => {
  const header = document.querySelector<HTMLElement>("[data-walk-header]")!;
  const root = pictureRoot();
  const isSeen = root !== null && root.closest("[inert]") === null;
  const here = isSeen
    ? (root.querySelector<HTMLElement>('button[aria-label*="you are here"]') ?? null)
    : null;
  const room = header.querySelector<HTMLElement>("[data-picture-room]");
  return {
    name: isSeen ? root.getAttribute("aria-label") : null,
    line: header.querySelector("[data-walk-here]")?.textContent ?? null,
    here: here && {
      words: here.getAttribute("aria-label")!,
      inSight: isInside(here, room) && isAcross(here, root!),
    },
    share: header.offsetHeight / header.parentElement!.clientHeight,
    files: Object.fromEntries(
      [...pane().querySelectorAll<HTMLElement>("[data-section-path]")].map((section) => [
        section.dataset.sectionPath!,
        section.querySelector("[data-in-picture]")?.textContent ?? "",
      ]),
    ),
    top: pane().scrollTop,
  };
};

const isAcross = (one: HTMLElement, box: HTMLElement): boolean => {
  const [its, view] = [one.getBoundingClientRect(), box.getBoundingClientRect()];
  return its.left >= view.left - 0.5 && its.right <= view.right + 0.5;
};

/** The lit lines that can be seen, each as `path:line`: over the page while something is there. */
const litInSight = (): string[] => {
  const beside = document.querySelector<HTMLElement>("[data-walk-beside]");
  if (beside !== null) {
    return [...beside.querySelectorAll<HTMLElement>("[data-walk-peek]")].flatMap((peek) =>
      [...peek.querySelectorAll<HTMLElement>("[data-excerpt-anchor]")]
        .filter(
          (row) => isInside(row, beside) && isInside(row, row.closest("table")!.parentElement),
        )
        .map((row) => {
          const [old, now] = row.querySelectorAll("[data-excerpt-num]");
          const number = (old?.textContent ?? "") || (now?.textContent ?? "");
          return `${peek.querySelector("bdi")!.textContent}:${number}`;
        }),
    );
  }
  return [...pane().querySelectorAll<HTMLElement>("tr[data-right-key]")]
    .filter((row) => row.classList.contains("lit") && isInside(row, pane()))
    .map((row) => {
      const path = row.closest<HTMLElement>("[data-section-path]")!.dataset.sectionPath!;
      return `${path}:${(row.dataset.rightKey ?? "").replace("RIGHT:", "")}`;
    });
};

/**
 * Clicks each button of the picture on the page, each time from the start of the stop `from`; for
 * each its words, and the lit lines a reader sees then. Waits until those are there of `wanted`.
 */
export const clickMarks = async (
  picture: string,
  from: string,
  wanted: string[][],
): Promise<{ words: string; lit: string[]; isOver: boolean; scrolled: number }[]> => {
  const seen = [];
  for (const [index, lines] of wanted.entries()) {
    if (document.querySelector("[data-walk-beside]") !== null) useUi.setState({ walkBeside: null });
    const start = walkViewNow()!.steps.find((one) => one.stop.id === from)!;
    goToStep(start.id);
    await frames(8);
    showPicture(walkViewNow()!, { stop: from, panelId: "main" }, picture);
    await frames(4);
    if (pictureNow().name === null) await pressButton("Show picture");
    const mark = pictureRoot()!.querySelectorAll("button")[index]!;
    const words = mark.getAttribute("aria-label")!;
    mark.click();
    for (let turn = 0; turn < 90; turn++) {
      await frames(1);
      const lit = litInSight();
      if (lines.every((line) => lit.includes(line))) break;
    }
    const isOver = document.querySelector("[data-walk-beside]") !== null;
    seen.push({ words, lit: litInSight(), isOver, scrolled: window.scrollY });
  }
  return seen;
};

export const marksInPicture = (): number => pictureRoot()?.querySelectorAll("button").length ?? 0;

/** Clicks the mark of the picture whose words have `words` in them. */
export const clickMark = async (words: string): Promise<void> => {
  markNamed(words).click();
  await frames(20);
};

const markNamed = (words: string): HTMLElement =>
  [...pictureRoot()!.querySelectorAll<HTMLElement>("button")].find((one) =>
    one.getAttribute("aria-label")!.includes(words),
  )!;

/** Puts the keyboard at that mark. */
export const focusMark = async (words: string): Promise<void> => {
  markNamed(words).focus({ focusVisible: true });
  await frames(4);
};

/** Whether a pointer in the middle of `one` would reach it, or something in it. */
const isReached = (one: Element): boolean => {
  const { left, top, width, height } = one.getBoundingClientRect();
  const hit = document.elementFromPoint(left + width / 2, top + height / 2);
  return hit !== null && one.contains(hit);
};

/** Whether `row` is what is seen at `heights`. A row of long lines is wider than the pane. */
const isSeenAt = (row: HTMLElement, heights: readonly number[]): boolean => {
  const { left, width } = pane().getBoundingClientRect();
  return heights.every((y) => {
    const hit = document.elementFromPoint(left + width / 2, y);
    return hit !== null && row.contains(hit);
  });
};

/** Whether the middle of the row of `place` can be seen, with nothing over it. */
export const isRowSeen = (place: Place): boolean => {
  const row = rowOf(place);
  if (row === null) return false;
  const { top, height } = row.getBoundingClientRect();
  return isSeenAt(row, [top + height / 2]);
};

const rowsSeen = (): HTMLElement[] =>
  [...pane().querySelectorAll<HTMLElement>("tr[data-right-key], tr[data-left-key]")].filter(
    (row) => {
      const { top, bottom } = row.getBoundingClientRect();
      // Under a header that ends within a pixel, a row is hit up to a pixel higher than it says.
      return isSeenAt(row, [top + 1, bottom - 2]);
    },
  );

/** How many rows of code can be seen whole, with nothing over any part of them. */
export const wholeRows = (): number => rowsSeen().length;

/** The first line that can be seen whole: under the heads there are lines too. */
export const firstSeen = (): Place => {
  const row = rowsSeen()[0]!;
  const path = row.closest<HTMLElement>("[data-section-path]")?.dataset.sectionPath ?? null;
  const { rightKey, leftKey } = row.dataset;
  return { path, key: (rightKey ?? leftKey)! };
};

/** How much of the height of the pane is code that can be seen, in pixels. */
export const codeSeen = (): number => {
  const { left, width, top, bottom } = pane().getBoundingClientRect();
  let seen = 0;
  for (let y = Math.ceil(top); y < bottom; y++) {
    const hit = document.elementFromPoint(left + width / 2, y);
    if (hit?.closest("tr[data-right-key], tr[data-left-key]")) seen++;
  }
  return seen;
};

/** The least of that, or of the whole rows, from where the page is all along the lines of a stop. */
export const leastAlong = async (what: "wholeRows" | "codeSeen"): Promise<number> => {
  const read = { wholeRows, codeSeen }[what];
  const all = [read()];
  for (let scrolled = 0; scrolled < 300; scrolled += 17) {
    pane().scrollTop += 17;
    await frames(3);
    all.push(read());
  }
  return Math.min(...all);
};

/** The choice of Rendered or Raw with the page scrolled to `top`: what a pointer and a key get to. */
export const choiceAt = async (
  top: number,
): Promise<{ name: string; isReached: boolean; isSeenFocused: boolean }[]> => {
  const all = [];
  const names = [...pane().querySelectorAll<HTMLElement>('[aria-label$="diff view"] button')];
  for (const one of names) {
    pane().scrollTop = top;
    await frames(4);
    const isHit = isReached(one);
    one.focus({ focusVisible: true });
    await frames(4);
    all.push({ name: one.textContent, isReached: isHit, isSeenFocused: isReached(one) });
  }
  return all;
};

const markOfMoves = (): HTMLElement | null =>
  document.querySelector("[data-walk-header] [data-move-mark] :is([role=status], button)");

/** What the mark for the search of moved code says; null while it says nothing. */
export const moveMark = (): string | null => markOfMoves()?.getAttribute("aria-label") ?? null;

/** Presses it; what it says then. */
export const openMoveMark = async (): Promise<string> => {
  markOfMoves()!.click();
  await frames(12);
  return document.querySelector<HTMLElement>("[data-move-status]")!.innerText;
};

/** How far below the head of the file at `path` the hunk heads that stick there are, the nearest. */
export const gapUnderHead = (path: string): number => {
  const section = pane().querySelector<HTMLElement>(`[data-section-path="${path}"]`)!;
  const { bottom } = section.querySelector("[data-section-head]")!.getBoundingClientRect();
  const gaps = [...section.querySelectorAll("[data-hunk-head]")].map(
    (row) => row.firstElementChild!.getBoundingClientRect().top - bottom,
  );
  return gaps.toSorted((one, other) => Math.abs(one) - Math.abs(other))[0]!;
};

/** The words that can be read in the head of the file at `path`. */
export const headWords = (path: string): string =>
  pane().querySelector<HTMLElement>(`[data-section-path="${path}"] [data-section-head]`)!.innerText;

/** How wide what can be read of the name of the file at `path` is. */
export const nameWidth = (path: string): number =>
  pane().querySelector(`[data-section-path="${path}"] [data-section-path-title]`)!.clientWidth;

/** What the head of the file at `path` says of it in the picture, and whether all of it is read. */
export const saidOf = (path: string): { text: string; isReadable: boolean } | null => {
  const words = pane().querySelector<HTMLElement>(
    `[data-section-path="${path}"] [data-in-picture]`,
  );
  if (words === null) return null;
  const isReadable = words.scrollWidth <= words.clientWidth && isReached(words);
  return { text: words.textContent, isReadable };
};

const wordsUnder = (path: string): HTMLElement =>
  pane().querySelector(`[data-section-path="${path}"] [data-walk-words]`)!.parentElement!
    .parentElement!;

export interface WordsNow {
  /** How much of them is hidden, in pixels. */
  hidden: number;
  /** Whether the first line of them can be read, with nothing over it. */
  isRead: boolean;
  /** Whether the keyboard comes to them. */
  isKeyed: boolean;
  scrolled: number;
}

const wordsNow = (box: HTMLElement): WordsNow => {
  const { left, top } = box.getBoundingClientRect();
  return {
    hidden: box.scrollHeight - box.clientHeight,
    isRead: box.contains(document.elementFromPoint(left + 40, top + 14)),
    isKeyed: box.tabIndex === 0,
    scrolled: box.scrollTop,
  };
};

/** What is said under the name of the file at `path`. */
export const wordsOf = (path: string): WordsNow => wordsNow(wordsUnder(path));

export const focusWords = async (path: string): Promise<void> => {
  wordsUnder(path).focus();
  await frames(2);
};

/** The titles over the code, the lowest last, and whether all of each is seen and reached. */
export const titlesNow = (): { text: string; isSeen: boolean }[] => {
  const header = document.querySelector<HTMLElement>("[data-walk-header]")!;
  return [...header.querySelectorAll<HTMLElement>("h2, h3")].map((title) => ({
    text: title.textContent,
    isSeen: isInside(title, header) && isReached(title),
  }));
};

/** Whether the words of the part over the code scroll, and the keyboard comes to them. */
export const isWordCut = (): boolean =>
  document.querySelector<HTMLElement>("[data-walk-header] [role=group][tabindex='0']") !== null;

/** Whether all of the button that shows and hides the picture is seen and reached. */
export const isToggleSeen = (): boolean => {
  const header = document.querySelector<HTMLElement>("[data-walk-header]")!;
  const button = [...header.querySelectorAll<HTMLElement>("button")].find(
    (one) => one.textContent === toggleWords(),
  );
  return button !== undefined && isInside(button, header) && isReached(button);
};

/** What the app says in passing, for as long as it does. */
export const toastNow = (): string | null => useUi.getState().toast?.message ?? null;

/** The words on the button that shows the picture; null without one. */
export const toggleWords = (): string | null =>
  [...document.querySelectorAll<HTMLElement>("[data-walk-header] button")].find((one) =>
    /^(Show|Hide) picture$|^Picture ready$/.test(one.textContent),
  )?.textContent ?? null;

export interface MarkAt {
  /** All of it, with its flag or the ring of the keyboard, is inside what the picture is seen by. */
  isWhole: boolean;
  isReached: boolean;
}

/** How high what the picture is seen by is, and where in it the mark with `words` is. */
export const roomNow = (words: string): { height: number; mark: MarkAt } => {
  const room = document.querySelector<HTMLElement>("[data-picture-room]")!;
  const { top, bottom, height } = room.getBoundingClientRect();
  const mark = markNamed(words);
  const box = mark.getBoundingClientRect();
  const flag = mark.querySelector("[data-flag]")?.getBoundingClientRect() ?? box;
  const ring = mark.matches(":focus-visible") ? 3 : 0;
  return {
    height,
    mark: {
      isWhole:
        Math.min(box.top, flag.top) - ring >= top - 0.5 &&
        Math.max(box.bottom, flag.bottom) + ring <= bottom + 0.5,
      isReached: isReached(mark),
    },
  };
};

/** Scrolls to the end of the page, as a reader does: the files in sight there, and the bar. */
export const toEnd = async (): Promise<{ files: string[]; bar: string }> => {
  for (let turn = 0; turn < 30; turn++) {
    pane().dispatchEvent(new WheelEvent("wheel", { deltaY: 900, bubbles: true }));
    pane().scrollTop = pane().scrollHeight;
    await frames(2);
  }
  await frames(40);
  return atEnd();
};

/** The files that reach into the pane, by at least the head of one, and the bar. */
export const atEnd = (): { files: string[]; bar: string } => {
  const { top, bottom } = pane().getBoundingClientRect();
  const files = [...pane().querySelectorAll<HTMLElement>("[data-section-path]")].filter((one) => {
    const box = one.getBoundingClientRect();
    return box.bottom > top + 20 && box.top < bottom - 20;
  });
  return { files: files.map(({ dataset }) => dataset.sectionPath!), bar: bar().text };
};

/** Shows only the files whose path has `query` in it. */
export const filterTo = async (query: string): Promise<void> => {
  setFileFilterQuery(query);
  await frames(30);
};

/** Whether the head of the file at `path` has less than its whole name, or not all it ends with. */
export const isHeadCut = (path: string): boolean => {
  const name = pane().querySelector<HTMLElement>(
    `[data-section-path="${path}"] [data-section-path-title]`,
  )!;
  const head = name.closest("header")!;
  return name.scrollWidth > name.clientWidth || head.scrollWidth > head.clientWidth;
};

/** Whether all the words of the link to the main lines are read in the head of the file at `path`. */
export const isLinkWhole = (path: string): boolean => {
  const link = pane().querySelector(`[data-section-path="${path}"] [data-said] button`)!;
  return link.scrollWidth <= link.clientWidth && isReached(link);
};

/** Presses that link. */
export const pressLink = async (path: string): Promise<void> => {
  pane().querySelector<HTMLElement>(`[data-section-path="${path}"] [data-said] button`)!.click();
  await frames(30);
};

const peeksNow = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>("[data-walk-peek]"),
];

/** Scrolls the lines of what is over the page, each to its end; how far the first went. */
export const scrollPeeks = async (): Promise<number> => {
  const bodies = peeksNow().map((peek) => peek.lastElementChild!);
  for (const body of bodies) body.scrollTop = body.scrollHeight;
  await frames(4);
  return bodies[0]!.scrollTop;
};

/** Of each thing over the page: its first lit line, whether that is in sight, and its scroll. */
export const peekStarts = (): { line: string; isSeen: boolean }[] =>
  peeksNow().map((peek) => {
    const row = peek.querySelector<HTMLElement>("[data-excerpt-anchor]")!;
    const numbers = [...row.querySelectorAll("[data-excerpt-num]")].map((one) => one.textContent);
    return { line: numbers.join(""), isSeen: isReached(row) };
  });

export interface PeekHead {
  path: string;
  /** How much of the name of the file is on screen, in pixels, and of what it needs. */
  shown: number;
  needed: number;
  /** Whether every part of the head is inside the pane. */
  isInside: boolean;
  canOpen: boolean;
}

export const peekHeads = (): PeekHead[] =>
  peeksNow().map((peek) => {
    const head = peek.querySelector("header")!;
    const { left, right } = document
      .querySelector<HTMLElement>("[data-walk-beside]")!
      .getBoundingClientRect();
    const name = head.querySelector("bdi")!;
    const button = [...head.querySelectorAll("button")].at(-1)!;
    return {
      path: name.textContent,
      shown: name.parentElement!.getBoundingClientRect().width,
      needed: name.getBoundingClientRect().width,
      isInside: [...head.children].every((one) => {
        const box = one.getBoundingClientRect();
        return box.left >= left - 0.5 && box.right <= right + 0.5;
      }),
      canOpen: isReached(button),
    };
  });

/** Opens the file of the thing over the page that is `index` in it. */
export const openPeek = async (index: number): Promise<void> => {
  [...peeksNow()[index]!.querySelectorAll("button")].at(0)!.click();
  await frames(40);
};
