import { isPaneScrollKey } from "./readerPlace.ts";

/** Calls `note` when the reader does something that scrolls `page`, not when purr scrolls it. */
export const onReaderScroll = (page: HTMLElement, note: () => void): (() => void) => {
  // On the scrollbar, which is the page's own; a press in a file makes that the current one.
  const onPress = ({ target }: PointerEvent): void => {
    if (target === page) note();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (isPaneScrollKey(event.key, event.target instanceof HTMLElement ? event.target : null)) {
      note();
    }
  };
  const options = { passive: true, capture: true } as const;
  page.addEventListener("wheel", note, options);
  page.addEventListener("touchmove", note, options);
  page.addEventListener("pointerdown", onPress, options);
  // oxlint-disable-next-line purr/shortcut-discipline -- no shortcut: it handles no key, only notes that one scrolled
  document.addEventListener("keydown", onKeyDown, options);
  return () => {
    page.removeEventListener("wheel", note, options);
    page.removeEventListener("touchmove", note, options);
    page.removeEventListener("pointerdown", onPress, options);
    // oxlint-disable-next-line purr/shortcut-discipline -- as above
    document.removeEventListener("keydown", onKeyDown, options);
  };
};
