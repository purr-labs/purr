import { test } from "node:test";
import assert from "node:assert/strict";
import semver from "semver";
import { isReleaseVersion } from "@purr/constants";

void test("isReleaseVersion accepts stable X.Y.Z, each part a safe integer", () => {
  const max = String(Number.MAX_SAFE_INTEGER);
  for (const version of ["0.2.1", "0.2.2", "0.3.0", "1.0.0", `0.2.${max}`, `${max}.0.0`]) {
    assert.equal(isReleaseVersion(version), true, version);
    assert.equal(semver.valid(version), version, version);
  }
});

void test("isReleaseVersion rejects anything else, including parts past MAX_SAFE_INTEGER", () => {
  const cases = [
    "0.2.9007199254740992",
    "9007199254740992.0.0",
    "0.9007199254740992.0",
    "0.2.99999999999999999999",
    "1.2.3-rc.1",
    "1.2.3+build",
    "1.2.3-..",
    "v1.2.3",
    "01.2.3",
    "1.2",
    "1.2.3.4",
    "",
  ];
  for (const version of cases) assert.equal(isReleaseVersion(version), false, version);
});
