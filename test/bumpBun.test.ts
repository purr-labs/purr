// The weekly deps workflow moves the Bun pin with scripts/bump-bun.ts. These
// feed it the real sidecar script and a made-up SHASUMS256.txt, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { bumpSource, currentTag } from "../scripts/bump-bun.ts";

const source = readFileSync(
  new URL("../scripts/build-desktop-sidecar.ts", import.meta.url),
  "utf8",
);
const names = [...source.matchAll(/name: "(bun-[\w.-]+)",/g)].map((m) => m[1]!);
const hash = (i: number): string => String(i + 1).repeat(64);
const shasums = (skip = -1, bad?: string): string =>
  [
    ...names.flatMap((n, i) => (i === skip ? [] : [`${bad ?? hash(i)}  ${n}.zip`])),
    `${"f".repeat(64)}  bun-profile-linux-x64.zip`,
  ].join("\n") + "\n";

// The source with every tag and hash blanked, to compare what a bump leaves alone.
const skeleton = (text: string): string =>
  text.replace(/bun-v\d+\.\d+\.\d+/, "TAG").replace(/sha256: "[0-9a-f]{64}"/g, "sha256: HASH");

void test("the pin has six distributions and a current tag", () => {
  assert.equal(names.length, 6);
  assert.match(currentTag(source), /^bun-v\d+\.\d+\.\d+$/);
});

void test("a good bump rewrites the version and every hash, and nothing else", () => {
  const next = bumpSource(source, "bun-v9.9.9", shasums());
  assert.equal(currentTag(next), "bun-v9.9.9");
  for (const [i] of names.entries()) assert.ok(next.includes(`sha256: "${hash(i)}"`));
  assert.equal(skeleton(next), skeleton(source));
});

void test("a tag that is not a Bun release tag is rejected", () => {
  for (const tag of ["v1.4.4", "bun-v1.4", "bun-v1.4.4-canary", "bun-v1.4.4\nx", "$(id)", ""]) {
    assert.throws(() => bumpSource(source, tag, shasums()), /not a Bun release tag/);
  }
});

void test("a distribution missing from SHASUMS256.txt is an error", () => {
  assert.throws(() => bumpSource(source, "bun-v9.9.9", shasums(2)), /no entry for .*\.zip/);
});

void test("a malformed hash is an error", () => {
  for (const bad of ["abc", "A".repeat(64), "g".repeat(64), "1".repeat(65)]) {
    assert.throws(() => bumpSource(source, "bun-v9.9.9", shasums(-1, bad)), /bad sha256/);
  }
});

void test("a file without the expected BUN block is an error", () => {
  assert.throws(() => bumpSource("const X = 1;\n", "bun-v9.9.9", shasums()), /BUN block/);
});
