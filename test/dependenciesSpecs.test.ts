import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyDenoImport,
  classifySpec,
  isExistingPackageName,
  isValidPackageName,
} from "../src/dependencies/npm/specs.ts";

void test("classifySpec: every source kind", () => {
  const cases: [string, string, string, string | null, string | null][] = [
    // declaredAs, spec, source, name, range
    ["react", "^18.2.0", "registry", "react", "^18.2.0"],
    ["react", "18.2.0", "registry", "react", "18.2.0"],
    ["react", "latest", "registry", "react", "latest"],
    ["react", "*", "registry", "react", "*"],
    ["lodash-alias", "npm:lodash@^4.17.20", "registry", "lodash", "^4.17.20"],
    ["t", "npm:@types/node@^20", "registry", "@types/node", "^20"],
    ["t", "npm:lodash", "registry", "lodash", "*"],
    ["b", "workspace:*", "workspace", "b", null],
    ["b", "workspace:^1.0.0", "workspace", "b", null],
    ["x", "file:../x", "file", "x", null],
    ["x", "./vendor/x", "file", "x", null],
    ["x", "link:../x", "link", "x", null],
    ["react", "catalog:", "catalog", "react", null],
    ["react", "catalog:react17", "catalog", "react", null],
    ["x", "github:user/repo#v1", "git", "x", null],
    ["x", "user/repo", "git", "x", null],
    ["x", "git+https://github.com/u/r.git", "git", "x", null],
    ["x", "https://example.com/x.tgz", "url", "x", null],
    ["x", ">=1 <2 || ^3", "registry", "x", ">=1 <2 || ^3"],
    ["x", "!!nonsense!!", "other", "x", null],
  ];
  for (const [declaredAs, spec, source, name, range] of cases) {
    const got = classifySpec(declaredAs, spec);
    assert.deepEqual(
      [got.source, got.name, got.range],
      [source, name, range],
      `${declaredAs}: ${spec}`,
    );
  }
  assert.equal(classifySpec("react", "catalog:").catalog, "default");
  assert.equal(classifySpec("react", "catalog:react17").catalog, "react17");
});

void test("classifyDenoImport: npm specifiers, subpaths dropped; others null", () => {
  assert.deepEqual(classifyDenoImport("npm:preact@^10/hooks"), {
    source: "registry",
    name: "preact",
    range: "^10",
    catalog: null,
  });
  assert.deepEqual(classifyDenoImport("npm:@types/node@^20"), {
    source: "registry",
    name: "@types/node",
    range: "^20",
    catalog: null,
  });
  assert.deepEqual(classifyDenoImport("npm:chalk@5/"), {
    source: "registry",
    name: "chalk",
    range: "5",
    catalog: null,
  });
  assert.deepEqual(classifyDenoImport("npm:lodash"), {
    source: "registry",
    name: "lodash",
    range: "*",
    catalog: null,
  });
  assert.equal(classifyDenoImport("jsr:@std/path@^1.0.0"), null);
  assert.equal(classifyDenoImport("https://deno.land/x/y/mod.ts"), null);
  assert.equal(classifyDenoImport("./local.ts"), null);
});

// npm's rule for a name already published: capitals, `~'!()*`, a leading `-`
// or a scoped `_` predate today's rules, but a location or non-ASCII never.
void test("isExistingPackageName", () => {
  for (const ok of ["react", "@types/node", "JSONStream", "@scope/_internal", "-foo", "x!", "http"])
    assert.ok(isExistingPackageName(ok), ok);
  for (const bad of [
    "",
    "_x",
    ".x",
    "@scope",
    "@/x",
    "@s/.x",
    "a b",
    "node_modules",
    "\u212Aelvin",
    "\ud800x",
    "@\ud800/x",
    "HTTPS://example.org/pkg",
    "x".repeat(215),
  ])
    assert.ok(!isExistingPackageName(bad), bad);
});

void test("isValidPackageName", () => {
  for (const ok of ["react", "@types/node", "lodash.merge", "a-b_c"])
    assert.ok(isValidPackageName(ok), ok);
  for (const bad of ["", "React", "@scope", "../x", "a b", "x".repeat(215), "@/x"])
    assert.ok(!isValidPackageName(bad), bad);
});
