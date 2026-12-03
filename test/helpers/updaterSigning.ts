// A throwaway Tauri updater key pair's public half, and a payload it signed
// (`tauri signer sign`), so the verifier is checked against real Tauri output.
// The private key was never kept. `testUpdaterKey` signs other cases (another
// key, a trusted comment naming a version) the same way at test time.

import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

/** `tauri signer generate` public key (key id 45080CCAAE722E8D). */
export const TEST_UPDATER_PUBKEY =
  "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQ1MDgwQ0NBQUU3MjJFOEQKUldTTkxuS3V5Z3dJUmRrQ1A2NTZ5dUtFNVRPRmN0OTVlcmR4L2hnM1JOUUcrdERMRDBlZEVYZlAK";

/** The signed file's bytes. */
export const SIGNED_PAYLOAD = "purr updater test payload\n";

/** The `.sig` Tauri wrote for SIGNED_PAYLOAD with TEST_UPDATER_PUBKEY's private key. */
export const SIGNED_PAYLOAD_SIG =
  "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTTkxuS3V5Z3dJUlZPMjVYZWxhTExucFc5RTFGNEZ3cW5XZXdnd0FvVTJJc0JDY2lOS2pqckF6RldIV2FWckhqWHBJOVhWNGJhdno5VmYxMGRMSTQ0TTd2QUpCMGJvWlFzPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk2MjQ3MjI4CWZpbGU6cGF5bG9hZC5iaW4KeENtK3hKYnZJWWNaZkpubjFEY01tdWFvSVVJdjFrZmpldlQ1R1lYUFM0U210MzdlVFNFQzZma3RrWW52UnkwQVB3Uy9ydVBNR0R1Tlo3MWRzbG5zRFE9PQo=";

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** A fresh updater key that signs like `tauri signer sign` (alg "ED"), with any trusted comment. */
export const testUpdaterKey = (): {
  publicKey: string;
  sign: (bytes: string | Uint8Array, trustedComment: string) => string;
} => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const pub = Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64");
  return {
    publicKey: b64(`untrusted comment: minisign public key\n${pub}\n`),
    sign: (bytes, trustedComment) => {
      const prehashed = createHash("blake2b512").update(bytes).digest();
      const signature = sign(null, prehashed, privateKey);
      const global = sign(
        null,
        Buffer.concat([signature, Buffer.from(trustedComment)]),
        privateKey,
      );
      const line = Buffer.concat([Buffer.from("ED"), keyId, signature]).toString("base64");
      return b64(
        `untrusted comment: signature from tauri secret key\n${line}\ntrusted comment: ${trustedComment}\n${global.toString("base64")}\n`,
      );
    },
  };
};
