// The GitHub PR key roles (src/providers/github/prKeys.ts) and the per-PR files built from them
// (src/prFiles.ts): round trips, the case rule of each role, and refusal of what no key may be
// built from.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import {
  isPrKeyRef,
  legacyKey,
  legacyKeyAsGiven,
  refFromLegacyKey,
  refFromSlug,
  refFromStem,
  storageStem,
  storageStemAsGiven,
} from "../src/providers/github/prKeys.ts";
import {
  isStateFileName,
  mergeOpDir,
  outboxFile,
  sharedSessionFile,
  siblingsOfViewedFile,
  viewerSessionFile,
  viewerSessionPrefix,
} from "../src/prFiles.ts";

const MIXED = { owner: "Octo-Cat", repo: "Smoke.Test_1", number: 42 };
const LOWER = { owner: "octo-cat", repo: "smoke.test_1", number: 42 };
const DOUBLE_UNDERSCORE = { owner: "mona_octo", repo: "wid__gets", number: 7 };

void test("legacyKey folds case; legacyKeyAsGiven keeps the ref's spelling", () => {
  assert.equal(legacyKey(MIXED), "octo-cat/smoke.test_1#42");
  assert.equal(legacyKeyAsGiven(MIXED), "Octo-Cat/Smoke.Test_1#42");
  assert.equal(legacyKey(LOWER), legacyKeyAsGiven(LOWER));
});

void test("storageStem folds case; storageStemAsGiven keeps the ref's spelling", () => {
  assert.equal(storageStem(MIXED), "octo-cat__smoke.test_1__42");
  assert.equal(storageStemAsGiven(MIXED), "Octo-Cat__Smoke.Test_1__42");
  assert.equal(storageStem(DOUBLE_UNDERSCORE), "mona_octo__wid__gets__7");
});

void test("a legacy key round-trips to the ref it was built from", () => {
  for (const ref of [MIXED, LOWER, DOUBLE_UNDERSCORE, { owner: "a", repo: "b", number: 0 }]) {
    assert.deepEqual(refFromLegacyKey(legacyKeyAsGiven(ref)), ref);
    assert.deepEqual(refFromLegacyKey(legacyKey(ref)), {
      owner: ref.owner.toLowerCase(),
      repo: ref.repo.toLowerCase(),
      number: ref.number,
    });
  }
});

void test("a storage stem round-trips, a repo holding `__` included", () => {
  for (const ref of [LOWER, DOUBLE_UNDERSCORE]) {
    assert.deepEqual(refFromStem(storageStem(ref)), ref);
  }
  assert.deepEqual(refFromStem(storageStemAsGiven(MIXED)), MIXED);
});

void test("refFromSlug splits one owner/repo pair", () => {
  assert.deepEqual(refFromSlug("Octo-Cat/Smoke.Test_1", 42), MIXED);
});

void test("no key is built from a ref that is not one", () => {
  const bad = [
    { owner: "", repo: "r", number: 1 },
    { owner: "o", repo: "", number: 1 },
    { owner: "o/x", repo: "r", number: 1 },
    { owner: "o", repo: "r#1", number: 1 },
    { owner: "o", repo: "..", number: 1 },
    { owner: "-o", repo: "r", number: 1 },
    { owner: "o", repo: "r", number: -1 },
    { owner: "o", repo: "r", number: 1.5 },
    { owner: "o", repo: "r", number: Number.NaN },
  ];
  assert.ok(isPrKeyRef(MIXED));
  for (const ref of bad) {
    assert.equal(isPrKeyRef(ref), false);
    assert.throws(() => legacyKey(ref), /not a pull request ref/);
    assert.throws(() => legacyKeyAsGiven(ref), /not a pull request ref/);
    assert.throws(() => storageStem(ref), /not a pull request ref/);
    assert.throws(() => storageStemAsGiven(ref), /not a pull request ref/);
  }
  assert.throws(() => refFromSlug("octo", 1), /not a pull request ref/);
  assert.throws(() => refFromSlug("octo/smoke/extra", 1), /not a repository slug/);
});

void test("the parsers refuse what no role builds", () => {
  for (const key of [
    "",
    "octo/smoke",
    "octo/smoke#",
    "octo#1",
    "octo/smoke#x",
    "-o/r#1",
    "o/../#1",
  ]) {
    assert.equal(refFromLegacyKey(key), null, key);
  }
  for (const stem of ["", "octo__smoke", "octo__smoke__x", "octo/x__smoke__1", "-o__r__1"]) {
    assert.equal(refFromStem(stem), null, stem);
  }
});

void test("per-PR files are named from the stem, in the directory given", () => {
  assert.equal(outboxFile("/s", MIXED), join("/s", "octo-cat__smoke.test_1__42.outbox.json"));
  assert.equal(mergeOpDir("/m", MIXED), join("/m", "Octo-Cat__Smoke.Test_1__42"));
  assert.equal(sharedSessionFile("/c", MIXED), join("/c", "octo-cat__smoke.test_1__42.json"));
  assert.equal(viewerSessionPrefix(MIXED), "octo-cat__smoke.test_1__42.viewer.");
  assert.equal(
    viewerSessionFile("/c", MIXED, "U_hubot"),
    join("/c", "octo-cat__smoke.test_1__42.viewer.VV9odWJvdA.json"),
  );
});

void test("only a state file's name passes the state directory's filter", () => {
  assert.ok(isStateFileName("octo__smoke__1.json"));
  assert.ok(isStateFileName("mona_octo__wid__gets__7.json"));
  for (const name of [
    "octo__smoke__1.outbox.json",
    "octo__smoke__1.owner.json",
    "octo__smoke__1.viewed.json",
    "octo__smoke__1.lock",
    "settings.json",
    "ui-state.json",
  ]) {
    assert.equal(isStateFileName(name), false, name);
  }
});

void test("an owed-Viewed record's siblings are its PR's state and lock files", () => {
  assert.deepEqual(siblingsOfViewedFile("/s", "octo__smoke__1.viewed.json"), {
    state: join("/s", "octo__smoke__1.json"),
    lock: join("/s", "octo__smoke__1.lock"),
  });
  assert.equal(siblingsOfViewedFile("/s", "octo__smoke__1.json"), null);
});
