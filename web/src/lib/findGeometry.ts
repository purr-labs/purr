// Find's geometry outside React (spec §10.6): the padding tail that keeps a
// reader's place when the bar closes — installed on close, cleared with the
// document, never trimmed under the reader — and the notices that make the
// bar remeasure its insets.

export interface FindPane {
  /** The pane's scroller (`[data-diff-root]`), which carries `--find-tail`. */
  pane: HTMLElement;
  /** The document root (`[data-diff-document]`), whose padding is the tail's. */
  doc: HTMLElement;
}

const panes = new Map<string, () => FindPane | null>();

const px = (value: string): number => {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
};
const setTail = (pane: HTMLElement, value: number): void => {
  if (value <= 0) pane.style.removeProperty("--find-tail");
  else pane.style.setProperty("--find-tail", `${value}px`);
};

/** Registers `panelId`'s pane; the returned call withdraws it. */
export const registerFindPane = (panelId: string, read: () => FindPane | null): (() => void) => {
  panes.set(panelId, read);
  return () => {
    if (panes.get(panelId) === read) panes.delete(panelId);
  };
};

/**
 * Before the open rule goes: copy the padding in effect into the tail, so the
 * scroll range is unchanged. Nothing is read from `scrollTop`, which a
 * correction still on its way may not have reached (spec §10.6).
 */
export const closeFindTail = (panelId: string): void => {
  const geo = panes.get(panelId)?.();
  if (!geo) return;
  setTail(geo.pane, px(getComputedStyle(geo.doc).paddingBottom));
};

/** Document replacement and dispose: no tail. */
export const clearFindTail = (panelId: string): void => {
  const geo = panes.get(panelId)?.();
  if (geo) setTail(geo.pane, 0);
};

const stripListeners = new Set<() => void>();
/** A split strip mounted or unmounted (its ref callback). */
export const noteSplitStrip = (): void => stripListeners.forEach((listener) => listener());
export const onSplitStrip = (listener: () => void): (() => void) => {
  stripListeners.add(listener);
  return () => stripListeners.delete(listener);
};
