// Shared fixtures and helpers for review write and carry-over performance tests.

import type { TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initRepo } from "./prServer.ts";

export const FILES = 300;
export const COMMITS = 40;
export const LINES = 40;
/** Files each commit touches: every file whose index matches the commit mod this. */
export const STRIDE = 10;
/** Files checked per commit view while seeding marks. */
export const SEEDED_PER_COMMIT = 3;
/** Generous: the point is catching a blow-up, not a regression of a few ms. */
export const BOUND_MS = 8000;
/**
 * A bulk check or uncheck whose line maps are all cached: no git, only the
 * write path itself (~60ms and ~90ms of CPU here, ~130ms under the suite's
 * parallel load; ~750ms with every file visiting every mark).
 */
export const WARM_BOUND_MS = 350;
/**
 * The signal rerun over every mark once a write has replaced the marks array
 * (~15ms of CPU here; ~200ms when each rerun read its blobs from git again).
 */
export const SIGNAL_BOUND_MS = 100;
/** The carry-over bound's PR: its commits, rebased onto a new base. */
export const CARRY_COMMITS = 50;

export const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

export const pathOf = (i: number): string => `src/f${String(i).padStart(3, "0")}.ts`;

/** Writes every file's current lines and commits the whole tree in one go. */
export const commitAll = (
  root: string,
  content: string[][],
  message: string,
  touched: number[],
): string => {
  for (const i of touched) writeFileSync(join(root, pathOf(i)), `${content[i]!.join("\n")}\n`);
  git(root, "add", "-A");
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
};

export const buildPr = (t: TestContext, commits = COMMITS): { root: string; oids: string[] } => {
  const root = initRepo(t, "purr-write-perf-");
  mkdirSync(join(root, "src"));
  const content = Array.from({ length: FILES }, (_, i) =>
    Array.from({ length: LINES }, (_line, l) => `export const v${l} = ${i * LINES + l};`),
  );
  const all = Array.from({ length: FILES }, (_, i) => i);
  const oids = [commitAll(root, content, "base", all)];
  for (let k = 0; k < commits; k++) {
    const touched = all.filter((i) => i % STRIDE === k % STRIDE);
    for (const i of touched) {
      // Every fourth line, offset per commit: ten separate changed lines a
      // file, so a check writes one mark per line per side.
      for (let l = k % 4; l < LINES; l += 4) content[i]![l] = `export const v${l} = ${k}; // c${k}`;
    }
    oids.push(commitAll(root, content, `c${k + 1}`, touched));
  }
  return { root, oids };
};

/** Clock ticks per second in /proc/self/stat (USER_HZ, 100 on Linux). */
export const CLOCK_TICKS = 100;

/**
 * CPU milliseconds used by the git calls this process has waited for, read
 * from /proc/self/stat (cutime and cstime, fields 16 and 17); 0 where there
 * is no procfs, so only this process's own time counts there.
 */
export const childrenCpuMs = (): number => {
  let stat: string;
  try {
    stat = readFileSync("/proc/self/stat", "utf8");
  } catch {
    return 0;
  }
  // Fields from the third on follow the parenthesised command name.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return ((Number(fields[13]) + Number(fields[14])) * 1000) / CLOCK_TICKS;
};

/** CPU milliseconds used so far by this process and its finished git calls. */
export const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000 + childrenCpuMs();
};

export const timed = async <T>(run: () => Promise<T>): Promise<{ ms: number; result: T }> => {
  const start = cpuMs();
  const result = await run();
  return { ms: cpuMs() - start, result };
};
