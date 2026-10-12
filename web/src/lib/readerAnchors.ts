// Point registry for each diff pane's reader anchor: published by the pane's
// reader place observer (or row model hold) and read by actions or views that
// align with what the reader was looking at (e.g. find match jumping).
// Modelled on reviewModels.ts, with no listeners.

import type { VisibleAnchor } from "./panels.ts";

const anchors = new Map<string, () => VisibleAnchor | null>();

/** Publishes a reader-anchor getter for `panelId`; the returned call withdraws it. */
export const publishReaderAnchor = (
  panelId: string,
  read: () => VisibleAnchor | null,
): (() => void) => {
  anchors.set(panelId, read);
  return () => {
    if (anchors.get(panelId) !== read) return;
    anchors.delete(panelId);
  };
};

/** The latest reader anchor of `panelId`, or null if none or not registered. */
export const readerAnchor = (panelId: string): VisibleAnchor | null => {
  const read = anchors.get(panelId);
  return read ? read() : null;
};
