#!/usr/bin/env bun
// Capture harness for recording real `gh pr view --json` output next to purr's raw GraphQL responses.
// Enforces secret scanning before any file write.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as pathResolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PR_FIELDS, PR_STATUS_FIELDS } from "../src/github.ts";
import {
  PR_QUERY,
  PR_STATUS_QUERY,
  drainFollowUpPages,
  type RawPullRequest,
} from "../src/prQueries.ts";

export const SECRET_PATTERN = /gh[opsu]_[A-Za-z0-9]{20,}/;
export const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
export const DEFAULT_OUT_DIR = "test/fixtures/prParity";

export interface ParsedRef {
  owner: string;
  repo: string;
  number: number;
  ref: string;
  name: string;
}

export interface ParseResult {
  refs: ParsedRef[];
  outDir: string;
}

const REF_PATTERN = /^([^/]+)\/([^#]+)#(\d+)$/;

/**
 * Parses command-line arguments for capturePrParity.
 * Accepts:
 *   [options] <ref...>
 * Options:
 *   -o, --out-dir, --dir <path>
 * Ref syntax:
 *   owner/repo#123
 *   customName=owner/repo#123
 *   owner/repo#123:customName
 */
export const parseCaptureArgs = (argv: string[]): ParseResult => {
  let outDir = DEFAULT_OUT_DIR;
  const refs: ParsedRef[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;

    if (arg === "-o" || arg === "--out-dir" || arg === "--dir") {
      const next = argv[++i];
      if (!next) {
        throw new Error(`${arg} requires a directory argument`);
      }
      outDir = next;
      continue;
    }
    if (arg.startsWith("--out-dir=")) {
      outDir = arg.slice("--out-dir=".length);
      continue;
    }
    if (arg.startsWith("-o=")) {
      outDir = arg.slice("-o=".length);
      continue;
    }
    if (arg.startsWith("--dir=")) {
      outDir = arg.slice("--dir=".length);
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }

    // Ref argument
    let refString = arg;
    let customName: string | undefined;

    if (arg.includes("=")) {
      const eqIdx = arg.indexOf("=");
      customName = arg.slice(0, eqIdx);
      refString = arg.slice(eqIdx + 1);
    } else if (arg.includes(":")) {
      const colonIdx = arg.indexOf(":");
      refString = arg.slice(0, colonIdx);
      customName = arg.slice(colonIdx + 1);
    }

    const match = REF_PATTERN.exec(refString);
    if (!match || !match[1] || !match[2] || !match[3]) {
      throw new Error(`Invalid PR ref format: "${arg}". Expected owner/repo#number.`);
    }

    const owner = match[1];
    const repo = match[2];
    const number = parseInt(match[3], 10);
    const name = customName && customName.length > 0 ? customName : `${owner}_${repo}_${number}`;

    refs.push({
      owner,
      repo,
      number,
      ref: `${owner}/${repo}#${number}`,
      name,
    });
  }

  if (refs.length === 0) {
    throw new Error(
      "No PR refs provided. Usage: bun scripts/capturePrParity.ts [--out-dir <dir>] <owner/repo#number...>",
    );
  }

  return { refs, outDir };
};

/**
 * Asserts that content contains no secret tokens matching /gh[opsu]_[A-Za-z0-9]{20,}/.
 * Throws an error if any secret is found.
 */
export const assertNoSecrets = (content: string, filePath?: string): void => {
  if (SECRET_PATTERN.test(content)) {
    const target = filePath ? `file "${filePath}"` : "output";
    throw new Error(
      `Refusing to write ${target}: content contains secret token matching ${SECRET_PATTERN}`,
    );
  }
};

/**
 * Recursively replaces any email address inside any string value with "user@example.com".
 */
export const scrubEmails = <T>(val: T): T => {
  if (typeof val === "string") {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- string type preservation through replace
    return val.replace(EMAIL_PATTERN, "user@example.com") as T;
  }
  if (Array.isArray(val)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- array type preservation through recursive scrub
    return val.map((item) => scrubEmails(item)) as T;
  }
  if (typeof val === "object" && val !== null) {
    const res: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      res[k] = scrubEmails(v);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- record type preservation through recursive scrub
    return res as T;
  }
  return val;
};

/**
 * Writes content to filePath after verifying that it contains no secret tokens.
 */
export const writeParityFile = (filePath: string, content: string): void => {
  assertNoSecrets(content, filePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
};

export interface CaptureRunner {
  runGhPrView(owner: string, repo: string, number: number, fields: string): Promise<string>;
  runGhGraphql(query: string, variables: Record<string, unknown>): Promise<string>;
}

export const defaultCaptureRunner: CaptureRunner = {
  runGhPrView(owner: string, repo: string, number: number, fields: string): Promise<string> {
    return new Promise((done, reject) => {
      const child = spawn(
        "gh",
        ["pr", "view", String(number), "--repo", `${owner}/${repo}`, "--json", fields],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`gh pr view failed (exit ${code}): ${stderr || stdout}`));
        } else {
          done(stdout);
        }
      });
      child.on("error", reject);
    });
  },

  runGhGraphql(query: string, variables: Record<string, unknown>): Promise<string> {
    return new Promise((done, reject) => {
      const child = spawn("gh", ["api", "graphql", "--input", "-"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`gh api graphql failed (exit ${code}): ${stderr || stdout}`));
        } else {
          done(stdout);
        }
      });
      child.on("error", reject);

      const input = JSON.stringify({ query, variables });
      child.stdin.end(input, "utf8");
    });
  },
};

/**
 * Captures parity data for a single PR ref and writes the 4 files:
 * - <name>.gh.full.json
 * - <name>.gh.status.json
 * - <name>.raw.full.json
 * - <name>.raw.status.json
 * All four payloads are scanned for secrets before writing any file.
 */
export const capturePrRef = async (
  ref: ParsedRef,
  outDir: string,
  runner: CaptureRunner = defaultCaptureRunner,
): Promise<void> => {
  // 1. Run gh pr view --json <PR_FIELDS>
  const ghFullRaw = await runner.runGhPrView(ref.owner, ref.repo, ref.number, PR_FIELDS);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON parse of gh pr view CLI output
  const ghFullJson = JSON.parse(ghFullRaw) as Record<string, unknown>;

  // 2. Run gh pr view --json <PR_STATUS_FIELDS>
  const ghStatusRaw = await runner.runGhPrView(ref.owner, ref.repo, ref.number, PR_STATUS_FIELDS);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON parse of gh pr view CLI status output
  const ghStatusJson = JSON.parse(ghStatusRaw) as Record<string, unknown>;

  // 3. Run purr's raw GraphQL PR_QUERY
  const rawFullResp = await runner.runGhGraphql(PR_QUERY, {
    owner: ref.owner,
    repo: ref.repo,
    number: ref.number,
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON parse of raw GraphQL full PR query output
  const rawFullJson = JSON.parse(rawFullResp) as {
    data?: { repository?: { pullRequest?: RawPullRequest } };
  };
  const pullRequestFull = rawFullJson.data?.repository?.pullRequest;
  if (!pullRequestFull) {
    throw new Error(
      `GraphQL PR_QUERY returned no pullRequest for ${ref.ref}: ${rawFullResp.slice(0, 500)}`,
    );
  }
  await drainFollowUpPages(async (query, variables) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON parse of GraphQL follow-up query output
    return JSON.parse(await runner.runGhGraphql(query, variables)) as { data?: unknown };
  }, pullRequestFull);

  // 4. Run purr's raw GraphQL PR_STATUS_QUERY
  const rawStatusResp = await runner.runGhGraphql(PR_STATUS_QUERY, {
    owner: ref.owner,
    repo: ref.repo,
    number: ref.number,
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON parse of raw GraphQL status PR query output
  const rawStatusJson = JSON.parse(rawStatusResp) as {
    data?: { repository?: { pullRequest?: RawPullRequest } };
  };
  const pullRequestStatus = rawStatusJson.data?.repository?.pullRequest;
  if (!pullRequestStatus) {
    throw new Error(
      `GraphQL PR_STATUS_QUERY returned no pullRequest for ${ref.ref}: ${rawStatusResp.slice(0, 500)}`,
    );
  }
  await drainFollowUpPages(async (query, variables) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON parse of GraphQL follow-up query output
    return JSON.parse(await runner.runGhGraphql(query, variables)) as { data?: unknown };
  }, pullRequestStatus);

  // Scrub email addresses to "user@example.com" across all outputs
  const scrubbedGhFull = scrubEmails(ghFullJson);
  const scrubbedGhStatus = scrubEmails(ghStatusJson);
  const scrubbedRawFull = scrubEmails(rawFullJson);
  const scrubbedRawStatus = scrubEmails(rawStatusJson);

  const fullGhText = JSON.stringify(scrubbedGhFull, null, 2) + "\n";
  const statusGhText = JSON.stringify(scrubbedGhStatus, null, 2) + "\n";
  const fullRawText = JSON.stringify(scrubbedRawFull, null, 2) + "\n";
  const statusRawText = JSON.stringify(scrubbedRawStatus, null, 2) + "\n";

  // Scan ALL four payloads for secrets before writing ANY file (Item 10)
  assertNoSecrets(fullGhText, `${ref.name}.gh.full.json`);
  assertNoSecrets(statusGhText, `${ref.name}.gh.status.json`);
  assertNoSecrets(fullRawText, `${ref.name}.raw.full.json`);
  assertNoSecrets(statusRawText, `${ref.name}.raw.status.json`);

  // Write all 4 files once all are validated
  writeParityFile(join(outDir, `${ref.name}.gh.full.json`), fullGhText);
  writeParityFile(join(outDir, `${ref.name}.gh.status.json`), statusGhText);
  writeParityFile(join(outDir, `${ref.name}.raw.full.json`), fullRawText);
  writeParityFile(join(outDir, `${ref.name}.raw.status.json`), statusRawText);
};

export const main = async (argv: string[] = process.argv.slice(2)): Promise<number> => {
  try {
    const { refs, outDir } = parseCaptureArgs(argv);
    for (const ref of refs) {
      process.stdout.write(`Capturing parity fixtures for ${ref.ref} into ${outDir}...\n`);
      await capturePrRef(ref, outDir);
      process.stdout.write(`Captured ${ref.ref} as ${ref.name}.\n`);
    }
    return 0;
  } catch (err) {
    process.stderr.write(
      `capturePrParity error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }
};

const isMain = Boolean(
  process.argv[1] &&
  (() => {
    try {
      return (
        realpathSync(pathResolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
      );
    } catch {
      return pathResolve(process.argv[1]) === fileURLToPath(import.meta.url);
    }
  })(),
);

if (isMain) {
  const exitCode = await main(process.argv.slice(2));
  process.exit(exitCode);
}
