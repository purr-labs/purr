// The locator role (src/providers/github/prKeys.ts) and identity keys
// (src/providers/github/identityKeys.ts): their spelling, case rules, round trips, refusals, and
// the header limit an identity key must fit without being cut.

import { test } from "node:test";
import assert from "node:assert/strict";

import { isHeaderSafeId } from "@purr/api-types";

import { locator, refFromLocator } from "../src/providers/github/prKeys.ts";
import {
  identityFromKey,
  identityKey,
  userIdOfNamed,
} from "../src/providers/github/identityKeys.ts";
import { builtIdentityKey, builtLocator } from "./helpers/builtKeys.ts";

void test("a locator names the provider, the normalized host and the lowercased PR", () => {
  const ref = { owner: "Octo-Cat", repo: "Smoke.Test_1", number: 42 };
  assert.equal(builtLocator("github.com", ref), "github:github.com:octo-cat/smoke.test_1#42");
  assert.equal(
    builtLocator("GHE.Example:8443", ref),
    "github:ghe.example:8443:octo-cat/smoke.test_1#42",
  );
  // `normalizeHost`'s own folding: `*.github.com` is github.com; a port, even :443, is kept.
  assert.equal(builtLocator("api.github.com", ref), builtLocator("github.com", ref));
  assert.equal(
    builtLocator("ghe.example:443", ref),
    "github:ghe.example:443:octo-cat/smoke.test_1#42",
  );
});

void test("every spelling of one PR on one host has one locator", () => {
  const spellings = [
    { owner: "octo", repo: "smoke", number: 7 },
    { owner: "Octo", repo: "Smoke", number: 7 },
    { owner: "OCTO", repo: "SMOKE", number: 7 },
  ];
  const locators = new Set(spellings.map((ref) => builtLocator("GitHub.com", ref)));
  assert.deepEqual([...locators], ["github:github.com:octo/smoke#7"]);
});

void test("a locator round-trips to its host and the canonical ref", () => {
  const cases = [
    { host: "github.com", ref: { owner: "octo", repo: "smoke", number: 1 } },
    { host: "ghe.example:8443", ref: { owner: "mona_octo", repo: "wid__gets", number: 999999999 } },
    { host: "acme.ghe.com", ref: { owner: "a-b", repo: "c.d", number: 12 } },
  ];
  for (const { host, ref } of cases) {
    assert.deepEqual(refFromLocator(builtLocator(host, ref)), { host, ref });
  }
  assert.deepEqual(
    refFromLocator(builtLocator("Ghe.Example:8443", { owner: "O", repo: "R", number: 3 })),
    {
      host: "ghe.example:8443",
      ref: { owner: "o", repo: "r", number: 3 },
    },
  );
});

void test("refFromLocator refuses every other spelling, without throwing", () => {
  const refused = [
    "",
    "github:github.com:octo/smoke",
    "github:github.com:octo/smoke#",
    "github:github.com:octo/smoke#0",
    "github:github.com:octo/smoke#007",
    "github:github.com:octo/smoke#1234567890",
    "github:github.com:octo/smoke#1.5",
    "github:github.com:octo/smoke#-1",
    "github:github.com:Octo/smoke#1",
    "github:github.com:octo/Smoke#1",
    "github:GitHub.com:octo/smoke#1",
    "github:www.github.com:octo/smoke#1",
    "github::octo/smoke#1",
    "github:github.com/x:octo/smoke#1",
    "github:github.com:octo/smoke/x#1",
    "github:github.com:../smoke#1",
    "github:github.com:-octo/smoke#1",
    "github:github.com:octo#1",
    "gitlab:github.com:octo/smoke#1",
    "octo/smoke#1",
    " github:github.com:octo/smoke#1",
    "github:github.com:octo/smoke#1 ",
    "github:github.com:octo/smoke#1#2",
  ];
  for (const value of refused) assert.equal(refFromLocator(value), null, value);
});

void test("an identity key names the provider, the normalized host and the user id", () => {
  assert.equal(builtIdentityKey("github.com", "U_kgDOA"), "github:github.com:U_kgDOA");
  assert.equal(builtIdentityKey("GHE.Example:8443", "12345"), "github:ghe.example:8443:12345");
  assert.deepEqual(identityFromKey(builtIdentityKey("ghe.example:8443", "U_x=")), {
    host: "ghe.example:8443",
    userId: "U_x=",
  });
  for (const value of [
    "",
    "U_kgDOA",
    "github:github.com:",
    "github::U_1",
    "github:GitHub.com:U_1",
    "github:github.com:U 1",
    "gitlab:github.com:U_1",
    // The user id must be encoded exactly as `encodeURIComponent` encodes it.
    "github:github.com:U_x=",
    "github:github.com:U%5fx",
    "github:github.com:%E0%A4%A",
    "github:github.com:U%201",
  ]) {
    assert.equal(identityFromKey(value), null, value);
  }
});

void test("identity keys never collide: a colon in the user id is encoded, a port stays the host's", () => {
  const colonId = builtIdentityKey("ghe.example", "8443:abc");
  const portHost = builtIdentityKey("ghe.example:8443", "abc");
  assert.equal(colonId, "github:ghe.example:8443%3Aabc");
  assert.equal(portHost, "github:ghe.example:8443:abc");
  assert.notEqual(colonId, portHost);
  assert.deepEqual(identityFromKey(colonId), { host: "ghe.example", userId: "8443:abc" });
  assert.deepEqual(identityFromKey(portHost), { host: "ghe.example:8443", userId: "abc" });
  for (const [host, userId] of [
    ["github.com", "U_kgDOA"],
    ["ghe.example:8443", "a:b:c"],
    ["ghe.example", "github:ghe.example:U_1"],
    ["ghe.example:1", "100%"],
  ] as const) {
    assert.deepEqual(identityFromKey(builtIdentityKey(host, userId)), { host, userId }, userId);
  }
});

const nothingStored = () => false;

void test("a named identity may be a bare user id or this host's identity key", () => {
  assert.deepEqual(userIdOfNamed("U_1", "github.com", nothingStored), { userId: "U_1" });
  assert.deepEqual(userIdOfNamed("github:github.com:U_1", "github.com", nothingStored), {
    userId: "U_1",
  });
  assert.deepEqual(
    userIdOfNamed("github:ghe.example:8443:U_1", "GHE.example:8443", nothingStored),
    {
      userId: "U_1",
    },
  );
  assert.deepEqual(userIdOfNamed("github:ghe.example:8443%3AU_1", "ghe.example", nothingStored), {
    userId: "8443:U_1",
  });
  const other = userIdOfNamed("github:ghe.example:U_1", "github.com", nothingStored);
  assert.ok("refused" in other && other.refused.includes("ghe.example"), JSON.stringify(other));
  // Another port is another host.
  assert.ok(
    "refused" in userIdOfNamed("github:ghe.example:8443:U_1", "ghe.example", nothingStored),
  );
  assert.ok("refused" in userIdOfNamed("github:github.com", "github.com", nothingStored));
});

void test("a stored user id that starts like an identity key is read as that user id", () => {
  const legacy = "github:ghe.example:U_1";
  const isStored = (id: string) => id === legacy;
  // Parsed as a key it would name `U_1`, or be refused on another host; it is the stored id.
  assert.deepEqual(userIdOfNamed(legacy, "ghe.example", isStored), { userId: legacy });
  assert.deepEqual(userIdOfNamed(legacy, "github.com", isStored), { userId: legacy });
  // Its own key round-trips to it.
  const key = builtIdentityKey("ghe.example", legacy);
  assert.deepEqual(userIdOfNamed(key, "ghe.example", isStored), { userId: legacy });
  // Unstored, the same text is a key: this host's names its user, another host's is refused.
  assert.deepEqual(userIdOfNamed(legacy, "ghe.example", nothingStored), { userId: "U_1" });
  assert.ok("refused" in userIdOfNamed(legacy, "github.com", nothingStored));
});

/** A GHE host of `length` characters, with a port: labels of up to 63 characters. */
const longHost = (length: number): string => {
  const port = ":65535";
  let name = "";
  while (name.length < length - port.length) {
    const room = length - port.length - name.length - (name ? 1 : 0);
    name += (name ? "." : "") + "g".repeat(Math.min(63, room));
  }
  return `${name}${port}`;
};

void test("an identity key at the 256-character header limit travels whole", () => {
  const userId = "U_kgDOBc0ffee";
  // "github:" + host + ":" + userId = 256 characters.
  const host = longHost(256 - "github:".length - 1 - userId.length);
  assert.match(host, /^[a-z.]+:65535$/);
  const key = builtIdentityKey(host, userId);
  assert.equal(key.length, 256);
  assert.equal(isHeaderSafeId(key), true, "fits X-Purr-Identity");
  assert.deepEqual(identityFromKey(key), { host, userId });
  assert.deepEqual(userIdOfNamed(key, host, nothingStored), { userId }, "read back whole, not cut");

  // One character more no longer fits the header: no key is built, none is read, nothing is cut.
  const overHost = longHost(host.length + 1);
  assert.equal(identityKey(overHost, userId), undefined);
  const over = `github:${overHost}:${userId}`;
  assert.equal(over.length, 257);
  assert.equal(identityFromKey(over), null);
});

void test("a key builder answers undefined, never a throw, for what no key can name", () => {
  const ref = { owner: "octo", repo: "smoke", number: 1 };
  for (const [host, bad] of [
    ["github.com", { ...ref, number: 0 }],
    ["github.com", { ...ref, number: -1 }],
    ["github.com", { ...ref, number: 1.5 }],
    ["github.com", { ...ref, number: Number.NaN }],
    ["github.com", { ...ref, number: 1234567890 }],
    ["github.com", { ...ref, number: 1e21 }],
    ["github.com", { ...ref, owner: "" }],
    ["github.com", { ...ref, owner: "a b" }],
    ["github.com", { ...ref, owner: "a:b" }],
    ["github.com", { ...ref, repo: "a/b" }],
    ["github.com", { ...ref, repo: "x#1" }],
    ["", ref],
    ["bad host", ref],
    ["a/b", ref],
  ] as const) {
    assert.equal(locator(host, bad), undefined, `${host} ${JSON.stringify(bad)}`);
  }
  for (const [host, userId] of [
    ["github.com", "\ud800"],
    ["github.com", "a\udfffb"],
    ["github.com", ""],
    ["github.com", "U 1"],
    ["github.com", "U_\u00e9"],
    ["github.com", "x".repeat(250)],
    ["", "U_1"],
    ["bad host", "U_1"],
  ] as const) {
    assert.equal(identityKey(host, userId), undefined, `${host} ${JSON.stringify(userId)}`);
  }
});

void test("a bare named identity never asks for the stored ids", () => {
  let asked = 0;
  const isStored = () => {
    asked += 1;
    return false;
  };
  assert.deepEqual(userIdOfNamed("U_1", "github.com", isStored), { userId: "U_1" });
  assert.equal(asked, 0, "a bare id needs no telling apart from a key");
  userIdOfNamed("github:github.com:U_1", "github.com", isStored);
  assert.equal(asked, 1, "a value that starts like a key is checked against the stored ids");
});
