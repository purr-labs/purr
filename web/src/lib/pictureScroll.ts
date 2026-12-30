/**
 * How wide the cue over the right edge is, which is there while the picture goes on, but not while
 * the keyboard is in it: a mark can need the room.
 */
export const CUE_WIDTH = 34;
/** The room beside a mark for what stands out of it, the ring of the keyboard or a tick. */
const AROUND = 6;
/** The least of it: the ring alone. */
const RING = 4;

/** Up and down, a picture that is higher than its room scrolls in that room. */
export const PICTURE_ROOM_ATTRIBUTE = "data-picture-room";

/** What a mark takes with the flag that stands out of it, over it or under it. */
const boxOf = (mark: Element): { top: number; bottom: number; height: number } => {
  const its = mark.getBoundingClientRect();
  const flag = mark.querySelector("[data-flag]")?.getBoundingClientRect() ?? its;
  const [top, bottom] = [Math.min(its.top, flag.top), Math.max(its.bottom, flag.bottom)];
  return { top, bottom, height: bottom - top };
};

const revealInRoom = (mark: Element): void => {
  const room = mark.closest(`[${PICTURE_ROOM_ATTRIBUTE}]`);
  if (!room) return;
  const box = boxOf(mark);
  const { top } = room.getBoundingClientRect();
  const [start, end] = [top + AROUND, top + room.clientHeight - AROUND];
  if (box.top < start || box.height > end - start) room.scrollTop += box.top - start;
  else if (box.bottom > end) room.scrollTop += box.bottom - end;
};

/**
 * Brings `mark` into the part of its picture that can be seen, beside the names that stay in
 * place and the cue. Only the picture and its room scroll, never the page.
 */
export const revealInPicture = (mark: Element): void => {
  revealInRoom(mark);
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
