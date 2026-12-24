/** Scrolls `list`, and nothing around it, the least that shows `row`; to its top for the first. */
export const showInList = (list: HTMLElement, row: HTMLElement, first: boolean): void => {
  if (first) {
    list.scrollTop = 0;
    return;
  }
  const view = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  if (box.top < view.top) list.scrollTop += box.top - view.top;
  else if (box.bottom > view.bottom) list.scrollTop += box.bottom - view.bottom;
};
