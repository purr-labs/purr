// The provider capability matrix: each provider column declares every capability, true or
// false; the server looks a column up by host and sends it on the session payload (per PR) and
// the auth payload (per host).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PROVIDER_CAPABILITY_NAMES,
  type AuthPayload,
  type ProviderCapabilities,
  type SessionPayload,
} from "@purr/api-types";
import {
  PROVIDER_COLUMNS,
  providerCapabilities,
  type CapabilitySource,
} from "../src/providers/capabilities.ts";
import { startWith } from "./helpers/multiAccountServer.ts";

void test("every provider column declares every capability, true or false, and nothing else", () => {
  for (const [provider, column] of Object.entries(PROVIDER_COLUMNS)) {
    assert.deepEqual(
      Object.keys(column).toSorted(),
      [...PROVIDER_CAPABILITY_NAMES].toSorted(),
      `${provider} names every capability`,
    );
    for (const name of PROVIDER_CAPABILITY_NAMES) {
      assert.equal(typeof column[name], "boolean", `${provider}.${name}`);
    }
  }
});

void test("a column that leaves a capability out, or names an unknown one, does not typecheck", () => {
  const { attachments: _left, ...missing } = PROVIDER_COLUMNS.github;
  // @ts-expect-error -- every capability must be declared, true or false.
  const incomplete: ProviderCapabilities = missing;
  // @ts-expect-error -- only capabilities can be declared.
  const unknown: ProviderCapabilities = { ...PROVIDER_COLUMNS.github, extra: true };
  assert.equal(Object.hasOwn(incomplete, "attachments"), false);
  assert.equal(Object.hasOwn(unknown, "extra"), true);
});

void test("capabilities are looked up by host: every host is a GitHub host today", () => {
  assert.equal(providerCapabilities("github.com"), PROVIDER_COLUMNS.github);
  assert.equal(providerCapabilities("ghe.example"), PROVIDER_COLUMNS.github);
});

void test("the session and auth payloads carry the host's column", async (t) => {
  const asked: string[] = [];
  const column = { ...PROVIDER_COLUMNS.github, attachments: false };
  const source: CapabilitySource = (host) => {
    asked.push(host);
    return column;
  };
  const s = await startWith(t, "purr-capabilities-payloads-", {}, { capabilities: source });
  const opened = await fetch(`${s.pr}/session`);
  assert.equal(opened.status, 200);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON
  const session = (await opened.json()) as SessionPayload;
  assert.deepEqual(session.capabilities, column);
  const auth = await fetch(new URL("/api/auth", s.pr));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON
  const authPayload = (await auth.json()) as AuthPayload;
  assert.deepEqual(authPayload.capabilities, column);
  assert.deepEqual(new Set(asked), new Set(["github.com"]));
});
