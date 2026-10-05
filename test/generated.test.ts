import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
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

void test("matchesBuiltinPattern: multi-segment dir/** matches consecutive segments at any depth", () => {
  assert.equal(matchesBuiltinPattern("gradle/wrapper/gradle-wrapper.jar"), true);
  assert.equal(
    matchesBuiltinPattern("packages/app/gradle/wrapper/gradle-wrapper.properties"),
    true,
  );
  // "wrapper" alone, without the preceding "gradle" segment, doesn't match.
  assert.equal(matchesBuiltinPattern("wrapper/gradle-wrapper.jar"), false);
});

void test("matchesBuiltinPattern: exact relative-path patterns match trailing segments only", () => {
  assert.equal(matchesBuiltinPattern("db/schema.rb"), true);
  assert.equal(matchesBuiltinPattern("app/db/schema.rb"), true);
  assert.equal(matchesBuiltinPattern("db/structure.sql"), true);
  // A same-named file at the wrong location doesn't match.
  assert.equal(matchesBuiltinPattern("lib/schema.rb"), false);
  assert.equal(matchesBuiltinPattern("db/other.rb"), false);
});

void test("matchesBuiltinPattern: JS/TS ecosystem lockfiles and build output", () => {
  assert.equal(matchesBuiltinPattern("npm-shrinkwrap.json"), true);
  assert.equal(matchesBuiltinPattern("bun.lock"), true);
  assert.equal(matchesBuiltinPattern("deno.lock"), true);
  assert.equal(matchesBuiltinPattern("apps/web/.next/server/pages/index.js"), true);
  assert.equal(matchesBuiltinPattern("apps/web/.nuxt/dist/client.js"), true);
  assert.equal(matchesBuiltinPattern("__snapshots__/Button.test.ts.snap"), true);
  // A hand-written file that merely *looks* like the trap doesn't match.
  assert.equal(matchesBuiltinPattern("src/snapshot.ts"), false);
  assert.equal(matchesBuiltinPattern("src/my.lock"), false);
});

void test("matchesBuiltinPattern: Rust and Go ecosystems", () => {
  assert.equal(matchesBuiltinPattern("Cargo.lock"), true);
  assert.equal(matchesBuiltinPattern("go.work.sum"), true);
  assert.equal(matchesBuiltinPattern("api/v1/user_generated.go"), true);
  assert.equal(matchesBuiltinPattern("zz_generated.deepcopy.go"), true);
  assert.equal(matchesBuiltinPattern("client.gen.go"), true);
  // A hand-written vendor file, not the vendor/ directory itself.
  assert.equal(matchesBuiltinPattern("src/vendor.ts"), false);
});

void test("matchesBuiltinPattern: Python ecosystem lockfiles and codegen", () => {
  assert.equal(matchesBuiltinPattern("Pipfile.lock"), true);
  assert.equal(matchesBuiltinPattern("pdm.lock"), true);
  assert.equal(matchesBuiltinPattern("service_pb2_grpc.py"), true);
});

void test("matchesBuiltinPattern: PHP and Elixir/Dart lockfiles", () => {
  assert.equal(matchesBuiltinPattern("composer.lock"), true);
  assert.equal(matchesBuiltinPattern("mix.lock"), true);
  assert.equal(matchesBuiltinPattern("pubspec.lock"), true);
  assert.equal(matchesBuiltinPattern("lib/model.g.dart"), true);
  assert.equal(matchesBuiltinPattern("lib/model.freezed.dart"), true);
});

void test("matchesBuiltinPattern: JVM build-tool wrapper files", () => {
  assert.equal(matchesBuiltinPattern("gradlew"), true);
  assert.equal(matchesBuiltinPattern("gradlew.bat"), true);
  assert.equal(matchesBuiltinPattern("mvnw"), true);
  assert.equal(matchesBuiltinPattern("mvnw.cmd"), true);
  assert.equal(matchesBuiltinPattern("gradle.lockfile"), true);
});

void test("matchesBuiltinPattern: Swift/ObjC dependency and project files", () => {
  assert.equal(matchesBuiltinPattern("Package.resolved"), true);
  assert.equal(matchesBuiltinPattern("Podfile.lock"), true);
  assert.equal(matchesBuiltinPattern("Cartfile.resolved"), true);
  assert.equal(matchesBuiltinPattern("App.xcodeproj/project.pbxproj"), true);
});

void test("matchesBuiltinPattern: .NET codegen and lockfiles", () => {
  assert.equal(matchesBuiltinPattern("packages.lock.json"), true);
  assert.equal(matchesBuiltinPattern("Form1.Designer.cs"), true);
  assert.equal(matchesBuiltinPattern("Model.g.cs"), true);
  assert.equal(matchesBuiltinPattern("Model.generated.cs"), true);
  // Case-sensitive: a hand-written file merely named similarly doesn't match.
  assert.equal(matchesBuiltinPattern("src/design.cs"), false);
});

void test("matchesBuiltinPattern: Terraform, Nix, and protobuf/gRPC codegen", () => {
  assert.equal(matchesBuiltinPattern(".terraform.lock.hcl"), true);
  assert.equal(matchesBuiltinPattern("flake.lock"), true);
  assert.equal(matchesBuiltinPattern("foo.pb.cc"), true);
  assert.equal(matchesBuiltinPattern("foo.pb.h"), true);
  assert.equal(matchesBuiltinPattern("service_pb.js"), true);
  assert.equal(matchesBuiltinPattern("service_pb.ts"), true);
  assert.equal(matchesBuiltinPattern("Foo.pb.swift"), true);
});

void test("matchesBuiltinPattern: GraphQL/codegen generated dirs and extensions", () => {
  assert.equal(matchesBuiltinPattern("src/__generated__/graphql.ts"), true);
  assert.equal(matchesBuiltinPattern("src/schema.generated.ts"), true);
  assert.equal(matchesBuiltinPattern("src/schema.generated.tsx"), true);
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
const buildAttrFixture = (t: TestContext): { root: string; rev: string } => {
  const root = tmpDir(t, "purr-generated-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  shell(root, "git init -q -b main");
  writeFileSync(join(root, "hand.ts"), "export const x = 1;\n");
  writeFileSync(join(root, "schema.ts"), "export const y = 1;\n");
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 1\n");
  const dbDir = join(root, "db");
  mkdirSync(dbDir);
  writeFileSync(join(dbDir, "schema.rb"), "# hand-maintained, override the built-in match\n");
  writeFileSync(
    join(root, ".gitattributes"),
    [
      "schema.ts linguist-generated=true",
      "pnpm-lock.yaml linguist-generated=false",
      "db/schema.rb linguist-generated=false",
      "",
    ].join("\n"),
  );
  commit("base");
  const rev = shell(root, "git rev-parse HEAD").trim();
  return { root, rev };
};

void test("checkAttrGenerated: reads linguist-generated from .gitattributes at the given rev", async (t) => {
  const { root, rev } = buildAttrFixture(t);
  const values = await checkAttrGenerated(
    rev,
    ["hand.ts", "schema.ts", "pnpm-lock.yaml", "db/schema.rb"],
    root,
  );
  assert.equal(values["hand.ts"], undefined);
  assert.equal(values["schema.ts"], true);
  assert.equal(values["pnpm-lock.yaml"], false);
  // A new (shape-4) built-in pattern match, explicitly overridden to false.
  assert.equal(values["db/schema.rb"], false);
});

void test("checkAttrGenerated: works against a bare clone via --source", async (t) => {
  const { root, rev } = buildAttrFixture(t);
  const bare = tmpDir(t, "purr-generated-bare-");
  shell(root, `git clone -q --bare . ${bare}`);
  const values = await checkAttrGenerated(rev, ["hand.ts", "schema.ts", "pnpm-lock.yaml"], bare);
  assert.equal(values["hand.ts"], undefined);
  assert.equal(values["schema.ts"], true);
  assert.equal(values["pnpm-lock.yaml"], false);
});

void test("isGeneratedFile: a gitattributes override wins over a new (shape-4) built-in match", () => {
  // db/schema.rb matches the built-in pattern, but an explicit
  // linguist-generated=false in .gitattributes must still win.
  assert.equal(matchesBuiltinPattern("db/schema.rb"), true);
  assert.equal(isGeneratedFile("db/schema.rb", false), false);
});

/**
 * A repo using the documented boolean spellings — a bare attribute name
 * ("set") and a dash-prefixed one ("unset") — rather than an explicit
 * `=true`/`=false` value. `git check-attr` reports these as the literal
 * strings `set`/`unset`, not `true`/`false`.
 */
const buildBooleanSpellingFixture = (t: TestContext): { root: string; rev: string } => {
  const root = tmpDir(t, "purr-generated-bool-");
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

void test("checkAttrGenerated: recognizes the documented set/unset boolean spellings", async (t) => {
  const { root, rev } = buildBooleanSpellingFixture(t);
  const values = await checkAttrGenerated(rev, ["set.ts", "unset.ts"], root);
  assert.equal(values["set.ts"], true);
  assert.equal(values["unset.ts"], false);
});

void test("checkAttrGenerated: an interior empty attribute value doesn't shift later triplets", async (t) => {
  const root = tmpDir(t, "purr-generated-empty-");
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
  const values = await checkAttrGenerated(rev, ["empty.ts", "after.ts"], root);
  // The empty value itself is unknown (not "set"/"unset"/"true"/"false")...
  assert.equal(values["empty.ts"], undefined);
  // ...but critically, "after.ts" still resolves to its OWN value rather
  // than being shifted onto whatever token follows the dropped empty one.
  assert.equal(values["after.ts"], true);
});
