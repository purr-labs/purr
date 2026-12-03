#!/usr/bin/env bun
// Local desktop release builds for Purr, for testing packaging and the
// updater. Releases are published only by the "Release app" workflow
// (scripts/releaseWorkflow.ts, docs/releasing.md).
//
// Subcommands:
//   bun scripts/release.ts build-macos        [--out dist/release]
//   bun scripts/release.ts build-linux        [--out dist/release]
//   bun scripts/release.ts build-linux-docker [--out dist/release]
//   bun scripts/release.ts pull-ci            [--run <id>] [--allow-sha-mismatch] [--out dist/release]

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";

import { sha256Hex, verifyGrammars } from "../grammars/verify.ts";
import { packageBuild, readPackageVersion } from "./package-desktop-release.ts";
const execFileAsync = promisify(execFile);

const PUBKEY_PLACEHOLDER = "PURR_UPDATER_PUBLIC_KEY_PLACEHOLDER";
const DOCKER_IMAGE = "purr-desktop-linux-builder:ubuntu22.04";

const USAGE = `usage: bun scripts/release.ts <command> [options]

Commands:
  build-macos          Build & sign the macOS arm64 updater archive locally
  build-linux          Build & sign the Linux x64 AppImage natively on Linux
  build-linux-docker   Build & sign the Linux x64 AppImage in Docker (Linux or macOS)
  pull-ci              Download build artifact(s) from a manual release.yml run (signed with
                       a throwaway updater key, so they can never be published)

Options:
  --out <path>           Release staging directory (default: dist/release)
  --run <id>             GitHub Actions run ID for pull-ci (default: latest successful release.yml run)
  --allow-sha-mismatch   Allow pull-ci to accept a workflow run whose commit SHA differs from HEAD
  -h, --help             Show this help

Keys & Environment:
  TAURI_SIGNING_PRIVATE_KEY           Updater private key (default: read from ~/.purr-keys/updater.key)
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD  Updater key password, if encrypted
  PURR_UPDATER_KEY_FILE               Path to updater private key file (default: ~/.purr-keys/updater.key)`;

const runStreaming = (
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<void> =>
  new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: "inherit",
    });
    child.on("error", rejectRun);
    child.on("close", (code) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${cmd} ${args.join(" ")} exited with status ${code}`));
    });
  });

const readBunVersion = async (root: string): Promise<string> => {
  const pkg: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const pm =
    typeof pkg === "object" &&
    pkg !== null &&
    "packageManager" in pkg &&
    typeof pkg.packageManager === "string"
      ? pkg.packageManager
      : "";
  const match = /^bun@([0-9]+\.[0-9]+\.[0-9]+)$/.exec(pm);
  if (!match?.[1]) {
    throw new Error(`package.json packageManager is not bun@X.Y.Z: ${pm}`);
  }
  return match[1];
};

const checkUpdaterPubkeyConfigured = async (root: string): Promise<void> => {
  // Also asserts package.json and desktop/Cargo.toml versions match before compiling.
  await readPackageVersion(root);
  const conf = await readFile(join(root, "desktop", "tauri.conf.json"), "utf8");
  if (conf.includes(PUBKEY_PLACEHOLDER)) {
    throw new Error(
      `desktop/tauri.conf.json still contains ${PUBKEY_PLACEHOLDER} (see docs/releasing.md)`,
    );
  }
};

const loadUpdaterSigningEnv = async (): Promise<{
  TAURI_SIGNING_PRIVATE_KEY: string;
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD?: string;
}> => {
  const fromEnv = process.env.TAURI_SIGNING_PRIVATE_KEY?.trim();
  const keyFile = process.env.PURR_UPDATER_KEY_FILE ?? join(homedir(), ".purr-keys", "updater.key");
  let privateKey = fromEnv;
  if (!privateKey && existsSync(keyFile)) {
    privateKey = (await readFile(keyFile, "utf8")).trim();
  }
  if (!privateKey) {
    throw new Error(
      `missing updater signing key: set TAURI_SIGNING_PRIVATE_KEY or place key at ${keyFile}`,
    );
  }
  const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  return {
    TAURI_SIGNING_PRIVATE_KEY: privateKey,
    ...(password !== undefined ? { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password } : {}),
  };
};

const GRAMMAR_INPUT_FILES = ["Dockerfile", "build.ts", "verify.ts", "manifest.json"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const distMatchesCurrentSources = async (root: string, distDir: string): Promise<boolean> => {
  const buildInputsPath = join(distDir, "build-inputs.json");
  if (!existsSync(join(distDir, "manifest.json")) || !existsSync(buildInputsPath)) {
    return false;
  }
  try {
    const raw: unknown = JSON.parse(await readFile(buildInputsPath, "utf8"));
    if (!isRecord(raw) || typeof raw.manifestSha256 !== "string" || !isRecord(raw.files)) {
      return false;
    }
    const grammarsDir = join(root, "grammars");
    for (const file of GRAMMAR_INPUT_FILES) {
      const srcPath = join(grammarsDir, file);
      if (!existsSync(srcPath)) return false;
      const expectedHash = sha256Hex(await readFile(srcPath));
      if (raw.files[file] !== expectedHash) return false;
      if (file === "manifest.json" && raw.manifestSha256 !== expectedHash) return false;
    }
    return true;
  } catch {
    return false;
  }
};

export interface EnsureGrammarsBuiltDeps {
  verify?: (outDir: string, options?: { quiet?: boolean }) => Promise<unknown>;
  build?: (root: string, distDir: string) => Promise<void>;
}

export const ensureGrammarsBuilt = async (
  root: string,
  deps: EnsureGrammarsBuiltDeps = {},
): Promise<void> => {
  const distDir = join(root, "grammars", "dist");
  const verify = deps.verify ?? verifyGrammars;
  const build =
    deps.build ??
    ((cwd: string, outDir: string) =>
      runStreaming(process.execPath, ["grammars/build.ts", "--out", outDir], { cwd }));

  if (await distMatchesCurrentSources(root, distDir)) {
    try {
      await verify(distDir, { quiet: true });
      return;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(
        `purr release: existing grammars/dist failed verification (${msg}); rebuilding...`,
      );
    }
  } else if (existsSync(distDir)) {
    console.log("purr release: existing grammars/dist is missing or stale; rebuilding...");
  }

  await rm(distDir, { recursive: true, force: true });
  console.log("purr release: building tree-sitter grammars into grammars/dist...");
  await build(root, distDir);
};

const buildNativeTarget = async (
  root: string,
  target: "aarch64-apple-darwin" | "x86_64-unknown-linux-gnu",
  bundleFlag: "app" | "appimage",
  outDir: string,
): Promise<void> => {
  await checkUpdaterPubkeyConfigured(root);
  const signingEnv = await loadUpdaterSigningEnv();
  await ensureGrammarsBuilt(root);
  await runStreaming(process.execPath, ["run", "codegen"], { cwd: root });

  await runStreaming(
    "bunx",
    [
      "--bun",
      "tauri",
      "build",
      "--target",
      target,
      "--bundles",
      bundleFlag,
      "--config",
      '{"bundle":{"createUpdaterArtifacts":true}}',
      "--",
      "--profile",
      "dist",
    ],
    {
      cwd: join(root, "desktop"),
      // A release build must list the Rust crates' licenses (cargo-about) and
      // bundle the exact verified grammars/dist rather than an ambient env var.
      env: {
        ...process.env,
        ...signingEnv,
        PURR_GRAMMARS_DIR: join(root, "grammars", "dist"),
        PURR_RELEASE: "1",
      },
    },
  );
  await packageBuild(root, target, "dist", outDir, true);
  console.log(`purr release: packaged ${target} into ${outDir}`);
};

const buildLinuxDocker = async (root: string, outDir: string): Promise<void> => {
  await checkUpdaterPubkeyConfigured(root);
  const signingEnv = await loadUpdaterSigningEnv();
  // Build grammars on the host first so the Linux container needs no nested Docker.
  await ensureGrammarsBuilt(root);

  const bunVersion = await readBunVersion(root);
  const absOut = resolve(root, outDir);
  await mkdir(absOut, { recursive: true });

  console.log(`purr release: building Docker builder image (${DOCKER_IMAGE})...`);
  await runStreaming(
    "docker",
    [
      "build",
      "--platform",
      "linux/amd64",
      "--build-arg",
      `BUN_VERSION=${bunVersion}`,
      "-t",
      DOCKER_IMAGE,
      "-f",
      join(root, "desktop", "Dockerfile.linux"),
      join(root, "desktop"),
    ],
    { cwd: root },
  );

  const hostUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const hostGid = typeof process.getgid === "function" ? process.getgid() : undefined;
  const chownStep =
    hostUid !== undefined && hostGid !== undefined ? `chown -R ${hostUid}:${hostGid} /out` : "true";

  // Root-anchored rsync excludes (`/dist`, never bare `dist`) so `/src/grammars/dist`
  // is copied into `/work/grammars/dist` while host build outputs stay isolated.
  const containerScript = [
    "set -euo pipefail",
    "mkdir -p /cache/target /cache/bun /work",
    "rsync -a --delete --exclude /node_modules --exclude /web/dist --exclude /web/styled-system --exclude /desktop/target --exclude /desktop/gen --exclude /dist --exclude /.git --exclude /graft /src/ /work/",
    "ln -sfn /cache/target /work/desktop/target",
    "cd /work",
    "BUN_INSTALL_CACHE_DIR=/cache/bun bun install --frozen-lockfile --ignore-scripts",
    "bun run codegen",
    '(cd /work/desktop && bunx --bun tauri build --target x86_64-unknown-linux-gnu --bundles appimage --config \'{"bundle":{"createUpdaterArtifacts":true}}\' -- --profile dist)',
    "bun /work/scripts/package-desktop-release.ts --root /work --target x86_64-unknown-linux-gnu --profile dist --out /out",
    chownStep,
  ].join(" && ");

  console.log("purr release: compiling Linux x64 AppImage in Docker...");
  await runStreaming(
    "docker",
    [
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      // A release build must list the Rust crates' licenses (cargo-about).
      "-e",
      "PURR_RELEASE=1",
      // Pass signing env by name only so values never appear in argv / ps.
      "-e",
      "TAURI_SIGNING_PRIVATE_KEY",
      ...(signingEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD !== undefined
        ? ["-e", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]
        : []),
      "-v",
      `${root}:/src:ro`,
      "-v",
      `${absOut}:/out`,
      "-v",
      "purr-linux-cargo-registry:/opt/cargo/registry",
      "-v",
      "purr-linux-cargo-git:/opt/cargo/git",
      "-v",
      "purr-linux-cargo-target:/cache/target",
      "-v",
      "purr-linux-bun-cache:/cache/bun",
      DOCKER_IMAGE,
      "bash",
      "-c",
      containerScript,
    ],
    {
      cwd: root,
      env: { ...process.env, ...signingEnv },
    },
  );
  console.log(`purr release: packaged x86_64-unknown-linux-gnu into ${absOut}`);
};

const copyFilesFlat = async (srcDir: string, destDir: string): Promise<string[]> => {
  const copied: string[] = [];
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const full = join(srcDir, entry.name);
    if (entry.isDirectory()) {
      copied.push(...(await copyFilesFlat(full, destDir)));
    } else if (entry.isFile()) {
      await copyFile(full, join(destDir, entry.name));
      copied.push(entry.name);
    }
  }
  return copied;
};

const pullCiArtifacts = async (
  root: string,
  outDir: string,
  explicitRunId?: string,
  allowShaMismatch = false,
): Promise<void> => {
  const { stdout: headOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root });
  const localHead = headOut.trim();

  let runId = explicitRunId?.trim();
  let runSha = "";
  if (!runId) {
    const { stdout } = await execFileAsync(
      "gh",
      [
        "run",
        "list",
        "--workflow",
        "release.yml",
        "--status",
        "success",
        "--limit",
        "1",
        "--json",
        "databaseId,headSha",
      ],
      { cwd: root },
    );
    const parsed: unknown = JSON.parse(stdout);
    const first = Array.isArray(parsed) && parsed.length > 0 ? (parsed[0] as unknown) : null;
    if (
      typeof first !== "object" ||
      first === null ||
      !("databaseId" in first) ||
      typeof first.databaseId !== "number"
    ) {
      throw new Error("no successful release.yml workflow run found; pass --run <id>");
    }
    runId = String(first.databaseId);
    runSha = "headSha" in first && typeof first.headSha === "string" ? first.headSha : "";
  } else {
    const { stdout } = await execFileAsync(
      "gh",
      ["run", "view", runId, "--json", "headSha,conclusion"],
      { cwd: root },
    );
    const info: unknown = JSON.parse(stdout);
    if (typeof info === "object" && info !== null) {
      if ("conclusion" in info && info.conclusion !== "success") {
        throw new Error(
          `workflow run ${runId} did not succeed (conclusion: ${String(info.conclusion)})`,
        );
      }
      runSha = "headSha" in info && typeof info.headSha === "string" ? info.headSha : "";
    }
  }

  if (!allowShaMismatch && runSha !== "" && runSha !== localHead) {
    throw new Error(
      `workflow run ${runId} built commit ${runSha.slice(0, 12)}, which does not match local HEAD ${localHead.slice(0, 12)} (wait for the run on HEAD to finish, or pass --allow-sha-mismatch)`,
    );
  }

  const absOut = resolve(root, outDir);
  await mkdir(absOut, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "purr-ci-artifacts-"));
  try {
    console.log(`purr release: downloading purr-* artifacts from workflow run ${runId}...`);
    await runStreaming("gh", ["run", "download", runId, "--pattern", "purr-*", "--dir", scratch], {
      cwd: root,
    });
    const copied = await copyFilesFlat(scratch, absOut);
    if (copied.length === 0) {
      throw new Error(`workflow run ${runId} had no matching purr-* files`);
    }
    console.log(`purr release: downloaded ${copied.toSorted().join(", ")} -> ${absOut}`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: {
      out: { type: "string" },
      root: { type: "string", default: "." },
      run: { type: "string" },
      "allow-sha-mismatch": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });

  const cmd = positionals[0];
  if (values.help || !cmd) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }

  const root = resolve(values.root);
  const releaseDir = values.out ?? "dist/release";

  switch (cmd) {
    case "build-macos":
      await buildNativeTarget(root, "aarch64-apple-darwin", "app", releaseDir);
      break;

    case "build-linux":
      await buildNativeTarget(root, "x86_64-unknown-linux-gnu", "appimage", releaseDir);
      break;

    case "build-linux-docker":
      await buildLinuxDocker(root, releaseDir);
      break;

    case "pull-ci":
      await pullCiArtifacts(root, releaseDir, values.run, values["allow-sha-mismatch"]);
      break;

    default:
      console.error(`unknown command: ${cmd}\n\n${USAGE}`);
      process.exit(1);
  }
}
