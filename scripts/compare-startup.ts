#!/usr/bin/env bun
// Compares how two checkouts of purr start: what a start costs before the server listens, what
// the server then holds in memory, and which files and git processes the start took.
//
//   bun scripts/compare-startup.ts <old-checkout> <new-checkout> [--runs 20]
//
// Each run is a fresh server process (each checkout's own `test/helpers/installServerChild.ts`,
// the production launcher on a fake GitHub) over a fresh copy of the F2 install, in temporary
// directories. Nothing reaches a network or the user's own state. Both checkouts need their
// dependencies and built grammars in place.
//
// Old and new run in pairs, one process at a time, and a pair's two runs are compared with each
// other, so what the machine does besides weighs on both; which goes first changes from pair to
// pair. Elapsed time is not reported: on a busy machine it says more of the machine. First compare
// a checkout with itself, which shows how far two equal builds come out apart.
//
// The counts are taken in runs of their own, under `strace`, up to the server's `listen`. Load
// does not change them, though a thread's work may fall before or after it.
//
// Linux only (`/proc`, `strace`).

import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { prApiPath } from "@purr/api-types";

import { call, PR1, register } from "../test/helpers/installRecordings.ts";
import { HUBOT, OCTOCAT, unreachableFor } from "../test/helpers/installGitHub.ts";
import {
  buildInstallRepo,
  copyInstall,
  ghWorld,
  startInstallServer,
  type InstallServer,
} from "../test/helpers/installServer.ts";

const USAGE = "Usage: bun scripts/compare-startup.ts <old-checkout> <new-checkout> [--runs 20]\n";
const TRACED_RUNS = 5;
/** Long enough for what a start, or an open, sets going to end. */
const SETTLE_MS = 3_000;
const PR = prApiPath({ locator: `github:github.com:${PR1.owner}/${PR1.repo}#${PR1.number}` });

interface Checkout {
  name: "old" | "new";
  dir: string;
}

interface Cost {
  /** User and system CPU time until the server listens, its ended children's included. */
  cpuMs: number;
  idleMb: number;
  openMb: number;
}

interface Taken {
  /** The files opened, each as often as it was, with what differs from run to run left out. */
  files: string[];
  /** The git processes started, by their arguments. */
  git: string[];
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const TICKS_PER_SECOND = Number(
  Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString().trim() || "100",
);

const cpuMsOf = (pid: number): number => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // After the command's name, which may hold anything: utime, stime, cutime, cstime.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = fields.slice(11, 15).reduce((sum, field) => sum + Number(field), 0);
  return (ticks * 1000) / TICKS_PER_SECOND;
};

const rssMbOf = (pid: number): number => {
  const line = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
  if (!line) throw new Error("no VmRSS");
  return Number(line[1]) / 1024;
};

/** Runs `use` on a server of `checkout` over a fresh copy of the install, then ends both. */
const withServer = async <T>(
  checkout: Checkout,
  through: (root: string) => readonly string[],
  use: (server: InstallServer, root: string) => Promise<T>,
): Promise<T> => {
  const made = mkdtempSync(join(tmpdir(), "purr-compare-startup-"));
  try {
    const { root, state, cache } = copyInstall("F2", made);
    const repo = buildInstallRepo(root);
    // The remotes are out of reach, so a fetch fails at once instead of adding its own cost.
    for (const origin of [repo.origin, repo.gheOrigin]) renameSync(origin, `${origin}.away`);
    const server = await startInstallServer({
      entry: join(checkout.dir, "test", "helpers", "installServerChild.ts"),
      cwd: repo.clone,
      state,
      cache,
      home: root,
      through: through(root),
      config: {
        ...ghWorld("github.com", [OCTOCAT], "octocat", [
          { token: `token_${HUBOT.login}`, viewer: HUBOT },
        ]),
        shell: "desktop",
      },
    });
    try {
      return await use(server, root);
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(made, { recursive: true, force: true });
  }
};

const measure = (checkout: Checkout): Promise<Cost> =>
  withServer(
    checkout,
    () => [],
    async (server) => {
      const pid = server.proc.pid!;
      const cpuMs = cpuMsOf(pid);
      // The PR opens from the install's cache: GitHub answers no read of one.
      await register(server, ["repository(", "/repos/"].map(unreachableFor));
      await sleep(SETTLE_MS);
      const idleMb = rssMbOf(pid);
      await call(server, "GET", `${PR}/session`);
      await sleep(SETTLE_MS);
      return { cpuMs, idleMb, openMb: rssMbOf(pid) };
    },
  );

/** `path` as every run of either checkout would name it. */
const nameOf = (path: string, checkout: Checkout, root: string): string => {
  if (path !== "/" && `${checkout.dir}/`.startsWith(`${path}/`) && path !== checkout.dir) {
    return "<a directory above the checkout>";
  }
  return path
    .replaceAll(checkout.dir, "<checkout>")
    .replaceAll(root, "<install>")
    .replace(/^\/proc\/\d+\//, "/proc/<pid>/")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
};

/** What the trace `lines` show before the server's first `listen`. */
const takenIn = (lines: readonly string[], checkout: Checkout, root: string): Taken => {
  const taken: Taken = { files: [], git: [] };
  /** The start of each thread's call that another thread's line interrupted. */
  // oxlint-disable-next-line purr/no-adhoc-state -- index: calls of one trace still to end
  const begun = new Map<string, string>();
  for (const line of lines) {
    const [, thread = "", rest = ""] = /^(\d+) +(.*)$/.exec(line) ?? [];
    if (rest.endsWith("<unfinished ...>")) {
      begun.set(thread, rest.slice(0, -"<unfinished ...>".length));
      continue;
    }
    const resumed = /^<\.\.\. \w+ resumed>(.*)$/.exec(rest);
    const whole = resumed ? `${begun.get(thread) ?? ""}${resumed[1]}` : rest;
    if (/^listen\(.*= 0$/.test(whole)) return taken;
    const opened = /^open(?:at)?\((?:\w+, )?"([^"]*)".*= \d+$/.exec(whole);
    if (opened?.[1] !== undefined) taken.files.push(nameOf(opened[1], checkout, root));
    const ran = /^execve\("([^"]*)", \[(.*?)\], .*= 0$/.exec(whole);
    if (ran?.[1] !== undefined && basename(ran[1]) === "git") {
      taken.git.push(nameOf(ran[2] ?? "", checkout, root));
    }
  }
  throw new Error("the traced server never listened");
};

const trace = (checkout: Checkout): Promise<Taken> => {
  const out = (root: string): string => join(root, "strace.log");
  const calls = "trace=open,openat,execve,listen";
  return withServer(
    checkout,
    (root) => ["strace", "-f", "-qq", "-s", "4096", "-e", calls, "-o", out(root)],
    // The trace is read while its server still runs: it holds everything before `listen` by then.
    async (_server, root) => takenIn(readFileSync(out(root), "utf8").split("\n"), checkout, root),
  );
};

const quantile = (values: readonly number[], at: number): number => {
  const sorted = values.toSorted((a, b) => a - b);
  const place = (sorted.length - 1) * at;
  const [below, above] = [sorted[Math.floor(place)] ?? NaN, sorted[Math.ceil(place)] ?? NaN];
  return below + (above - below) * (place - Math.floor(place));
};

const shown = (value: number): string => value.toFixed(1);
const signed = (value: number): string => `${value > 0 ? "+" : ""}${shown(value)}`;

const compareCosts = (pairs: readonly { old: Cost; new: Cost }[]): void => {
  const rows: readonly (readonly [label: string, unit: string, of: (cost: Cost) => number])[] = [
    ["CPU until listening", "ms", (cost) => cost.cpuMs],
    ["RSS idle", "MB", (cost) => cost.idleMb],
    ["RSS, one PR open", "MB", (cost) => cost.openMb],
  ];
  for (const [label, unit, of] of rows) {
    const differences = pairs.map((pair) => of(pair.new) - of(pair.old));
    const [low, middle, high] = [0.25, 0.5, 0.75].map((at) => quantile(differences, at));
    const median = (name: "old" | "new"): string =>
      shown(
        quantile(
          pairs.map((pair) => of(pair[name])),
          0.5,
        ),
      );
    const higher = differences.filter((difference) => difference > 0).length;
    console.log(
      `${label.padEnd(20)} old ${median("old")} ${unit}, new ${median("new")} ${unit}; ` +
        `new - old: median ${signed(middle!)}, middle half ${signed(low!)} to ${signed(high!)}, ` +
        `all ${signed(Math.min(...differences))} to ${signed(Math.max(...differences))}; ` +
        `new higher in ${higher} of ${pairs.length}`,
    );
  }
};

/** How often the traced `runs` took each name: the fewest times any did, and the most. */
const timesTaken = (
  runs: readonly Taken[],
  kind: keyof Taken,
): ((name: string) => readonly [least: number, most: number]) => {
  const each = runs.map((taken) => Map.groupBy(taken[kind], (name) => name));
  return (name) => {
    const times = each.map((names) => names.get(name)?.length ?? 0);
    return [Math.min(...times), Math.max(...times)];
  };
};

const range = (values: readonly number[]): string => {
  const [least, most] = [Math.min(...values), Math.max(...values)];
  return least === most ? `${least}` : `${least} to ${most}`;
};

/**
 * Names what one checkout took more often in every run than the other did in any. A smaller
 * difference is a worker thread that got further, or less far, before the server listened.
 */
const compareCounts = (old: readonly Taken[], next: readonly Taken[]): void => {
  for (const [kind, label] of [
    ["git", "git processes started"],
    ["files", "files opened"],
  ] as const) {
    const [before, after] = [timesTaken(old, kind), timesTaken(next, kind)];
    const names = [...new Set([...old, ...next].flatMap((taken) => taken[kind]))].toSorted();
    const different = names.filter((name) => {
      const [was, is] = [before(name), after(name)];
      return was[1] < is[0] || is[1] < was[0];
    });
    const counts = (runs: readonly Taken[]): string => range(runs.map((t) => t[kind].length));
    console.log(
      `${label} before listening: old ${counts(old)}, new ${counts(next)}; ` +
        `${different.length} of ${names.length} names differ${different.length > 0 ? ":" : ""}`,
    );
    for (const name of different) {
      console.log(`  ${name}: old ${range(before(name))}, new ${range(after(name))}`);
    }
  }
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { runs: { type: "string", default: "20" } },
});
const runs = Number(values.runs);
const [oldDir, newDir] = positionals;
if (positionals.length !== 2 || !oldDir || !newDir || !Number.isInteger(runs) || runs < 1) {
  process.stderr.write(USAGE);
  process.exit(2);
}
if (process.platform !== "linux" || Bun.which("strace") === null) {
  process.stderr.write("compare-startup needs Linux and strace\n");
  process.exit(2);
}
const checkouts = {
  old: { name: "old", dir: resolve(oldDir) },
  new: { name: "new", dir: resolve(newDir) },
} as const satisfies Record<string, Checkout>;
for (const { dir } of Object.values(checkouts)) {
  for (const needed of ["node_modules", "grammars/dist", "test/helpers/installServerChild.ts"]) {
    if (!existsSync(join(dir, needed))) throw new Error(`${dir} has no ${needed}`);
  }
}
// Bun keeps what it compiled of large modules between runs. Off, every run compiles all it loads,
// and neither checkout gains from the other's.
process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";

/** The commit a checkout is at, and whether it has changes beside it. */
const commitOf = ({ dir }: Checkout): string =>
  Bun.spawnSync(["git", "-C", dir, "describe", "--always", "--dirty", "--exclude=*"])
    .stdout.toString()
    .trim();
console.log(`old ${commitOf(checkouts.old)}, new ${commitOf(checkouts.new)}, ${runs} pairs`);
const pairs: { old: Cost; new: Cost }[] = [];
// The first start of each reads its files from disk, and is not counted.
for (const checkout of [checkouts.old, checkouts.new]) await measure(checkout);
for (let at = 0; at < runs; at++) {
  if (at % 2 === 0) {
    const old = await measure(checkouts.old);
    pairs.push({ old, new: await measure(checkouts.new) });
  } else {
    const next = await measure(checkouts.new);
    pairs.push({ old: await measure(checkouts.old), new: next });
  }
}
compareCosts(pairs);

const traced: Record<Checkout["name"], Taken[]> = { old: [], new: [] };
for (let at = 0; at < TRACED_RUNS; at++) {
  for (const checkout of [checkouts.old, checkouts.new]) {
    traced[checkout.name].push(await trace(checkout));
  }
}
compareCounts(traced.old, traced.new);
