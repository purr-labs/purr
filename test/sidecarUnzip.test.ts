import { test } from "node:test";
import assert from "node:assert/strict";

import { unzipMemberCommand } from "../scripts/build-desktop-sidecar.ts";

void test("Bun's zip is opened with Windows' own tar by full path, never a PATH lookup that finds GNU tar", () => {
  assert.deepEqual(
    unzipMemberCommand("win32", "D:\\Windows", "bun.zip", "bun-windows-x64/bun.exe", "cache"),
    [
      "D:\\Windows\\System32\\tar.exe",
      ["-xf", "bun.zip", "-C", "cache", "bun-windows-x64/bun.exe"],
    ],
  );
  assert.equal(
    unzipMemberCommand("win32", undefined, "bun.zip", "m", "cache")[0],
    "C:\\Windows\\System32\\tar.exe",
  );
  assert.deepEqual(unzipMemberCommand("linux", undefined, "bun.zip", "bun-linux/bun", "cache"), [
    "unzip",
    ["-oq", "bun.zip", "bun-linux/bun", "-d", "cache"],
  ]);
});
