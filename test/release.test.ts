import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { listRelativeFiles, sha256Hex } from "../grammars/verify.ts";
import { ensureGrammarsBuilt, loadR2Config } from "../scripts/release.ts";
import { testGrammarsDir } from "./helpers/grammarsDir.ts";
import { tmpDir } from "./helpers/tmp.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const GRAMMAR_SOURCE_FILES = ["Dockerfile", "build.ts", "verify.ts", "manifest.json"] as const;

const writeValidCheckoutWithDist = (root: string): string => {
  const grammarsSrcDir = join(root, "grammars");
  const distDir = join(grammarsSrcDir, "dist");
  mkdirSync(grammarsSrcDir, { recursive: true });
  for (const file of GRAMMAR_SOURCE_FILES) {
    cpSync(join(REPO_ROOT, "grammars", file), join(grammarsSrcDir, file));
  }

  cpSync(testGrammarsDir(), distDir, { recursive: true });
  rmSync(join(distDir, "package.json"), { force: true });

  const outManifestPath = join(distDir, "manifest.json");
  const outManifest: Record<string, unknown> = JSON.parse(readFileSync(outManifestPath, "utf8"));
  delete outManifest.package;
  writeFileSync(outManifestPath, `${JSON.stringify(outManifest, null, 2)}\n`, "utf8");

  const srcManifest: {
    toolchain: {
      dockerBaseImage: string;
      treeSitterCli: unknown;
      wasiSdk: unknown;
      binaryen: unknown;
    };
  } = JSON.parse(readFileSync(join(grammarsSrcDir, "manifest.json"), "utf8"));

  const fileHashes: Record<string, string> = {};
  for (const file of GRAMMAR_SOURCE_FILES) {
    fileHashes[file] = sha256Hex(readFileSync(join(grammarsSrcDir, file)));
  }
  const buildInputs = {
    dockerBaseImage: srcManifest.toolchain.dockerBaseImage,
    toolchain: {
      treeSitterCli: srcManifest.toolchain.treeSitterCli,
      wasiSdk: srcManifest.toolchain.wasiSdk,
      binaryen: srcManifest.toolchain.binaryen,
    },
    manifestSha256: fileHashes["manifest.json"]!,
    files: fileHashes,
  };
  writeFileSync(
    join(distDir, "build-inputs.json"),
    `${JSON.stringify(buildInputs, null, 2)}\n`,
    "utf8",
  );

  const relFiles = listRelativeFiles(distDir).filter((f) => f !== "SHA256SUMS");
  const sumLines = relFiles.map((f) => `${sha256Hex(readFileSync(join(distDir, f)))}  ${f}`);
  writeFileSync(join(distDir, "SHA256SUMS"), `${sumLines.join("\n")}\n`, "utf8");
  return distDir;
};

void test("ensureGrammarsBuilt reuses a verified, up-to-date grammars/dist without rebuilding", async (t) => {
  const root = tmpDir(t, "purr-release-grammars-ok-");
  writeValidCheckoutWithDist(root);

  let buildCalls = 0;
  await ensureGrammarsBuilt(root, {
    build: () => {
      buildCalls++;
      return Promise.resolve();
    },
  });
  assert.equal(buildCalls, 0);
});

void test("ensureGrammarsBuilt rebuilds when grammars/dist is missing, has unexpected package.json, is partial, or has stale build-inputs", async (t) => {
  // 1. Missing grammars/dist triggers build
  const missingRoot = tmpDir(t, "purr-release-grammars-missing-");
  mkdirSync(join(missingRoot, "grammars"), { recursive: true });
  let missingCalls = 0;
  await ensureGrammarsBuilt(missingRoot, {
    build: () => {
      missingCalls++;
      return Promise.resolve();
    },
  });
  assert.equal(missingCalls, 1);

  // 2. Leftover unexpected package.json fails real verifyGrammars, removes stale dist, and rebuilds
  const extraPkgRoot = tmpDir(t, "purr-release-grammars-pkg-");
  const extraPkgDist = writeValidCheckoutWithDist(extraPkgRoot);
  writeFileSync(join(extraPkgDist, "package.json"), '{"name":"stale"}\n', "utf8");
  let extraPkgCalls = 0;
  let distExistedAtBuildStart = true;
  await ensureGrammarsBuilt(extraPkgRoot, {
    build: (_r, outDir) => {
      distExistedAtBuildStart = existsSync(outDir);
      extraPkgCalls++;
      return Promise.resolve();
    },
  });
  assert.equal(extraPkgCalls, 1);
  assert.equal(distExistedAtBuildStart, false);

  // 3. Mismatched manifestSha256 (stale build-inputs.json) removes dist and rebuilds
  const staleRoot = tmpDir(t, "purr-release-grammars-stale-");
  const staleDist = writeValidCheckoutWithDist(staleRoot);
  const biPath = join(staleDist, "build-inputs.json");
  const bi: { manifestSha256: string; files: Record<string, string> } = JSON.parse(
    readFileSync(biPath, "utf8"),
  );
  bi.manifestSha256 = "0".repeat(64);
  bi.files["manifest.json"] = "0".repeat(64);
  writeFileSync(biPath, `${JSON.stringify(bi, null, 2)}\n`, "utf8");
  let staleCalls = 0;
  let staleDistRemoved = false;
  await ensureGrammarsBuilt(staleRoot, {
    build: (_r, outDir) => {
      staleDistRemoved = !existsSync(outDir);
      staleCalls++;
      return Promise.resolve();
    },
  });
  assert.equal(staleCalls, 1);
  assert.equal(staleDistRemoved, true);

  // 4. Partial (--only) dist missing grammars fails real verifyGrammars and rebuilds
  const partialRoot = tmpDir(t, "purr-release-grammars-partial-");
  const partialDist = writeValidCheckoutWithDist(partialRoot);
  rmSync(join(partialDist, "rust"), { recursive: true, force: true });
  let partialCalls = 0;
  await ensureGrammarsBuilt(partialRoot, {
    build: () => {
      partialCalls++;
      return Promise.resolve();
    },
  });
  assert.equal(partialCalls, 1);
});

void test("loadR2Config reads the first non-empty account id, as a workflow passes unset secrets as empty strings", () => {
  // The release workflow's publish step: R2_ACCOUNT_ID is not set, the
  // repository's CLOUDFLARE_ACCOUNT_ID is, R2_BUCKET is an unset variable.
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
