import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { verifyUpdaterSignature } from "../scripts/updaterSignature.ts";
import {
  SIGNED_PAYLOAD,
  SIGNED_PAYLOAD_SIG,
  TEST_UPDATER_PUBKEY,
  testUpdaterKey,
} from "./helpers/updaterSigning.ts";
import { tmpDir } from "./helpers/tmp.ts";

const decoded = (b64: string): string => Buffer.from(b64, "base64").toString("utf8");
const encoded = (text: string): string => Buffer.from(text, "utf8").toString("base64");

void test("a Tauri updater signature verifies against the key that made it", async (t) => {
  const path = join(tmpDir(t, "purr-updater-sig-"), "purr-0.9.0-linux-x64.AppImage");
  writeFileSync(path, SIGNED_PAYLOAD);
  await verifyUpdaterSignature({
    path,
    signature: SIGNED_PAYLOAD_SIG,
    publicKey: TEST_UPDATER_PUBKEY,
    version: "0.9.0",
  });
});

void test("an updater signature by another key, of other bytes, or with an edited trusted comment is refused", async (t) => {
  const dir = tmpDir(t, "purr-updater-sig-bad-");
  const path = join(dir, "purr-0.9.0-linux-x64.AppImage");
  writeFileSync(path, SIGNED_PAYLOAD);
  const version = "0.9.0";

  await assert.rejects(
    () =>
      verifyUpdaterSignature({
        path,
        signature: SIGNED_PAYLOAD_SIG,
        publicKey: testUpdaterKey().publicKey,
        version,
      }),
    /signed by updater key 45080CCAAE722E8D, but installed apps trust [0-9A-F]{16}/,
  );

  const tampered = join(dir, "tampered.AppImage");
  writeFileSync(tampered, `${SIGNED_PAYLOAD}!`);
  await assert.rejects(
    () =>
      verifyUpdaterSignature({
        path: tampered,
        signature: SIGNED_PAYLOAD_SIG,
        publicKey: TEST_UPDATER_PUBKEY,
        version,
      }),
    /does not verify against tampered\.AppImage/,
  );

  const edited = encoded(decoded(SIGNED_PAYLOAD_SIG).replace("timestamp:", "timestamp:1"));
  await assert.rejects(
    () =>
      verifyUpdaterSignature({ path, signature: edited, publicKey: TEST_UPDATER_PUBKEY, version }),
    /trusted comment does not verify/,
  );
});

void test("a validly signed artifact whose signed version is not the release's is refused, as the updater does", async (t) => {
  const path = join(tmpDir(t, "purr-updater-sig-version-"), "purr-0.9.0-linux-x64.AppImage");
  writeFileSync(path, SIGNED_PAYLOAD);
  const key = testUpdaterKey();
  const signedFor = (v: string): string =>
    key.sign(SIGNED_PAYLOAD, `timestamp:1796247228\tfile:purr.AppImage\tversion:${v}`);
  const check = (signature: string, version: string): Promise<void> =>
    verifyUpdaterSignature({ path, signature, publicKey: key.publicKey, version });

  await assert.rejects(
    () => check(signedFor("0.8.0"), "0.9.0"),
    /signed for version 0\.8\.0, not 0\.9\.0/,
  );
  // Build metadata counts, as in Rust semver's `==` (not precedence).
  await assert.rejects(
    () => check(signedFor("0.9.0+other"), "0.9.0"),
    /signed for version 0\.9\.0\+other, not 0\.9\.0/,
  );
  await assert.rejects(
    () => check(signedFor("0.9.0"), "0.9.0+build.1"),
    /signed for version 0\.9\.0, not 0\.9\.0\+build\.1/,
  );
  // Equivalent spellings match, as in the updater's semver comparison.
  await check(signedFor("v0.9.0"), "0.9.0");
  await check(signedFor("0.9.0"), "0.9.0");
  await check(signedFor("0.9.0+build.1"), "0.9.0+build.1");
});
