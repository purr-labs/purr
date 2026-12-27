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
/** The PR whose commits carry artifacts (spec §7's artifact scenarios); #42 has none by default. */
export const ARTIFACT_PR = 43;
export const ARTIFACT_LOG = "Build log";
export const ARTIFACT_HTML = "Coverage report";
export const ARTIFACT_SUMMARY = "Review summary";

/** The PR reviewed before its last push, which took away reviewed lines (the removals scenarios). */
export const REMOVALS_PR = 44;
const REMOVALS_BASE = "rules";
export const REMOVALS_DIR = "src/rules";
export const REMOVALS_FILE = `${REMOVALS_DIR}/engine-rules.ts`;
/** The file below it in the folder's view. */
export const AFTER_REMOVALS_FILE = `${REMOVALS_DIR}/scope.ts`;
/** How many lines the push took: single ones, and those of the one block. */
const REMOVED_SINGLE_LINES = 300;
export const REMOVED_BLOCK_LINES = 3_000;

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

/** The base line the removed block stood after; the lines around it are unchanged. */
const BLOCK_AFTER = 5_800;
const isNearBlock = (n) => Math.abs(n - BLOCK_AFTER) < 40;
/** The base lines above the block that a reviewed line stands after until its push takes it. */
const KEPT_AFTER = [BLOCK_AFTER - 10, BLOCK_AFTER - 20, BLOCK_AFTER - 30];

/** Each line's text is its own, so a scenario can follow a line through a push that renumbers it. */
const rule = (name, n) =>
  `export const ${name} = (scope: string, weight: number): boolean => scope.length * weight > ${n};`;

/** The removals PR's large file at its base. */
const rulesBase = () => Array.from({ length: 6_000 }, (_, i) => rule(`rule${i + 1}`, i + 1));

/**
 * The same file in the PR: every 23rd line rewritten, and the first `kept` of the lines that stand
 * until a push takes them. As `reviewed`, it also has what the reviewer saw and the next push took:
 * 300 lines on their own, and the block.
 */
const rulesHead = ({ kept, reviewed = false }) => {
  const out = [];
  rulesBase().forEach((line, i) => {
    const n = i + 1;
    out.push(n % 23 === 7 && !isNearBlock(n) ? rule(`rule${n}`, n * 2) : line);
    const keptAt = KEPT_AFTER.indexOf(n);
    if (keptAt !== -1 && keptAt < kept) out.push(rule(`kept${keptAt + 1}`, n));
    if (!reviewed) return;
    if (n % 19 === 0 && n <= 19 * REMOVED_SINGLE_LINES) out.push(rule(`dropped${n}`, n));
    if (n !== BLOCK_AFTER) return;
    for (let at = 1; at <= REMOVED_BLOCK_LINES; at++) out.push(rule(`block${at}`, at));
  });
  return out;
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

  const removalsPr = buildRemovalsPr(clone, base);

  git(clone, "checkout", "-qB", "main", base);
  return {
    clone,
    origin,
    base,
    head,
    files: changedFiles,
    extraPrs: extraPrEntries,
    artifactPr: { head: artifactHead, commits: artifactCommits },
    removalsPr,
  };
}

/** A review of all that `commit` changed since `base` in `file`, as purr saves one. */
const reviewOf = (clone, base, commit, file) => {
  const id = (kind, n) => `${file}#${kind}${n}`;
  const seen = { path: file, identityAt: commit, markedAt: commit };
  const blob = (oid) => git(clone, "rev-parse", `${oid}:${file}`).trim();
  const blobs = { oldBlob: blob(base), newBlob: blob(commit) };
  const nameId = id("name", 0);
  const hunks = git(clone, "diff", "-U0", base, commit, "--", file).matchAll(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
  );
  const range = (start, count = "1") =>
    count === "0" ? null : [Number(start), Number(start) + Number(count) - 1];
  const marks = [...hunks].flatMap(([, oldStart, oldCount, newStart, newCount], n) => {
    const mark = { ...blobs, ...seen, context: "all", nameId };
    const oldRange = range(oldStart, oldCount);
    const newRange = range(newStart, newCount);
    return [
      ...(oldRange ? [{ ...mark, id: id("old", n), oldRange, newRange: null }] : []),
      ...(newRange ? [{ ...mark, id: id("new", n), oldRange: null, newRange }] : []),
    ];
  });
  return { marks, names: [{ ...seen, id: nameId, seen: file, seenMode: "100644" }] };
};

/**
 * The removals PR (#44): its first commit was reviewed, its second took 300 single lines and one
 * block of 3,000 out of the reviewed file. `later` are commits not pushed yet, each taking one
 * more. It has a base branch of its own, so no other PR's tree has its files.
 */
const buildRemovalsPr = (clone, main) => {
  git(clone, "checkout", "-qB", `pr-${REMOVALS_PR}`, main);
  const commit = (messageHeadline, rel, lines) => {
    write(clone, rel, lines.join("\n") + "\n");
    git(clone, "add", REMOVALS_DIR);
    git(clone, "commit", "-qm", messageHeadline);
    return { oid: git(clone, "rev-parse", "HEAD").trim(), messageHeadline };
  };
  const scopes = Array.from({ length: 400 }, (_, i) => rule(`scope${i + 1}`, i + 1));
  commit("The scopes as they were", AFTER_REMOVALS_FILE, scopes);
  const base = commit("The rules as they were", REMOVALS_FILE, rulesBase()).oid;
  const all = KEPT_AFTER.length;
  const commits = [
    commit("Rework the scopes", AFTER_REMOVALS_FILE, scopes.with(9, rule("scope10", 20))),
    commit("Add the rules", REMOVALS_FILE, rulesHead({ kept: all, reviewed: true })),
    commit("Drop the rules nobody uses", REMOVALS_FILE, rulesHead({ kept: all })),
  ];
  const reviewed = commits[1].oid;
  const head = commits.at(-1).oid;
  const later = KEPT_AFTER.map((_, i) =>
    commit(`Drop one more (${i + 1})`, REMOVALS_FILE, rulesHead({ kept: all - 1 - i })),
  );
  git(clone, "push", "-q", "origin", `${base}:refs/heads/${REMOVALS_BASE}`);
  git(clone, "push", "-q", "origin", `${head}:refs/pull/${REMOVALS_PR}/head`);
  const files = git(clone, "diff", "--numstat", base, head)
    .trim()
    .split("\n")
    .map((row) => {
      const [additions, deletions, file] = row.split("\t");
      return { path: file, additions: Number(additions), deletions: Number(deletions) };
    });
  return {
    head,
    commits,
    later,
    files,
    review: { ...reviewOf(clone, base, reviewed, REMOVALS_FILE), heads: [reviewed] },
  };
};

/** The commits as GitHub lists them, an hour apart. */
const withDates = (commits) =>
  commits.map((commit, index) => ({
    ...commit,
    authoredDate: `2026-09-01T0${index}:00:00Z`,
    committedDate: `2026-09-01T0${index}:00:00Z`,
  }));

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
          commits: withDates(fixture.artifactPr.commits),
          files: fixture.files,
          changedFiles: fixture.files.length,
          title: "Rework the engine in steps",
        },
        [REMOVALS_PR]: {
          baseRefName: REMOVALS_BASE,
          head: fixture.removalsPr.head,
          commits: withDates(fixture.removalsPr.commits),
          files: fixture.removalsPr.files,
          changedFiles: fixture.removalsPr.files.length,
          title: "Add the rules, then drop some",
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
  for (const prNum of [42, ARTIFACT_PR]) {
    fs.writeFileSync(
      path.join(stateDir, `octo__smoke__${prNum}.json`),
      JSON.stringify({ approved: {}, collapsed: [], notes: [], repoPath: fixture.clone }) + "\n",
    );
  }
  fs.writeFileSync(
    path.join(stateDir, `octo__smoke__${REMOVALS_PR}.json`),
    JSON.stringify({
      collapsed: [],
      notes: [],
      acks: [],
      ...fixture.removalsPr.review,
      repoPath: fixture.clone,
    }) + "\n",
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
    /** Pushes the removals PR's next commit, which takes one more reviewed line: its text, and the new head. */
    pushRemoval: () => {
      const { commits, later } = fixture.removalsPr;
      const next = later.shift();
      commits.push(next);
      git(fixture.clone, "push", "-q", "origin", `${next.oid}:refs/pull/${REMOVALS_PR}/head`);
      const file = path.join(dir, "state.json");
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      Object.assign(state.prs[REMOVALS_PR], { head: next.oid, commits: withDates(commits) });
      fs.writeFileSync(file, JSON.stringify(state));
      return { head: next.oid, text: `const kept${later.length + 1} ` };
    },
    stop: async () => {
      proc.kill("SIGTERM");
      await new Promise((resolve) => proc.once("exit", resolve));
    },
  };
}
