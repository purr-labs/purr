import { vi } from "vitest";

export const ROW_PX = 20;

/** Gives the search results' list a height and its rows one below the other; jsdom has no layout. */
export const layOutResults = (height: number): { list: () => HTMLElement; height: number } => {
  const find = (): HTMLElement => document.querySelector<HTMLElement>('[role="listbox"]')!;
  const layout = { list: find, height };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function boxOf(
    this: Element,
  ) {
    if (this.getAttribute("role") !== "option") return new DOMRect(0, 0, 100, layout.height);
    const at = [...find().querySelectorAll('[role="option"]')].indexOf(this);
    return new DOMRect(0, at * ROW_PX - find().scrollTop, 100, ROW_PX);
  });
  return layout;
};

/** The reader's own scroll of the list. */
export const scrollList = (list: HTMLElement, top: number): void => {
  list.scrollTop = top;
  list.dispatchEvent(new Event("scroll"));
};
