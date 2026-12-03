#!/usr/bin/env bun
// The Release workflow's steps (.github/workflows/release-please.yml). They
// run only there, on main: that is the one publisher, so Actions' concurrency
// group serializes every publish. Local builds (scripts/release.ts) are for
// testing and never publish.
//
//   bun scripts/releaseWorkflow.ts resolve   find the unfinished release (job outputs)
//   bun scripts/releaseWorkflow.ts publish   finish it (env RELEASE_ID, RELEASE_TAG,
//                                            RELEASE_VERSION, RELEASE_SHA from resolve)

import { execFile } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { UPDATER_PLATFORMS } from "./latestJson.ts";
import { readPackageVersion } from "./package-desktop-release.ts";
import {
  attachToDraft,
  checkDraft,
  downloadFromDraft,
  publishDraft,
  resolveRelease,
  settleDraftPairs,
  trustedUpdaterPubkey,
  type Gh,
  type ReleaseIdentity,
} from "./releaseGitHub.ts";
import {
  prepareReleaseDir,
  publishReleaseToR2,
  r2VersionObjects,
  type R2Config,
} from "./releasePublish.ts";

const execFileAsync = promisify(execFile);

/** The repository, or throws unless this is the Release workflow running on main. */
export const requireReleaseWorkflow = (env: NodeJS.ProcessEnv): string => {
  const repo = env.GITHUB_REPOSITORY ?? "";
  const workflow = `${repo}/.github/workflows/release-please.yml@refs/heads/main`;
  if (env.GITHUB_ACTIONS !== "true" || repo === "" || env.GITHUB_WORKFLOW_REF !== workflow) {
    throw new Error(
      "releases are published only by the Release workflow on main; use Run workflow on it (docs/releasing.md)",
    );
  }
  return repo;
};

/**
 * R2 settings from `env`. An empty variable counts as unset: a workflow passes
 * every secret it names, and one that does not exist arrives as "".
 */
export const loadR2Config = (env: NodeJS.ProcessEnv): R2Config => {
  const value = (...names: string[]): string =>
    names.map((name) => env[name]?.trim() ?? "").find((v) => v !== "") ?? "";
  const accountId = value("R2_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID");
  const accessKeyId = value("R2_ACCESS_KEY_ID");
  const secretAccessKey = value("R2_SECRET_ACCESS_KEY");
  const missing = [
    ...(accountId ? [] : ["R2_ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID)"]),
    ...(accessKeyId ? [] : ["R2_ACCESS_KEY_ID"]),
    ...(secretAccessKey ? [] : ["R2_SECRET_ACCESS_KEY"]),
  ];
  if (missing.length > 0) {
    throw new Error(`missing Cloudflare R2 credentials: ${missing.join(", ")}`);
  }
  return { accountId, bucket: value("R2_BUCKET") || "purr-releases", accessKeyId, secretAccessKey };
};

/** The release `resolve` found, as the workflow passes it to `publish`. */
export const releaseFromEnv = (env: NodeJS.ProcessEnv): ReleaseIdentity => {
  const releaseId = Number(env.RELEASE_ID);
  const release = {
    releaseId,
    tag: env.RELEASE_TAG ?? "",
    version: env.RELEASE_VERSION ?? "",
    sha: env.RELEASE_SHA ?? "",
  };
  if (
    !Number.isSafeInteger(releaseId) ||
    releaseId <= 0 ||
    !/^[0-9a-f]{40}$/.test(release.sha) ||
    release.tag !== `v${release.version}`
  ) {
    throw new Error(`incomplete release from resolve: ${JSON.stringify(release)}`);
  }
  return release;
};

const platformPairs = (version: string): Array<readonly [string, string]> =>
  Object.values(UPDATER_PLATFORMS)
    .map((name) => name(version))
    .map((name) => [name, `${name}.sig`] as const);

const platformFiles = (version: string): string[] => platformPairs(version).flat();

/** Release files built from the platform files, so rebuilt with them. */
const DERIVED_FILES = ["SHA256SUMS", "SHA256SUMS.sig", "latest.json"];

/**
 * Finishes `release` from a checkout of its commit: settles a draft left half
 * attached (`settleDraftPairs`), takes the draft's copies of the platform
 * files over this run's builds, verifies and prepares the
 * release, attaches what the draft lacks, uploads to R2 (latest.json last)
 * and publishes the draft. The draft is re-read before each of those steps.
 */
export const publishRelease = async (input: {
  gh: Gh;
  repo: string;
  release: ReleaseIdentity;
  root: string;
  dir: string;
  head: string;
  /** The release commit's time: latest.json's pub_date, so reruns write the same bytes. */
  commitTime: Date;
  sshPrivateKey: string;
  r2: R2Config;
  fetch?: typeof globalThis.fetch;
  log?: (line: string) => void;
}): Promise<void> => {
  const { gh, repo, release, dir } = input;
  const log = input.log ?? (() => undefined);
  if (input.head !== release.sha) {
    throw new Error(`the checkout is ${input.head}, but ${release.tag} is ${release.sha}`);
  }
  const version = await readPackageVersion(input.root);
  if (version !== release.version) {
    throw new Error(`package.json says ${version}, but the release is ${release.tag}`);
  }

  await mkdir(dir, { recursive: true });
  const removed = await settleDraftPairs(gh, repo, release, {
    pairs: platformPairs(version),
    derived: DERIVED_FILES,
    inR2: () =>
      r2VersionObjects({ version, r2: input.r2, ...(input.fetch ? { fetch: input.fetch } : {}) }),
  });
  if (removed.length > 0) log(`removed half-attached files from the draft: ${removed.join(", ")}`);
  const fromDraft = await downloadFromDraft(gh, repo, release, dir, platformFiles(version));
  log(`took ${fromDraft.length} platform files from the draft`);
  const trusted = await trustedUpdaterPubkey(gh, repo);
  const { files } = await prepareReleaseDir({
    root: input.root,
    dir,
    sshPrivateKey: input.sshPrivateKey,
    updaterPublicKey: trusted.pubkey,
    pubDate: input.commitTime,
  });
  log(`verified ${release.tag}; updater signatures by the key of ${trusted.from}`);

  await attachToDraft(gh, repo, release, dir, files);
  log(`all ${files.length} files are attached to the draft`);

  await publishReleaseToR2({
    dir,
    version,
    files,
    r2: input.r2,
    beforeWrite: async () => {
      await checkDraft(gh, repo, release);
    },
    ...(input.fetch ? { fetch: input.fetch } : {}),
    onUpload: (key) => log(`uploaded ${key}`),
  });
  await publishDraft(gh, repo, release);
  log(`published ${release.tag}`);
};

/** `gh` with its stderr kept in the error, so "HTTP 404" is recognizable. */
const gh: Gh = async (args) => {
  try {
    const { stdout } = await execFileAsync("gh", [...args], { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (err: unknown) {
    const stderr =
      typeof err === "object" && err !== null && "stderr" in err ? String(err.stderr) : "";
    throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${stderr.trim() || String(err)}`, {
      cause: err,
    });
  }
};

const git = async (...args: string[]): Promise<string> =>
  (await execFileAsync("git", args)).stdout.trim();

if (import.meta.main) {
  const repo = requireReleaseWorkflow(process.env);
  const command = process.argv[2];
  if (command === "resolve") {
    const found = await resolveRelease(gh, repo);
    const attached = new Set(
      found?.assets.filter((a) => a.state === "uploaded").map((a) => a.name),
    );
    const outputs = found
      ? {
          found: "true",
          release_id: String(found.release.releaseId),
          tag: found.release.tag,
          version: found.release.version,
          sha: found.release.sha,
          built: String(platformFiles(found.release.version).every((n) => attached.has(n))),
        }
      : { found: "false" };
    console.log(JSON.stringify(outputs));
    const outputFile = process.env.GITHUB_OUTPUT;
    if (outputFile) {
      await appendFile(
        outputFile,
        Object.entries(outputs)
          .map(([k, v]) => `${k}=${v}\n`)
          .join(""),
      );
    }
  } else if (command === "publish") {
    const sshPrivateKey = process.env.PURR_RELEASE_SSH_KEY?.trim() ?? "";
    if (sshPrivateKey === "") throw new Error("PURR_RELEASE_SSH_KEY is empty");
    const r2 = loadR2Config(process.env);
    const root = resolve(".");
    await publishRelease({
      gh,
      repo,
      release: releaseFromEnv(process.env),
      root,
      dir: join(root, "dist", "release"),
      head: await git("rev-parse", "HEAD"),
      commitTime: new Date(Number(await git("show", "-s", "--format=%ct", "HEAD")) * 1000),
      sshPrivateKey,
      r2,
      log: (line) => console.log(`purr release: ${line}`),
    });
  } else {
    throw new Error(`usage: bun scripts/releaseWorkflow.ts resolve|publish`);
  }
}
