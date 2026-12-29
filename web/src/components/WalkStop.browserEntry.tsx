// Test-only (WalkStop.browser.test.tsx builds it as the `purrStopTest` script): the real diff pane
// over the data the test gives, which is all there is: nothing more is ever read.

import { hydrate, QueryClientProvider, type DehydratedState } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";

import { cycleContext, toggleView, toggleWrap } from "../actions.ts";
import { captureContextAnchors } from "../lib/panels.ts";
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

const rowOf = (key: string): HTMLElement | null => {
  const side = key.startsWith("LEFT") ? "left" : "right";
  return pane().querySelector<HTMLElement>(`tr[data-${side}-key="${key}"]`);
};

/** How far below the pane's top the row of `key` is; null when it has none. */
export const topOf = (key: string): number | null => {
  const row = rowOf(key);
  return row === null ? null : row.getBoundingClientRect().top - pane().getBoundingClientRect().top;
};

/** Scrolls until the row of `key` is `top` below the pane's top, as far as the page goes. */
export const scrollTo = async (key: string, top: number): Promise<void> => {
  for (let turn = 0; turn < 4; turn++) {
    const at = topOf(key);
    // Not mounted: where it is, is only guessed at.
    if (at === null) pane().scrollTop += pane().clientHeight;
    else pane().scrollTop += at - top;
    await frames(3);
  }
};

/** The first line a reader sees, and where it is. */
export const first = (): { key: string; top: number } | null => {
  const [anchor] = captureContextAnchors(pane(), null).anchors;
  return anchor === undefined ? null : { key: anchor.key, top: topOf(anchor.key)! };
};

/** Presses the Show nearest to the row of `key` on that side of it, if it is on screen. */
export const show = async (where: "above" | "below", key: string): Promise<boolean> => {
  const row = rowOf(key)!.getBoundingClientRect();
  const buttons = [
    ...pane().querySelectorAll<HTMLElement>("tr.elsewhere-fold button[aria-label]"),
  ].filter((each) => {
    const { top, bottom } = each.getBoundingClientRect();
    const { top: paneTop, bottom: paneBottom } = pane().getBoundingClientRect();
    return (
      bottom > paneTop && top < paneBottom && (where === "above" ? top < row.top : top > row.top)
    );
  });
  const button = where === "above" ? buttons.at(-1) : buttons[0];
  button?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  button?.click();
  await frames(12);
  return button !== undefined;
};
