import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { RELEASES_BASE_URL } from "@purr/constants";
import { UPDATER_PLATFORMS } from "../scripts/latestJson.ts";
import {
  contentTypeForReleaseFile,
  prepareReleaseDir,
  publishReleaseToR2,
  releaseFiles,
  sha256Hex,
  signR2Request,
  verifyPreparedReleaseDir,
} from "../scripts/releasePublish.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  SIGNED_PAYLOAD,
  SIGNED_PAYLOAD_SIG,
  TEST_UPDATER_PUBKEY,
  testUpdaterKey,
} from "./helpers/updaterSigning.ts";

const TEST_R2 = {
  accountId: "acct123",
  bucket: "purr-releases",
  accessKeyId: "AKIA_TEST",
  secretAccessKey: "SECRET_TEST",
} as const;

const PUB_DATE = new Date("2026-12-01T10:00:00Z");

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

/** A checkout and a release directory holding the three signed platform files. */
const releaseFixture = (
  t: Parameters<typeof tmpDir>[0],
): { root: string; dir: string; privateKey: string } => {
  const scratch = tmpDir(t, "purr-release-prep-");
  const root = join(scratch, "repo");
  const dir = join(scratch, "release");
  mkdirSync(dir, { recursive: true });
  const { privateKey, allowedSignersLine } = generateThrowawaySshKey(scratch);
  makeTestCheckout(root, "0.9.0", allowedSignersLine);
  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    const name = makeName("0.9.0");
    writeFileSync(join(dir, name), SIGNED_PAYLOAD);
    writeFileSync(join(dir, `${name}.sig`), SIGNED_PAYLOAD_SIG);
  }
  return { root, dir, privateKey };
};

void test("prepareReleaseDir writes latest.json and a verified SHA256SUMS.sig, and no latest.txt", async (t) => {
  const { root, dir, privateKey } = releaseFixture(t);
  const prepared = await prepareReleaseDir({
    root,
    dir,
    sshPrivateKey: privateKey,
    updaterPublicKey: TEST_UPDATER_PUBKEY,
    pubDate: PUB_DATE,
  });

  assert.equal(prepared.version, "0.9.0");
  assert.deepEqual(prepared.files, releaseFiles("0.9.0"));
  assert.equal(existsSync(join(dir, "latest.txt")), false);

  const latestJson: unknown = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
  assert.ok(typeof latestJson === "object" && latestJson !== null && "platforms" in latestJson);
  const platforms: unknown = latestJson.platforms;
  assert.ok(typeof platforms === "object" && platforms !== null);
  assert.deepEqual(Reflect.get(platforms, "darwin-aarch64-app"), {
    signature: SIGNED_PAYLOAD_SIG,
    url: `${RELEASES_BASE_URL}/v0.9.0/purr-0.9.0-darwin-arm64.app.tar.gz`,
  });

  const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
  assert.match(sums, /purr-0\.9\.0-darwin-arm64\.app\.tar\.gz\n/);
  assert.match(sums, /install\.sh\n/);
  assert.match(sums, /EULA\.md\n/);
  assert.doesNotMatch(sums, /SHA256SUMS/);
});

void test("prepareReleaseDir writes byte-identical files on a rerun", async (t) => {
  const { root, dir, privateKey } = releaseFixture(t);
  const generated = ["latest.json", "SHA256SUMS", "SHA256SUMS.sig"];
  const prepare = (): Promise<unknown> =>
    prepareReleaseDir({
      root,
      dir,
      sshPrivateKey: privateKey,
      pubDate: PUB_DATE,
      updaterPublicKey: TEST_UPDATER_PUBKEY,
    });
  await prepare();
  const first = generated.map((name) => readFileSync(join(dir, name), "utf8"));
  await prepare();
  const second = generated.map((name) => readFileSync(join(dir, name), "utf8"));

  assert.deepEqual(second, first);
  assert.match(first[0] ?? "", /"pub_date": "2026-12-01T10:00:00\.000Z"/);
});

void test("prepareReleaseDir refuses a key that does not match install.sh's allowed_signers", async (t) => {
  const { root, dir } = releaseFixture(t);
  const otherDir = join(dir, "..", "k2");
  mkdirSync(otherDir);
  const other = generateThrowawaySshKey(otherDir);
  await assert.rejects(
    () =>
      prepareReleaseDir({
        root,
        dir,
        sshPrivateKey: other.privateKey,
        updaterPublicKey: TEST_UPDATER_PUBKEY,
        pubDate: PUB_DATE,
      }),
    /failed verification/,
  );
});

void test("prepareReleaseDir refuses updates the installed updater would refuse", async (t) => {
  const { root, dir, privateKey } = releaseFixture(t);
  const prepare = (updaterPublicKey: string): Promise<unknown> =>
    prepareReleaseDir({
      root,
      dir,
      sshPrivateKey: privateKey,
      updaterPublicKey,
      pubDate: PUB_DATE,
    });

  // Signed by another key than installed apps trust.
  await assert.rejects(
    () => prepare(testUpdaterKey().publicKey),
    /signed by updater key 45080CCAAE722E8D, but installed apps trust/,
  );

  // Signed by the trusted key, but for another version than the release's.
  const key = testUpdaterKey();
  const signed = key.sign(SIGNED_PAYLOAD, "timestamp:1796247228\tfile:purr\tversion:0.8.0");
  for (const makeName of Object.values(UPDATER_PLATFORMS)) {
    writeFileSync(join(dir, `${makeName("0.9.0")}.sig`), signed);
  }
  await assert.rejects(() => prepare(key.publicKey), /signed for version 0\.8\.0, not 0\.9\.0/);
});

void test("verifyPreparedReleaseDir catches tampered files and Cargo.toml version drift", async (t) => {
  const { root, dir, privateKey } = releaseFixture(t);
  const prepare = (): Promise<unknown> =>
    prepareReleaseDir({
      root,
      dir,
      sshPrivateKey: privateKey,
      updaterPublicKey: TEST_UPDATER_PUBKEY,
      pubDate: PUB_DATE,
    });
  await prepare();

  writeFileSync(join(dir, UPDATER_PLATFORMS["linux-x86_64-appimage"]("0.9.0")), "corrupted");
  await assert.rejects(
    () => verifyPreparedReleaseDir({ root, dir, updaterPublicKey: TEST_UPDATER_PUBKEY }),
    /checksum mismatch/,
  );

  mkdirSync(join(root, "desktop"), { recursive: true });
  writeFileSync(
    join(root, "desktop", "Cargo.toml"),
    '[package]\nname = "purr-desktop"\nversion = "0.8.0"\n',
  );
  await assert.rejects(prepare, /does not match desktop\/Cargo\.toml/);
});

void test("prepareReleaseDir and verifyPreparedReleaseDir refuse a package.json version that is not X.Y.Z", async (t) => {
  for (const version of ["0.9.0-rc.1", "0.9.0+build", "v0.9.0", "09.0.0"]) {
    const { root, dir, privateKey } = releaseFixture(t);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "purr", version }));
    for (const makeName of Object.values(UPDATER_PLATFORMS)) {
      writeFileSync(join(dir, makeName(version)), SIGNED_PAYLOAD);
      writeFileSync(join(dir, `${makeName(version)}.sig`), SIGNED_PAYLOAD_SIG);
    }
    const error = /package\.json version is not a release version \(X\.Y\.Z\)/;
    await assert.rejects(
      () =>
        prepareReleaseDir({
          root,
          dir,
          sshPrivateKey: privateKey,
          updaterPublicKey: TEST_UPDATER_PUBKEY,
          pubDate: PUB_DATE,
        }),
      error,
      version,
    );
    await assert.rejects(
      () => verifyPreparedReleaseDir({ root, dir, updaterPublicKey: TEST_UPDATER_PUBKEY }),
      error,
      version,
    );
  }
});

// --- R2 ----------------------------------------------------------------------

interface StoredObject {
  bytes: Uint8Array<ArrayBuffer>;
  etag: string;
}

/**
 * An in-memory R2 bucket that enforces the conditional headers the way R2
 * does (If-None-Match: * and a strong If-Match on the ETag), and records every
 * write. Its GETs return the ETag weak, W/"...", as Cloudflare does when it
 * compresses the response.
 */
const fakeR2 = (): {
  fetch: typeof globalThis.fetch;
  objects: Map<string, StoredObject>;
  writes: Array<{ key: string; headers: Record<string, string> }>;
  put: (key: string, text: string) => void;
} => {
  const objects = new Map<string, StoredObject>();
  const writes: Array<{ key: string; headers: Record<string, string> }> = [];
  let etags = 0;
  const store = (key: string, bytes: Uint8Array<ArrayBuffer>): void => {
    etags += 1;
    objects.set(key, { bytes, etag: `"etag-${etags}"` });
  };
  const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const prefix = "https://acct123.r2.cloudflarestorage.com/purr-releases/";
    assert.ok(url.startsWith(prefix), url);
    assert.equal(init?.redirect, "error");
    const headers = Object.fromEntries(new Headers(init?.headers));
    assert.match(headers.authorization ?? "", /^AWS4-HMAC-SHA256 Credential=AKIA_TEST\//);
    const key = url.slice(prefix.length);
    const existing = objects.get(key);
    if (init?.method === "GET") {
      return Promise.resolve(
        existing
          ? new Response(existing.bytes, { status: 200, headers: { etag: `W/${existing.etag}` } })
          : new Response(null, { status: 404 }),
      );
    }
    assert.equal(init?.method, "PUT");
    if (headers["if-none-match"] === "*" && existing) {
      return Promise.resolve(new Response(null, { status: 412 }));
    }
    if (headers["if-match"] !== undefined && headers["if-match"] !== existing?.etag) {
      return Promise.resolve(new Response(null, { status: 412 }));
    }
    const body = init?.body;
    assert.ok(body instanceof Uint8Array);
    store(key, new Uint8Array(body));
    writes.push({ key, headers });
    return Promise.resolve(new Response(null, { status: 200 }));
  };
  return {
    fetch,
    objects,
    writes,
    put: (key, text) => store(key, new TextEncoder().encode(text)),
  };
};

/** A minimal prepared release `version` in a fresh directory. */
const r2Release = (
  t: Parameters<typeof tmpDir>[0],
  version: string,
): { dir: string; version: string; files: string[] } => {
  const dir = tmpDir(t, `purr-r2-${version}-`);
  const files = [`purr-${version}-linux-x64.AppImage`, "SHA256SUMS", "latest.json"];
  writeFileSync(join(dir, files[0] ?? ""), `elf ${version}`);
  writeFileSync(join(dir, "SHA256SUMS"), `sums ${version}\n`);
  writeFileSync(join(dir, "latest.json"), `{"version":"${version}"}\n`);
  writeFileSync(join(dir, "install.sh"), `# install ${version}\n`);
  writeFileSync(join(dir, "install.ps1"), `# install ${version}\n`);
  return { dir, version, files };
};

const text = (r2: ReturnType<typeof fakeR2>, key: string): string | undefined => {
  const object = r2.objects.get(key);
  return object ? new TextDecoder().decode(object.bytes) : undefined;
};

void test("publishReleaseToR2 writes vX.Y.Z/* write-once, then the installers, and latest.json last as a swap", async (t) => {
  const r2 = fakeR2();
  r2.put("latest.json", '{"version":"0.8.0"}');
  const release = r2Release(t, "0.9.0");

  await publishReleaseToR2({ ...release, r2: TEST_R2, fetch: r2.fetch });

  assert.deepEqual(
    r2.writes.map((w) => w.key),
    [
      "v0.9.0/purr-0.9.0-linux-x64.AppImage",
      "v0.9.0/SHA256SUMS",
      "v0.9.0/latest.json",
      "install.sh",
      "install.ps1",
      "latest.json",
    ],
  );
  for (const write of r2.writes.slice(0, 3)) {
    assert.equal(write.headers["if-none-match"], "*");
    assert.equal(write.headers["cache-control"], "public, max-age=31536000, immutable");
  }
  for (const write of r2.writes.slice(3)) assert.equal(write.headers["cache-control"], "no-cache");
  assert.equal(r2.writes[5]?.headers["if-match"], '"etag-1"');
  assert.equal(r2.writes[5]?.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(text(r2, "latest.json"), '{"version":"0.9.0"}\n');
  assert.equal(r2.objects.has("latest.txt"), false);

  // The first release ever: latest.json is created only if still absent.
  const first = fakeR2();
  await publishReleaseToR2({ ...r2Release(t, "0.9.0"), r2: TEST_R2, fetch: first.fetch });
  assert.equal(first.writes.at(-1)?.key, "latest.json");
  assert.equal(first.writes.at(-1)?.headers["if-none-match"], "*");
});

void test("publishReleaseToR2 refuses a downgrade or another build of the live version, writing nothing", async (t) => {
  const release = r2Release(t, "0.9.0");
  for (const live of ['{"version":"0.9.1"}', '{"version":"0.9.0","notes":"another build"}']) {
    const r2 = fakeR2();
    r2.put("latest.json", live);
    await assert.rejects(
      () => publishReleaseToR2({ ...release, r2: TEST_R2, fetch: r2.fetch }),
      /refusing to replace it with v0\.9\.0/,
    );
    assert.deepEqual(r2.writes, []);
  }
});

void test("publishReleaseToR2 refuses a non-release version, to publish or as the live version, writing nothing", async (t) => {
  for (const version of ["0.9.0-rc.1", "0.2.9007199254740992"]) {
    const r2 = fakeR2();
    r2.put("latest.json", '{"version":"0.2.1"}');
    await assert.rejects(
      () => publishReleaseToR2({ ...r2Release(t, version), r2: TEST_R2, fetch: r2.fetch }),
      /not a release version \(X\.Y\.Z\)/,
      version,
    );
    assert.deepEqual(r2.writes, [], version);
  }
  // A live version purr would not have published is not replaced either.
  for (const version of ["0.8.0-rc.1", "0.2.9007199254740992"]) {
    const live = fakeR2();
    live.put("latest.json", `{"version":"${version}"}`);
    await assert.rejects(
      () => publishReleaseToR2({ ...r2Release(t, "0.9.0"), r2: TEST_R2, fetch: live.fetch }),
      /existing latest\.json in R2 has an unreadable or non-release version/,
      version,
    );
    assert.deepEqual(live.writes, [], version);
  }
  // A hotfix patch over the live 0.2.1 still publishes.
  const hotfix = fakeR2();
  hotfix.put("latest.json", '{"version":"0.2.1"}');
  await publishReleaseToR2({ ...r2Release(t, "0.2.2"), r2: TEST_R2, fetch: hotfix.fetch });
  assert.equal(text(hotfix, "latest.json"), '{"version":"0.2.2"}\n');
});

void test("publishReleaseToR2 resumes: a finished release writes nothing, a partial one completes, a different build is refused", async (t) => {
  const release = r2Release(t, "0.9.0");
  const ours = readFileSync(join(release.dir, "latest.json"), "utf8");

  const done = fakeR2();
  done.put("latest.json", ours);
  await publishReleaseToR2({ ...release, r2: TEST_R2, fetch: done.fetch });
  assert.deepEqual(done.writes, []);

  const partial = fakeR2();
  partial.put("latest.json", '{"version":"0.8.0"}');
  partial.put("v0.9.0/purr-0.9.0-linux-x64.AppImage", "elf 0.9.0");
  await publishReleaseToR2({ ...release, r2: TEST_R2, fetch: partial.fetch });
  assert.equal(text(partial, "latest.json"), ours);
  assert.equal(text(partial, "v0.9.0/purr-0.9.0-linux-x64.AppImage"), "elf 0.9.0");

  const mixed = fakeR2();
  mixed.put("latest.json", '{"version":"0.8.0"}');
  mixed.put("v0.9.0/purr-0.9.0-linux-x64.AppImage", "elf from another build");
  await assert.rejects(
    () => publishReleaseToR2({ ...release, r2: TEST_R2, fetch: mixed.fetch }),
    new RegExp(`with a different sha256 \\(${sha256Hex("elf from another build")}`),
  );
  assert.deepEqual(mixed.writes, []);
  assert.equal(text(mixed, "latest.json"), '{"version":"0.8.0"}');
});

void test("a publish paused before its pointer write cannot roll back a newer release that finished meanwhile", async (t) => {
  const r2 = fakeR2();
  r2.put("latest.json", '{"version":"0.8.0"}');
  const v1 = r2Release(t, "1.0.0");
  const v2 = r2Release(t, "2.0.0");

  let checkpoints = 0;
  await assert.rejects(
    () =>
      publishReleaseToR2({
        ...v1,
        r2: TEST_R2,
        fetch: r2.fetch,
        beforeWrite: async () => {
          checkpoints += 1;
          // v1 pauses before its top-level writes while v2 publishes completely.
          if (checkpoints === 2) {
            await publishReleaseToR2({ ...v2, r2: TEST_R2, fetch: r2.fetch });
          }
        },
      }),
    /refusing to replace it with v1\.0\.0/,
  );
  assert.equal(text(r2, "latest.json"), '{"version":"2.0.0"}\n');
  assert.equal(text(r2, "install.sh"), "# install 2.0.0\n");
  assert.equal(r2.objects.has("latest.txt"), false);
});

void test("publishReleaseToR2 swaps latest.json only if it is still what it read", async (t) => {
  const r2 = fakeR2();
  r2.put("latest.json", '{"version":"0.8.0"}');
  const racing = r2.fetch;
  // Another write lands between the re-read and the swap.
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "PUT" && url.endsWith("/purr-releases/latest.json")) {
      r2.put("latest.json", '{"version":"0.8.1"}');
    }
    return racing(input, init);
  };
  await assert.rejects(
    () => publishReleaseToR2({ ...r2Release(t, "0.9.0"), r2: TEST_R2, fetch }),
    /latest\.json in R2 changed while v0\.9\.0 was publishing/,
  );
  assert.equal(text(r2, "latest.json"), '{"version":"0.8.1"}');
});

void test("publishReleaseToR2 stops before writing when beforeWrite throws", async (t) => {
  const release = r2Release(t, "0.9.0");
  for (const failAt of [1, 2]) {
    const r2 = fakeR2();
    r2.put("latest.json", '{"version":"0.8.0"}');
    let calls = 0;
    await assert.rejects(
      () =>
        publishReleaseToR2({
          ...release,
          r2: TEST_R2,
          fetch: r2.fetch,
          beforeWrite: () => {
            calls += 1;
            return calls === failAt
              ? Promise.reject(new Error("no longer a draft"))
              : Promise.resolve();
          },
        }),
      /no longer a draft/,
    );
    assert.deepEqual(
      r2.writes.map((w) => w.key),
      failAt === 1 ? [] : release.files.map((name) => `v0.9.0/${name}`),
    );
  }
});

void test("publishReleaseToR2 rejects a URL passed as R2_ACCOUNT_ID", async (t) => {
  await assert.rejects(
    () =>
      publishReleaseToR2({
        ...r2Release(t, "0.9.0"),
        r2: { ...TEST_R2, accountId: "https://acct.r2.cloudflarestorage.com" },
        fetch: fakeR2().fetch,
      }),
    /R2_ACCOUNT_ID must be a Cloudflare account identifier/,
  );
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

void test("releaseFiles includes EULA.md, served as UTF-8 plain text", () => {
  assert.ok(releaseFiles("1.2.3").includes("EULA.md"));
  assert.equal(contentTypeForReleaseFile("EULA.md"), "text/plain; charset=utf-8");
});
