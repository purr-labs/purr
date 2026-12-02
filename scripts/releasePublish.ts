// Pure release preparation, SSH signing/verification, git precondition checks,
// and Cloudflare R2 (S3 SigV4) upload logic. Uses `node:` APIs and injectable
// `fetch` so the server test suite (`test/releasePublish.test.ts`) exercises
// signing, ordering, conditional writes, monotonic version checks, and git
// guards without touching the network.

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
  /** Optional custom S3 endpoint override for local testing (must be https://). */
  endpoint?: string;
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

const r2Origin = (config: R2Config): URL => {
  if (!config.endpoint && !/^[a-zA-Z0-9-]+$/.test(config.accountId.trim())) {
    throw new Error(
      `R2_ACCOUNT_ID must be a Cloudflare account identifier, not a URL: ${config.accountId}`,
    );
  }
  const raw = (config.endpoint ?? `https://${config.accountId.trim()}.r2.cloudflarestorage.com`)
    .trim()
    .replace(/\/+$/, "");
  if (!raw.startsWith("https://")) {
    throw new Error(`R2 endpoint must start with https://: ${raw}`);
  }
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("R2 endpoint must not contain credentials");
  }
  return parsed;
};

/**
 * Canonical lists of versioned objects (`vX.Y.Z/<name>`, with `latest.json`
 * last as the completion marker for `vX.Y.Z/`) and top-level pointer objects
 * (`<name>`).
 */
export const releaseFileLists = (
  version: string,
): { versionFiles: string[]; pointerFiles: string[] } => {
  const platformNames = Object.values(UPDATER_PLATFORMS).map((fn) => fn(version));
  return {
    versionFiles: [
      ...platformNames.flatMap((name) => [name, `${name}.sig`]),
      "install.sh",
      "install.ps1",
      "EULA.md",
      "SHA256SUMS",
      "SHA256SUMS.sig",
      "latest.json",
    ],
    pointerFiles: ["latest.json", "install.sh", "install.ps1", "latest.txt"],
  };
};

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
  const basePath = origin.pathname.replace(/\/+$/, "");
  const encodedKey = key.split("/").map(rfc3986Encode).join("/");
  const canonicalUri = `${basePath}/${rfc3986Encode(bucket)}/${encodedKey}`;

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
 * Verifies git preconditions before publishing a release to R2: `version` is
 * valid strict semver and the working tree has no uncommitted or untracked
 * changes. Which commit may be published is decided by the release's GitHub
 * identity (scripts/releaseGitHub.ts), not by local tags.
 */
export const verifyGitReleasePreconditions = async (
  root: string,
  version: string,
): Promise<void> => {
  if (semver.valid(version) === null) {
    throw new Error(`package.json version is not valid semver: ${version}`);
  }
  const { stdout: statusOut } = await execFileAsync(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    { cwd: root },
  );
  if (statusOut.trim() !== "") {
    throw new Error(
      `working tree has uncommitted changes; commit and push before publishing v${version}:\n${statusOut.trim()}`,
    );
  }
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
 * expected file exists, `latest.json` and `latest.txt` match `package.json`'s
 * version, `SHA256SUMS.sig` verifies against `install.{sh,ps1}`, every
 * platform file's updater `.sig` verifies against the key installed apps trust,
 * and every file in `SHA256SUMS` matches its actual bytes on disk.
 */
export const verifyPreparedReleaseDir = async (input: {
  root: string;
  dir: string;
  /** The updater public key installed apps trust (base64, as in tauri.conf.json). */
  updaterPublicKey: string;
}): Promise<{ version: string; versionFiles: string[]; pointerFiles: string[] }> => {
  const { root, dir } = input;
  const version = await readPackageVersion(root);
  if (semver.valid(version) === null) {
    throw new Error(`package.json version is not valid semver: ${version}`);
  }
  const allowedSignersLine = await verifyInstallScriptsAllowedSigners(root);
  const { versionFiles, pointerFiles } = releaseFileLists(version);

  for (const name of new Set([...versionFiles, ...pointerFiles])) {
    if (!existsSync(join(dir, name))) {
      throw new Error(`release directory is missing ${name}`);
    }
  }

  const latestTxt = (await readFile(join(dir, "latest.txt"), "utf8")).trim();
  if (latestTxt !== `v${version}`) {
    throw new Error(`latest.txt has '${latestTxt}', expected 'v${version}'`);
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
  for (const name of versionFiles) {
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
    });
  }

  return { version, versionFiles, pointerFiles };
};

/**
 * Completes a local release directory (`<dir>`) containing the three platform
 * artifacts and their `.sig` files: copies `install.sh` / `install.ps1`, writes
 * `latest.json`, `SHA256SUMS` and `latest.txt`, signs `SHA256SUMS.sig`, and
 * runs `verifyPreparedReleaseDir`. With a fixed `pubDate` the output is
 * byte-identical for the same artifacts (ed25519 signatures are
 * deterministic), which is what lets a rerun publish resume in R2.
 */
export const prepareReleaseDir = async (input: {
  root: string;
  dir: string;
  sshPrivateKey: string;
  baseUrl?: string;
  pubDate?: Date;
  updaterPublicKey: string;
}): Promise<{ version: string; versionFiles: string[]; pointerFiles: string[] }> => {
  const { root, dir, sshPrivateKey, baseUrl, pubDate, updaterPublicKey } = input;
  const allowedSignersLine = await verifyInstallScriptsAllowedSigners(root);

  await copyFile(join(root, "install", "install.sh"), join(dir, "install.sh"));
  await copyFile(join(root, "install", "install.ps1"), join(dir, "install.ps1"));
  await copyFile(join(root, "EULA.md"), join(dir, "EULA.md"));

  await writeLatestJson(root, dir, baseUrl, pubDate);
  await writeSums(root, dir);
  await signAndVerifySums({ dir, sshPrivateKey, allowedSignersLine });

  return await verifyPreparedReleaseDir({ root, dir, updaterPublicKey });
};

/**
 * Uploads a prepared release directory (`<dir>`) to Cloudflare R2 with strict
 * write-once and monotonic-version guarantees:
 * 1. Reads current `latest.json` in R2 (if any) and requires `semver.gt(version, current)`
 *    so a release can never overwrite the current version or downgrade `latest`.
 * 2. Probes `HEAD v<version>/latest.json` and refuses if `v<version>` was already completed.
 *    Both checks let one case through: R2 already holds this exact `latest.json`
 *    byte-for-byte. That is a rerun of a publish that died partway (or finished),
 *    so it resumes: write-once uploads verify byte-identity (3) and the pointers
 *    are written again. Any other `latest.json` for this version is a different
 *    build and is refused.
 * 3. Sends `If-None-Match: "*"` on every `PUT v<version>/<file>` so R2 atomically
 *    refuses overwriting any versioned object. If an interrupted upload is retried,
 *    a `412` is accepted only when the existing R2 object's SHA-256 matches byte-for-byte.
 * 4. Flips the top-level pointers last with `Cache-Control: no-cache` so partial
 *    releases are never exposed: `latest.json` first, as a compare-and-swap
 *    against a fresh read (never moving it backwards), then `install.sh`,
 *    `install.ps1` and `latest.txt`.
 */
export const publishReleaseToR2 = async (input: {
  dir: string;
  version: string;
  versionFiles: readonly string[];
  pointerFiles: readonly string[];
  r2: R2Config;
  now?: () => Date;
  fetch?: typeof globalThis.fetch;
  onUpload?: (key: string, bytes: number) => void;
}): Promise<{ uploadedKeys: string[] }> => {
  if (semver.valid(input.version) === null) {
    throw new Error(`release version is not valid semver: ${input.version}`);
  }
  const doFetch = input.fetch ?? globalThis.fetch;
  const clock = input.now ?? (() => new Date());
  const origin = r2Origin(input.r2);
  const tag = `v${input.version}`;

  const getObject = async (key: string): Promise<Response> => {
    const req = signR2Request({
      method: "GET",
      origin,
      bucket: input.r2.bucket,
      key,
      accessKeyId: input.r2.accessKeyId,
      secretAccessKey: input.r2.secretAccessKey,
      payloadSha256: EMPTY_SHA256,
      now: clock(),
    });
    return await doFetch(req.url, {
      method: "GET",
      headers: req.headers,
      redirect: "error",
    });
  };

  // A rerun of this exact release resumes; see the doc comment above.
  const isThisRelease = async (r2Bytes: ArrayBuffer): Promise<boolean> =>
    sha256Hex(new Uint8Array(r2Bytes)) ===
    sha256Hex(new Uint8Array(await readFile(join(input.dir, "latest.json"))));

  // What the live top-level latest.json means for this release: absent, an
  // older release (with its ETag, for the swap in step 4), or this exact
  // release (a rerun). A newer release, or this version from another build,
  // is refused.
  type Live = { state: "absent" } | { state: "older"; etag: string } | { state: "same" };
  const readLiveLatest = async (): Promise<Live> => {
    const res = await getObject("latest.json");
    if (res.status === 404) return { state: "absent" };
    if (res.status !== 200) {
      throw new Error(`R2 GET latest.json failed with HTTP ${res.status}: ${await res.text()}`);
    }
    const bytes = await res.arrayBuffer();
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const currentVersion =
      typeof body === "object" &&
      body !== null &&
      "version" in body &&
      typeof body.version === "string"
        ? body.version.trim()
        : null;
    if (!currentVersion || semver.valid(currentVersion) === null) {
      throw new Error("existing latest.json in R2 has an unreadable or non-semver version");
    }
    if (semver.eq(input.version, currentVersion)) {
      if (!(await isThisRelease(bytes))) {
        throw new Error(
          `release ${tag} is already published in R2 bucket ${input.r2.bucket}; bump version in package.json and desktop/Cargo.toml`,
        );
      }
      return { state: "same" };
    }
    if (!semver.gt(input.version, currentVersion)) {
      throw new Error(
        `refusing to downgrade latest release in R2 bucket ${input.r2.bucket} from v${currentVersion} to ${tag}; bump version above v${currentVersion}`,
      );
    }
    return { state: "older", etag: res.headers.get("etag") ?? "" };
  };

  // 1. Monotonic check against top-level `latest.json`: prevents re-publishing or downgrading `latest`.
  const resuming = (await readLiveLatest()).state === "same";

  // 2. Completion marker check on `v<version>/latest.json` (uploaded last among versionFiles).
  const markerKey = `${tag}/latest.json`;
  const headReq = signR2Request({
    method: "HEAD",
    origin,
    bucket: input.r2.bucket,
    key: markerKey,
    accessKeyId: input.r2.accessKeyId,
    secretAccessKey: input.r2.secretAccessKey,
    payloadSha256: EMPTY_SHA256,
    now: clock(),
  });
  const headRes = await doFetch(headReq.url, {
    method: "HEAD",
    headers: headReq.headers,
    redirect: "error",
  });
  const markerIsThisRelease = async (): Promise<boolean> => {
    const marker = await getObject(markerKey);
    return marker.ok && (await isThisRelease(await marker.arrayBuffer()));
  };
  if (headRes.status === 200 && !resuming && !(await markerIsThisRelease())) {
    throw new Error(
      `release ${tag} already exists in R2 bucket ${input.r2.bucket}; bump version in package.json and desktop/Cargo.toml`,
    );
  }
  if (headRes.status !== 200 && headRes.status !== 404) {
    throw new Error(
      `R2 HEAD ${markerKey} failed with HTTP ${headRes.status}: ${await headRes.text()}`,
    );
  }

  const uploadedKeys: string[] = [];
  const putObject = async (
    key: string,
    localName: string,
    cacheControl: string,
    condition: "write-once" | "unconditional" | { ifMatch: string } | { ifAbsent: true },
  ): Promise<void> => {
    const writeOnce = condition === "write-once";
    const bytes = new Uint8Array(await readFile(join(input.dir, localName)));
    const payloadSha256 = sha256Hex(bytes);
    const contentType = contentTypeForReleaseFile(localName);
    const putReq = signR2Request({
      method: "PUT",
      origin,
      bucket: input.r2.bucket,
      key,
      accessKeyId: input.r2.accessKeyId,
      secretAccessKey: input.r2.secretAccessKey,
      payloadSha256,
      extraHeaders: {
        "cache-control": cacheControl,
        "content-type": contentType,
        ...(writeOnce || (typeof condition === "object" && "ifAbsent" in condition)
          ? { "if-none-match": "*" }
          : {}),
        ...(typeof condition === "object" && "ifMatch" in condition
          ? { "if-match": condition.ifMatch }
          : {}),
      },
      now: clock(),
    });
    const res = await doFetch(putReq.url, {
      method: "PUT",
      headers: putReq.headers,
      body: bytes,
      redirect: "error",
    });
    if (writeOnce && res.status === 412) {
      // An earlier upload of this unpublished version died partway. Resume ONLY
      // if the bytes already stored in R2 match our file's SHA-256 identically.
      const existing = await getObject(key);
      if (!existing.ok) {
        throw new Error(
          `R2 PUT ${key} returned 412 (object exists) and GET verification failed with HTTP ${existing.status}`,
        );
      }
      const existingSha256 = sha256Hex(new Uint8Array(await existing.arrayBuffer()));
      if (existingSha256 !== payloadSha256) {
        throw new Error(
          `${key} already exists in R2 with a different sha256 (${existingSha256} != ${payloadSha256}); bump version rather than mixing two builds`,
        );
      }
      return;
    }
    if (typeof condition === "object" && res.status === 412) {
      throw new Error(
        `${key} in R2 changed while ${tag} was publishing; nothing was flipped, rerun the publish`,
      );
    }
    if (!res.ok) {
      throw new Error(`R2 PUT ${key} failed with HTTP ${res.status}: ${await res.text()}`);
    }
    uploadedKeys.push(key);
    input.onUpload?.(key, bytes.byteLength);
  };

  // 3. Upload immutable `v<version>/*` files with `If-None-Match: "*"`.
  for (const name of input.versionFiles) {
    await putObject(`${tag}/${name}`, name, IMMUTABLE_CACHE_CONTROL, "write-once");
  }

  // 4. Flip the pointers, latest.json first and as one compare-and-swap: it is
  //    read again here, and written only if it is still what was read (If-Match
  //    on its ETag, or If-None-Match when absent), so a release published
  //    meanwhile is never rolled back and nothing else flips. The others follow;
  //    a crash between them is finished by rerunning (this exact latest.json
  //    then counts as "same" and the pointers are written again).
  if (input.pointerFiles.includes("latest.json")) {
    const live = await readLiveLatest();
    if (live.state === "older" && live.etag === "") {
      throw new Error("R2 returned latest.json without an ETag; cannot swap it safely");
    }
    if (live.state !== "same") {
      await putObject(
        "latest.json",
        "latest.json",
        POINTER_CACHE_CONTROL,
        live.state === "absent" ? { ifAbsent: true } : { ifMatch: live.etag },
      );
    }
  }
  for (const name of input.pointerFiles.filter((n) => n !== "latest.json")) {
    await putObject(name, name, POINTER_CACHE_CONTROL, "unconditional");
  }

  return { uploadedKeys };
};
