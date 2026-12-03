// The updater manifest is built from the release directory's files and .sig
// signatures; made-up inputs, no network.

import { test } from "node:test";
import assert from "node:assert/strict";

import { RELEASES_BASE_URL } from "@purr/constants";
import { buildLatestJson, serializeLatestJson, UPDATER_PLATFORMS } from "../scripts/latestJson.ts";

const version = "1.2.3";
const names = Object.values(UPDATER_PLATFORMS).map((n) => n(version));
const assets = [...names, "SHA256SUMS"];
const signatures = Object.fromEntries(names.map((n) => [n, `sig-of-${n}\n`]));
const now = new Date("2026-10-14T12:00:00Z");

void test("one entry per platform, pointing at RELEASES_BASE_URL by default", () => {
  const json = buildLatestJson({ version, assets, signatures, now });
  assert.equal(json.version, "1.2.3");
  assert.equal(json.pub_date, "2026-10-14T12:00:00.000Z");
  assert.equal(json.notes, "purr v1.2.3");
  assert.deepEqual(Object.keys(json.platforms), [
    "darwin-aarch64-app",
    "linux-x86_64-appimage",
    "windows-x86_64-nsis",
  ]);
  assert.deepEqual(json.platforms["windows-x86_64-nsis"], {
    signature: "sig-of-purr-1.2.3-windows-x64-setup.exe",
    url: `${RELEASES_BASE_URL}/v1.2.3/purr-1.2.3-windows-x64-setup.exe`,
  });
  assert.equal(
    json.platforms["darwin-aarch64-app"]?.url,
    `${RELEASES_BASE_URL}/v1.2.3/purr-1.2.3-darwin-arm64.app.tar.gz`,
  );
});

void test("trims trailing slashes on an explicit https baseUrl", () => {
  const json = buildLatestJson({
    version,
    baseUrl: "https://releases.example.com/purr///",
    assets,
    signatures,
    now,
  });
  assert.equal(
    json.platforms["linux-x86_64-appimage"]?.url,
    "https://releases.example.com/purr/v1.2.3/purr-1.2.3-linux-x64.AppImage",
  );
});

void test("refuses non-https or credential-bearing base URLs", () => {
  for (const bad of [
    "http://releases.purr-labs.com",
    "https://user:pass@releases.purr-labs.com",
    "",
  ]) {
    assert.throws(
      () => buildLatestJson({ version, baseUrl: bad, assets, signatures, now }),
      /https:\/\//,
    );
  }
});

void test("a missing asset or signature is an error, not a silent gap", () => {
  const without = assets.filter((a) => a !== names[1]);
  assert.throws(
    () => buildLatestJson({ version, assets: without, signatures, now }),
    /no asset purr-1\.2\.3-linux-x64\.AppImage/,
  );
  const unsigned = { ...signatures, [names[2]!]: " \n" };
  assert.throws(
    () => buildLatestJson({ version, assets, signatures: unsigned, now }),
    /no signature for purr-1\.2\.3-windows-x64-setup\.exe/,
  );
});

void test("latest.json keeps the line install.sh reads: version first, at two-space indent", () => {
  const text = serializeLatestJson(buildLatestJson({ version, assets, signatures, now }));
  assert.deepEqual(text.split("\n").slice(0, 2), ["{", '  "version": "1.2.3",']);
  assert.ok(text.endsWith("}\n"));
});
