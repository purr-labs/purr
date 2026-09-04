import { create } from "zustand";
import type { PrRefPayload, Side } from "@purr/api-types";

import { isViewMode, parseHash, type ViewMode } from "./lib/hash.ts";

export const isSide = (value: string): value is Side => value === "LEFT" || value === "RIGHT";

export interface ComposerTarget {
  side: Side;
  line: number;
}

export interface UiState {
  /** The open PR — the app's top-level route key. Null shows the landing. */
  pr: PrRefPayload | null;
  scope: string; // 'overview', 'head', or a commit oid
  path: string | null;
  view: ViewMode;
  filter: string;
  hideReviewed: boolean;
  focusLine: string | null; // "SIDE:number"
  context: number;
  composer: ComposerTarget | null;
  replyTo: number | null;
  drawerOpen: boolean;
  helpOpen: boolean;
  /**
   * The PR-selector request flag (⌘K / header button). In a PR it opens the
   * dialog; on the landing the inline selector consumes it as a focus request.
   */
  selectorOpen: boolean;
  toast: string | null;
  /** True once the initial session load has picked a file. */
  booted: boolean;
  /** Hides whitespace-only diff changes (server-side `git diff -w`); persisted, applies globally. */
  hideWhitespace: boolean;
  /** Flat vs collapsible directory tree for the file pane; persisted, applies globally. */
  treeView: boolean;
  /**
   * Collapsed directory keys in tree mode. Session UI state, not persisted — resets when a
   * new PR opens, defaults to fully expanded.
   */
  collapsedDirs: ReadonlySet<string>;
}

const initialView = (): ViewMode => {
  const fromHash = parseHash(location.hash).view;
  if (fromHash) return fromHash;
  const saved = localStorage.getItem("purr.view");
  return saved && isViewMode(saved) ? saved : "unified";
};

const initialHideWhitespace = (): boolean => localStorage.getItem("purr.whitespace") === "1";

const initialTreeView = (): boolean => localStorage.getItem("purr.filetree") === "1";

export const useUi = create<UiState>(() => ({
  pr: parseHash(location.hash).pr,
  scope: parseHash(location.hash).commit ?? "head",
  path: null,
  view: initialView(),
  filter: "",
  hideReviewed: false,
  focusLine: null,
  context: 3,
  composer: null,
  replyTo: null,
  drawerOpen: false,
  helpOpen: false,
  selectorOpen: false,
  toast: null,
  booted: false,
  hideWhitespace: initialHideWhitespace(),
  treeView: initialTreeView(),
  collapsedDirs: new Set(),
}));

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export const toast = (message: string): void => {
  useUi.setState({ toast: message });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => useUi.setState({ toast: null }), 2600);
};

export const setView = (view: ViewMode): void => {
  useUi.setState({ view });
  localStorage.setItem("purr.view", view);
};

export const setHideWhitespace = (hideWhitespace: boolean): void => {
  useUi.setState({ hideWhitespace });
  localStorage.setItem("purr.whitespace", hideWhitespace ? "1" : "0");
};

export const setTreeView = (treeView: boolean): void => {
  useUi.setState({ treeView });
  localStorage.setItem("purr.filetree", treeView ? "1" : "0");
};

/** Toggles one directory's collapsed state in tree mode. */
export const toggleDir = (key: string): void => {
  useUi.setState((state) => {
    const next = new Set(state.collapsedDirs);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return { collapsedDirs: next };
  });
};
