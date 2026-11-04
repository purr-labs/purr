// Reproducible Docker-based tree-sitter grammar and query build pipeline.
// Usage: bun grammars/build.ts [--out <dir>] [--only <id1,id2>] [--check-reproducible]
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type GrammarEntry,
  type GrammarOutputs,
  listRelativeFiles,
  type Manifest,
  type OutputFileMeta,
  parseManifestJson,
  parsePackageJson,
  type QueryRef,
  sha256Hex,
  verifyGrammars,
} from "./verify.ts";

/** The toolchain's platform (tree-sitter CLI, wasi-sdk and binaryen are x86-64 Linux builds). */
const DOCKER_PLATFORM = "linux/amd64";
const HERE = import.meta.dirname;
const MANIFEST_PATH = join(HERE, "manifest.json");
const DOCKERFILE_PATH = join(HERE, "Dockerfile");
const PACKAGE_JSON_PATH = join(HERE, "package.json");
const BUILD_SCRIPT_PATH = join(HERE, "build.ts");
const VERIFY_SCRIPT_PATH = join(HERE, "verify.ts");
const DEFAULT_OUT_DIR = join(HERE, "dist");

/** Returns a copy of process.env with all GIT_* variables unset. */
const cleanGitEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("GIT_")) {
      env[k] = v;
    }
  }
  return env;
};

interface ParsedArgs {
  outDir: string;
  only: Set<string> | null;
  checkReproducible: boolean;
}

const repoKey = (repo: string, commit: string): string => `${repo}#${commit}`;

const parseArgs = (rawArgs: string[]): ParsedArgs => {
  let outDir = DEFAULT_OUT_DIR;
  let only: Set<string> | null = null;
  let checkReproducible = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "--out" && rawArgs[i + 1]) {
      outDir = resolve(rawArgs[++i]!);
    } else if (a === "--only" && rawArgs[i + 1]) {
      only = new Set(
        rawArgs[++i]!.split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a === "--check-reproducible") {
      checkReproducible = true;
    } else if (!a?.startsWith("-")) {
      outDir = resolve(a!);
    } else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  return { outDir, only, checkReproducible };
};

export const applyQueryReplacements = (
  rawContent: string,
  q: QueryRef,
  grammarId: string,
): string => {
  let content = rawContent.replaceAll("\r\n", "\n");
  if (!q.replacements || q.replacements.length === 0) {
    return content;
  }
  for (const rep of q.replacements) {
    if (!content.includes(rep.from)) {
      throw new Error(
        `Query replacement pattern not found in ${q.repo}@${q.commit}:${q.path} for ${grammarId} (${rep.reason})`,
      );
    }
    content = content.replaceAll(rep.from, rep.to);
  }
  return content;
};

interface BuildResultItem {
  id: string;
  buildSeconds: number;
  wasmBytes: number;
  wasmGzipBytes: number;
  outputs: GrammarOutputs;
}

export interface BuildRunSummary {
  outDir: string;
  totalWasmBytes: number;
  totalWasmGzipBytes: number;
  totalBuildWallSeconds: number;
  sumGrammarBuildSeconds: number;
  sha256Sums: string;
}

const ensureSafeOutDir = (targetDir: string): void => {
  const resolved = resolve(targetDir);
  if (resolved === resolve(HERE)) {
    throw new Error(`Refusing to use source directory ${HERE} as output directory`);
  }
  if (resolved === "/tmp/purr-grammars/out") {
    throw new Error("Refusing to overwrite shared /tmp/purr-grammars/out directory");
  }
};

const buildDockerImage = (options: {
  noCache: boolean;
}): { imageDigest: string; buildSeconds: number } => {
  const modeLabel = options.noCache ? "--no-cache (fresh toolchain build)" : "cached";
  console.log(`[1/5] Building Docker toolchain image (${modeLabel})...`);
  const iidTmpDir = mkdtempSync(join(tmpdir(), "purr-grammar-iid-"));
  const iidFile = join(iidTmpDir, "iid");
  try {
    const t0 = performance.now();
    // The toolchain is x86-64 Linux; on an arm64 host (Apple Silicon) Docker
    // runs it under emulation rather than pulling the arm64 base image.
    const args = ["docker", "build", "--platform", DOCKER_PLATFORM];
    if (options.noCache) {
      args.push("--no-cache");
    }
    args.push("--iidfile", iidFile, "-f", DOCKERFILE_PATH, HERE);

    const dockerBuild = Bun.spawnSync(args, {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (dockerBuild.exitCode !== 0 || !existsSync(iidFile)) {
      throw new Error("Failed to build Docker toolchain image");
    }
    const imageDigest = readFileSync(iidFile, "utf8").trim();
    if (!/^sha256:[0-9a-f]{64}$/.test(imageDigest)) {
      throw new Error(`Unexpected Docker image digest format: ${imageDigest}`);
    }
    const buildSeconds = Number(((performance.now() - t0) / 1000).toFixed(3));
    console.log(
      `      Docker image ready in ${buildSeconds.toFixed(2)}s (${imageDigest.slice(0, 24)}...)`,
    );
    return { imageDigest, buildSeconds };
  } finally {
    rmSync(iidTmpDir, { recursive: true, force: true });
  }
};

export const buildOnce = async (
  outDir: string,
  only: Set<string> | null,
  dockerImageDigest: string,
): Promise<BuildRunSummary> => {
  ensureSafeOutDir(outDir);
  if (!/^sha256:[0-9a-f]{64}$/.test(dockerImageDigest)) {
    throw new Error(
      `Expected content-addressed Docker image digest (sha256:...), got ${dockerImageDigest}`,
    );
  }

  const rawManifestText = readFileSync(MANIFEST_PATH, "utf8");
  const manifest: Manifest = parseManifestJson(rawManifestText);
  const entries = Object.values(manifest.grammars).filter((g) => !only || only.has(g.id));

  if (entries.length === 0) {
    throw new Error("No matching grammars found in manifest.json");
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const scratchRoot = mkdtempSync(join(tmpdir(), "purr-grammars-scratch-"));
  const reposDir = join(scratchRoot, "repos");
  mkdirSync(reposDir, { recursive: true });

  interface RepoSpec {
    repo: string;
    commit: string;
    slug: string;
    licenseFile: string;
    bundledLicensePath: string;
  }

  const repoMap = new Map<string, RepoSpec>();

  const addRepoSpec = (
    repo: string,
    commit: string,
    licenseFile: string,
    bundledLicensePath: string,
  ) => {
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new Error(`Invalid commit SHA "${commit}" for ${repo}: must be 40-char lowercase hex`);
    }
    const key = repoKey(repo, commit);
    if (!repoMap.has(key)) {
      const slug = `${repo.split("/").slice(-2).join("__")}__${commit.slice(0, 12)}`;
      repoMap.set(key, { repo, commit, slug, licenseFile, bundledLicensePath });
    }
  };

  for (const g of entries) {
    addRepoSpec(g.repo, g.commit, g.licenseFile, g.bundledLicensePath);
    for (const q of [...g.highlights, ...g.injections]) {
      addRepoSpec(q.repo, q.commit, q.licenseFile, q.bundledLicensePath);
    }
  }
  if (!only) {
    for (const s of manifest.sources) {
      addRepoSpec(s.repo, s.commit, s.licenseFile, s.bundledLicensePath);
    }
  }

  try {
    console.log(`[2/5] Fetching ${repoMap.size} pinned upstream repositories into ${reposDir}...`);
    const fetchStart = performance.now();
    const gitEnv = cleanGitEnv();
    const repoList = Array.from(repoMap.values());
    const FETCH_CONCURRENCY = 6;
    let fetchCursor = 0;

    const cloneWorker = async (): Promise<void> => {
      while (fetchCursor < repoList.length) {
        const item = repoList[fetchCursor++];
        if (!item) break;
        const dest = join(reposDir, item.slug);
        mkdirSync(dest, { recursive: true });

        const runGit = async (args: string[]): Promise<string> => {
          const proc = Bun.spawn(["git", "-C", dest, "-c", "gc.auto=0", ...args], {
            env: gitEnv,
            stdout: "pipe",
            stderr: "pipe",
          });
          const code = await proc.exited;
          if (code !== 0) {
            const err = await new Response(proc.stderr).text();
            throw new Error(`git ${args.join(" ")} failed in ${item.repo}: ${err}`);
          }
          return (await new Response(proc.stdout).text()).trim();
        };

        await runGit(["init", "-q"]);
        await runGit(["remote", "add", "origin", `${item.repo}.git`]);
        await runGit(["fetch", "-q", "--depth", "1", "origin", item.commit]);
        await runGit(["checkout", "-q", "--detach", "FETCH_HEAD"]);
        const actualSha = await runGit(["rev-parse", "HEAD"]);
        if (actualSha !== item.commit) {
          throw new Error(
            `Commit mismatch for ${item.repo}: expected ${item.commit}, got ${actualSha}`,
          );
        }
        console.log(
          `      Pinned ${item.repo.replace("https://github.com/", "")} @ ${actualSha.slice(0, 12)}`,
        );
      }
    };

    await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, () => cloneWorker()));
    const fetchSec = (performance.now() - fetchStart) / 1000;
    console.log(`      Cloned & verified ${repoMap.size} repositories in ${fetchSec.toFixed(2)}s`);

    // Copy and verify every required upstream licence text into LICENSES/
    const licensesDir = join(outDir, "LICENSES");
    mkdirSync(licensesDir, { recursive: true });
    const licenseShaByPath = new Map<string, string>();

    for (const item of repoList) {
      const srcLicPath = join(reposDir, item.slug, item.licenseFile);
      if (!existsSync(srcLicPath)) {
        throw new Error(
          `Missing required licence file "${item.licenseFile}" in ${item.repo}@${item.commit}`,
        );
      }
      const licBuf = readFileSync(srcLicPath);
      if (licBuf.toString("utf8").trim().length === 0) {
        throw new Error(`Empty licence file "${item.licenseFile}" in ${item.repo}@${item.commit}`);
      }
      const destLicPath = join(outDir, item.bundledLicensePath);
      mkdirSync(join(destLicPath, ".."), { recursive: true });
      writeFileSync(destLicPath, licBuf);
      const licSha = sha256Hex(licBuf);
      licenseShaByPath.set(item.bundledLicensePath, licSha);
    }

    const uid = process.getuid ? process.getuid() : 1000;
    const gid = process.getgid ? process.getgid() : 1000;

    console.log(
      `[3/5] Building ${entries.length} .wasm grammars inside Docker (${dockerImageDigest.slice(0, 24)}..., --network none)...`,
    );
    const totalBuildStart = performance.now();

    // Schedule long-running builds (sql, swift, kotlin, cpp, csharp) first to minimize wall time
    const priorityOrder = new Map<string, number>([
      ["sql", 0],
      ["swift", 1],
      ["kotlin", 2],
      ["cpp", 3],
      ["csharp", 4],
      ["markdown_inline", 5],
      ["bash", 6],
      ["markdown", 7],
      ["ruby", 8],
    ]);
    const workQueue = entries.toSorted(
      (a, b) => (priorityOrder.get(a.id) ?? 50) - (priorityOrder.get(b.id) ?? 50),
    );

    const resultsById = new Map<string, BuildResultItem>();
    const BUILD_CONCURRENCY = 4;
    let buildCursor = 0;

    const buildGrammar = async (g: GrammarEntry): Promise<void> => {
      const repoInfo = repoMap.get(repoKey(g.repo, g.commit))!;
      const containerRepoPath = `/work/repos/${repoInfo.slug}`;
      const containerGrammarDir = g.subdir ? `${containerRepoPath}/${g.subdir}` : containerRepoPath;

      const langOutDir = join(outDir, g.id);
      mkdirSync(langOutDir, { recursive: true });
      const wasmFileName = `${g.id}.wasm`;
      const wasmRelPath = `${g.id}/${wasmFileName}`;
      const hostWasmPath = join(langOutDir, wasmFileName);
      const containerWasmPath = `/out/${wasmRelPath}`;

      const shellCmd = g.generate
        ? `tree-sitter generate --abi 15 --js-runtime native "${containerGrammarDir}/grammar.js" -o "${containerGrammarDir}/src" && tree-sitter build --wasm -o "${containerWasmPath}" "${containerGrammarDir}"`
        : `tree-sitter build --wasm -o "${containerWasmPath}" "${containerGrammarDir}"`;

      const t0 = performance.now();
      const proc = Bun.spawn(
        [
          "docker",
          "run",
          "--platform",
          DOCKER_PLATFORM,
          "--rm",
          "--network",
          "none",
          "-u",
          `${uid}:${gid}`,
          "-e",
          "HOME=/tmp",
          "-v",
          `${scratchRoot}:/work`,
          "-v",
          `${outDir}:/out`,
          dockerImageDigest,
          "sh",
          "-c",
          shellCmd,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

      const exitCode = await proc.exited;
      const buildSeconds = Number(((performance.now() - t0) / 1000).toFixed(3));

      if (exitCode !== 0 || !existsSync(hostWasmPath)) {
        const outStr = await new Response(proc.stdout).text();
        const errStr = await new Response(proc.stderr).text();
        const errText = `${outStr}\n${errStr}`.trim();
        throw new Error(`Failed to build ${g.id} (${buildSeconds.toFixed(2)}s): ${errText}`);
      }

      const wasmBuf = readFileSync(hostWasmPath);
      const wasmBytes = wasmBuf.byteLength;
      const wasmGzipBytes = Bun.gzipSync(wasmBuf).byteLength;
      const wasmSha256 = sha256Hex(wasmBuf);

      // Assemble highlights.scm
      const highlightParts: string[] = [];
      for (const q of g.highlights) {
        const qRepo = repoMap.get(repoKey(q.repo, q.commit))!;
        const qHostPath = join(reposDir, qRepo.slug, q.path);
        if (!existsSync(qHostPath)) {
          throw new Error(
            `Missing highlight query source ${q.path} in ${q.repo}@${q.commit} for ${g.id}`,
          );
        }
        const rawQuery = readFileSync(qHostPath, "utf8");
        const adapted = applyQueryReplacements(rawQuery, q, g.id);
        highlightParts.push(adapted.trimEnd());
      }
      const highlightsContent = `${highlightParts.join("\n\n")}\n`;
      const highlightsRelPath = `${g.id}/highlights.scm`;
      writeFileSync(join(langOutDir, "highlights.scm"), highlightsContent, "utf8");
      const highlightsBytes = Buffer.byteLength(highlightsContent, "utf8");
      const highlightsSha256 = sha256Hex(highlightsContent);

      // Assemble injections.scm if present
      let injectionsMeta: OutputFileMeta | null = null;
      if (g.injections.length > 0) {
        const injectionParts: string[] = [];
        for (const q of g.injections) {
          const qRepo = repoMap.get(repoKey(q.repo, q.commit))!;
          const qHostPath = join(reposDir, qRepo.slug, q.path);
          if (!existsSync(qHostPath)) {
            throw new Error(
              `Missing injection query source ${q.path} in ${q.repo}@${q.commit} for ${g.id}`,
            );
          }
          const rawQuery = readFileSync(qHostPath, "utf8");
          const adapted = applyQueryReplacements(rawQuery, q, g.id);
          injectionParts.push(adapted.trimEnd());
        }
        const injectionsContent = `${injectionParts.join("\n\n")}\n`;
        const injectionsRelPath = `${g.id}/injections.scm`;
        writeFileSync(join(langOutDir, "injections.scm"), injectionsContent, "utf8");
        const injectionsBytes = Buffer.byteLength(injectionsContent, "utf8");
        const injectionsSha256 = sha256Hex(injectionsContent);
        injectionsMeta = {
          path: injectionsRelPath,
          sha256: injectionsSha256,
          bytes: injectionsBytes,
        };
      }

      console.log(
        `  [OK]   ${g.id.padEnd(16)} | ${buildSeconds.toFixed(2).padStart(6)}s | raw: ${String(wasmBytes).padStart(9)} B | gzip: ${String(wasmGzipBytes).padStart(8)} B | sha256: ${wasmSha256.slice(0, 16)}...`,
      );

      resultsById.set(g.id, {
        id: g.id,
        buildSeconds,
        wasmBytes,
        wasmGzipBytes,
        outputs: {
          wasm: {
            path: wasmRelPath,
            sha256: wasmSha256,
            bytes: wasmBytes,
          },
          highlights: {
            path: highlightsRelPath,
            sha256: highlightsSha256,
            bytes: highlightsBytes,
          },
          injections: injectionsMeta,
        },
      });
    };

    const buildWorker = async (): Promise<void> => {
      while (buildCursor < workQueue.length) {
        const item = workQueue[buildCursor++];
        if (!item) break;
        await buildGrammar(item);
      }
    };

    await Promise.all(Array.from({ length: BUILD_CONCURRENCY }, () => buildWorker()));

    const totalBuildWallSeconds = Number(((performance.now() - totalBuildStart) / 1000).toFixed(3));
    const orderedResults = entries.map((g) => resultsById.get(g.id)!);
    const sumGrammarBuildSeconds = Number(
      orderedResults.reduce((acc, r) => acc + r.buildSeconds, 0).toFixed(3),
    );
    const totalWasmBytes = orderedResults.reduce((acc, r) => acc + r.wasmBytes, 0);
    const totalWasmGzipBytes = orderedResults.reduce((acc, r) => acc + r.wasmGzipBytes, 0);

    // Write output manifest.json with per-output sha256 and per-source licenseSha256
    const outputManifest: Manifest = parseManifestJson(rawManifestText);
    for (const src of outputManifest.sources) {
      const licSha = licenseShaByPath.get(src.bundledLicensePath);
      if (licSha) {
        src.licenseSha256 = licSha;
      }
    }
    for (const g of entries) {
      const res = resultsById.get(g.id)!;
      const targetEntry = outputManifest.grammars[g.id];
      if (targetEntry) {
        targetEntry.outputs = res.outputs;
      }
    }
    const outputManifestContent = `${JSON.stringify(outputManifest, null, 2)}\n`;
    writeFileSync(join(outDir, "manifest.json"), outputManifestContent, "utf8");

    // Write deterministic build-inputs.json (base image digest + verified toolchain sha256s + script/manifest hashes)
    const pkgJsonRaw = readFileSync(PACKAGE_JSON_PATH, "utf8");
    const pkgJson = parsePackageJson(pkgJsonRaw);
    const buildInputs = {
      package: {
        name: pkgJson.name,
        version: pkgJson.version,
      },
      dockerBaseImage: manifest.toolchain.dockerBaseImage,
      toolchain: {
        treeSitterCli: manifest.toolchain.treeSitterCli,
        wasiSdk: manifest.toolchain.wasiSdk,
        binaryen: manifest.toolchain.binaryen,
      },
      manifestSha256: sha256Hex(rawManifestText),
      files: {
        Dockerfile: sha256Hex(readFileSync(DOCKERFILE_PATH)),
        "build.ts": sha256Hex(readFileSync(BUILD_SCRIPT_PATH)),
        "verify.ts": sha256Hex(readFileSync(VERIFY_SCRIPT_PATH)),
        "manifest.json": sha256Hex(rawManifestText),
        "package.json": sha256Hex(pkgJsonRaw),
      },
    };
    const buildInputsContent = `${JSON.stringify(buildInputs, null, 2)}\n`;
    writeFileSync(join(outDir, "build-inputs.json"), buildInputsContent, "utf8");

    // Copy package.json into outDir so outDir is ready for npm publish
    writeFileSync(join(outDir, "package.json"), pkgJsonRaw, "utf8");

    // Recursively enumerate outDir and write sorted SHA256SUMS for every file except SHA256SUMS itself
    const sortedPaths = listRelativeFiles(outDir).filter((relPath) => relPath !== "SHA256SUMS");
    const sha256Lines = sortedPaths.map(
      (relPath) => `${sha256Hex(readFileSync(join(outDir, relPath)))}  ${relPath}`,
    );
    const sha256Sums = `${sha256Lines.join("\n")}\n`;
    writeFileSync(join(outDir, "SHA256SUMS"), sha256Sums, "utf8");

    console.log(
      `[4/5] Running build-time verification (licences, web-tree-sitter load, query compilation, predicates, injections)...`,
    );
    await verifyGrammars(outDir, { only, quiet: false });

    console.log(`[5/5] Summary:`);
    console.log(`      Succeeded: ${entries.length}/${entries.length}`);
    console.log(
      `      Total Wasm compile wall time: ${totalBuildWallSeconds.toFixed(2)}s (sum: ${sumGrammarBuildSeconds.toFixed(2)}s)`,
    );
    console.log(
      `      Total Wasm size: ${(totalWasmBytes / 1024 / 1024).toFixed(2)} MiB (${totalWasmBytes} B) raw, ${(totalWasmGzipBytes / 1024 / 1024).toFixed(2)} MiB (${totalWasmGzipBytes} B) gzipped`,
    );
    console.log(`      Outputs & SHA256SUMS (${sortedPaths.length} files) written to ${outDir}`);

    return {
      outDir,
      totalWasmBytes,
      totalWasmGzipBytes,
      totalBuildWallSeconds,
      sumGrammarBuildSeconds,
      sha256Sums,
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  const { outDir, only, checkReproducible } = parseArgs(process.argv.slice(2));

  if (!checkReproducible) {
    const { imageDigest } = buildDockerImage({ noCache: false });
    await buildOnce(outDir, only, imageDigest);
  } else {
    console.log("\n=== Reproducibility Check: Build 1 of 2 ===");
    const img1 = buildDockerImage({ noCache: false });
    const run1 = await buildOnce(outDir, only, img1.imageDigest);

    const run2Dir = mkdtempSync(join(tmpdir(), "purr-grammars-repro-run2-"));
    try {
      console.log("\n=== Reproducibility Check: Build 2 of 2 (--no-cache toolchain rebuild) ===");
      const img2 = buildDockerImage({ noCache: true });
      const run2 = await buildOnce(run2Dir, only, img2.imageDigest);

      if (run1.sha256Sums !== run2.sha256Sums) {
        console.error(
          "\n[FAIL] Reproducibility check failed: SHA256SUMS differ between Build 1 and Build 2!",
        );
        const lines1 = run1.sha256Sums.trim().split("\n");
        const lines2 = run2.sha256Sums.trim().split("\n");
        const maxLen = Math.max(lines1.length, lines2.length);
        for (let i = 0; i < maxLen; i++) {
          if (lines1[i] !== lines2[i]) {
            console.error(`  Build 1: ${lines1[i] ?? "<missing>"}`);
            console.error(
              `  Build 2: ${lines1[i] === undefined ? "<extra>" : (lines2[i] ?? "<missing>")}`,
            );
          }
        }
        process.exit(1);
      }

      const fileCount = run1.sha256Sums.trim().split("\n").length;
      console.log(
        `\n[PASS] Reproducibility check passed: SHA256SUMS are byte-for-byte identical across two independent builds including a --no-cache toolchain image rebuild (${fileCount} files).`,
      );
    } finally {
      rmSync(run2Dir, { recursive: true, force: true });
    }
  }
}
