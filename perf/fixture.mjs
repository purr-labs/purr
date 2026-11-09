// perf/fixture.mjs — the benchmark's fixture: a deterministic repo with one
// 10,000-line file, a 60-file folder of mixed sizes and a generated lockfile,
// every file changed between base and head, served by purr against the in-process
// fake GitHub fetch (.smoke/fakeGitHubFetch.ts). Nothing here can reach GitHub.
import cp from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const BIG_FILE = "src/engine/engine.ts";
export const BIG_MD = "release-notes.md";
export const APP_DIR = "src/app";
export const LOCKFILE = "pnpm-lock.yaml";

const WORDS = [
  "widget",
  "purr",
  "render",
  "chunk",
  "anchor",
  "scroll",
  "layout",
  "commit",
  "effect",
  "signal",
  "buffer",
  "stream",
  "parser",
  "token",
  "cache",
  "window",
];

/** A seeded generator, so every build of the fixture is byte-identical. */
const seeded = (seed) => () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 2 ** 32;
};

const codeLine = (rand, i) => {
  const w = () => WORDS[Math.floor(rand() * WORDS.length)];
  switch (Math.floor(rand() * 6)) {
    case 0:
      return `export const ${w()}${i} = (${w()}: number, ${w()}: string): string => \`${w()}-\${${w()}}\`;`;
    case 1:
      return `  // ${w()} ${w()} ${w()} the ${w()} before the ${w()} settles, so the ${w()} never ${w()} twice`;
    case 2:
      return `  if (${w()}.${w()} > ${i % 97}) return ${w()}(${w()}, "${w()}");`;
    case 3:
      return `  const ${w()} = [${Array.from({ length: 1 + Math.floor(rand() * 12) }, () => `"${w()}"`).join(", ")}];`;
    case 4:
      return "}";
    default:
      return `  ${w()}.${w()}(${w()}, { ${w()}: ${i}, ${w()}: true });`;
  }
};

const fileText = (lines, seed) => {
  const rand = seeded(seed);
  return Array.from({ length: lines }, (_, i) => codeLine(rand, i)).join("\n") + "\n";
};

/** The head version: every 23rd line rewritten, a line inserted every 211. */
const changed = (text, seed) => {
  const rand = seeded(seed ^ 0x5bd1e995);
  const out = [];
  text
    .trimEnd()
    .split("\n")
    .forEach((line, i) => {
      out.push(i % 23 === 7 ? codeLine(rand, i + 100_000) : line);
      if (i % 211 === 0) out.push(codeLine(rand, i + 200_000));
    });
  return out.join("\n") + "\n";
};

const lockText = (lines, seed) => {
  const rand = seeded(seed);
  return (
    Array.from({ length: lines }, (_, i) =>
      i % 4 === 0
        ? `/${WORDS[i % WORDS.length]}@${Math.floor(rand() * 9)}.${i % 50}.${i % 7}:`
        : `  resolution: {integrity: sha512-${Math.floor(rand() * 1e12).toString(36)}${i}}`,
    ).join("\n") + "\n"
  );
};

const mdSection = (rand, secIdx, isHead) => {
  const w = () => WORDS[Math.floor(rand() * WORDS.length)];
  const ver = isHead && secIdx % 3 === 0 ? "v2" : "v1";
  const lines = [
    `## Release ${secIdx + 1}: ${w()} ${ver}`,
    "",
    `The ${w()} subsystem now processes ${w()} batches with ${ver} scheduling and ${w()} safety.`,
    "",
    `- Verify ${w()} pipeline ${secIdx} (${ver})`,
    `- Update ${w()} cache and ${w()} anchor`,
    `  - Nested ${w()} check for ${ver}`,
    `- Confirm ${w()} metrics in dashboard`,
    "",
    "| Service | Stage | Target |",
    "| --- | --- | --- |",
    `| ${w()}-api | staging | ${ver} |`,
    `| ${w()}-worker | production | ${isHead && secIdx % 2 === 0 ? "canary-10%" : "auto"} |`,
    "",
    "```ts",
    `const release${secIdx} = "${ver}";`,
    `export const ok${secIdx} = release${secIdx}.length > 0;`,
    "```",
    "",
  ];
  return lines.join("\n");
};

const markdownText = (sections, seed, isHead = false) => {
  const rand = seeded(seed);
  const parts = ["# Purr Release Notes\n"];
  for (let s = 0; s < sections; s++) {
    parts.push(mdSection(rand, s, isHead));
  }
  return parts.join("\n") + "\n";
};

/**
 * This process's environment without git's repository-location variables.
 * Git exports them to hooks, and the pre-push hook runs the gate: inherited,
 * they point every git command the fixture runs at the repository being
 * pushed instead of the fixture — `-C` does not override them. (The purr it
 * serves gets an environment of its own.)
 */
export const isolatedEnv = (extra = {}) => {
  const env = { ...process.env, ...extra };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
  ])
    delete env[key];
  return env;
};

const git = (dir, ...args) =>
  cp.execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: isolatedEnv({
      GIT_AUTHOR_DATE: "2026-09-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-09-01T00:00:00Z",
    }),
  });

const write = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** The fixture's files at base, as [path, text] pairs. */
const baseFiles = () => {
  const files = [
    [BIG_FILE, fileText(10_000, 1)],
    [LOCKFILE, lockText(6_000, 2)],
  ];
  for (let n = 0; n < 60; n++) {
    files.push([`${APP_DIR}/mod-${String(n).padStart(2, "0")}.ts`, fileText(40 + n * 25, 100 + n)]);
  }
  files.push([BIG_MD, markdownText(75, 3, false)]);
  return files;
};

export function buildFixture(dir, { extraPrs = 8 } = {}) {
  const origin = path.join(dir, "github.com", "octo", "smoke.git");
  const clone = path.join(dir, "clone");
  fs.mkdirSync(origin, { recursive: true });
  cp.execFileSync("git", ["init", "-q", "--bare", origin], { env: isolatedEnv() });
  cp.execFileSync("git", ["clone", "-q", origin, clone], { stdio: "ignore", env: isolatedEnv() });
  git(clone, "config", "user.email", "s@s");
  git(clone, "config", "user.name", "smoke");
  const files = baseFiles();
  for (const [rel, text] of files) write(clone, rel, text);
  git(clone, "add", ".");
  git(clone, "commit", "-qm", "base");
  const base = git(clone, "rev-parse", "HEAD").trim();
  files.forEach(([rel, text], index) =>
    write(clone, rel, rel === BIG_MD ? markdownText(75, 3, true) : changed(text, index + 7)),
  );
  git(clone, "commit", "-aqm", "Rework the engine");
  const head = git(clone, "rev-parse", "HEAD").trim();
  git(clone, "push", "-q", "origin", `${base}:refs/heads/main`);
  git(clone, "push", "-q", "origin", `${head}:refs/pull/42/head`);
  git(clone, "checkout", "-qB", "main", base);
  const numstat = git(clone, "diff", "--numstat", base, head).trim().split("\n");
  const changedFiles = numstat.map((row) => {
    const [additions, deletions, file] = row.split("\t");
    return { path: file, additions: Number(additions), deletions: Number(deletions) };
  });

  const extraPrEntries = {};
  const modFiles = files.filter(([rel]) => rel.startsWith(`${APP_DIR}/mod-`));
  for (let p = 0; p < extraPrs; p++) {
    const prNum = 101 + p;
    git(clone, "checkout", "-qB", `base-${prNum}`, base);
    write(
      clone,
      "src/engine/base.ts",
      `// base for PR ${prNum}\nexport const basePr = ${prNum};\n`,
    );
    git(clone, "add", "src/engine/base.ts");
    git(clone, "commit", "-qm", `base ${prNum}`);
    const prBase = git(clone, "rev-parse", "HEAD").trim();

    const pickedFiles = [];
    for (let k = 0; k < 40; k++) {
      const fileIdx = (k + p * 5) % modFiles.length;
      pickedFiles.push(modFiles[fileIdx]);
    }
    pickedFiles.forEach(([rel, text], idx) => {
      write(clone, rel, changed(text, prNum * 1000 + idx + 7));
    });
    git(clone, "commit", "-aqm", `PR ${prNum} rework`);
    const prHead = git(clone, "rev-parse", "HEAD").trim();
    git(clone, "push", "-q", "origin", `${prHead}:refs/pull/${prNum}/head`);

    const prNumstat = git(clone, "diff", "--numstat", prBase, prHead).trim().split("\n");
    const prChangedFiles = prNumstat.map((row) => {
      const [additions, deletions, file] = row.split("\t");
      return { path: file, additions: Number(additions), deletions: Number(deletions) };
    });
    extraPrEntries[prNum] = {
      base: prBase,
      head: prHead,
      files: prChangedFiles,
      changedFiles: prChangedFiles.length,
      title: `PR ${prNum}`,
    };
  }

  git(clone, "checkout", "-qB", "main", base);
  return { clone, origin, base, head, files: changedFiles, extraPrs: extraPrEntries };
}

/**
 * Builds the fixture under `dir` and serves it with the purr at `root`
 * (a checkout whose `web/dist` is built) on `port`, against the fake `gh`
 * from THIS checkout's `.smoke/`.
 */
export async function bootFixture({ root, port, dir }) {
  const serveTs = path.join(root, "perf", "serve.ts");
  if (!fs.existsSync(serveTs)) {
    throw new Error(
      `cannot boot fixture: ${serveTs} does not exist (base checkout predates in-process HTTP harness)`,
    );
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const fixture = buildFixture(dir);
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const additions = fixture.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = fixture.files.reduce((sum, file) => sum + file.deletions, 0);
  fs.writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
      headOid: fixture.head,
      merged: false,
      isDraft: false,
      mergeStateStatus: "CLEAN",
      mergeable: "MERGEABLE",
      reviewDecision: "APPROVED",
      headRefDeleted: false,
      title: "Rework the engine",
      assignees: [],
      reviewRequests: [],
      rollup: [],
      files: fixture.files,
      additions,
      deletions,
      changedFiles: fixture.files.length,
      extraPrs: fixture.extraPrs,
    }),
  );
  fs.writeFileSync(
    path.join(stateDir, "octo__smoke__42.json"),
    JSON.stringify({ approved: {}, collapsed: [], notes: [], repoPath: fixture.clone }) + "\n",
  );
  if (fixture.extraPrs) {
    for (const prNum of Object.keys(fixture.extraPrs)) {
      fs.writeFileSync(
        path.join(stateDir, `octo__smoke__${prNum}.json`),
        JSON.stringify({ approved: {}, collapsed: [], notes: [], repoPath: fixture.clone }) + "\n",
      );
    }
  }
  const smokeToken = "smoke_token_octocat";
  const smokeFp = crypto.createHash("sha256").update(smokeToken).digest("hex");
  fs.writeFileSync(
    path.join(stateDir, "fingerprints.json"),
    JSON.stringify(
      {
        [smokeFp]: { host: "github.com", userId: "U_octocat", login: "octocat" },
      },
      null,
      2,
    ) + "\n",
  );
  const bunBin = process.execPath;
  const proc = cp.spawn(
    bunBin,
    ["--use-system-ca", serveTs, "--dir", dir, "--port", String(port)],
    {
      cwd: fixture.clone,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        PURR_STATE_DIR: stateDir,
        PURR_CACHE_DIR: path.join(dir, "cache"),
      },
    },
  );
  let stderr = "";
  proc.stderr.on("data", (chunk) => (stderr += chunk));
  const url = `http://127.0.0.1:${port}/`;
  const started = Date.now();
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`purr exited: ${stderr}`);
    try {
      if ((await fetch(url)).ok) break;
    } catch {
      /* still starting */
    }
    if (Date.now() - started > 30_000) {
      proc.kill("SIGTERM");
      throw new Error(`purr did not answer on ${url}: ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    url,
    stop: async () => {
      proc.kill("SIGTERM");
      await new Promise((resolve) => proc.once("exit", resolve));
    },
  };
}
