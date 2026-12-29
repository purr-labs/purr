// The finder's scopes, made by the server's own code: the client never builds one, so a test's are
// the ones it would be sent.

import type { PrRefPayload, ScopePayload } from "@purr/api-types";

import { namedRepoScope, prScopes, scopePayload } from "../../../src/scopes.ts";
import { TEST_HOST } from "./hosts.ts";

interface On {
  host?: string;
  /** Whether purr has several servers, which the labels then say. */
  several?: boolean;
  /** Whether purr has no such server now. */
  unserved?: boolean;
}

/** The scope of the repository `nameWithOwner`. */
export const repoScope = (
  nameWithOwner: string,
  { host = TEST_HOST, several = false, unserved = false }: On = {},
): ScopePayload => {
  const scope = namedRepoScope(host, nameWithOwner, { several, unserved });
  if (scope === null) throw new Error(`no scope can have ${nameWithOwner}`);
  return scope;
};

/** The scope of everything `owner` has. */
export const ownerScope = (
  owner: string,
  { host = TEST_HOST, several = false }: On = {},
): ScopePayload => scopePayload({ kind: "owner", host, owner }, { several });

/** `ref` with the server and the scopes that are sent with it. */
export const scoped = <T extends Pick<PrRefPayload, "repoOwner" | "repoName" | "scopes" | "host">>(
  ref: T,
  { host = TEST_HOST, several = false }: On = {},
): T => ({
  ...ref,
  host: ref.host ?? host,
  scopes: ref.scopes ?? prScopes(host, { owner: ref.repoOwner, repo: ref.repoName }, { several }),
});
