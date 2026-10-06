// Which review-navigation command a keydown is, if any (spec 2026-10-05 §2.1):
// `n` / `p` next / previous unreviewed, `g` Back, `Shift+G` Forward. Pure, so
// the gates are testable without the app: the global key map runs it before
// it claims the key.

export type ReviewNavKey = "next" | "prev" | "back" | "forward";

export interface ReviewNavKeyState {
  activeModal: unknown;
  searchPanelOpen: boolean;
  /** A PR is open. */
  hasPr: boolean;
  /** A commit tab is showing instead of the PR. */
  inCommitTab: boolean;
  /** The active panel's kind ("diff", "blob"). */
  activePanelKind: string | undefined;
}

const KEYS: Readonly<Record<string, ReviewNavKey>> = {
  n: "next",
  p: "prev",
  g: "back",
  G: "forward",
};

export const reviewNavKey = (
  event: { key: string; defaultPrevented: boolean; isComposing: boolean },
  target: Element | null,
  state: ReviewNavKeyState,
): ReviewNavKey | null => {
  const command = KEYS[event.key];
  if (!command) return null;
  // Already handled, or part of an IME composition.
  if (event.defaultPrevented || event.isComposing) return null;
  if (state.activeModal !== null || state.searchPanelOpen) return null;
  if (!state.hasPr || state.inCommitTab || state.activePanelKind !== "diff") return null;
  // The inbox (its root carries `data-inbox-panel`) keeps its own `n` / `p`, for
  // any target inside it, its buttons too.
  if ((command === "next" || command === "prev") && target?.closest("[data-inbox-panel]"))
    return null;
  return command;
};
