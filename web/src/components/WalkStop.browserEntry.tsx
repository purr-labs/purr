// Test-only (WalkStop.browser.test.tsx builds it as the `purrStopTest` script): the real diff pane
// over the data the test gives, which is all there is: nothing more is ever read.

import { hydrate, QueryClientProvider, type DehydratedState } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";

import { cycleContext, toggleView, toggleWrap } from "../actions.ts";
import { captureContextAnchors, queryLineElement } from "../lib/panels.ts";
import { queryClient } from "../queryClient.ts";
import { setActivePanelLocation, useUi, type UiState } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

export const frames = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
};

export const mount = async (state: DehydratedState, ui: Partial<UiState>): Promise<void> => {
  window.fetch = () => new Promise(() => {});
  hydrate(queryClient, state);
  useUi.setState(ui);
  document.body.innerHTML = `<div style="display: flex; flex-direction: column; height: 600px"></div>`;
  createRoot(document.body.firstElementChild!).render(
    <QueryClientProvider client={queryClient}>
      <DiffPane panelId="main" />
    </QueryClientProvider>,
  );
  await frames(10);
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
  setActivePanelLocation(path, stop === undefined ? null : "", stop);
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
