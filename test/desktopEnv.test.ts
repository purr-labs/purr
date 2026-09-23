import { test } from "node:test";
import assert from "node:assert/strict";

import { ghMissingMessage, knownBinDirs, mergePath, parseServeAddress } from "../src/desktopEnv.ts";

void test("parseServeAddress: tcp:127.0.0.1:<port> yields the port", () => {
  assert.equal(parseServeAddress("tcp:127.0.0.1:54321"), 54321);
  assert.equal(parseServeAddress("tcp:127.0.0.1:1"), 1);
  assert.equal(parseServeAddress("tcp:127.0.0.1:65535"), 65535);
});

void test("parseServeAddress: anything else throws, naming the input", () => {
  const bad: (string | undefined)[] = [
    undefined,
    "",
    "tcp:127.0.0.1",
    "tcp:127.0.0.1:0",
    "tcp:127.0.0.1:70000",
    "tcp:127.0.0.1:abc",
    "http://127.0.0.1:1",
  ];
  for (const raw of bad) {
    assert.throws(
      () => parseServeAddress(raw),
      (error: unknown) =>
        error instanceof Error && error.message.includes(raw === undefined ? "(unset)" : raw),
      `parseServeAddress(${String(raw)})`,
    );
  }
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

void test("ghMissingMessage: names the platform's installer and the PATH that was searched", () => {
  const mac = ghMissingMessage({
    platform: "darwin",
    searched: "/usr/bin:/opt/homebrew/bin",
    wslHasGh: false,
  });
  assert.match(mac, /brew install gh/);
  assert.match(mac, /gh auth login/);
  assert.match(mac, /\/usr\/bin:\/opt\/homebrew\/bin/);

  const win = ghMissingMessage({ platform: "win32", searched: "C:\\Windows", wslHasGh: false });
  assert.match(win, /winget install --id GitHub\.cli/);
  assert.doesNotMatch(win, /brew/);
  assert.doesNotMatch(win, /WSL/);

  const linux = ghMissingMessage({ platform: "linux", searched: "/usr/bin", wslHasGh: false });
  assert.match(linux, /github\.com\/cli\/cli/);
});

void test("ghMissingMessage: gh inside WSL only ⇒ says purr cannot use it and offers both ways out", () => {
  const msg = ghMissingMessage({ platform: "win32", searched: "C:\\Windows", wslHasGh: true });
  assert.match(msg, /WSL/);
  assert.match(msg, /winget install --id GitHub\.cli/);
  assert.match(msg, /run purr from inside WSL/i);
});
