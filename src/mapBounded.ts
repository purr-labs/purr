// A bounded-concurrency map for the server's git fan-outs: enough processes
// at once to overlap git's startup, few enough not to flood the host on a
// large PR.

/**
 * `fn` over `items`, at most `limit` at once, results in `items`' order.
 * Rejects with the first failure; no item starts after it, and the ones
 * already running finish unobserved.
 */
export const mapBounded = async <T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length && !failed; i = next++) {
      try {
        results[i] = await fn(items[i]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};
