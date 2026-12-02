import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { UPDATER_PLATFORMS } from "../scripts/latestJson.ts";
import { BOOTSTRAP_RELEASE } from "../scripts/releaseGitHub.ts";
import {
  loadR2Config,
  publishRelease,
  releaseFromEnv,
  requireReleaseWorkflow,
} from "../scripts/releaseWorkflow.ts";
import { RELEASE, REPO, SHA, b64json, digestOf, fakeGh, releaseRoutes } from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";
import {
  SIGNED_PAYLOAD,
  SIGNED_PAYLOAD_SIG,
  TEST_UPDATER_PUBKEY,
} from "./helpers/updaterSigning.ts";

void test("the release commands run only in the Release workflow on main", () => {
  const ci = {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: REPO,
    GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release-please.yml@refs/heads/main`,
  };
  assert.equal(requireReleaseWorkflow(ci), REPO);
  for (const env of [
    {},
    { ...ci, GITHUB_ACTIONS: undefined },
    { ...ci, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release.yml@refs/heads/main` },
    { ...ci, GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/release-please.yml@refs/heads/topic` },
    { ...ci, GITHUB_REPOSITORY: "someone/fork" },
  ]) {
    assert.throws(() => requireReleaseWorkflow(env), /only by the Release workflow on main/);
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
    { ...env, RELEASE_TAG: "v0.3.1" },
  ]) {
    assert.throws(() => releaseFromEnv(broken), /incomplete release from resolve/);
  }
});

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
      digest: digestOf(bytes),
    })),
  };
  const routes = releaseRoutes({
    [`repos/${REPO}/releases/9`]: draft,
    [`repos/${REPO}/contents/desktop/tauri.conf.json?ref=${BOOTSTRAP_RELEASE.sha}`]: {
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

  const uploads = calls
    .filter((c) => c[1] === "upload")
    .map((c) => c[3]?.split("/").pop() ?? "")
    .toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(uploads, [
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
