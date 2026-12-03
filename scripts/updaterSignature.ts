// Verifies a Tauri updater signature (minisign) against an updater public key,
// the check the installed app runs before applying an update. Tauri's CLI only
// warns when the signing key does not match the configured public key, so a
// release signed with the wrong key would publish updates nobody can install;
// the release scripts refuse it here first.
//
// Both inputs are what Tauri writes: base64 of the minisign text files.
//   public key: "untrusted comment: …\n" + base64("Ed" ‖ key id (8) ‖ ed25519 key (32))
//   signature:  "untrusted comment: …\n" + base64(alg ‖ key id (8) ‖ signature (64))
//               + "\ntrusted comment: <text>\n" + base64(global signature (64))
// alg "ED" signs BLAKE2b-512(file), legacy "Ed" signs the file itself; the
// global signature covers signature ‖ <text>.
//
// Like tauri-plugin-updater 2.13 (`verify_signature`), a `version:` field in
// the authenticated trusted comment must name the version the manifest
// announces; a comment without one is accepted, as the app does not set
// `requireSignedVersion`.

import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import semver from "semver";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";

const TRUSTED_PREFIX = "trusted comment: ";

const decodeText = (b64: string, what: string): string[] => {
  const text = Buffer.from(b64.trim(), "base64").toString("utf8");
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines.length < 2) throw new Error(`${what} is not a minisign file`);
  return lines;
};

/** minisign prints key ids as a little-endian u64 in hex. */
const keyIdHex = (id: Buffer): string => Buffer.from(id.toReversed()).toString("hex").toUpperCase();

export const parseUpdaterPublicKey = (publicKey: string): { keyId: string; key: KeyObject } => {
  const raw = Buffer.from(decodeText(publicKey, "updater public key")[1] ?? "", "base64");
  if (raw.length !== 42 || raw.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error("updater public key is not an Ed25519 minisign key");
  }
  return {
    keyId: keyIdHex(raw.subarray(2, 10)),
    key: createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: raw.subarray(10).toString("base64url") },
      format: "jwk",
    }),
  };
};

const blake2b512File = (path: string): Promise<Buffer> =>
  new Promise((resolveHash, rejectHash) => {
    const hash = createHash("blake2b512");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", rejectHash)
      .on("end", () => resolveHash(hash.digest()));
  });

/**
 * Whether two version spellings name the same version as the updater's Rust
 * `semver::Version` `==` does: build metadata counts (`1.2.3+b` is not
 * `1.2.3`), unlike semver precedence.
 */
const sameVersion = (a: string, b: string): boolean => {
  const [va, vb] = [semver.parse(a.replace(/^v/, "")), semver.parse(b.replace(/^v/, ""))];
  return va !== null && vb !== null
    ? va.version === vb.version && va.build.join(".") === vb.build.join(".")
    : a === b;
};

/**
 * Throws unless `signature` (the `.sig` file's text) is a valid signature of
 * the file at `path` by `publicKey` (tauri.conf.json's `plugins.updater.pubkey`)
 * that the installed updater would accept for an update to `version`.
 */
export const verifyUpdaterSignature = async (input: {
  path: string;
  signature: string;
  publicKey: string;
  version: string;
}): Promise<void> => {
  const name = input.path.split(/[\\/]/).pop() ?? input.path;
  const trusted = parseUpdaterPublicKey(input.publicKey);
  const lines = decodeText(input.signature, `${name}.sig`);
  const raw = Buffer.from(lines[1] ?? "", "base64");
  const alg = raw.subarray(0, 2).toString("latin1");
  if (raw.length !== 74 || (alg !== "ED" && alg !== "Ed")) {
    throw new Error(`${name}.sig is not an Ed25519 minisign signature`);
  }
  const keyId = keyIdHex(raw.subarray(2, 10));
  if (keyId !== trusted.keyId) {
    throw new Error(
      `${name} is signed by updater key ${keyId}, but installed apps trust ${trusted.keyId}`,
    );
  }
  const signature = raw.subarray(10);
  const message = alg === "ED" ? await blake2b512File(input.path) : await readFile(input.path);
  if (!verify(null, message, trusted.key, signature)) {
    throw new Error(`${name}.sig does not verify against ${name} (key ${keyId})`);
  }
  const trustedLine = lines[2] ?? "";
  if (!trustedLine.startsWith(TRUSTED_PREFIX)) {
    throw new Error(`${name}.sig has no trusted comment`);
  }
  const comment = Buffer.from(trustedLine.slice(TRUSTED_PREFIX.length), "utf8");
  const globalSignature = Buffer.from(lines[3] ?? "", "base64");
  if (!verify(null, Buffer.concat([signature, comment]), trusted.key, globalSignature)) {
    throw new Error(`${name}.sig's trusted comment does not verify (key ${keyId})`);
  }
  const signed = comment
    .toString("utf8")
    .split("\t")
    .find((field) => field.startsWith("version:"))
    ?.slice("version:".length);
  if (signed !== undefined && !sameVersion(signed, input.version)) {
    throw new Error(`${name} was signed for version ${signed}, not ${input.version}`);
  }
};
