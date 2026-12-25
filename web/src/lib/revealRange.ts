// Bringing a found range into view in a pane of prose.

/** How far to scroll so that `from`–`to` shows between `start` and `end`: 0 if it does, else to its middle. */
export const scrollToShow = (from: number, to: number, start: number, end: number): number => {
  if (from >= start && to <= end) return 0;
  // Too long to fit: its beginning.
  return from - start - Math.max(0, (end - start - (to - from)) / 2);
};

/** Scrolls the tables and code blocks around `range`, inside `pane`, sideways until it shows. */
export const showSideways = (range: Range, pane: Element): void => {
  let element = range.startContainer.parentElement;
  for (; element && element !== pane; element = element.parentElement) {
    if (element.scrollWidth <= element.clientWidth) continue;
    if (!/auto|scroll/.test(getComputedStyle(element).overflowX)) continue;
    const { left, right } = range.getBoundingClientRect();
    const start = element.getBoundingClientRect().left + element.clientLeft;
    const by = scrollToShow(left, right, start, start + element.clientWidth);
    if (by !== 0) element.scrollLeft += by;
  }
};
