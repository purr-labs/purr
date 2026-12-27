// Where the search results' list scrolls to. A new search or a keyboard move shows the selected
// row. A pointer's never moves the list: the row it pressed must still be there for the second
// click. Rows that arrive, or a panel that changes size, take the selected row along only as far
// as the reader could see it.
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { showInList } from "./showInList.ts";

/** Where a row lies in its list, in pixels from the top of its text. */
interface Placed {
  readonly top: number;
  readonly height: number;
  readonly view: number;
}

const placedIn = (list: HTMLElement, row: HTMLElement): Placed => {
  const view = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  return { top: box.top - view.top + list.scrollTop, height: box.height, view: view.height };
};

/** How much of the row shows with the list scrolled to `scrollTop`. */
const visible = ({ top, height, view }: Placed, scrollTop: number): number =>
  Math.max(0, Math.min(top + height, scrollTop + view) - Math.max(top, scrollTop));

/** Returns what a click calls with the row it selects. */
export const useSelectedInView = (
  listRef: RefObject<HTMLElement | null>,
  {
    rowId,
    first,
    selected,
    search,
    rows,
    usable,
  }: {
    /** The selected row's element, undefined while it isn't among the rows. */
    rowId: string | undefined;
    /** Whether it is the first row, shown with the heading above it. */
    first: boolean;
    selected: string | null;
    /** What was searched; another one is a new search. */
    search: object;
    rows: readonly unknown[];
    /** Whether the rows answer `search`. */
    usable: boolean;
  },
): ((id: string) => void) => {
  const pressed = useRef<string | null>(null);
  const shownFor = useRef<{ search: object; selected: string | null } | null>(null);
  const placed = useRef<Placed | null>(null);
  const scrollTop = useRef(0);

  /** Shows the row: always, or only when less of it shows than the reader last saw. */
  const show = useCallback(
    (always: boolean): void => {
      const list = listRef.current;
      const row = rowId === undefined ? null : document.getElementById(rowId);
      if (!list || !row) return;
      const now = placedIn(list, row);
      const lost =
        placed.current !== null &&
        visible(now, list.scrollTop) + 0.5 < visible(placed.current, scrollTop.current);
      if (always || lost) showInList(list, row, first);
      placed.current = now;
      scrollTop.current = list.scrollTop;
    },
    [listRef, rowId, first],
  );
  const latest = useRef(show);

  useLayoutEffect(() => {
    latest.current = show;
    if (!usable) return;
    const anew = shownFor.current?.search !== search;
    const moved = shownFor.current?.selected !== selected;
    if (anew || moved) placed.current = null;
    show(anew || (moved && pressed.current !== selected));
    shownFor.current = { search, selected };
    pressed.current = null;
  }, [show, usable, search, selected, rows]);

  const mounted = rowId !== undefined;
  useEffect(() => {
    const list = listRef.current;
    if (!mounted || !list) return undefined;
    const onScroll = (): void => {
      scrollTop.current = list.scrollTop;
    };
    list.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(() => latest.current(false));
    observer.observe(list);
    return () => {
      list.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [listRef, mounted]);

  return useCallback((id) => {
    pressed.current = id;
  }, []);
};
