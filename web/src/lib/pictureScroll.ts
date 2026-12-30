/** What stands out beside a mark: the ring of the keyboard, and a tick. */
const AROUND = 6;

/**
 * Brings `mark` into the part of its picture that can be seen, beside the names that stay in
 * place. Only the picture scrolls, and only sideways.
 */
export const revealInPicture = (mark: Element): void => {
  const scroller = mark.closest("[data-picture]");
  if (!scroller || mark.closest("[data-stays]")) return;
  const box = mark.getBoundingClientRect();
  const { left } = scroller.getBoundingClientRect();
  const names = scroller.querySelector("[data-stays]")?.getBoundingClientRect();
  const start = Math.max(left, names?.right ?? left) + AROUND;
  const end = left + scroller.clientWidth - AROUND;
  if (box.left < start || box.width > end - start) scroller.scrollLeft += box.left - start;
  else if (box.right > end) scroller.scrollLeft += box.right - end;
};
