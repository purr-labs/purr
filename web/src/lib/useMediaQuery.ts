import { useEffect, useState } from "react";

/**
 * Subscribes to a CSS media query from JS — for the rare case where a
 * breakpoint has to change the MARKUP, not just its styling.
 *
 * The dashboard table is the caller (`lib/browseColumns.ts`): its columns are
 * `<col>`-sized, and a fixed-layout table maps cells to columns by position,
 * so hiding a cell in CSS shifts every column after it. Dropping a column has
 * to remove its `<col>`, its `<th>` and its `<td>`s together, which only the
 * component can do.
 *
 * `matchMedia` is guarded the same way `theme.ts` guards it: jsdom does not
 * implement it, so a test that hasn't stubbed it gets a stable `false`
 * (every column visible) rather than a crash.
 */
export const useMediaQuery = (query: string): boolean => {
  const [matches, setMatches] = useState(
    () => typeof matchMedia === "function" && matchMedia(query).matches,
  );

  useEffect(() => {
    if (typeof matchMedia !== "function") return undefined;
    const list = matchMedia(query);
    // Re-read on subscribe: the viewport can have changed between the
    // `useState` initializer and this effect (and `query` itself can change).
    setMatches(list.matches);
    const onChange = (event: { matches: boolean }): void => setMatches(event.matches);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, [query]);

  return matches;
};
