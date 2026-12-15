// The GitHub PR key roles (src/providers/github/prKeys.ts) and the per-PR files built from them
// (src/prFiles.ts): the case rule of each role, round trips, and compatibility. The roles are
// compatibility formatters: for every input the copies they replaced accepted, including inputs
// no valid ref produces, they return the same string and never throw. The `before` functions
// below are those copies, verbatim, kept as the reference.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import {
  legacyKey,
  legacyKeyAsGiven,
  legacyKeyAsGivenOfSlug,
  legacyKeyNamesFolded,
  legacyKeyOfSlug,
  refFromLegacyKey,
  storageStem,
  storageStemAsGiven,
  storageStemOfKey,
  storageStemOfSlug,
  type PrKeyRef,
} from "../src/providers/github/prKeys.ts";
import {
  isStateFileName,
  mergeOpDir,
  outboxFile,
  sharedSessionFile,
  siblingsOfViewedFile,
  viewerSessionFile,
  isViewerSessionFileOf,
} from "../src/prFiles.ts";

const MIXED = { owner: "Octo-Cat", repo: "Smoke.Test_1", number: 42 };
const LOWER = { owner: "octo-cat", repo: "smoke.test_1", number: 42 };
const DOUBLE_UNDERSCORE = { owner: "mona_octo", repo: "wid__gets", number: 7 };

/** The copies the roles replaced, as they were. */
const before = {
  refKey: ({ owner, repo, number }: PrKeyRef) => `${owner}/${repo}#${number}`.toLowerCase(),
  slugKey: (repo: string, number: number) => `${repo}#${number}`.toLowerCase(),
  slugKeyAsGiven: (repo: string, number: number) => `${repo}#${number}`,
  refKeyAsGiven: (ref: PrKeyRef) => `${ref.owner}/${ref.repo}#${ref.number}`,
  uiKey: (owner: string, repo: string, number: number) =>
    `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`,
  stateStem: (repo: string, pr: number) => `${repo.toLowerCase().replace("/", "__")}__${pr}`,
  cacheStem: (ref: PrKeyRef) =>
    `${ref.owner.toLowerCase()}__${ref.repo.toLowerCase()}__${ref.number}`,
  mergeDir: ({ owner, repo, number }: PrKeyRef) => `${owner}__${repo}__${number}`,
  viewedStem: (key: string) => key.replace("/", "__").replace("#", "__"),
};

/** Inputs no valid ref produces, which the old copies accepted all the same. */
const ODD_REFS: PrKeyRef[] = [
  { owner: "Café", repo: "Smoke", number: 1 },
  { owner: ".", repo: "-x", number: 1 },
  { owner: "x..y", repo: "", number: 0 },
  { owner: "o/x", repo: "r#1", number: 1 },
  { owner: "o", repo: "r", number: 2 ** 53 },
  { owner: "o", repo: "r", number: -7 },
  { owner: "o", repo: "r", number: 1.5 },
  { owner: "O", repo: "R", number: Number.NaN },
  { owner: "O", repo: "R", number: Number.POSITIVE_INFINITY },
  { owner: "o", repo: "r", number: 1e21 },
];
const ODD_SLUGS = ["Octo/Smoke", "octo", "a/b/c", "Café/x", "/", ""];
const ODD_KEYS = ["Octo/Smoke#0007", "octo/smoke#1", "a/b/c#1", "nohash", "o#1/x", ""];

void test("every role returns what the copy it replaced returned, odd inputs included", () => {
  for (const ref of [MIXED, LOWER, DOUBLE_UNDERSCORE, ...ODD_REFS]) {
    const name = JSON.stringify(ref, (_k, v: unknown) => (typeof v === "number" ? String(v) : v));
    assert.equal(legacyKey(ref), before.refKey(ref), name);
    assert.equal(legacyKeyAsGiven(ref), before.refKeyAsGiven(ref), name);
    assert.equal(legacyKeyNamesFolded(ref), before.uiKey(ref.owner, ref.repo, ref.number), name);
    assert.equal(storageStem(ref), before.cacheStem(ref), name);
    assert.equal(storageStemAsGiven(ref), before.mergeDir(ref), name);
    for (const slug of ODD_SLUGS) {
      const n = ref.number;
      assert.equal(legacyKeyOfSlug(slug, n), before.slugKey(slug, n), `${slug} ${name}`);
      assert.equal(legacyKeyAsGivenOfSlug(slug, n), before.slugKeyAsGiven(slug, n), slug);
      assert.equal(storageStemOfSlug(slug, n), before.stateStem(slug, n), `${slug} ${name}`);
    }
  }
  for (const key of ODD_KEYS) assert.equal(storageStemOfKey(key), before.viewedStem(key), key);
});

void test("a ref that also carries a slug is formatted as a ref", () => {
  // Objects reach the ref roles with more fields than a ref; nothing but owner, repo and number
  // may decide the key, an extra `slug` (set or undefined) included.
  const refs = [
    { owner: "Octo", repo: "Smoke", number: 7, slug: "Else/Where" },
    { owner: "Octo", repo: "Smoke", number: 7, slug: undefined },
  ];
  for (const ref of refs) {
    assert.equal(legacyKey(ref), before.refKey(ref));
    assert.equal(legacyKey(ref), "octo/smoke#7");
    assert.equal(legacyKeyAsGiven(ref), before.refKeyAsGiven(ref));
    assert.equal(storageStem(ref), before.cacheStem(ref));
    assert.equal(storageStem(ref), "octo__smoke__7");
    assert.equal(sharedSessionFile("/c", ref), join("/c", "octo__smoke__7.json"));
  }
});

void test("the owed-Viewed stem substitutes delimiters verbatim, no folding or parse", () => {
  assert.equal(storageStemOfKey("Octo/Smoke#0007"), "Octo__Smoke__0007");
});

void test("legacyKey folds case; legacyKeyAsGiven keeps the ref's spelling", () => {
  assert.equal(legacyKey(MIXED), "octo-cat/smoke.test_1#42");
  assert.equal(legacyKeyAsGiven(MIXED), "Octo-Cat/Smoke.Test_1#42");
  assert.equal(legacyKey(LOWER), legacyKeyAsGiven(LOWER));
  assert.equal(legacyKeyOfSlug("Octo-Cat/Smoke.Test_1", 42), legacyKey(MIXED));
});

void test("storageStem folds case; storageStemAsGiven keeps the ref's spelling", () => {
  assert.equal(storageStem(MIXED), "octo-cat__smoke.test_1__42");
  assert.equal(storageStemOfSlug("Octo-Cat/Smoke.Test_1", 42), storageStem(MIXED));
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

void test("refFromLegacyKey refuses a string of another shape", () => {
  for (const key of ["", "octo/smoke", "octo/smoke#", "octo#1", "octo/smoke#x", "/r#1"]) {
    assert.equal(refFromLegacyKey(key), null, key);
  }
});

void test("per-PR files are named from the stem, in the directory given", () => {
  assert.equal(outboxFile("/s", "Octo/Smoke", 3), join("/s", "octo__smoke__3.outbox.json"));
  assert.equal(mergeOpDir("/m", MIXED), join("/m", "Octo-Cat__Smoke.Test_1__42"));
  assert.equal(sharedSessionFile("/c", MIXED), join("/c", "octo-cat__smoke.test_1__42.json"));
  assert.equal(
    viewerSessionFile("/c", MIXED, "U_hubot"),
    join("/c", "octo-cat__smoke.test_1__42.viewer.VV9odWJvdA.json"),
  );
});

void test("only the PR's own viewer files pass its viewer filter", () => {
  assert.equal(
    isViewerSessionFileOf(MIXED, "octo-cat__smoke.test_1__42.viewer.VV9odWJvdA.json"),
    true,
  );
  assert.equal(isViewerSessionFileOf(MIXED, "octo-cat__smoke.test_1__42.json"), false);
  assert.equal(
    isViewerSessionFileOf(MIXED, "octo-cat__smoke.test_1__42.viewer.x__2.viewer.QQ.json"),
    false,
  );
  assert.equal(isViewerSessionFileOf(MIXED, "octo-cat__smoke.test_1__421.viewer.QQ.json"), false);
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
