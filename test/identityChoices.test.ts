import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import {
  createInMemoryIdentityChoices,
  fileIdentityChoices,
  IDENTITY_CHOICES_FILE,
} from "../src/identityChoices.ts";

const choicesPath = (t: Parameters<typeof tmpDir>[0]): string =>
  join(tmpDir(t, "purr-identity-choices-"), IDENTITY_CHOICES_FILE);

const fileOf = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/** Moves the file's times on, so its stat signature changes even at the same size. */
const touch = (path: string, at: number): void => {
  utimesSync(path, new Date(at), new Date(at));
};

void test("lookup prefers the repo entry over the owner entry", (t) => {
  for (const choices of [fileIdentityChoices(choicesPath(t)), createInMemoryIdentityChoices()]) {
    assert.equal(choices.lookup("acme", "app"), null);
    assert.equal(choices.remember("acme", "app", "owner", "U_owner"), true);
    assert.deepEqual(choices.lookup("acme", "app"), { scope: "owner", userId: "U_owner" });
    assert.equal(choices.remember("acme", "app", "repo", "U_repo"), true);
    assert.deepEqual(choices.lookup("acme", "app"), { scope: "repo", userId: "U_repo" });
    assert.deepEqual(choices.lookup("acme", "other"), { scope: "owner", userId: "U_owner" });
    assert.equal(choices.lookup("elsewhere", "app"), null);
  }
});

void test("lookup is case-insensitive", (t) => {
  const path = choicesPath(t);
  const choices = fileIdentityChoices(path);
  choices.remember("Acme", "App", "repo", "U_repo");
  choices.remember("ACME", "Lib", "owner", "U_owner");
  assert.deepEqual(fileOf(path), {
    version: 1,
    repos: { "acme/app": "U_repo" },
    owners: { acme: "U_owner" },
  });
  assert.deepEqual(choices.lookup("aCmE", "aPP"), { scope: "repo", userId: "U_repo" });
  assert.deepEqual(choices.lookup("acme", "LIB"), { scope: "owner", userId: "U_owner" });
  // A file written by hand with mixed case still answers.
  writeFileSync(path, JSON.stringify({ version: 1, repos: { "Octo/Smoke": "U_x" }, owners: {} }));
  assert.deepEqual(fileIdentityChoices(path).lookup("octo", "smoke"), {
    scope: "repo",
    userId: "U_x",
  });
  // Object's own names are not entries.
  assert.equal(choices.lookup("constructor", "x"), null);
});

void test("a missing or corrupt file reads as empty and the next remember rewrites it", (t) => {
  const path = choicesPath(t);
  const choices = fileIdentityChoices(path);
  assert.equal(choices.lookup("acme", "app"), null);
  assert.equal(choices.forget("acme", "app"), null);
  assert.equal(existsSync(path), false, "a forget with nothing to forget writes nothing");
  assert.equal(choices.remember("acme", "app", "repo", "U_1"), true);
  assert.deepEqual(fileOf(path), { version: 1, repos: { "acme/app": "U_1" }, owners: {} });

  writeFileSync(path, "{ not json");
  assert.equal(choices.lookup("acme", "app"), null);
  assert.equal(choices.remember("octo", "smoke", "owner", "U_2"), true);
  assert.deepEqual(fileOf(path), { version: 1, repos: {}, owners: { octo: "U_2" } });

  // A wrong shape is empty too, and replaced.
  writeFileSync(path, JSON.stringify(["acme/app"]));
  assert.equal(choices.lookup("octo", "smoke"), null);
  assert.equal(choices.remember("acme", "app", "repo", "U_3"), true);
  assert.deepEqual(fileOf(path), { version: 1, repos: { "acme/app": "U_3" }, owners: {} });
});

void test("a newer file version reads as empty and is never overwritten", (t) => {
  const path = choicesPath(t);
  const newer = JSON.stringify({ version: 2, repos: { "acme/app": "U_1" }, owners: {} });
  writeFileSync(path, newer);
  const choices = fileIdentityChoices(path);
  assert.equal(choices.lookup("acme", "app"), null);
  assert.equal(choices.remember("acme", "app", "repo", "U_2"), false);
  assert.equal(choices.remember("octo", "smoke", "owner", "U_2"), false);
  assert.equal(choices.forget("acme", "app"), null);
  assert.equal(readFileSync(path, "utf8"), newer);
});

void test("an unreadable file is never overwritten", (t) => {
  // A read that fails (here injected through parse): nothing is written, and nothing is
  // memoized, so the next read sees the file again.
  const path = choicesPath(t);
  const text = JSON.stringify({ version: 1, repos: { "acme/app": "U_1" }, owners: {} });
  writeFileSync(path, text);
  let failing = true;
  let parses = 0;
  const choices = fileIdentityChoices(path, {
    parse: (raw) => {
      parses++;
      if (failing) throw new Error("EIO: i/o error, read");
      return JSON.parse(raw) as unknown;
    },
  });
  assert.equal(choices.lookup("acme", "app"), null);
  assert.equal(choices.remember("octo", "smoke", "repo", "U_2"), false);
  assert.equal(choices.forget("acme", "app"), null);
  assert.equal(readFileSync(path, "utf8"), text);
  failing = false;
  assert.deepEqual(choices.lookup("acme", "app"), { scope: "repo", userId: "U_1" });
  assert.equal(parses, 4, "every failed read was read again");

  // A directory at the path: the read throws EISDIR.
  const dirPath = choicesPath(t);
  mkdirSync(dirPath);
  const atDir = fileIdentityChoices(dirPath);
  assert.equal(atDir.lookup("acme", "app"), null);
  assert.equal(atDir.remember("acme", "app", "repo", "U_1"), false);
  assert.equal(statSync(dirPath).isDirectory(), true);
});

/** Not root: a directory without search permission actually makes the stat fail. */
const isRoot = process.getuid?.() === 0;

void test("a file whose stat fails is never overwritten", { skip: isRoot }, (t) => {
  // EACCES: the directory cannot be searched. Nothing is memoized either.
  const text = JSON.stringify({ version: 1, repos: { "acme/app": "U_1" }, owners: {} });
  const lockedPath = choicesPath(t);
  writeFileSync(lockedPath, text);
  const locked = fileIdentityChoices(lockedPath);
  assert.deepEqual(locked.lookup("acme", "app"), { scope: "repo", userId: "U_1" });
  const lockedDir = join(lockedPath, "..");
  // tmpDir's cleanup restores the mode if an assertion below fails first.
  chmodSync(lockedDir, 0o600);
  assert.equal(locked.lookup("acme", "app"), null, "the memo is not served past a failed stat");
  assert.equal(locked.remember("octo", "smoke", "repo", "U_2"), false);
  chmodSync(lockedDir, 0o700);
  assert.equal(readFileSync(lockedPath, "utf8"), text);
  assert.deepEqual(locked.lookup("acme", "app"), { scope: "repo", userId: "U_1" });
});

void test("a write replaced by another process before the stat is not memoized", (t) => {
  const path = choicesPath(t);
  const theirs = { version: 1, repos: { "acme/app": "U_theirs" }, owners: {} };
  // Right after this write's rename, another process replaces the file with its own.
  const choices = fileIdentityChoices(path, {
    fs: {
      statSync,
      readFileSync,
      mkdirSync,
      writeFileSync,
      rmSync,
      renameSync: (from, to) => {
        renameSync(from, to);
        const other = `${String(to)}.other`;
        writeFileSync(other, JSON.stringify(theirs));
        renameSync(other, to);
      },
    },
  });
  assert.equal(choices.remember("acme", "app", "repo", "U_mine"), true);
  assert.deepEqual(fileOf(path), theirs);
  assert.deepEqual(choices.lookup("acme", "app"), { scope: "repo", userId: "U_theirs" });
});

void test("remember keeps an entry written by another process meanwhile", (t) => {
  const path = choicesPath(t);
  const choices = fileIdentityChoices(path);
  choices.remember("acme", "app", "repo", "U_1");
  assert.deepEqual(choices.lookup("acme", "app"), { scope: "repo", userId: "U_1" });
  // Another purr remembers an owner: same file, rewritten in place.
  writeFileSync(
    path,
    JSON.stringify({ version: 1, repos: { "acme/app": "U_1" }, owners: { octo: "U_2" } }),
  );
  touch(path, 2_000_000_000_000);
  assert.equal(choices.remember("hubot", "tools", "repo", "U_3"), true);
  assert.deepEqual(fileOf(path), {
    version: 1,
    repos: { "acme/app": "U_1", "hubot/tools": "U_3" },
    owners: { octo: "U_2" },
  });
});

void test("forget removes the repo entry first, then the owner entry", (t) => {
  const path = choicesPath(t);
  for (const c of [fileIdentityChoices(path), createInMemoryIdentityChoices()]) {
    c.remember("acme", "app", "owner", "U_owner");
    c.remember("acme", "app", "repo", "U_repo");
    c.remember("acme", "lib", "repo", "U_lib");
    assert.deepEqual(c.forget("ACME", "App"), { scope: "repo", userId: "U_repo" });
    assert.deepEqual(c.lookup("acme", "app"), { scope: "owner", userId: "U_owner" });
    assert.deepEqual(c.forget("acme", "app"), { scope: "owner", userId: "U_owner" });
    assert.equal(c.lookup("acme", "app"), null);
    assert.equal(c.forget("acme", "app"), null);
    assert.deepEqual(c.lookup("acme", "lib"), { scope: "repo", userId: "U_lib" });
  }
  assert.deepEqual(fileOf(path), { version: 1, repos: { "acme/lib": "U_lib" }, owners: {} });
});

void test("lookup parses the file once while it is unchanged", (t) => {
  const path = choicesPath(t);
  writeFileSync(path, JSON.stringify({ version: 1, repos: { "acme/app": "U_1" }, owners: {} }));
  let parses = 0;
  const choices = fileIdentityChoices(path, {
    parse: (text) => {
      parses++;
      return JSON.parse(text) as unknown;
    },
  });
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(choices.lookup("acme", "app"), { scope: "repo", userId: "U_1" });
  }
  assert.equal(parses, 1);
  // Its own write is seen without a parse; another process's is parsed once.
  choices.remember("octo", "smoke", "owner", "U_2");
  assert.deepEqual(choices.lookup("octo", "x"), { scope: "owner", userId: "U_2" });
  assert.equal(parses, 1);
  writeFileSync(path, JSON.stringify({ version: 1, repos: {}, owners: { octo: "U_9" } }));
  touch(path, 2_000_000_000_000);
  assert.deepEqual(choices.lookup("octo", "x"), { scope: "owner", userId: "U_9" });
  assert.deepEqual(choices.lookup("octo", "x"), { scope: "owner", userId: "U_9" });
  assert.equal(parses, 2);
});

void test("the file is written 0600 in a 0700 directory", (t) => {
  // A permissive umask, so the modes come from the store, not from the environment's (077
  // here, which would hide a 0644 write). Bun runs each test file in its own process and a
  // file's tests one at a time, so no other test sees it.
  const origUmask = process.umask(0o022);
  t.after(() => void process.umask(origUmask));
  const path = join(tmpDir(t, "purr-identity-choices-"), "state", "github.com", "choices.json");
  fileIdentityChoices(path).remember("acme", "app", "repo", "U_1");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
});
