// The memory-tabs scenario's prefetch check, kept as one pure function so the
// browser scenario and its unit test run the same code. The scenario injects
// this function's source into the page; it must stay self-contained (no
// imports, no closure over module scope).

/**
 * True when `entries` hold a full-context diff prefetch for `path` whose pin is
 * the pin of the one view a reader is actually looking at.
 *
 * The observed view is the context-3 diff of `path` for `pr` with data and at
 * least one enabled observer; ownership-only and disabled observers do not
 * count. More than one distinct observed pin is ambiguous and fails. The
 * prefetch is the unobserved context-100000 entry for the same path with data.
 *
 * @param {ReadonlyArray<{ pr: string | null; area: string | null; observers: number;
 *   isActive: boolean; dataArrived: boolean; queryKey?: readonly unknown[] }>} entries
 * @param {{ pr: string; path: string }} target
 * @returns {boolean}
 */
export function fullPrefetchMatchesObservedView(entries, target) {
  const isDiffOf = (e) => e.pr === target.pr && e.area === "diff" && e.dataArrived;
  const observedPins = new Set(
    entries
      .filter((e) => {
        const key = Array.isArray(e.queryKey) ? e.queryKey : [];
        return (
          isDiffOf(e) &&
          e.isActive &&
          key[4] === "head" &&
          key[5] === target.path &&
          key[6] === 3 &&
          key[7] === false
        );
      })
      .map((e) => (Array.isArray(e.queryKey) ? e.queryKey[3] : undefined))
      .filter((pin) => typeof pin === "string"),
  );
  if (observedPins.size !== 1) return false;
  const [observedPin] = observedPins;
  return entries.some((e) => {
    const key = Array.isArray(e.queryKey) ? e.queryKey : [];
    return (
      isDiffOf(e) &&
      e.observers === 0 &&
      key[3] === observedPin &&
      key[5] === target.path &&
      key[6] === 100000
    );
  });
}
