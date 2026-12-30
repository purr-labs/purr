/** How wide the cue over the right edge is, which is there while the picture goes on. */
export const CUE_WIDTH = 34;
/** What stands out beside a mark: the ring of the keyboard, and a tick. */
const AROUND = 6;

/**
 * Brings `mark` into the part of its picture that can be seen, beside the names that stay in
 * place and the cue. Only the picture scrolls, and only sideways.
 */
export const revealInPicture = (mark: Element): void => {
  const scroller = mark.closest("[data-picture]");
  if (!scroller || mark.closest("[data-stays]")) return;
  const box = mark.getBoundingClientRect();
  const { left } = scroller.getBoundingClientRect();
  const names = scroller.querySelector("[data-stays]")?.getBoundingClientRect();
  const start = Math.max(left, names?.right ?? left) + AROUND;
  // At its end the picture cannot scroll by this much, and there is no cue either.
  const end = left + scroller.clientWidth - CUE_WIDTH - AROUND;
  if (box.left < start || box.width > end - start) scroller.scrollLeft += box.left - start;
  else if (box.right > end) scroller.scrollLeft += box.right - end;
};
