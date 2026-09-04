import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { checkAttrGenerated } from "../src/git.ts";
import {
  BUILTIN_GENERATED_PATTERNS,
  isGeneratedFile,
  matchesBuiltinPattern,
} from "../src/generated.ts";

void test("matchesBuiltinPattern: bare names match by basename at any depth", () => {
  assert.equal(matchesBuiltinPattern("package-lock.json"), true);
  assert.equal(matchesBuiltinPattern("packages/app/package-lock.json"), true);
  assert.equal(matchesBuiltinPattern("package-lock.json.bak"), false);
});

void test("matchesBuiltinPattern: *.ext patterns match by extension", () => {
  assert.equal(matchesBuiltinPattern("web/dist/app.min.js"), true);
  assert.equal(matchesBuiltinPattern("app.min.js.map"), true); // *.map
  assert.equal(matchesBuiltinPattern("app.js"), false);
});

void test("matchesBuiltinPattern: middle-wildcard patterns require ordered parts", () => {
  assert.equal(matchesBuiltinPattern("schema.generated.ts"), true);
  assert.equal(matchesBuiltinPattern("thing.pb.go"), true);
  assert.equal(matchesBuiltinPattern("models_pb2.py"), true);
  assert.equal(matchesBuiltinPattern("generated.ts"), false);
});

void test("matchesBuiltinPattern: dir/** matches anything inside that dir at any depth", () => {
  assert.equal(matchesBuiltinPattern("dist/index.js"), true);
  assert.equal(matchesBuiltinPattern("packages/app/dist/index.js"), true);
  assert.equal(matchesBuiltinPattern("vendor/lib/thing.js"), true);
  assert.equal(matchesBuiltinPattern("node_modules/foo/index.js"), true);
  // A file literally *named* "dist" (no further segment) doesn't match.
  assert.equal(matchesBuiltinPattern("dist"), false);
  assert.equal(matchesBuiltinPattern("mydist/index.js"), false);
});

void test("matchesBuiltinPattern: an unrelated custom pattern list is honored instead", () => {
  assert.equal(matchesBuiltinPattern("foo.custom", ["*.custom"]), true);
  assert.equal(matchesBuiltinPattern("foo.custom", BUILTIN_GENERATED_PATTERNS), false);
});

void test("matchesBuiltinPattern: a prefix+suffix wildcard matches with nothing between", () => {
  // Regression: the middle-part scan used to re-search the already-anchored
  // prefix, rejecting valid matches like "ab*cd" against "abcd".
  assert.equal(matchesBuiltinPattern("abcd", ["ab*cd"]), true);
  assert.equal(matchesBuiltinPattern("abXXcd", ["ab*cd"]), true);
  assert.equal(matchesBuiltinPattern("abc", ["ab*cd"]), false);
});

void test("isGeneratedFile: unspecified attribute falls back to built-in patterns", () => {
  assert.equal(isGeneratedFile("pnpm-lock.yaml", undefined), true);
  assert.equal(isGeneratedFile("src/index.ts", undefined), false);
});

void test("isGeneratedFile: an explicit linguist-generated=true overrides a built-in non-match", () => {
  assert.equal(isGeneratedFile("src/index.ts", true), true);
});

void test("isGeneratedFile: an explicit linguist-generated=false overrides a built-in match", () => {
  assert.equal(isGeneratedFile("pnpm-lock.yaml", false), false);
});

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/** A repo with a `.gitattributes` marking one file generated=true and overriding another to false. */
const buildAttrFixture = (): { root: string; rev: string } => {
  const root = mkdtempSync(join(tmpdir(), "purr-generated-"));
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "hand.ts"), "export const x = 1;\n");
  writeFileSync(join(root, "schema.ts"), "export const y = 1;\n");
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 1\n");
  writeFileSync(
    join(root, ".gitattributes"),
    ["schema.ts linguist-generated=true", "pnpm-lock.yaml linguist-generated=false", ""].join("\n"),
  );
  commit("base");
  const rev = shell(root, "git rev-parse HEAD").trim();
  return { root, rev };
};

void test("checkAttrGenerated: reads linguist-generated from .gitattributes at the given rev", () => {
  const { root, rev } = buildAttrFixture();
  const values = checkAttrGenerated(rev, ["hand.ts", "schema.ts", "pnpm-lock.yaml"], root);
  assert.equal(values["hand.ts"], undefined);
  assert.equal(values["schema.ts"], true);
  assert.equal(values["pnpm-lock.yaml"], false);
});

void test("checkAttrGenerated: works against a bare clone via --source", () => {
  const { root, rev } = buildAttrFixture();
  const bare = mkdtempSync(join(tmpdir(), "purr-generated-bare-"));
  shell(root, `git clone -q --bare . ${bare}`);
  const values = checkAttrGenerated(rev, ["hand.ts", "schema.ts", "pnpm-lock.yaml"], bare);
  assert.equal(values["hand.ts"], undefined);
  assert.equal(values["schema.ts"], true);
  assert.equal(values["pnpm-lock.yaml"], false);
});

/**
 * A repo using the documented boolean spellings — a bare attribute name
 * ("set") and a dash-prefixed one ("unset") — rather than an explicit
 * `=true`/`=false` value. `git check-attr` reports these as the literal
 * strings `set`/`unset`, not `true`/`false`.
 */
const buildBooleanSpellingFixture = (): { root: string; rev: string } => {
  const root = mkdtempSync(join(tmpdir(), "purr-generated-bool-"));
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "set.ts"), "export const x = 1;\n");
  writeFileSync(join(root, "unset.ts"), "export const y = 1;\n");
  writeFileSync(
    join(root, ".gitattributes"),
    ["set.ts linguist-generated", "unset.ts -linguist-generated", ""].join("\n"),
  );
  commit("base");
  const rev = shell(root, "git rev-parse HEAD").trim();
  return { root, rev };
};

void test("checkAttrGenerated: recognizes the documented set/unset boolean spellings", () => {
  const { root, rev } = buildBooleanSpellingFixture();
  const values = checkAttrGenerated(rev, ["set.ts", "unset.ts"], root);
  assert.equal(values["set.ts"], true);
  assert.equal(values["unset.ts"], false);
});

void test("checkAttrGenerated: an interior empty attribute value doesn't shift later triplets", () => {
  const root = mkdtempSync(join(tmpdir(), "purr-generated-empty-"));
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "empty.ts"), "export const e = 1;\n");
  writeFileSync(join(root, "after.ts"), "export const a = 1;\n");
  writeFileSync(
    join(root, ".gitattributes"),
    ["empty.ts linguist-generated=", "after.ts linguist-generated=true", ""].join("\n"),
  );
  commit("base");
  const rev = shell(root, "git rev-parse HEAD").trim();
  const values = checkAttrGenerated(rev, ["empty.ts", "after.ts"], root);
  // The empty value itself is unknown (not "set"/"unset"/"true"/"false")...
  assert.equal(values["empty.ts"], undefined);
  // ...but critically, "after.ts" still resolves to its OWN value rather
  // than being shifted onto whatever token follows the dropped empty one.
  assert.equal(values["after.ts"], true);
});
