// perf/fixture.mjs — the benchmark's fixture: a deterministic repo with one
// 10,000-line file, a 60-file folder of mixed sizes and a generated lockfile,
// every file changed between base and head, and a file of nested blocks in a PR of
// its own, served by purr against the in-process fake GitHub fetch
// (.smoke/fakeGitHubFetch.ts). Nothing here can reach GitHub.
import cp from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const BIG_FILE = "src/engine/engine.ts";
export const BIG_MD = "release-notes.md";
export const APP_DIR = "src/app";
export const LOCKFILE = "pnpm-lock.yaml";
/**
 * The PR for pinned opening lines and the scope line: one file of nested blocks. It has a base
 * branch of its own, so that no other PR's tree or diff has that file.
 */
export const NESTED_PR = 44;
export const NESTED_DIR = "src/nested";
export const NESTED_FILE = `${NESTED_DIR}/settle.ts`;
const NESTED_BASE = "nested-base";
export const NESTED_LINES = 10_000;
const NESTED_HUNKS = 40;
/** The PR whose commits carry artifacts (spec §7's artifact scenarios); #42 has none by default. */
export const ARTIFACT_PR = 43;
export const ARTIFACT_LOG = "Build log";
export const ARTIFACT_HTML = "Coverage report";
export const ARTIFACT_SUMMARY = "Review summary";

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

/**
 * The head version: every 23rd line rewritten, a line inserted every 211. With `fraction` below
 * 1, only the first `fraction` of the lines are (exactly as in the head version): a step on the
 * way to it.
 */
const changed = (text, seed, fraction = 1) => {
  const rand = seeded(seed ^ 0x5bd1e995);
  const out = [];
  const lines = text.trimEnd().split("\n");
  const cut = Math.floor(lines.length * fraction);
  lines.forEach((line, i) => {
    if (i >= cut) {
      out.push(line);
      return;
    }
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

const DEEPEST = " ".repeat(16);

/**
 * Valid TypeScript: one function around all of it, and in it one section after another that goes
 * down to blocks 8 deep. The lines two spaces in are in the function alone.
 */
export const nestedText = (lines, seed) => {
  const rand = seeded(seed);
  const w = () => WORDS[Math.floor(rand() * WORDS.length)];
  let id = 0;
  const calls = (depth, most) =>
    Array.from(
      { length: 1 + Math.floor(rand() * most) },
      () => `${"  ".repeat(depth)}${w()}.${w()}(${w()}, ${++id});`,
    );
  const section = () => [
    ...calls(1, 3),
    `  for (const ${w()}${++id} of ${w()}.${w()}) {`,
    ...calls(2, 2),
    `    if (${w()}.${w()} > ${++id}) {`,
    `      ${w()}.forEach((${w()}, index) => {`,
    ...calls(4, 2),
    `        while (${w()}.${w()} < index) {`,
    "          try {",
    `            if (${w()}.${w()} === ${++id}) {`,
    `              ${w()}.${w()}(() => {`,
    ...calls(8, 8),
    "              });",
    `            } else if (${w()}.${w()}) {`,
    ...calls(7, 3),
    "            } else {",
    ...calls(7, 2),
    "            }",
    "          } catch (error) {",
    ...calls(6, 2),
    "          }",
    "        }",
    "      });",
    `    } else if (${w()}.${w()} < ${++id}) {`,
    ...calls(3, 3),
    "    } else {",
    ...calls(3, 2),
    "    }",
    "  }",
  ];
  const out = [`export function settle(${WORDS.map((word) => `${word}: any`).join(", ")}) {`];
  for (let next = section(); out.length + next.length < lines; next = section()) out.push(...next);
  while (out.length < lines - 1) out.push(`  ${w()}.${w()}(${++id});`);
  return [...out, "}"].join("\n") + "\n";
};

/**
 * Its head version: `NESTED_HUNKS` of the deepest lines changed, far apart, half of them with a
 * line added. Half are the fourth in their block, so that the hunk starts inside all 8.
 */
export const nestedChanged = (text) => {
  const lines = text.trimEnd().split("\n");
  const apart = lines.length / NESTED_HUNKS;
  for (let hunk = NESTED_HUNKS - 1; hunk >= 0; hunk--) {
    const from = Math.floor((hunk + 0.25) * apart);
    const above = hunk % 4 < 2 ? 3 : 0;
    const at = lines.findIndex(
      (_, index) =>
        index >= from &&
        lines.slice(index - above, index + 1).every((line) => line.startsWith(DEEPEST)),
    );
    const added = hunk % 2 === 0 ? [] : [`${DEEPEST}widget.settled(${hunk});`];
    lines.splice(at, 1, lines[at].replace(");", ", true);"), ...added);
  }
  return lines.join("\n") + "\n";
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
 * The artifact PR's commits, oldest first: which of #42's changed files each one changes. The
 * big file changes in every commit, a quarter of its head changes at a time (see the build), so
 * a view of it differs at every commit.
 */
const ARTIFACT_PR_STEPS = [
  { title: "Rework the engine core", owns: () => false },
  {
    title: "Rework the first half of the app",
    owns: (rel) => rel.startsWith(`${APP_DIR}/mod-`) && Number(rel.slice(-5, -3)) < 30,
  },
  {
    title: "Rework the rest of the app",
    owns: (rel) =>
      (rel.startsWith(`${APP_DIR}/mod-`) && Number(rel.slice(-5, -3)) >= 30) || rel === LOCKFILE,
  },
  { title: "Update the release notes", owns: (rel) => rel === BIG_MD },
];

/**
 * A CI build log as Markdown: 6,000 lines (~430 KB) of step headings, fenced log output and
 * result lists, so the reader's bounded prefix and "Show all" both have real DOM to build.
 */
export const buildLogText = (commitIndex) => {
  const rand = seeded(900 + commitIndex);
  const w = () => WORDS[Math.floor(rand() * WORDS.length)];
  // A 40-character sha in a sentence: the reader's prose must wrap it at the narrowest Inspector,
  // and a table wider than the card must keep its cells' words whole (it scrolls on its own).
  const sha = crypto.createHash("sha1").update(`build-${commitIndex}`).digest("hex");
  const lines = [
    `# Build log — commit ${commitIndex + 1}`,
    "",
    `Built from ${sha} on the CI runner.`,
    "",
    "| Suite | Test | Result | Time |",
    "| --- | --- | --- | --- |",
    "| CheckoutButtonSuite | shows the formatted total for a checkout | passed | 12 ms |",
    "",
  ];
  for (let step = 1; lines.length < 6_000; step++) {
    lines.push(`## Step ${step}: ${w()} ${w()}`, "", "```text");
    for (let i = 0; i < 40; i++) {
      const ms = Math.floor(rand() * 900);
      lines.push(
        `2026-09-01T00:${String(step % 60).padStart(2, "0")}:${String(i).padStart(2, "0")}.${String(ms).padStart(3, "0")}Z ${w()}/${w()}-${step}.ts compiled ${w()} ${w()} chunk in ${ms} ms`,
      );
    }
    lines.push(
      "```",
      "",
      `- **${w()}**: ${Math.floor(rand() * 400)} modules, ${Math.floor(rand() * 90)} warnings`,
      `- ${w()} cache ${rand() > 0.5 ? "hit" : "miss"} for \`${w()}-${step}\``,
      "",
    );
  }
  return lines.slice(0, 6_000).join("\n") + "\n";
};

const summaryText = (version) =>
  [
    `# Review summary (v${version})`,
    "",
    "The engine rework splits the scheduler from the renderer.",
    "",
    "- [x] Engine core rewritten",
    `- [${version > 1 ? "x" : " "}] App modules migrated`,
    "- [ ] Release notes reviewed",
    "",
    "> [!NOTE]",
    "> Generated from the CI run.",
    "",
  ].join("\n");

const coverageHtml = (commitIndex) => {
  const rand = seeded(700 + commitIndex);
  const rows = Array.from({ length: 60 }, (_, n) => {
    const pct = (60 + rand() * 40).toFixed(1);
    return `<tr><td>${APP_DIR}/mod-${String(n).padStart(2, "0")}.ts</td><td>${pct}%</td></tr>`;
  }).join("\n");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Coverage</title>
<style>body{font:14px system-ui;margin:16px}table{border-collapse:collapse}td{padding:2px 8px;border-bottom:1px solid #ddd}</style>
</head><body><h1>Coverage — commit ${commitIndex + 1}</h1>
<table><thead><tr><th>File</th><th>Lines</th></tr></thead><tbody>
${rows}
</tbody></table></body></html>
`;
};

/**
 * The artifact PR's artifacts in GitHub's wire terms, each with its versions oldest first
 * (`.smoke/fakeGitHubFetch.ts` picks a commit's version by GitHub's rule). `commits` are the
 * PR's commit oids, oldest first.
 */
export const artifactsFor = (commits) => {
  // A long bot login (as GitHub Actions publishes under): the widest the author filter gets.
  const bot = { login: "github-actions[bot]", type: "Bot" };
  const human = { login: "octocat", type: "User" };
  const at = (n) => `2026-09-01T0${n}:30:00Z`;
  return [
    {
      id: 9001,
      number: 1,
      type: "generic",
      name: ARTIFACT_LOG,
      versions: commits.map((oid, index) => ({
        body: buildLogText(index),
        commit_oid: oid,
        created_at: at(index),
        actor: bot,
      })),
    },
    {
      id: 9002,
      number: 2,
      type: "generic",
      name: ARTIFACT_SUMMARY,
      versions: [
        { body: summaryText(1), commit_oid: null, created_at: at(0), actor: human },
        { body: summaryText(2), commit_oid: commits[2] ?? null, created_at: at(2), actor: human },
      ],
    },
    {
      id: 9003,
      number: 3,
      type: "embedded_html",
      name: ARTIFACT_HTML,
      versions: commits
        .map((oid, index) => ({ oid, index }))
        .filter(({ index }) => index % 2 === 1 || commits.length === 1)
        .map(({ oid, index }) => ({
          body: coverageHtml(index),
          commit_oid: oid,
          created_at: at(index),
          actor: bot,
        })),
    },
  ];
};

/**
 * This process's environment without git's repository-location variables.
 * Git exports them to hooks: inherited from one, they point every git command
 * the fixture runs at the hook's repository instead of the fixture — `-C` does
 * not override them. (The purr it serves gets an environment of its own.)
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
  const headText = files.map(([rel, text], index) =>
    rel === BIG_MD ? markdownText(75, 3, true) : changed(text, index + 7),
  );
  files.forEach(([rel], index) => write(clone, rel, headText[index]));
  git(clone, "commit", "-aqm", "Rework the engine");
  const head = git(clone, "rev-parse", "HEAD").trim();
  git(clone, "push", "-q", "origin", `${base}:refs/heads/main`);
  git(clone, "push", "-q", "origin", `${head}:refs/pull/42/head`);

  // The artifact PR: #42's change split into four commits, so its final tree (and its diff) is
  // #42's, and stepping its commits moves through four different diffs and artifact lists.
  git(clone, "checkout", "-qB", `pr-${ARTIFACT_PR}`, base);
  const artifactCommits = [];
  ARTIFACT_PR_STEPS.forEach(({ title, owns }, step) => {
    files.forEach(([rel, text], index) => {
      if (rel === BIG_FILE) {
        const fraction = (step + 1) / ARTIFACT_PR_STEPS.length;
        write(clone, rel, fraction === 1 ? headText[index] : changed(text, index + 7, fraction));
      } else if (owns(rel)) write(clone, rel, headText[index]);
    });
    git(clone, "commit", "-aqm", title);
    artifactCommits.push({ oid: git(clone, "rev-parse", "HEAD").trim(), messageHeadline: title });
  });
  const artifactHead = artifactCommits.at(-1).oid;
  // Its final tree is #42's head (git exits non-zero, and this throws, if not).
  git(clone, "diff", "--quiet", head, artifactHead);
  git(clone, "push", "-q", "origin", `${artifactHead}:refs/pull/${ARTIFACT_PR}/head`);

  git(clone, "checkout", "-qB", NESTED_BASE, base);
  const nested = nestedText(NESTED_LINES, 4);
  write(clone, NESTED_FILE, nested);
  git(clone, "add", ".");
  git(clone, "commit", "-qm", "Add the nested file");
  const nestedBase = git(clone, "rev-parse", "HEAD").trim();
  write(clone, NESTED_FILE, nestedChanged(nested));
  git(clone, "commit", "-aqm", "Rework the nested file");
  const nestedHead = git(clone, "rev-parse", "HEAD").trim();
  git(clone, "push", "-q", "origin", `${nestedBase}:refs/heads/${NESTED_BASE}`);
  git(clone, "push", "-q", "origin", `${nestedHead}:refs/pull/${NESTED_PR}/head`);

  git(clone, "checkout", "-qB", "main", base);
  const filesBetween = (from, to) =>
    git(clone, "diff", "--numstat", from, to)
      .trim()
      .split("\n")
      .map((row) => {
        const [additions, deletions, file] = row.split("\t");
        return { path: file, additions: Number(additions), deletions: Number(deletions) };
      });
  const changedFiles = filesBetween(base, head);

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

    const prChangedFiles = filesBetween(prBase, prHead);
    extraPrEntries[prNum] = {
      base: prBase,
      head: prHead,
      files: prChangedFiles,
      changedFiles: prChangedFiles.length,
      title: `PR ${prNum}`,
    };
  }

  git(clone, "checkout", "-qB", "main", base);
  return {
    clone,
    origin,
    base,
    head,
    files: changedFiles,
    extraPrs: extraPrEntries,
    artifactPr: { head: artifactHead, commits: artifactCommits },
    nestedPr: { base: nestedBase, head: nestedHead, files: filesBetween(nestedBase, nestedHead) },
  };
}

/**
 * Builds the fixture under `dir` and serves it with the purr at `root`
 * (a checkout whose `web/dist` is built) on `port`, against the fake `gh`
 * from THIS checkout's `.smoke/`. The artifact PR (#43) always carries
 * artifacts; `artifactsOnMainPr` gives #42 their newest versions too (on its
 * head), for the initial load with discovery answering.
 */
export async function bootFixture({ root, port, dir, artifactsOnMainPr = false }) {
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
      // Read as `extraPrs` are, but not listed beside them (memory-tabs walks those).
      prs: {
        [ARTIFACT_PR]: {
          head: fixture.artifactPr.head,
          commits: fixture.artifactPr.commits.map((commit, index) => ({
            ...commit,
            authoredDate: `2026-09-01T0${index}:00:00Z`,
            committedDate: `2026-09-01T0${index}:00:00Z`,
          })),
          files: fixture.files,
          changedFiles: fixture.files.length,
          title: "Rework the engine in steps",
        },
        [NESTED_PR]: {
          head: fixture.nestedPr.head,
          baseRefName: NESTED_BASE,
          files: fixture.nestedPr.files,
          changedFiles: fixture.nestedPr.files.length,
          title: "Rework the nested file",
        },
      },
    }),
  );
  // Apart from state.json, which the fake reads on every request: these are read only by the
  // artifact routes.
  const artifactOids = fixture.artifactPr.commits.map((commit) => commit.oid);
  const artifacts = { [ARTIFACT_PR]: artifactsFor(artifactOids) };
  if (artifactsOnMainPr) {
    artifacts[42] = artifactsFor([fixture.head]);
  }
  fs.writeFileSync(path.join(dir, "artifacts.json"), JSON.stringify(artifacts));
  for (const prNum of [42, ARTIFACT_PR, NESTED_PR]) {
    fs.writeFileSync(
      path.join(stateDir, `octo__smoke__${prNum}.json`),
      JSON.stringify({ approved: {}, collapsed: [], notes: [], repoPath: fixture.clone }) + "\n",
    );
  }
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
      stdio: ["ignore", "pipe", "pipe"],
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
  let stdout = "";
  proc.stdout.on("data", (chunk) => (stdout += chunk));
  const url = `http://127.0.0.1:${port}/`;
  const started = Date.now();
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`purr exited: ${stderr}`);
    // Printed once the fixture's PR is open. The port answers before that.
    if (stdout.includes(`http://127.0.0.1:${port}\n`)) break;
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
