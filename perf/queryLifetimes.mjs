// The memory-tabs scenario's check of how long the page keeps its answers, kept as one pure
// function so the browser scenario and its unit test run the same code. The scenario injects this
// function's source into the page; it must stay self-contained (no imports, no closure over module
// scope).

/**
 * The queries of `entries`, each named with its lifetime, that are not dropped `gcMs` after their
 * last use: empty when the scenario may measure. A key of `kept` may be there once, and for good;
 * a query that belongs to a PR never may.
 *
 * `gcTimes` are those of `entries`, in the same order, as the probe gives both of one cache.
 *
 * @param {ReadonlyArray<{ pr: string | null; queryKey: readonly unknown[] }>} entries
 * @param {readonly number[]} gcTimes
 * @param {{ gcMs: number; kept: ReadonlyArray<readonly unknown[]> }} allowed
 * @returns {string[]}
 */
export function queriesKeptTooLong(entries, gcTimes, { gcMs, kept }) {
  if (entries.length !== gcTimes.length) {
    return [`${entries.length} queries but ${gcTimes.length} lifetimes`];
  }
  const unseen = new Set(kept.map((key) => JSON.stringify(key)));
  return entries.flatMap(({ pr, queryKey }, at) => {
    const gcTime = gcTimes[at];
    const key = JSON.stringify(queryKey);
    if (gcTime === gcMs) return [];
    if (gcTime === Infinity && pr === null && unseen.delete(key)) return [];
    return [`${key}: ${gcTime}`];
  });
}
