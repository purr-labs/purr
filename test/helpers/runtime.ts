// Tests whose harness only works on Node. Under Bun (`pnpm run test:fast`)
// they skip themselves with the reason; the Node gate (`pnpm test`) always
// runs them.

import type { TestContext } from "node:test";

/** Under Bun, marks `t` skipped with `reason` and returns true; under Node, false. */
export const skipOnBun = (t: TestContext, reason: string): boolean => {
  if (!("bun" in process.versions)) return false;
  t.skip(`needs Node: ${reason}`);
  return true;
};
