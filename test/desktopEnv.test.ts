import { test } from "node:test";
import assert from "node:assert/strict";

import { isThemePref } from "@purr/api-types";
import { desktopMessageLine, knownBinDirs, mergePath } from "../src/desktopEnv.ts";

void test("desktopMessageLine: one prefixed JSON line, even for a multi-line dialog text", () => {
  assert.equal(
    desktopMessageLine({ kind: "ready", port: 54321, page: "s3cret" }),
    'purr-desktop {"kind":"ready","port":54321,"page":"s3cret"}\n',
  );
  assert.equal(
    desktopMessageLine({ kind: "theme", theme: "dark" }),
    'purr-desktop {"kind":"theme","theme":"dark"}\n',
  );
  const line = desktopMessageLine({ kind: "fatal", message: "no gh\n\nSearched: /usr/bin" });
  assert.equal(line.split("\n").length, 2);
  assert.equal(line, 'purr-desktop {"kind":"fatal","message":"no gh\\n\\nSearched: /usr/bin"}\n');
});

void test("isThemePref: accepts only light, dark, and system", () => {
  assert.equal(isThemePref("light"), true);
  assert.equal(isThemePref("dark"), true);
  assert.equal(isThemePref("system"), true);
  assert.equal(isThemePref("invalid"), false);
  assert.equal(isThemePref(null), false);
});

void test("mergePath: front first, then back's entries not already present", () => {
  assert.equal(
    mergePath("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin:/usr/sbin"),
    "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin",
  );
});

void test("mergePath: drops empty segments and keeps relative order within each side", () => {
  assert.equal(mergePath("a::b:", ":c:a:d"), "a:b:c:d");
});

void test("mergePath: an empty front leaves back unchanged", () => {
  assert.equal(mergePath("", "/usr/bin:/bin"), "/usr/bin:/bin");
});

void test("mergePath: Windows PATHs split and join on ';'", () => {
  assert.equal(
    mergePath("C:\\gh;C:\\Windows", "C:\\Windows;C:\\Tools", ";"),
    "C:\\gh;C:\\Windows;C:\\Tools",
  );
});

void test("knownBinDirs: macOS covers Homebrew on both architectures, MacPorts, Nix and ~/.local/bin", () => {
  const dirs = knownBinDirs("darwin", "/Users/cat");
  for (const dir of [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
    "/Users/cat/.nix-profile/bin",
    "/nix/var/nix/profiles/default/bin",
    "/Users/cat/.local/bin",
  ]) {
    assert.ok(dirs.includes(dir), `missing ${dir}`);
  }
});

void test("knownBinDirs: Linux covers Homebrew on Linux", () => {
  const dirs = knownBinDirs("linux", "/home/cat");
  assert.ok(dirs.includes("/home/linuxbrew/.linuxbrew/bin"), dirs.join(":"));
  assert.ok(dirs.includes("/home/cat/.local/bin"), dirs.join(":"));
});

void test("knownBinDirs: no HOME drops the home-relative entries instead of rooting them at /", () => {
  const dirs = knownBinDirs("darwin", "");
  assert.ok(dirs.includes("/opt/homebrew/bin"));
  assert.ok(
    dirs.every((dir) => dir.startsWith("/") && !dir.startsWith("/.")),
    dirs.join(":"),
  );
});

void test("knownBinDirs: Windows GUI apps already get the full PATH — nothing to add", () => {
  assert.deepEqual(knownBinDirs("win32", "C:\\Users\\cat"), []);
});
