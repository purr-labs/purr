import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { UPDATER_PLATFORMS } from "../scripts/latestJson.ts";
import {
  loadR2Config,
  publishRelease,
  releaseFromEnv,
  requireReleaseWorkflow,
} from "../scripts/releaseWorkflow.ts";
import {
  OTHER,
  RELEASE,
  REPO,
  SHA,
  b64json,
  digestOf,
  fakeGh,
  releaseRoutes,
} from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  SIGNED_PAYLOAD,
  SIGNED_PAYLOAD_SIG,
  TEST_UPDATER_PUBKEY,
} from "./helpers/updaterSigning.ts";

void test('the release commands run only in the "Release app" workflow on main', () => {
  const ci = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: REPO,
    GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release-please.yml@refs/heads/main`,
  };
  assert.equal(requireReleaseWorkflow(ci), REPO);
  // A release line, where hotfixes are released.
  const line = `${REPO}/.github/workflows/release-please.yml@refs/heads/release/v0.3`;
  assert.equal(requireReleaseWorkflow({ ...ci, GITHUB_WORKFLOW_REF: line }), REPO);
  for (const env of [
    {},
    { ...ci, GITHUB_ACTIONS: undefined },
    { ...ci, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release.yml@refs/heads/main` },
    { ...ci, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release-please.yml@refs/heads/topic` },
    { ...ci, GITHUB_REPOSITORY: "someone/fork" },
    { ...ci, GITHUB_WORKFLOW_REF: `${line}-x` },
    {
      ...ci,
      GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release-please.yml@refs/heads/release/v0`,
    },
    { ...ci, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release-please.yml@refs/tags/v0.3.0` },
  ]) {
    assert.throws(
      () => requireReleaseWorkflow(env),
      /only by the 'Release app' workflow on main or release/,
    );
  }
});

void test("loadR2Config reads the first non-empty account id, as a workflow passes unset secrets as empty strings", () => {
  // The publish step: R2_ACCOUNT_ID is not set, CLOUDFLARE_ACCOUNT_ID is,
  // R2_BUCKET is an unset variable.
  const ci = {
    R2_ACCOUNT_ID: "",
    CLOUDFLARE_ACCOUNT_ID: " acct123 ",
    R2_ACCESS_KEY_ID: "AKIA",
    R2_SECRET_ACCESS_KEY: "SECRET",
    R2_BUCKET: "",
  };
  assert.deepEqual(loadR2Config(ci), {
    accountId: "acct123",
    bucket: "purr-releases",
    accessKeyId: "AKIA",
    secretAccessKey: "SECRET",
  });
  assert.equal(loadR2Config({ ...ci, R2_ACCOUNT_ID: "r2acct" }).accountId, "r2acct");
  assert.throws(
    () => loadR2Config({ ...ci, CLOUDFLARE_ACCOUNT_ID: "", R2_SECRET_ACCESS_KEY: "" }),
    /missing Cloudflare R2 credentials: R2_ACCOUNT_ID \(or CLOUDFLARE_ACCOUNT_ID\), R2_SECRET_ACCESS_KEY/,
  );
});

void test("releaseFromEnv carries resolve's release and refuses an incomplete one", () => {
  const env = {
    RELEASE_ID: "9",
    RELEASE_TAG: "v0.3.0",
    RELEASE_VERSION: "0.3.0",
    RELEASE_SHA: SHA,
  };
  assert.deepEqual(releaseFromEnv(env), RELEASE);
  for (const broken of [
    { ...env, RELEASE_ID: "" },
    { ...env, RELEASE_SHA: "main" },
    { ...env, RELEASE_SHA: SHA.slice(0, 12) },
    { ...env, RELEASE_SHA: "g".repeat(40) },
    { ...env, RELEASE_TAG: "v0.3.1" },
  ]) {
    assert.throws(() => releaseFromEnv(broken), /incomplete release from resolve/);
  }
});

const isWriteCall = (c: readonly string[]): boolean =>
  c.includes("POST") || c.includes("DELETE") || c.includes("PATCH");

/** The names uploaded to the draft, sorted. */
const uploadedNames = (calls: readonly string[][]): string[] =>
  calls
    .filter((c) => c.includes("POST"))
    .map((c) => decodeURIComponent(/[?&]name=([^&]+)$/.exec(c.at(-1) ?? "")?.[1] ?? ""))
    .toSorted((a, b) => a.localeCompare(b));

/** A checkout of the release commit, a draft holding the platform files, and an R2 that records writes. */
const publishSetup = (t: Parameters<typeof tmpDir>[0]) => {
  const scratch = tmpDir(t, "purr-publish-");
  const root = join(scratch, "repo");
  mkdirSync(join(root, "install"), { recursive: true });
  const keyFile = join(scratch, "release_ed25519");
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
  const pub = readFileSync(`${keyFile}.pub`, "utf8").trim().split(/\s+/);
  const signers = `purr-release namespaces="purr-release" ${pub[0]} ${pub[1]}`;
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "purr", version: "0.3.0" }));
  writeFileSync(join(root, "install", "install.sh"), `#!/bin/sh\nALLOWED_SIGNERS='${signers}'\n`);
  writeFileSync(join(root, "install", "install.ps1"), `$AllowedSigners = '${signers}'\n`);
  writeFileSync(join(root, "EULA.md"), "# EULA\n");

  const assetBytes = new Map<string, string>();
  for (const name of Object.values(UPDATER_PLATFORMS).map((n) => n("0.3.0"))) {
    assetBytes.set(name, SIGNED_PAYLOAD);
    assetBytes.set(`${name}.sig`, SIGNED_PAYLOAD_SIG);
  }
  const draft = {
    id: 9,
    tag_name: "v0.3.0",
    draft: true,
    target_commitish: SHA,
    assets: [...assetBytes].map(([name, bytes]) => ({
      name,
      size: Buffer.byteLength(bytes),
      digest: digestOf(bytes) as string | null,
      state: "uploaded",
    })),
  };
  const routes = releaseRoutes({
    [`repos/${REPO}/releases/9`]: draft,
    // The key of v0.2.9, the latest published release (merge commit OTHER).
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=${OTHER}`]: {
      content: b64json({ plugins: { updater: { pubkey: TEST_UPDATER_PUBKEY } } }),
    },
  });
  const r2Writes: string[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (init?.method === "PUT") r2Writes.push(url.replace(/^.*\/purr-releases\//, ""));
    return Promise.resolve(new Response(null, { status: init?.method === "PUT" ? 200 : 404 }));
  };
  return {
    routes,
    draft,
    assetBytes,
    r2Writes,
    input: {
      repo: REPO,
      release: RELEASE,
      root,
      dir: join(scratch, "dist"),
      head: SHA,
      commitTime: new Date("2026-12-02T00:00:00Z"),
      sshPrivateKey: readFileSync(keyFile, "utf8"),
      r2: { accountId: "acct123", bucket: "purr-releases", accessKeyId: "A", secretAccessKey: "S" },
      fetch,
    },
  };
};

void test("publishRelease finishes the draft from its attached files: attach the rest, R2 with latest.json last, then publish", async (t) => {
  const setup = publishSetup(t);
  const { gh, calls } = fakeGh(setup.routes, { assetBytes: setup.assetBytes });
  await publishRelease({ ...setup.input, gh });

  assert.deepEqual(uploadedNames(calls), [
    "EULA.md",
    "install.ps1",
    "install.sh",
    "latest.json",
    "SHA256SUMS",
    "SHA256SUMS.sig",
  ]);
  assert.equal(setup.r2Writes.at(-1), "latest.json");
  assert.deepEqual(calls.at(-1)?.slice(0, 4), [
    "api",
    "--method",
    "PATCH",
    `repos/${REPO}/releases/9`,
  ]);
});

void test("publishRelease stops before any R2 write when the draft is published after attaching", async (t) => {
  const setup = publishSetup(t);
  const { gh, calls } = fakeGh(setup.routes, { assetBytes: setup.assetBytes });
  // Someone publishes the draft by hand once every file is attached, just as
  // the publish step starts on R2.
  const fetch: typeof globalThis.fetch = (input, init) => {
    setup.draft.draft = false;
    return setup.input.fetch(input, init);
  };
  await assert.rejects(() => publishRelease({ ...setup.input, gh, fetch }), /no longer a draft/);
  assert.deepEqual(setup.r2Writes, []);
  assert.equal(
    calls.some((c) => c.includes("PATCH")),
    false,
  );
});

void test("publishRelease refuses a checkout of another commit before touching GitHub", async (t) => {
  const setup = publishSetup(t);
  const { gh, calls } = fakeGh(setup.routes);
  await assert.rejects(
    () => publishRelease({ ...setup.input, gh, head: "c".repeat(40) }),
    /the checkout is c+, but v0\.3\.0 is a+/,
  );
  assert.deepEqual(calls, []);
});

/**
 * A draft left by a run that stopped after attaching the macOS archive and
 * before its .sig, with `extra` assets; this run's build is in `dir`.
 */
const halfAttached = (t: Parameters<typeof tmpDir>[0], extra: (typeof DRAFT_ASSET)[] = []) => {
  const setup = publishSetup(t);
  const archive = Object.values(UPDATER_PLATFORMS).map((n) => n("0.3.0"))[0] ?? "";
  mkdirSync(setup.input.dir, { recursive: true });
  for (const [name, bytes] of setup.assetBytes) writeFileSync(join(setup.input.dir, name), bytes);
  setup.draft.assets = [
    { name: archive, size: 6, digest: digestOf("an old"), state: "uploaded" },
    ...extra,
  ];
  return { setup, archive };
};

const DRAFT_ASSET = { name: "", size: 0, digest: null as string | null, state: "uploaded" };

void test("publishRelease stops on half an archive/.sig pair, naming it, and changes nothing", async (t) => {
  const { setup, archive } = halfAttached(t);
  const { gh, calls } = fakeGh(setup.routes, { assetBytes: setup.assetBytes });
  // The bucket the job resolved, named so the owner lists that one.
  const r2 = { ...setup.input.r2, bucket: "release-bucket" };
  await assert.rejects(
    () => publishRelease({ ...setup.input, gh, r2 }),
    new RegExp(
      `v0\\.3\\.0 has half-attached files: ${archive.replaceAll(".", "\\.")}; before removing them, list v0\\.3\\.0/ in R2 bucket "release-bucket" \\(see "A half-attached draft" in docs/releasing\\.md\\)`,
    ),
  );
  assert.equal(calls.filter(isWriteCall).length, 0);
  assert.deepEqual(setup.r2Writes, []);
});

void test("publishRelease stops on unfinished uploads and on files derived from a broken pair", async (t) => {
  const { setup, archive } = halfAttached(t, [
    { ...DRAFT_ASSET, name: "SHA256SUMS", size: 3, digest: digestOf("old") },
    { ...DRAFT_ASSET, name: "EULA.md", state: "open" },
  ]);
  const { gh, calls } = fakeGh(setup.routes, { assetBytes: setup.assetBytes });
  await assert.rejects(
    () => publishRelease({ ...setup.input, gh }),
    (err: Error) => [archive, "SHA256SUMS", "EULA.md"].every((name) => err.message.includes(name)),
  );
  assert.equal(calls.filter(isWriteCall).length, 0);
  assert.deepEqual(setup.r2Writes, []);
});
