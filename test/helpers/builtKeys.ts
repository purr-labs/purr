// The server's own key builders, for tests that hand a key to a route: each asserts the builder
// answered (they answer undefined for what no key can name) and returns the key.

import assert from "node:assert/strict";

import { identityKey } from "../../src/providers/github/identityKeys.ts";
import { locator, type PrKeyRef } from "../../src/providers/github/prKeys.ts";

/** `locator(host, ref)`, which must name it. */
export const builtLocator = (host: string, ref: PrKeyRef): string => {
  const value = locator(host, ref);
  assert.ok(value !== undefined, `no locator for ${JSON.stringify(ref)} on ${host}`);
  return value;
};

/** `identityKey(host, userId)`, which must name it. */
export const builtIdentityKey = (host: string, userId: string): string => {
  const value = identityKey(host, userId);
  assert.ok(value !== undefined, `no identity key for ${JSON.stringify(userId)} on ${host}`);
  return value;
};
