/**
 * How wide the cue over the right edge is, which is there while the picture goes on, but not while
 * the keyboard is in it: a mark can need the room.
 */
export const CUE_WIDTH = 34;
/** The room beside a mark for what stands out of it, the ring of the keyboard or a tick. */
const AROUND = 6;
/** The least of it: the ring alone. */
const RING = 4;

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
  const from = Math.max(left, names?.right ?? left);
  // At its end the picture cannot scroll by this much, and there is no cue either.
  const cue = mark.matches(":focus-visible") ? 0 : CUE_WIDTH;
  const to = left + scroller.clientWidth - cue;
  const around = Math.min(AROUND, Math.max(RING, (to - from - box.width) / 2));
  const [start, end] = [from + around, to - around];
  if (box.left < start || box.width > end - start) scroller.scrollLeft += box.left - start;
  else if (box.right > end) scroller.scrollLeft += box.right - end;
};
