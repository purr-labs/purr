// Release preparation, SSH signing/verification, and Cloudflare R2 (S3 SigV4)
// upload logic for the Release workflow (scripts/releaseWorkflow.ts). Uses
// `node:` APIs and injectable `fetch` so the server test suite
// (`test/releasePublish.test.ts`) exercises signing, ordering, conditional
// writes and monotonic version checks without touching the network.

import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import semver from "semver";

import { UPDATER_PLATFORMS } from "./latestJson.ts";
import { verifyUpdaterSignature } from "./updaterSignature.ts";
import { readPackageVersion, writeLatestJson, writeSums } from "./package-desktop-release.ts";

const execFileAsync = promisify(execFile);

const PLACEHOLDER_KEY_MARKER = "PURR_RELEASE_PUBLIC_KEY_PLACEHOLDER";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const POINTER_CACHE_CONTROL = "no-cache";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface R2Config {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

const hmac = (key: Uint8Array | string, data: string): Buffer =>
  createHmac("sha256", key).update(data).digest();

const hmacHex = (key: Uint8Array | string, data: string): string =>
  createHmac("sha256", key).update(data).digest("hex");

const rfc3986Encode = (segment: string): string =>
  encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const formatAmzDate = (now: Date): { amzDate: string; dateStamp: string } => {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
};

export const contentTypeForReleaseFile = (name: string): string => {
  if (name.endsWith(".json")) return "application/json; charset=utf-8";
  if (name.endsWith(".sh")) return "text/x-shellscript; charset=utf-8";
  if (
    name.endsWith(".txt") ||
    name.endsWith(".md") ||
    name.endsWith(".ps1") ||
    name.endsWith(".sig") ||
    name === "SHA256SUMS"
  ) {
    return "text/plain; charset=utf-8";
  }
  if (name.endsWith(".tar.gz")) return "application/gzip";
  return "application/octet-stream";
};

const putFailed = async (key: string, res: Response): Promise<Error> =>
  new Error(`R2 PUT ${key} failed with HTTP ${res.status}: ${await res.text()}`);

const r2Origin = (config: R2Config): URL => {
  if (!/^[a-zA-Z0-9-]+$/.test(config.accountId)) {
    throw new Error(
      `R2_ACCOUNT_ID must be a Cloudflare account identifier, not a URL: ${config.accountId}`,
    );
  }
  return new URL(`https://${config.accountId}.r2.cloudflarestorage.com`);
};

/**
 * The files of one release, all uploaded under `vX.Y.Z/` (write-once) and
 * attached to its GitHub Release. `latest.json` is last: it completes `vX.Y.Z/`.
 */
export const releaseFiles = (version: string): string[] => [
  ...Object.values(UPDATER_PLATFORMS)
    .map((fn) => fn(version))
    .flatMap((name) => [name, `${name}.sig`]),
  "install.sh",
  "install.ps1",
  "EULA.md",
  "SHA256SUMS",
  "SHA256SUMS.sig",
  "latest.json",
];

/**
 * Top-level objects, written after `vX.Y.Z/*`. `latest.json` is the one
 * authoritative pointer (the updater, the install scripts and the site read
 * it), written last and only as a compare-and-swap.
 */
export const TOP_LEVEL_FILES = ["install.sh", "install.ps1", "latest.json"] as const;

/**
 * Builds a signed AWS Signature V4 request targeting Cloudflare R2's S3 API
 * (`region = "auto"`, `service = "s3"`).
 */
export const signR2Request = (input: {
  method: "GET" | "HEAD" | "PUT";
  origin: URL;
  bucket: string;
  key: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadSha256: string;
  extraHeaders?: Readonly<Record<string, string>>;
  now: Date;
}): { url: string; headers: Record<string, string> } => {
  const { method, origin, bucket, key, accessKeyId, secretAccessKey, payloadSha256, now } = input;
  const { amzDate, dateStamp } = formatAmzDate(now);
  const encodedKey = key.split("/").map(rfc3986Encode).join("/");
  const canonicalUri = `/${rfc3986Encode(bucket)}/${encodedKey}`;

  const allHeaders: Record<string, string> = {
    host: origin.host,
    "x-amz-content-sha256": payloadSha256,
    "x-amz-date": amzDate,
  };
  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      allHeaders[k.toLowerCase()] = v.trim().replace(/\s+/g, " ");
    }
  }

  const sortedNames = Object.keys(allHeaders).toSorted();
  const canonicalHeaders = sortedNames.map((name) => `${name}:${allHeaders[name]}\n`).join("");
  const signedHeaders = sortedNames.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join("\n");

  const credentialScope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, "auto");
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmacHex(kSigning, stringToSign);

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const wireHeaders: Record<string, string> = { ...allHeaders, authorization };
  // `fetch` sets `Host` from the request URL itself.
  delete wireHeaders.host;

  return {
    url: `${origin.origin}${canonicalUri}`,
    headers: wireHeaders,
  };
};

/**
 * Extracts and validates the committed `allowed_signers` line embedded in
 * `install/install.sh` and `install/install.ps1`, refusing placeholders or
 * drift between the two scripts.
 */
export const verifyInstallScriptsAllowedSigners = async (root: string): Promise<string> => {
  const shText = await readFile(join(root, "install", "install.sh"), "utf8");
  const psText = await readFile(join(root, "install", "install.ps1"), "utf8");
  if (shText.includes(PLACEHOLDER_KEY_MARKER) || psText.includes(PLACEHOLDER_KEY_MARKER)) {
    throw new Error(
      `install.sh or install.ps1 still has ${PLACEHOLDER_KEY_MARKER} (see docs/releasing.md)`,
    );
  }
  const shLine = /^ALLOWED_SIGNERS='(.+)'$/m.exec(shText)?.[1];
  const psLine = /^\$AllowedSigners = '(.+)'$/m.exec(psText)?.[1];
  if (!shLine || shLine !== psLine) {
    throw new Error("install.sh and install.ps1 must embed the exact same allowed_signers line");
  }
  return shLine;
};

/**
 * Verifies `<dir>/SHA256SUMS.sig` against `allowedSignersLine` using OpenSSH.
 */
export const verifySumsSignature = async (input: {
  dir: string;
  allowedSignersLine: string;
}): Promise<void> => {
  const scratch = await mkdtemp(join(tmpdir(), "purr-release-verify-"));
  try {
    const allowedPath = join(scratch, "allowed_signers");
    await writeFile(allowedPath, `${input.allowedSignersLine}\n`, "utf8");

    const sumsPath = join(input.dir, "SHA256SUMS");
    const sigPath = join(input.dir, "SHA256SUMS.sig");
    if (!existsSync(sigPath)) {
      throw new Error(`${input.dir} has no SHA256SUMS.sig`);
    }
    const sumsBytes = await readFile(sumsPath);
    await new Promise<void>((resolveVerify, rejectVerify) => {
      const child = execFile(
        "ssh-keygen",
        [
          "-Y",
          "verify",
          "-f",
          allowedPath,
          "-I",
          "purr-release",
          "-n",
          "purr-release",
          "-s",
          sigPath,
        ],
        (err, _stdout, stderr) => {
          if (err) {
            rejectVerify(
              new Error(
                `SHA256SUMS.sig failed verification against install scripts' public key: ${stderr.trim() || err.message}`,
              ),
            );
          } else {
            resolveVerify();
          }
        },
      );
      child.stdin?.end(sumsBytes);
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

/**
 * Signs `<dir>/SHA256SUMS` into `<dir>/SHA256SUMS.sig` with the release ed25519
 * SSH key and verifies the signature against `allowedSignersLine`.
 */
export const signAndVerifySums = async (input: {
  dir: string;
  sshPrivateKey: string;
  allowedSignersLine: string;
}): Promise<void> => {
  const scratch = await mkdtemp(join(tmpdir(), "purr-release-sign-"));
  try {
    const keyPath = join(scratch, "key");
    await writeFile(keyPath, `${input.sshPrivateKey.trimEnd()}\n`, { mode: 0o600 });

    const sumsPath = join(input.dir, "SHA256SUMS");
    const sigPath = join(input.dir, "SHA256SUMS.sig");
    await rm(sigPath, { force: true });

    await execFileAsync("ssh-keygen", [
      "-Y",
      "sign",
      "-f",
      keyPath,
      "-n",
      "purr-release",
      sumsPath,
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  await verifySumsSignature({ dir: input.dir, allowedSignersLine: input.allowedSignersLine });
};

/**
 * Verifies a prepared release directory end-to-end before upload: every
 * expected file exists, `latest.json` matches `package.json`'s version,
 * `SHA256SUMS.sig` verifies against `install.{sh,ps1}`, every platform file's
 * updater `.sig` is one the installed updater accepts for this version from the
 * key installed apps trust, and every file in `SHA256SUMS` matches its bytes.
 */
export const verifyPreparedReleaseDir = async (input: {
  root: string;
  dir: string;
  /** The updater public key installed apps trust (base64, as in tauri.conf.json). */
  updaterPublicKey: string;
}): Promise<{ version: string; files: string[] }> => {
  const { root, dir } = input;
  const version = await readPackageVersion(root);
  if (semver.valid(version) === null) {
    throw new Error(`package.json version is not valid semver: ${version}`);
  }
  const allowedSignersLine = await verifyInstallScriptsAllowedSigners(root);
  const files = releaseFiles(version);

  for (const name of files) {
    if (!existsSync(join(dir, name))) {
      throw new Error(`release directory is missing ${name}`);
    }
  }

  const latestJson: unknown = JSON.parse(await readFile(join(dir, "latest.json"), "utf8"));
  if (
    typeof latestJson !== "object" ||
    latestJson === null ||
    !("version" in latestJson) ||
    latestJson.version !== version
  ) {
    throw new Error(`latest.json version does not match package.json (${version})`);
  }

  await verifySumsSignature({ dir, allowedSignersLine });

  const sumsLines = (await readFile(join(dir, "SHA256SUMS"), "utf8"))
    .split("\n")
    .filter((line) => line.length > 0);
  const recordedHashes = new Map<string, string>();
  for (const line of sumsLines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match?.[1] || !match[2]) {
      throw new Error(`malformed SHA256SUMS line: ${line}`);
    }
    recordedHashes.set(match[2], match[1]);
  }
  for (const name of files) {
    if (name === "SHA256SUMS" || name === "SHA256SUMS.sig") continue;
    const expectedHash = recordedHashes.get(name);
    if (!expectedHash) {
      throw new Error(`SHA256SUMS has no entry for ${name}`);
    }
    const actualHash = sha256Hex(await readFile(join(dir, name)));
    if (actualHash !== expectedHash) {
      throw new Error(
        `checksum mismatch for ${name}: SHA256SUMS lists ${expectedHash}, file is ${actualHash}`,
      );
    }
  }

  // An update signed with any other key installs nowhere; Tauri only warns.
  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    const name = makeName(version);
    await verifyUpdaterSignature({
      path: join(dir, name),
      signature: await readFile(join(dir, `${name}.sig`), "utf8"),
      publicKey: input.updaterPublicKey,
      version,
    });
  }

  return { version, files };
};

/**
 * Completes a local release directory (`<dir>`) containing the three platform
 * artifacts and their `.sig` files: copies `install.sh` / `install.ps1`, writes
 * `latest.json` and `SHA256SUMS`, signs `SHA256SUMS.sig`, and runs
 * `verifyPreparedReleaseDir`. `pubDate` is the release commit's time, so the
 * output is byte-identical for the same artifacts (ed25519 signatures are
 * deterministic): a rerun finds the files it attached or uploaded before.
 */
export const prepareReleaseDir = async (input: {
  root: string;
  dir: string;
  sshPrivateKey: string;
  baseUrl?: string;
  pubDate: Date;
  updaterPublicKey: string;
}): Promise<{ version: string; files: string[] }> => {
  const { root, dir, sshPrivateKey, baseUrl, pubDate, updaterPublicKey } = input;
  const allowedSignersLine = await verifyInstallScriptsAllowedSigners(root);

  await copyFile(join(root, "install", "install.sh"), join(dir, "install.sh"));
  await copyFile(join(root, "install", "install.ps1"), join(dir, "install.ps1"));
  await copyFile(join(root, "EULA.md"), join(dir, "EULA.md"));

  await writeLatestJson(root, dir, baseUrl, pubDate);
  await writeSums(dir);
  await signAndVerifySums({ dir, sshPrivateKey, allowedSignersLine });

  return await verifyPreparedReleaseDir({ root, dir, updaterPublicKey });
};

type R2Request = (
  method: "GET" | "HEAD" | "PUT",
  key: string,
  body?: Uint8Array<ArrayBuffer>,
  extraHeaders?: Record<string, string>,
) => Promise<Response>;

/** Signed requests to one bucket; redirects are errors. */
const r2Requester = (
  r2: R2Config,
  doFetch: typeof globalThis.fetch = globalThis.fetch,
  clock: () => Date = () => new Date(),
): R2Request => {
  const origin = r2Origin(r2);
  return async (method, key, body, extraHeaders) => {
    const req = signR2Request({
      method,
      origin,
      bucket: r2.bucket,
      key,
      accessKeyId: r2.accessKeyId,
      secretAccessKey: r2.secretAccessKey,
      payloadSha256: body ? sha256Hex(body) : EMPTY_SHA256,
      ...(extraHeaders ? { extraHeaders } : {}),
      now: clock(),
    });
    return await doFetch(req.url, {
      method,
      headers: req.headers,
      ...(body ? { body } : {}),
      redirect: "error",
    });
  };
};

/**
 * The `v<version>/` objects already in R2. Any at all means publishing to R2
 * has begun for this version, so its bytes are fixed.
 */
export const r2VersionObjects = async (input: {
  version: string;
  r2: R2Config;
  fetch?: typeof globalThis.fetch;
}): Promise<string[]> => {
  const request = r2Requester(input.r2, input.fetch);
  const present: string[] = [];
  for (const name of releaseFiles(input.version)) {
    const key = `v${input.version}/${name}`;
    const res = await request("HEAD", key);
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`R2 HEAD ${key} failed with HTTP ${res.status}`);
    present.push(key);
  }
  return present;
};

/**
 * Uploads a prepared release directory (`<dir>`) to Cloudflare R2:
 * 1. Reads the live `latest.json`. This exact file means the release is
 *    already fully published (it is the last write), so nothing is written. A
 *    newer version, or this version from another build, is refused.
 * 2. `beforeWrite()`, then every `v<version>/<file>` with `If-None-Match: "*"`,
 *    so R2 refuses overwriting a versioned object. A `412` is accepted only
 *    when the stored object is byte-for-byte this file (an interrupted upload
 *    being finished); anything else is two builds of one version, refused.
 * 3. `beforeWrite()`, then reads `latest.json` again (refusing as in 1), writes
 *    `install.sh` and `install.ps1`, and LAST `latest.json` as a
 *    compare-and-swap on what it read (`If-Match` on the ETag, `If-None-Match:
 *    "*"` when absent), so it never moves backwards and a write that raced it
 *    fails instead of being rolled back.
 */
export const publishReleaseToR2 = async (input: {
  dir: string;
  version: string;
  files: readonly string[];
  r2: R2Config;
  /** Called before the first write and before the top-level writes; throws to stop. */
  beforeWrite?: () => Promise<void>;
  now?: () => Date;
  fetch?: typeof globalThis.fetch;
  onUpload?: (key: string, bytes: number) => void;
}): Promise<{ uploadedKeys: string[] }> => {
  if (semver.valid(input.version) === null) {
    throw new Error(`release version is not valid semver: ${input.version}`);
  }
  const tag = `v${input.version}`;
  const ours = sha256Hex(new Uint8Array(await readFile(join(input.dir, "latest.json"))));

  const request = r2Requester(input.r2, input.fetch, input.now);

  /** The live latest.json: absent, older (with its ETag), or exactly ours. */
  const readLive = async (): Promise<
    { state: "absent" } | { state: "older"; etag: string } | { state: "ours" }
  > => {
    const res = await request("GET", "latest.json");
    if (res.status === 404) return { state: "absent" };
    if (res.status !== 200) {
      throw new Error(`R2 GET latest.json failed with HTTP ${res.status}: ${await res.text()}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256Hex(bytes) === ours) return { state: "ours" };
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const live =
      typeof body === "object" && body !== null && "version" in body ? body.version : null;
    if (typeof live !== "string" || semver.valid(live) === null) {
      throw new Error("existing latest.json in R2 has an unreadable or non-semver version");
    }
    if (!semver.gt(input.version, live)) {
      throw new Error(
        `R2's latest.json is v${live}; refusing to replace it with ${tag} (another build of the same version, or a downgrade)`,
      );
    }
    const etag = res.headers.get("etag");
    if (!etag) throw new Error("R2 returned latest.json without an ETag; cannot swap it safely");
    return { state: "older", etag };
  };

  const uploadedKeys: string[] = [];
  const put = async (
    key: string,
    name: string,
    cacheControl: string,
    condition: Record<string, string>,
  ): Promise<Response> => {
    const bytes = new Uint8Array(await readFile(join(input.dir, name)));
    const res = await request("PUT", key, bytes, {
      "cache-control": cacheControl,
      "content-type": contentTypeForReleaseFile(name),
      ...condition,
    });
    if (res.ok) {
      uploadedKeys.push(key);
      input.onUpload?.(key, bytes.byteLength);
    }
    return res;
  };

  // 1.
  if ((await readLive()).state === "ours") return { uploadedKeys };

  // 2.
  await input.beforeWrite?.();
  for (const name of input.files) {
    const key = `${tag}/${name}`;
    const res = await put(key, name, IMMUTABLE_CACHE_CONTROL, { "if-none-match": "*" });
    if (res.ok) continue;
    if (res.status !== 412) throw await putFailed(key, res);
    const existing = await request("GET", key);
    if (!existing.ok) {
      throw new Error(`R2 PUT ${key} returned 412 and GET failed with HTTP ${existing.status}`);
    }
    const stored = sha256Hex(new Uint8Array(await existing.arrayBuffer()));
    const local = sha256Hex(new Uint8Array(await readFile(join(input.dir, name))));
    if (stored !== local) {
      throw new Error(
        `${key} already exists in R2 with a different sha256 (${stored} != ${local}); bump the version rather than mixing two builds`,
      );
    }
  }

  // 3.
  await input.beforeWrite?.();
  const live = await readLive();
  if (live.state === "ours") return { uploadedKeys };
  for (const name of TOP_LEVEL_FILES.filter((n) => n !== "latest.json")) {
    const res = await put(name, name, POINTER_CACHE_CONTROL, {});
    if (!res.ok) throw await putFailed(name, res);
  }
  const res = await put(
    "latest.json",
    "latest.json",
    POINTER_CACHE_CONTROL,
    live.state === "absent" ? { "if-none-match": "*" } : { "if-match": live.etag },
  );
  if (res.status === 412) {
    throw new Error(`latest.json in R2 changed while ${tag} was publishing; it was not replaced`);
  }
  if (!res.ok) throw await putFailed("latest.json", res);
  return { uploadedKeys };
};
