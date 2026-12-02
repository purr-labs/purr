import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { RELEASES_BASE_URL } from "@purr/constants";
import { UPDATER_PLATFORMS } from "../scripts/latestJson.ts";
import {
  contentTypeForReleaseFile,
  prepareReleaseDir,
  publishReleaseToR2,
  releaseFileLists,
  sha256Hex,
  signR2Request,
  verifyGitReleasePreconditions,
  verifyPreparedReleaseDir,
} from "../scripts/releasePublish.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  OTHER_UPDATER_PUBKEY,
  SIGNED_PAYLOAD,
  SIGNED_PAYLOAD_SIG,
  TEST_UPDATER_PUBKEY,
} from "./helpers/updaterSigning.ts";

const TEST_R2 = {
  accountId: "acct123",
  bucket: "purr-releases",
  accessKeyId: "AKIA_TEST",
  secretAccessKey: "SECRET_TEST",
} as const;

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const existingMarkerFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = urlOf(input);
  if (init?.method === "GET" && url.endsWith("/latest.json")) {
    return Promise.resolve(new Response(null, { status: 404 }));
  }
  return Promise.resolve(new Response(null, { status: 200 }));
};

const makeTestCheckout = (root: string, version: string, allowedSigners: string): void => {
  mkdirSync(join(root, "install"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "purr", version }));
  writeFileSync(
    join(root, "install", "install.sh"),
    `#!/bin/sh\nALLOWED_SIGNERS='${allowedSigners}'\n`,
  );
  writeFileSync(join(root, "install", "install.ps1"), `$AllowedSigners = '${allowedSigners}'\n`);
  writeFileSync(join(root, "EULA.md"), "# Test EULA\n");
};

const generateThrowawaySshKey = (
  dir: string,
): { privateKey: string; allowedSignersLine: string } => {
  const keyFile = join(dir, "release_ed25519");
  execFileSync("ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-C",
    "purr-release",
    "-f",
    keyFile,
  ]);
  const privateKey = readFileSync(keyFile, "utf8");
  const pubParts = readFileSync(`${keyFile}.pub`, "utf8").trim().split(/\s+/);
  const allowedSignersLine = `purr-release namespaces="purr-release" ${pubParts[0]} ${pubParts[1]}`;
  return { privateKey, allowedSignersLine };
};

void test("prepareReleaseDir writes latest.json, latest.txt, and a verified SHA256SUMS.sig", async (t) => {
  const scratch = tmpDir(t, "purr-release-prep-");
  const root = join(scratch, "repo");
  const releaseDir = join(scratch, "release");
  mkdirSync(releaseDir, { recursive: true });

  const { privateKey, allowedSignersLine } = generateThrowawaySshKey(scratch);
  makeTestCheckout(root, "0.9.0", allowedSignersLine);

  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    const name = makeName("0.9.0");
    writeFileSync(join(releaseDir, name), SIGNED_PAYLOAD);
    writeFileSync(join(releaseDir, `${name}.sig`), SIGNED_PAYLOAD_SIG);
  }

  const prepared = await prepareReleaseDir({
    root,
    dir: releaseDir,
    sshPrivateKey: privateKey,
    updaterPublicKey: TEST_UPDATER_PUBKEY,
  });

  assert.equal(prepared.version, "0.9.0");
  assert.equal(readFileSync(join(releaseDir, "latest.txt"), "utf8"), "v0.9.0\n");

  const latestJson: unknown = JSON.parse(readFileSync(join(releaseDir, "latest.json"), "utf8"));
  assert.ok(typeof latestJson === "object" && latestJson !== null && "platforms" in latestJson);
  const platforms: unknown = latestJson.platforms;
  assert.ok(typeof platforms === "object" && platforms !== null);
  assert.deepEqual(Reflect.get(platforms, "darwin-aarch64-app"), {
    signature: SIGNED_PAYLOAD_SIG,
    url: `${RELEASES_BASE_URL}/v0.9.0/purr-0.9.0-darwin-arm64.app.tar.gz`,
  });

  const sums = readFileSync(join(releaseDir, "SHA256SUMS"), "utf8");
  assert.match(sums, /purr-0\.9\.0-darwin-arm64\.app\.tar\.gz\n/);
  assert.match(sums, /install\.sh\n/);
  assert.match(sums, /EULA\.md\n/);
  assert.doesNotMatch(sums, /SHA256SUMS/);
  assert.doesNotMatch(sums, /latest\.txt/);
});

void test("prepareReleaseDir with a fixed pubDate writes byte-identical files on a rerun", async (t) => {
  const scratch = tmpDir(t, "purr-release-reprep-");
  const root = join(scratch, "repo");
  const releaseDir = join(scratch, "release");
  mkdirSync(releaseDir, { recursive: true });

  const { privateKey, allowedSignersLine } = generateThrowawaySshKey(scratch);
  makeTestCheckout(root, "0.9.0", allowedSignersLine);
  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    const name = makeName("0.9.0");
    writeFileSync(join(releaseDir, name), SIGNED_PAYLOAD);
    writeFileSync(join(releaseDir, `${name}.sig`), SIGNED_PAYLOAD_SIG);
  }

  const pubDate = new Date("2026-12-01T10:00:00Z");
  const generated = ["latest.json", "SHA256SUMS", "SHA256SUMS.sig", "latest.txt"];
  await prepareReleaseDir({
    root,
    dir: releaseDir,
    sshPrivateKey: privateKey,
    pubDate,
    updaterPublicKey: TEST_UPDATER_PUBKEY,
  });
  const first = generated.map((name) => readFileSync(join(releaseDir, name), "utf8"));
  await prepareReleaseDir({
    root,
    dir: releaseDir,
    sshPrivateKey: privateKey,
    pubDate,
    updaterPublicKey: TEST_UPDATER_PUBKEY,
  });
  const second = generated.map((name) => readFileSync(join(releaseDir, name), "utf8"));

  assert.deepEqual(second, first);
  assert.match(first[0] ?? "", /"pub_date": "2026-12-01T10:00:00\.000Z"/);
});

void test("prepareReleaseDir refuses a key that does not match install.sh's allowed_signers", async (t) => {
  const scratch = tmpDir(t, "purr-release-badkey-");
  const root = join(scratch, "repo");
  const releaseDir = join(scratch, "release");
  mkdirSync(join(scratch, "k1"), { recursive: true });
  mkdirSync(join(scratch, "k2"), { recursive: true });
  mkdirSync(releaseDir, { recursive: true });

  const key1 = generateThrowawaySshKey(join(scratch, "k1"));
  const key2 = generateThrowawaySshKey(join(scratch, "k2"));
  makeTestCheckout(root, "0.9.0", key1.allowedSignersLine);

  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    const name = makeName("0.9.0");
    writeFileSync(join(releaseDir, name), SIGNED_PAYLOAD);
    writeFileSync(join(releaseDir, `${name}.sig`), SIGNED_PAYLOAD_SIG);
  }

  await assert.rejects(
    () =>
      prepareReleaseDir({
        root,
        dir: releaseDir,
        sshPrivateKey: key2.privateKey,
        updaterPublicKey: TEST_UPDATER_PUBKEY,
      }),
    /failed verification/,
  );
});

void test("prepareReleaseDir refuses updates signed by another key than installed apps trust", async (t) => {
  const scratch = tmpDir(t, "purr-release-updater-key-");
  const root = join(scratch, "repo");
  const releaseDir = join(scratch, "release");
  mkdirSync(releaseDir, { recursive: true });

  const { privateKey, allowedSignersLine } = generateThrowawaySshKey(scratch);
  makeTestCheckout(root, "0.9.0", allowedSignersLine);
  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    const name = makeName("0.9.0");
    writeFileSync(join(releaseDir, name), SIGNED_PAYLOAD);
    writeFileSync(join(releaseDir, `${name}.sig`), SIGNED_PAYLOAD_SIG);
  }

  await assert.rejects(
    () =>
      prepareReleaseDir({
        root,
        dir: releaseDir,
        sshPrivateKey: privateKey,
        updaterPublicKey: OTHER_UPDATER_PUBKEY,
      }),
    /signed by updater key 45080CCAAE722E8D, but installed apps trust 02F9290EABC4B23B/,
  );
});

void test("publishReleaseToR2 enforces monotonic semver, sends If-None-Match: * on vX.Y.Z/*, and flips no-cache pointers last", async (t) => {
  const dir = tmpDir(t, "purr-r2-upload-");
  writeFileSync(join(dir, "purr-0.9.0-linux-x64.AppImage"), "elf-bytes");
  writeFileSync(join(dir, "SHA256SUMS"), "abc  purr-0.9.0-linux-x64.AppImage\n");
  writeFileSync(join(dir, "latest.json"), '{"version":"0.9.0"}\n');
  writeFileSync(join(dir, "latest.txt"), "v0.9.0\n");

  const calls: Array<{
    method: string;
    url: string;
    headers: Record<string, string>;
    redirect: RequestRedirect | undefined;
  }> = [];

  const fakeFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input);
    const headers: Record<string, string> = {};
    if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      Object.assign(headers, init.headers);
    }
    calls.push({
      method: init?.method ?? "GET",
      url,
      headers,
      redirect: init?.redirect,
    });
    if (init?.method === "GET" && url.endsWith("/purr-releases/latest.json")) {
      return Promise.resolve(
        new Response('{"version":"0.8.0"}', { status: 200, headers: { etag: '"live-0.8.0"' } }),
      );
    }
    if (init?.method === "HEAD") {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    return Promise.resolve(new Response("", { status: 200 }));
  };

  const result = await publishReleaseToR2({
    dir,
    version: "0.9.0",
    versionFiles: ["purr-0.9.0-linux-x64.AppImage", "SHA256SUMS", "latest.json"],
    pointerFiles: ["latest.json", "latest.txt"],
    r2: TEST_R2,
    now: () => new Date("2026-11-16T12:00:00Z"),
    fetch: fakeFetch,
  });

  assert.deepEqual(result.uploadedKeys, [
    "v0.9.0/purr-0.9.0-linux-x64.AppImage",
    "v0.9.0/SHA256SUMS",
    "v0.9.0/latest.json",
    "latest.json",
    "latest.txt",
  ]);

  assert.equal(calls.length, 8);
  // 0: GET latest.json (monotonic version guard)
  assert.equal(calls[0]?.method, "GET");
  assert.equal(calls[0]?.url, "https://acct123.r2.cloudflarestorage.com/purr-releases/latest.json");
  // 1: HEAD v0.9.0/latest.json (version completion marker)
  assert.equal(calls[1]?.method, "HEAD");
  assert.equal(
    calls[1]?.url,
    "https://acct123.r2.cloudflarestorage.com/purr-releases/v0.9.0/latest.json",
  );
  for (const call of calls) {
    assert.equal(call.redirect, "error");
    assert.match(
      call.headers.authorization ?? "",
      /^AWS4-HMAC-SHA256 Credential=AKIA_TEST\/20261116\/auto\/s3\/aws4_request,/,
    );
  }

  // Versioned uploads carry immutable Cache-Control, If-None-Match: *, and exact payload SHA-256.
  for (const idx of [2, 3, 4]) {
    assert.equal(calls[idx]?.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(calls[idx]?.headers["if-none-match"], "*");
  }
  assert.equal(calls[2]?.headers["x-amz-content-sha256"], sha256Hex("elf-bytes"));

  // Pointers run last with Cache-Control: no-cache. latest.json is read again
  // and swapped only if still what was read (If-Match on its ETag).
  assert.equal(calls[5]?.method, "GET");
  assert.equal(calls[5]?.url, "https://acct123.r2.cloudflarestorage.com/purr-releases/latest.json");
  assert.equal(calls[6]?.method, "PUT");
  assert.equal(calls[6]?.url, "https://acct123.r2.cloudflarestorage.com/purr-releases/latest.json");
  assert.equal(calls[6]?.headers["cache-control"], "no-cache");
  assert.equal(calls[6]?.headers["if-match"], '"live-0.8.0"');
  assert.equal(calls[6]?.headers["if-none-match"], undefined);
  assert.equal(calls[6]?.headers["content-type"], "application/json; charset=utf-8");

  assert.equal(calls[7]?.url, "https://acct123.r2.cloudflarestorage.com/purr-releases/latest.txt");
  assert.equal(calls[7]?.headers["cache-control"], "no-cache");
  assert.equal(calls[7]?.headers["if-none-match"], undefined);
  assert.equal(calls[7]?.headers["if-match"], undefined);
});

void test("publishReleaseToR2 refuses equal versions, downgrades, and existing vX.Y.Z markers", async (t) => {
  const dir = tmpDir(t, "purr-r2-guards-");
  writeFileSync(join(dir, "latest.txt"), "v0.9.0\n");
  writeFileSync(join(dir, "latest.json"), '{"version":"0.9.0","pub_date":"another build"}');

  // 1. Same version as live latest.json, from another build
  await assert.rejects(
    () =>
      publishReleaseToR2({
        dir,
        version: "0.9.0",
        versionFiles: [],
        pointerFiles: ["latest.txt"],
        r2: TEST_R2,
        fetch: () => Promise.resolve(new Response('{"version":"0.9.0"}', { status: 200 })),
      }),
    /already published in R2 bucket purr-releases/,
  );

  // 2. Downgrade below live latest.json (e.g. publishing 0.8.5 when 0.9.0 is live)
  await assert.rejects(
    () =>
      publishReleaseToR2({
        dir,
        version: "0.8.5",
        versionFiles: [],
        pointerFiles: ["latest.txt"],
        r2: TEST_R2,
        fetch: () => Promise.resolve(new Response('{"version":"0.9.0"}', { status: 200 })),
      }),
    /refusing to downgrade latest release.*from v0\.9\.0 to v0\.8\.5/,
  );

  // 3. Existing vX.Y.Z/latest.json marker of another build, even if top-level latest.json returned 404
  await assert.rejects(
    () =>
      publishReleaseToR2({
        dir,
        version: "0.9.0",
        versionFiles: [],
        pointerFiles: ["latest.txt"],
        r2: TEST_R2,
        fetch: existingMarkerFetch,
      }),
    /already exists in R2 bucket purr-releases/,
  );
});

void test("publishReleaseToR2 reruns a publish of byte-identical latest.json instead of refusing it", async (t) => {
  const dir = tmpDir(t, "purr-r2-rerun-");
  const manifest = '{"version":"0.9.0","pub_date":"2026-12-01T10:00:00.000Z"}\n';
  writeFileSync(join(dir, "purr-0.9.0-linux-x64.AppImage"), "identical-bytes");
  writeFileSync(join(dir, "latest.json"), manifest);
  writeFileSync(join(dir, "latest.txt"), "v0.9.0\n");

  // R2 holds every versioned object; `latest` is either already flipped or
  // still on the previous release (the run died between the two steps).
  for (const [liveLatest, flipped] of [
    [manifest, ["latest.txt"]],
    ['{"version":"0.8.0"}', ["latest.json", "latest.txt"]],
  ] as const) {
    const result = await publishReleaseToR2({
      dir,
      version: "0.9.0",
      versionFiles: ["purr-0.9.0-linux-x64.AppImage", "latest.json"],
      pointerFiles: ["latest.json", "latest.txt"],
      r2: TEST_R2,
      fetch: (input, init) => {
        const url = urlOf(input);
        if (init?.method === "GET" && url.endsWith("/purr-releases/latest.json")) {
          return Promise.resolve(
            new Response(liveLatest, { status: 200, headers: { etag: '"e"' } }),
          );
        }
        if (init?.method === "HEAD") {
          return Promise.resolve(new Response(null, { status: 200 }));
        }
        if (init?.method === "PUT" && url.includes("/v0.9.0/")) {
          return Promise.resolve(new Response(null, { status: 412 }));
        }
        if (init?.method === "GET" && url.endsWith("/v0.9.0/latest.json")) {
          return Promise.resolve(new Response(manifest, { status: 200 }));
        }
        if (init?.method === "GET" && url.includes("/v0.9.0/")) {
          return Promise.resolve(new Response("identical-bytes", { status: 200 }));
        }
        return Promise.resolve(new Response("", { status: 200 }));
      },
    });
    assert.deepEqual(result.uploadedKeys, flipped);
  }
});

void test("publishReleaseToR2 never moves latest.json backwards: a newer release or a concurrent write stops the flip", async (t) => {
  const dir = tmpDir(t, "purr-r2-swap-");
  writeFileSync(join(dir, "purr-0.9.0-linux-x64.AppImage"), "bytes");
  writeFileSync(join(dir, "latest.json"), '{"version":"0.9.0"}\n');
  writeFileSync(join(dir, "latest.txt"), "v0.9.0\n");

  const run = (onSecondRead: string, latestPut: number): Promise<unknown> => {
    let reads = 0;
    const puts: string[] = [];
    return publishReleaseToR2({
      dir,
      version: "0.9.0",
      versionFiles: ["purr-0.9.0-linux-x64.AppImage"],
      pointerFiles: ["latest.json", "latest.txt"],
      r2: TEST_R2,
      fetch: (input, init) => {
        const url = urlOf(input);
        if (init?.method === "GET" && url.endsWith("/purr-releases/latest.json")) {
          reads += 1;
          const body = reads === 1 ? '{"version":"0.8.0"}' : onSecondRead;
          return Promise.resolve(
            new Response(body, { status: 200, headers: { etag: `"${reads}"` } }),
          );
        }
        if (init?.method === "HEAD") return Promise.resolve(new Response(null, { status: 404 }));
        if (init?.method === "PUT") {
          puts.push(url);
          if (url.endsWith("/purr-releases/latest.txt")) {
            throw new Error("latest.txt flipped after latest.json was refused");
          }
          if (url.endsWith("/purr-releases/latest.json")) {
            return Promise.resolve(new Response(null, { status: latestPut }));
          }
        }
        return Promise.resolve(new Response("", { status: 200 }));
      },
    });
  };

  // Another release (0.9.1) went live while this one uploaded.
  await assert.rejects(
    () => run('{"version":"0.9.1"}', 200),
    /refusing to downgrade latest release in R2 bucket purr-releases from v0\.9\.1 to v0\.9\.0/,
  );
  // latest.json changed between the read and the swap.
  await assert.rejects(
    () => run('{"version":"0.8.0"}', 412),
    /latest\.json in R2 changed while v0\.9\.0 was publishing; nothing was flipped/,
  );
});

void test("publishReleaseToR2 resumes an interrupted partial upload only when existing object SHA-256 matches byte-for-byte", async (t) => {
  const dir = tmpDir(t, "purr-r2-resume-");
  writeFileSync(join(dir, "purr-0.9.0-linux-x64.AppImage"), "identical-bytes");
  writeFileSync(join(dir, "latest.txt"), "v0.9.0\n");

  // Matching SHA-256 on 412 resumes cleanly:
  const resumed = await publishReleaseToR2({
    dir,
    version: "0.9.0",
    versionFiles: ["purr-0.9.0-linux-x64.AppImage"],
    pointerFiles: ["latest.txt"],
    r2: TEST_R2,
    fetch: (input, init) => {
      const url = urlOf(input);
      if (init?.method === "GET" && url.endsWith("/purr-releases/latest.json")) {
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      if (init?.method === "HEAD") {
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      if (init?.method === "PUT" && url.includes("/v0.9.0/")) {
        return Promise.resolve(new Response(null, { status: 412 }));
      }
      if (init?.method === "GET" && url.includes("/v0.9.0/")) {
        return Promise.resolve(new Response("identical-bytes", { status: 200 }));
      }
      return Promise.resolve(new Response("", { status: 200 }));
    },
  });
  assert.deepEqual(resumed.uploadedKeys, ["latest.txt"]);

  // Different SHA-256 on 412 aborts rather than mixing two builds:
  await assert.rejects(
    () =>
      publishReleaseToR2({
        dir,
        version: "0.9.0",
        versionFiles: ["purr-0.9.0-linux-x64.AppImage"],
        pointerFiles: ["latest.txt"],
        r2: TEST_R2,
        fetch: (input, init) => {
          const url = urlOf(input);
          if (init?.method === "GET" && url.endsWith("/purr-releases/latest.json")) {
            return Promise.resolve(new Response(null, { status: 404 }));
          }
          if (init?.method === "HEAD") {
            return Promise.resolve(new Response(null, { status: 404 }));
          }
          if (init?.method === "PUT" && url.includes("/v0.9.0/")) {
            return Promise.resolve(new Response(null, { status: 412 }));
          }
          if (init?.method === "GET" && url.includes("/v0.9.0/")) {
            return Promise.resolve(new Response("different-build-bytes", { status: 200 }));
          }
          return Promise.resolve(new Response("", { status: 200 }));
        },
      }),
    /already exists in R2 with a different sha256/,
  );
});

void test("verifyGitReleasePreconditions refuses a dirty working tree", async (t) => {
  const repoDir = join(tmpDir(t, "purr-git-guards-"), "repo");
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "dev@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Dev"]);
  writeFileSync(join(repoDir, "package.json"), '{"version":"0.9.0"}\n');
  execFileSync("git", ["-C", repoDir, "add", "package.json"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

  await verifyGitReleasePreconditions(repoDir, "0.9.0");

  writeFileSync(join(repoDir, "uncommitted.txt"), "dirty");
  await assert.rejects(
    () => verifyGitReleasePreconditions(repoDir, "0.9.0"),
    /working tree has uncommitted changes/,
  );
  await assert.rejects(() => verifyGitReleasePreconditions(repoDir, "nope"), /not valid semver/);
});

void test("signR2Request produces deterministic SigV4 headers without leaking Host into wire headers", () => {
  const signed = signR2Request({
    method: "PUT",
    origin: new URL("https://acct123.r2.cloudflarestorage.com"),
    bucket: "purr-releases",
    key: "v0.9.0/purr-0.9.0-darwin-arm64.app.tar.gz",
    accessKeyId: "AKIA_EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    payloadSha256: sha256Hex("hello"),
    extraHeaders: {
      "Cache-Control": "public, max-age=31536000, immutable",
      "Content-Type": "application/gzip",
      "If-None-Match": "*",
    },
    now: new Date("2026-11-16T00:00:00Z"),
  });
  assert.equal("host" in signed.headers, false);
  assert.equal(signed.headers["if-none-match"], "*");
  assert.match(
    signed.headers.authorization ?? "",
    /SignedHeaders=cache-control;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
});

void test("verifyPreparedReleaseDir catches tampered files and Cargo.toml version drift", async (t) => {
  const scratch = tmpDir(t, "purr-release-tamper-");
  const root = join(scratch, "repo");
  const releaseDir = join(scratch, "release");
  mkdirSync(releaseDir, { recursive: true });

  const { privateKey, allowedSignersLine } = generateThrowawaySshKey(scratch);
  makeTestCheckout(root, "0.9.0", allowedSignersLine);

  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    const name = makeName("0.9.0");
    writeFileSync(join(releaseDir, name), SIGNED_PAYLOAD);
    writeFileSync(join(releaseDir, `${name}.sig`), SIGNED_PAYLOAD_SIG);
  }

  await prepareReleaseDir({
    root,
    dir: releaseDir,
    sshPrivateKey: privateKey,
    updaterPublicKey: TEST_UPDATER_PUBKEY,
  });

  // Mutate an artifact after SHA256SUMS was signed: verifyPreparedReleaseDir must fail.
  const targetAsset = UPDATER_PLATFORMS["linux-x86_64-appimage"]("0.9.0");
  writeFileSync(join(releaseDir, targetAsset), "corrupted-bytes");
  await assert.rejects(
    () =>
      verifyPreparedReleaseDir({ root, dir: releaseDir, updaterPublicKey: TEST_UPDATER_PUBKEY }),
    /checksum mismatch/,
  );

  // Drifted desktop/Cargo.toml version must also be rejected before packaging.
  mkdirSync(join(root, "desktop"), { recursive: true });
  writeFileSync(
    join(root, "desktop", "Cargo.toml"),
    '[package]\nname = "purr-desktop"\nversion = "0.8.0"\n',
  );
  await assert.rejects(
    () =>
      prepareReleaseDir({
        root,
        dir: releaseDir,
        sshPrivateKey: privateKey,
        updaterPublicKey: TEST_UPDATER_PUBKEY,
      }),
    /does not match desktop\/Cargo\.toml/,
  );
});

void test("publishReleaseToR2 rejects a URL passed as R2_ACCOUNT_ID", async (t) => {
  const dir = tmpDir(t, "purr-r2-badacct-");
  await assert.rejects(
    () =>
      publishReleaseToR2({
        dir,
        version: "0.9.0",
        versionFiles: [],
        pointerFiles: [],
        r2: {
          accountId: "https://acct.r2.cloudflarestorage.com",
          bucket: "purr-releases",
          accessKeyId: "AKIA_TEST",
          secretAccessKey: "SECRET_TEST",
        },
        fetch: existingMarkerFetch,
      }),
    /R2_ACCOUNT_ID must be a Cloudflare account identifier/,
  );
});

void test("releaseFileLists includes EULA.md in versionFiles", () => {
  const { versionFiles } = releaseFileLists("1.2.3");
  assert.ok(versionFiles.includes("EULA.md"), "versionFiles must include EULA.md");
});

void test("contentTypeForReleaseFile serves EULA.md as UTF-8 plain text, not octet-stream", () => {
  assert.equal(contentTypeForReleaseFile("EULA.md"), "text/plain; charset=utf-8");
});
