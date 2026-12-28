// The keys changes are held under, for tests that ask a shared registry about one: made by
// `changeKey` alone, as the server's are.

import assert from "node:assert/strict";

import { changeKey, githubChangeRef, type ChangeKey } from "../../src/providers/dispatch.ts";
import { refFromLegacyKey } from "../../src/providers/github/prKeys.ts";

/** The key of the GitHub PR `text` (`owner/repo#n`) on `host`. */
export const githubKey = (text: string, host = "github.com"): ChangeKey => {
  const ref = refFromLegacyKey(text);
  assert.ok(ref, `${text} names no PR`);
  return changeKey(githubChangeRef(host, ref));
};

/** The key of the local change `locator` names: the locator, whatever its text. */
export const localKey = (locator: string): ChangeKey =>
  changeKey({ kind: "local", provider: "testlocal", name: "sandbox", number: 1, locator });
