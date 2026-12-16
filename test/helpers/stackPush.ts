import type { GitHub } from "../../src/github.ts";
import type { StackRebaseInput } from "../../src/providers/operations.ts";

/** At the GitHub boundary, stand in for the Git transport. The real pushes
 * against a temporary remote are covered by stackRebase.test.ts. */
export const fakeStackPush = (
  client: GitHub,
  prepare?: (input: StackRebaseInput) => Promise<void>,
) => {
  const withLease = client.withLease;
  const pushed: string[] = [];
  client.withLease = (lease) => {
    const bound = withLease(lease);
    bound.rebaseStack = async (_repo, input) => {
      await prepare?.(input);
      await input.beforePush();
      pushed.push(lease.principal!.login);
      return input.layers.map((layer) => layer.number);
    };
    return bound;
  };
  return pushed;
};
