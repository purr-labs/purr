import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createInMemorySettingsStore,
  fileSettingsStore,
  nextAfter,
  setActive,
  upsertIdentity,
  type StoredIdentity,
} from "../src/account/settings.ts";

const identity = (over: Partial<StoredIdentity> = {}): StoredIdentity => ({
  userId: "U_1",
  login: "alice",
  source: "gh",
  confirmed: true,
  addedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

void test("upsert replaces the same user through another source and returns the replaced entry", () => {
  const first = upsertIdentity({ mode: "auto" }, identity({ ghAccount: "alice" }));
  assert.equal(first.replaced, null);
  const second = upsertIdentity(
    first.data,
    identity({ source: "token", addedAt: "2026-02-01T00:00:00.000Z" }),
  );
  assert.equal(second.data.identities?.length, 1);
  assert.equal(second.data.identities?.[0]?.source, "token");
  assert.equal(second.data.identities?.[0]?.addedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(second.replaced?.source, "gh");
});

void test("setActive points mode and activeUserId at the identity", () => {
  const { data } = upsertIdentity({ mode: "signed-out" }, identity({ source: "app" }));
  assert.partialDeepStrictEqual(setActive(data, "U_1"), {
    mode: { source: "app" },
    activeUserId: "U_1",
  });
  assert.throws(() => setActive(data, "U_9"));
});

void test("nextAfter picks the most recently added other identity", () => {
  let data = upsertIdentity({ mode: "auto" }, identity()).data;
  data = upsertIdentity(
    data,
    identity({ userId: "U_2", addedAt: "2026-03-01T00:00:00.000Z" }),
  ).data;
  data = upsertIdentity(
    data,
    identity({ userId: "U_3", addedAt: "2026-02-01T00:00:00.000Z" }),
  ).data;
  assert.equal(nextAfter(data, "U_2")?.userId, "U_3");
  assert.equal(nextAfter(data, "U_1")?.userId, "U_2");
  assert.equal(nextAfter({ mode: "auto" }, "U_1"), null);
});

void test("file store round-trips identities and drops malformed entries", (t) => {
  const path = join(tmpDir(t, "purr-settings-"), "account.json");
  const a = identity();
  const b = identity({ userId: "U_2", login: "bob", source: "token" });
  writeFileSync(
    path,
    JSON.stringify({
      mode: "auto",
      identities: [a, { ...a, userId: "U_3", login: undefined }, b],
    }),
  );
  const store = fileSettingsStore(path);
  assert.deepEqual(store.get().identities, [a, b]);
  store.set(store.get());
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).identities, [a, b]);
});

void test("file store keeps credentialAt and drops an entry whose credentialAt is not a string", (t) => {
  const path = join(tmpDir(t, "purr-settings-"), "account.json");
  const a = identity({ credentialAt: "2026-03-01T00:00:00.000Z-1f0c" });
  const b = identity({ userId: "U_2", login: "bob" });
  writeFileSync(
    path,
    JSON.stringify({
      mode: "auto",
      identities: [a, { ...b, userId: "U_3", credentialAt: 7 }, b],
    }),
  );
  const store = fileSettingsStore(path);
  assert.deepEqual(store.get().identities, [a, b]);
  store.set(store.get());
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).identities, [a, b]);
});

void test("in-memory store preserves identities", () => {
  const store = createInMemorySettingsStore({ identities: [identity()] });
  assert.deepEqual(store.get().identities, [identity()]);
  store.set({ mode: "auto", identities: [identity({ userId: "U_2" })] });
  assert.equal(store.get().identities?.[0]?.userId, "U_2");
});
