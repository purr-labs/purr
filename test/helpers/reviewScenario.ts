// A compact driver for review-write route tests: a PR described as a list of
// commits, a real server over it, and one-call helpers for the review routes,
// the projected coverage, the session payload, the on-disk records, and a
// push (a new commit and a server restart on the same state directory).

import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  FileAck,
  Mark,
  NameObservation,
  SessionPayload,
  WhitespaceMode,
} from "@purr/api-types";
import type { CarryOverLogEntry, SavedReview } from "../../src/state.ts";
import { resetForTests as resetUndo } from "../../src/reviewUndo.ts";
import { initRepo, startPrServer } from "./prServer.ts";
import type { FakeGh } from "./fakeGitHubEngine.ts";

export type FileWrite = string | null | { chmod: "+x" | "-x" };
export type Commit = Record<string, FileWrite>;

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/** Writes `files` onto the working tree and commits them; returns the new oid. */
export const commitTree = (root: string, files: Commit, message: string): string => {
  for (const [path, w] of Object.entries(files)) {
    const file = join(root, path);
    if (w === null) {
      git(root, "rm", "-q", path);
      continue;
    }
    if (typeof w === "string") {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, w);
    } else {
      chmodSync(file, w.chmod === "+x" ? 0o755 : 0o644);
    }
    git(root, "add", path);
  }
  git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
};

/** The revision a scope string resolves its head to, given the PR's head. */
const scopeHead = (scope: string, prHead: string): string => {
  if (scope === "head" || scope.startsWith("since:")) return prHead;
  if (scope.includes("..")) return scope.split("..")[1]!;
  return scope;
};

export interface Scenario {
  root: string;
  /** [base, c1, c2, …]; grows on push. */
  oids: string[];
  write: (
    route: "marks/batch" | "reviewed" | "reviewed/bulk" | "review/undo",
    body: unknown,
    mode?: WhitespaceMode,
  ) => Promise<Response>;
  check: (
    path: string,
    scope: string,
    reviewed: boolean,
    mode?: WhitespaceMode,
  ) => Promise<Response>;
  lines: (
    scope: string,
    path: string,
    side: "RIGHT" | "LEFT",
    start: number,
    end: number,
    on: boolean,
    mode?: WhitespaceMode,
  ) => Promise<Response>;
  coverage: (
    scope: string,
    path: string,
    mode?: WhitespaceMode,
  ) => Promise<{ newLines: number[]; oldLines: number[] }>;
  setMode: (mode: WhitespaceMode) => Promise<void>;
  session: () => Promise<SessionPayload>;
  records: () => {
    marks: Mark[];
    acks: FileAck[];
    names: NameObservation[];
    carryOvers: CarryOverLogEntry[];
  };
  /** The heads the PR is noted to have had. */
  heads: () => string[];
  /** The saved reviews on disk. */
  saved: () => SavedReview[];
  /**
   * Rewrites the records on disk with `edit` and restarts the server on
   * them, as a newer purr reading a file an older one wrote.
   */
  editRecords: (edit: (marks: Mark[]) => Mark[]) => Promise<void>;
  push: (files: Commit) => Promise<void>;
  /** A push the running server learns of by Refresh (what it keeps in memory stays). */
  pushInPlace: (files: Commit) => Promise<Response>;
  /**
   * Rewrites the PR: `commits[0]` is a new base, committed on the current
   * one; each later entry is one PR commit on it (named `c1`, `c2`, …, so
   * patch ids and messages both match the old ones). The old commits stay in
   * the clone. Restarts the server on the new chain with the same state.
   */
  rewrite: (commits: Commit[]) => Promise<void>;
  /** The server's `GET /api/events` URL. */
  events: () => string;
  /** The PR URL. */
  pr: string;
  gh: FakeGh;
}

/** `commits[0]` is the base tree; each later entry is one PR commit. */
export const scenario = async (t: TestContext, commits: Commit[]): Promise<Scenario> => {
  resetUndo();
  const root = initRepo(t, "purr-scenario-");
  const oids = commits.map((files, i) => commitTree(root, files, i === 0 ? "base" : `c${i}`));
  const boot = async (stateDirectory?: string) =>
    startPrServer(t, {
      repoDir: root,
      baseOid: oids[0]!,
      headOid: oids.at(-1)!,
      commits: oids.slice(1).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
      stateDirectory,
    });
  let server = await boot();
  const post = (route: string, body: unknown) =>
    fetch(`${server.pr}/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const marksPayload = async (scope: string) => {
    const res = await fetch(`${server.pr}/marks?scope=${scope}`);
    // oxlint-disable-next-line no-unsafe-type-assertion -- test response
    return (await res.json()) as {
      base: string;
      head: string;
      coverage: Record<string, { newLines: number[]; oldLines: number[] }>;
      mode: WhitespaceMode;
    };
  };
  const onDisk = (): unknown =>
    JSON.parse(readFileSync(join(server.stateDirectory, "octo__smoke__1.json"), "utf8"));

  return {
    root,
    get pr() {
      return server.pr;
    },
    oids,
    get gh() {
      return server.gh;
    },
    setMode: async (mode: WhitespaceMode) => {
      const res = await fetch(`${new URL(server.pr).origin}/api/whitespace-mode`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      if (!res.ok) throw new Error(`setMode failed: ${res.status} ${await res.text()}`);
    },
    write: (route, body, mode = "shown") => {
      const payload =
        typeof body === "object" && body !== null && !("mode" in body) ? { ...body, mode } : body;
      return post(route, payload);
    },
    check: (path, scope, reviewed, mode = "shown") =>
      post("reviewed", {
        path,
        commit: scope,
        reviewed,
        expectedHead: scopeHead(scope, oids.at(-1)!),
        mode,
      }),
    lines: async (scope, path, side, start, end, on, mode = "shown") => {
      const { base, head } = await marksPayload(scope);
      return post("marks/batch", {
        scope,
        expectedBase: base,
        expectedHead: head,
        changes: [{ path, side, start, end, on }],
        mode,
      });
    },
    coverage: async (scope, path, expectedMode) => {
      const payload = await marksPayload(scope);
      if (expectedMode !== undefined) {
        assert.equal(payload.mode, expectedMode);
      }
      const cov = payload.coverage[path];
      return { newLines: cov?.newLines ?? [], oldLines: cov?.oldLines ?? [] };
    },
    session: async () => {
      const res = await fetch(`${server.pr}/session`);
      // oxlint-disable-next-line no-unsafe-type-assertion -- test response
      return (await res.json()) as SessionPayload;
    },
    records: () => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- test state file
      const state = onDisk() as {
        marks?: Mark[];
        acks?: FileAck[];
        names?: NameObservation[];
        carryOvers?: CarryOverLogEntry[];
      };
      return {
        marks: state.marks ?? [],
        acks: state.acks ?? [],
        names: state.names ?? [],
        carryOvers: state.carryOvers ?? [],
      };
    },
    // oxlint-disable-next-line no-unsafe-type-assertion -- test state file
    heads: () => (onDisk() as { heads?: string[] }).heads ?? [],
    // oxlint-disable-next-line no-unsafe-type-assertion -- test state file
    saved: () => (onDisk() as { saved?: SavedReview[] }).saved ?? [],
    editRecords: async (edit) => {
      await server.close();
      const file = join(server.stateDirectory, "octo__smoke__1.json");
      // oxlint-disable-next-line no-unsafe-type-assertion -- test state file
      const state = JSON.parse(readFileSync(file, "utf8")) as { marks?: Mark[] };
      writeFileSync(file, JSON.stringify({ ...state, marks: edit(state.marks ?? []) }));
      server = await boot(server.stateDirectory);
    },
    push: async (files) => {
      oids.push(commitTree(root, files, `c${oids.length}`));
      await server.close();
      server = await boot(server.stateDirectory);
    },
    pushInPlace: async (files) => {
      oids.push(commitTree(root, files, `c${oids.length}`));
      return await server.refresh(
        oids.at(-1)!,
        oids.slice(1).map((oid, i) => ({ oid, headline: `c${i + 1}` })),
      );
    },
    rewrite: async (nextCommits) => {
      git(root, "reset", "-q", "--hard", oids[0]!);
      const next = nextCommits.map((files, i) =>
        commitTree(root, files, i === 0 ? "base2" : `c${i}`),
      );
      oids.splice(0, oids.length, ...next);
      await server.close();
      server = await boot(server.stateDirectory);
    },
    events: () => `${new URL(server.pr).origin}/api/events`,
  };
};
