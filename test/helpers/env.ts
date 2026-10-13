// Environment overrides for one test, undone when it ends.

import type { TestContext } from "node:test";

/** Each test's snapshots, newest last. */
const snapshots = new WeakMap<TestContext, Record<string, string | undefined>[]>();

/**
 * Sets (or, for `undefined`, deletes) `values` in `process.env` until `t`
 * ends. Call it as often as a test needs: the snapshots are restored newest
 * first, in one `t.after` (whose hooks run in registration order, so one hook
 * per call would restore a later call's stale snapshot last).
 */
export const withEnv = (t: TestContext, values: Record<string, string | undefined>): void => {
  let stack = snapshots.get(t);
  if (!stack) {
    const created: Record<string, string | undefined>[] = [];
    stack = created;
    snapshots.set(t, created);
    t.after(() => {
      for (const previous of created.toReversed()) {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  }
  stack.push(Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]])));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};
