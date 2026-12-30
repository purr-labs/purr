/**
 * Scrolls `list`, and nothing around it, the least that shows the rows from `first` to `last`; the
 * start of them where not all of them fit.
 */
export const showRowsInList = (list: HTMLElement, first: HTMLElement, last: HTMLElement): void => {
  const view = list.getBoundingClientRect();
  const { top } = first.getBoundingClientRect();
  const { bottom } = last.getBoundingClientRect();
  const by = Math.min(Math.max(0, bottom - view.bottom), top - view.top);
  if (by !== 0) list.scrollTop += by;
};

/** Scrolls `list`, and nothing around it, the least that shows `row`; to its top for the first. */
export const showInList = (list: HTMLElement, row: HTMLElement, first: boolean): void => {
  if (first) list.scrollTop = 0;
  else showRowsInList(list, row, row);
};
