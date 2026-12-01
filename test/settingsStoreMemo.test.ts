import { test } from "node:test";
import assert from "node:assert/strict";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { fileSettingsStore, type StoredIdentity } from "../src/account/settings.ts";

const identity = (over: Partial<StoredIdentity> = {}): StoredIdentity => ({
  userId: "U_1",
  login: "alice",
  source: "gh",
  ghAccount: "alice",
  confirmed: true,
  addedAt: "2026-01-01T00:00:00.000Z",
  color: "purple",
  ...over,
});

/** A file store whose parses are counted: one parse is one read of the file's contents. */
const countingStore = (path: string) => {
  const parses = { count: 0 };
  const store = fileSettingsStore(path, {
    parse: (text) => {
      parses.count++;
      return JSON.parse(text) as unknown;
    },
  });
  return { store, parses };
};

void test("a file settings store parses the file once while it is unchanged", (t) => {
  const path = join(tmpDir(t, "purr-settings-memo-"), "settings.json");
  writeFileSync(
    path,
    JSON.stringify({ mode: { source: "gh" }, activeUserId: "U_1", identities: [identity()] }),
  );
  const { store, parses } = countingStore(path);
  for (let i = 0; i < 5; i++) assert.equal(store.get().activeUserId, "U_1");
  assert.equal(parses.count, 1);
});

void test("a missing settings file reads as auto until it appears", (t) => {
  const path = join(tmpDir(t, "purr-settings-memo-"), "settings.json");
  const { store, parses } = countingStore(path);
  assert.deepEqual(store.get(), { mode: "auto" });
  assert.deepEqual(store.get(), { mode: "auto" });
  assert.equal(parses.count, 0);
  writeFileSync(path, JSON.stringify({ mode: "signed-out" }));
  assert.equal(store.get().mode, "signed-out");
  assert.equal(parses.count, 1);
});

void test("a rewrite by another process is seen on the next get", (t) => {
  const path = join(tmpDir(t, "purr-settings-memo-"), "settings.json");
  const before = { mode: { source: "gh" }, activeUserId: "U_1", identities: [identity()] };
  writeFileSync(path, JSON.stringify(before));
  const { store, parses } = countingStore(path);
  assert.equal(store.get().activeUserId, "U_1");
  // Same size, same inode: only the times tell the rewrite apart.
  writeFileSync(path, JSON.stringify({ ...before, activeUserId: "U_2" }));
  utimesSync(path, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
  assert.equal(store.get().activeUserId, "U_2");
  assert.equal(parses.count, 2);
});

void test("a write through the store is seen without a re-read", (t) => {
  const path = join(tmpDir(t, "purr-settings-memo-"), "settings.json");
  writeFileSync(path, JSON.stringify({ mode: "auto" }));
  const { store, parses } = countingStore(path);
  assert.equal(store.get().mode, "auto");
  store.set({ mode: { source: "gh" }, activeUserId: "U_1", identities: [identity()] });
  const read = store.get();
  assert.equal(read.activeUserId, "U_1");
  assert.deepEqual(read.identities, [identity()]);
  assert.equal(parses.count, 1, "only the first read parsed the file");
  // What a fresh store reads from disk is what the writer's memo holds.
  assert.deepEqual(fileSettingsStore(path).get(), read);
});

void test("get returns a copy the caller cannot use to change the memo", (t) => {
  const path = join(tmpDir(t, "purr-settings-memo-"), "settings.json");
  writeFileSync(
    path,
    JSON.stringify({ mode: { source: "gh" }, activeUserId: "U_1", identities: [identity()] }),
  );
  const { store, parses } = countingStore(path);
  const first = store.get();
  first.activeUserId = "U_9";
  first.identities?.push(identity({ userId: "U_9" }));
  const firstEntry = first.identities?.[0];
  if (firstEntry) firstEntry.login = "mallory";
  if (typeof first.mode === "object") first.mode.source = "token";
  assert.deepEqual(store.get(), {
    mode: { source: "gh" },
    activeUserId: "U_1",
    identities: [identity()],
  });
  assert.equal(parses.count, 1);

  // A write's memo is a copy too: changing the object handed to set changes nothing.
  const written = { mode: "auto" as const, identities: [identity({ userId: "U_2" })] };
  store.set(written);
  written.identities.push(identity({ userId: "U_3" }));
  assert.deepEqual(
    store.get().identities?.map((i) => i.userId),
    ["U_2"],
  );
});

void test("a failed read is not memoized: the next get reads again", (t) => {
  const path = join(tmpDir(t, "purr-settings-memo-"), "settings.json");
  writeFileSync(
    path,
    JSON.stringify({ mode: { source: "gh" }, activeUserId: "U_1", identities: [identity()] }),
  );
  let failNext = true;
  let parses = 0;
  const store = fileSettingsStore(path, {
    parse: (text) => {
      parses++;
      if (failNext) {
        failNext = false;
        throw new Error("EIO: i/o error, read");
      }
      return JSON.parse(text) as unknown;
    },
  });
  assert.deepEqual(store.get(), { mode: "auto" }, "a failed read answers as today");
  assert.equal(store.get().activeUserId, "U_1", "the unchanged file is read again");
  assert.equal(parses, 2);
  assert.equal(store.get().activeUserId, "U_1");
  assert.equal(parses, 2, "a successful read is memoized");
});
