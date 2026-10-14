// The updater manifest is built from the release's asset list and the .sig
// files; made-up inputs, no network.

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildLatestJson, UPDATER_PLATFORMS } from "../scripts/latestJson.ts";

const version = "1.2.3";
const names = Object.values(UPDATER_PLATFORMS).map((n) => n(version));
const assets = [
  ...names.flatMap((name, i) => [
    { name, id: 100 + i },
    { name: `${name}.sig`, id: 200 + i },
  ]),
  { name: "SHA256SUMS", id: 1 },
];
const signatures = Object.fromEntries(names.map((n) => [n, `sig-of-${n}\n`]));
const now = new Date("2026-10-14T12:00:00Z");

void test("one entry per platform, with the asset API url and the signature text", () => {
  const json = buildLatestJson({ version, repo: "o/r", assets, signatures, now });
  assert.equal(json.version, "1.2.3");
  assert.equal(json.pub_date, "2026-10-14T12:00:00.000Z");
  assert.match(json.notes, /releases\/tag\/v1\.2\.3$/);
  assert.deepEqual(Object.keys(json.platforms), [
    "darwin-aarch64-app",
    "linux-x86_64-appimage",
    "windows-x86_64-nsis",
  ]);
  assert.deepEqual(json.platforms["windows-x86_64-nsis"], {
    signature: "sig-of-purr-1.2.3-windows-x64-setup.exe",
    url: "https://api.github.com/repos/o/r/releases/assets/102",
  });
  // The .sig companion is never mistaken for the artifact.
  assert.equal(
    json.platforms["darwin-aarch64-app"]?.url,
    "https://api.github.com/repos/o/r/releases/assets/100",
  );
});

void test("a missing asset or signature is an error, not a silent gap", () => {
  const without = assets.filter((a) => a.name !== names[1]);
  assert.throws(
    () => buildLatestJson({ version, repo: "o/r", assets: without, signatures, now }),
    /no asset purr-1\.2\.3-linux-x64\.AppImage/,
  );
  const unsigned = { ...signatures, [names[2]!]: " \n" };
  assert.throws(
    () => buildLatestJson({ version, repo: "o/r", assets, signatures: unsigned, now }),
    /no signature for purr-1\.2\.3-windows-x64-setup\.exe/,
  );
});
