import { test } from "node:test";
import assert from "node:assert/strict";

import { gitArgv } from "../src/git.ts";
import {
  BLAME_PINS,
  COMPARE_OPTIONS,
  COMPARE_PINS,
  LOG_PINS,
  PATCH_OPTIONS,
  PATCH_PINS,
} from "../src/gitPins.ts";

void test("gitArgv puts pins before the subcommand", () => {
  assert.deepEqual(gitArgv({ pins: COMPARE_PINS, options: ["diff", "-z"], revs: ["a", "b"] }), [
    ...COMPARE_PINS,
    "diff",
    "-z",
    "--end-of-options",
    "a",
    "b",
  ]);
});

void test("every pin list is a flat run of -c key=value pairs", () => {
  for (const pins of [COMPARE_PINS, PATCH_PINS, LOG_PINS, BLAME_PINS]) {
    assert.ok(pins.length > 0 && pins.length % 2 === 0);
    pins.forEach((arg, i) => {
      if (i % 2 === 0) assert.equal(arg, "-c");
      else assert.match(arg, /^[a-z]+\.[A-Za-z]+=\S+$/);
    });
  }
});

void test("the pins carry the spec's values", () => {
  const keys = (pins: readonly string[]) =>
    Object.fromEntries(
      pins
        .filter((_, i) => i % 2 === 1)
        .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
    );
  assert.deepEqual(keys(COMPARE_PINS), {
    "diff.algorithm": "myers",
    "diff.interHunkContext": "0",
    "diff.indentHeuristic": "true",
    "diff.relative": "false",
    "diff.renames": "true",
    "diff.renameLimit": "1000",
    "core.bigFileThreshold": "512m",
    "core.quotePath": "true",
    "color.ui": "never",
    "diff.submodule": "short",
    "diff.orderFile": "/dev/null",
  });
  assert.deepEqual(keys(PATCH_PINS), {
    "diff.suppressBlankEmpty": "false",
    "diff.mnemonicPrefix": "false",
    "diff.noprefix": "false",
  });
  assert.deepEqual(keys(LOG_PINS), { "log.showRoot": "true", "log.showSignature": "false" });
  assert.deepEqual(keys(BLAME_PINS), { "blame.showRoot": "false" });
  assert.deepEqual(COMPARE_OPTIONS, ["--ignore-submodules=none"]);
  assert.deepEqual(PATCH_OPTIONS, ["--src-prefix=a/", "--dst-prefix=b/"]);
});
