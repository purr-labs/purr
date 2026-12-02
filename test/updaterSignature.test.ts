import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { verifyUpdaterSignature } from "../scripts/updaterSignature.ts";
import {
  OTHER_UPDATER_PUBKEY,
  SIGNED_PAYLOAD,
  SIGNED_PAYLOAD_SIG,
  TEST_UPDATER_PUBKEY,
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
  });
});

void test("an updater signature by another key, of other bytes, or with an edited trusted comment is refused", async (t) => {
  const dir = tmpDir(t, "purr-updater-sig-bad-");
  const path = join(dir, "purr-0.9.0-linux-x64.AppImage");
  writeFileSync(path, SIGNED_PAYLOAD);

  await assert.rejects(
    () =>
      verifyUpdaterSignature({
        path,
        signature: SIGNED_PAYLOAD_SIG,
        publicKey: OTHER_UPDATER_PUBKEY,
      }),
    /signed by updater key 45080CCAAE722E8D, but installed apps trust 02F9290EABC4B23B/,
  );

  const tampered = join(dir, "tampered.AppImage");
  writeFileSync(tampered, `${SIGNED_PAYLOAD}!`);
  await assert.rejects(
    () =>
      verifyUpdaterSignature({
        path: tampered,
        signature: SIGNED_PAYLOAD_SIG,
        publicKey: TEST_UPDATER_PUBKEY,
      }),
    /does not verify against tampered\.AppImage/,
  );

  const edited = encoded(decoded(SIGNED_PAYLOAD_SIG).replace("timestamp:", "timestamp:1"));
  await assert.rejects(
    () => verifyUpdaterSignature({ path, signature: edited, publicKey: TEST_UPDATER_PUBKEY }),
    /trusted comment does not verify/,
  );
});
