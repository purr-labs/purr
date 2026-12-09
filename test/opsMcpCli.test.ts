import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

import {
  OPS_NOTES_REF,
  createRepoBlobStore,
  createWasmGrammarProvider,
  installPurrOpsHooks,
  stitchOpsForSpan,
} from "@purr/ops";
import { getBuilderEnv } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const CLI_PATH = resolve(import.meta.dirname, "../packages/ops/src/cli.ts");

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: getBuilderEnv({ fixedIdentity: true }),
  }).trim();

const runCli = (cwd: string, args: string[]): string =>
  execFileSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...getBuilderEnv({ fixedIdentity: true }),
      PURR_GRAMMARS_DIR: process.env.PURR_GRAMMARS_DIR ?? "/home/dev/purr-grammars-dist",
    },
  }).trim();

const initRepo = (dir: string, files: Record<string, string>): void => {
  git(dir, "init", "-q", "-b", "main");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
};

const grammarsPromise = createWasmGrammarProvider();

void test("mcp: handles initialize, tools/list, and tools/call for op_rename, op_move, op_delete, op_status over stdio", async (t) => {
  const repo = tmpDir(t, "purr-ops-mcp-");
  initRepo(repo, {
    "app.ts": [
      "export function greet(Session: string) {",
      "  return Session;",
      "}",
      "export function helper() {",
      "  return 1;",
      "}",
      "export function deadCode() {",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  });

  const child = spawn(process.execPath, [CLI_PATH, "mcp", "--dir", repo], {
    cwd: repo,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...getBuilderEnv({ fixedIdentity: true }),
      PURR_GRAMMARS_DIR: process.env.PURR_GRAMMARS_DIR ?? "/home/dev/purr-grammars-dist",
    },
  });

  const rpcEnvelopeSchema = z.object({
    id: z.number().optional(),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  });
  const listResultSchema = z.object({
    tools: z.array(z.object({ name: z.string() })),
  });
  const toolCallResultSchema = z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ text: z.string() })).min(1),
  });
  const statusPayloadSchema = z.object({
    steps: z.array(z.unknown()),
    residualFileCount: z.number(),
  });

  const pending = new Map<number, (msg: z.infer<typeof rpcEnvelopeSchema>) => void>();
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nlIdx = buffer.indexOf("\n");
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line.length > 0) {
        const parsed = rpcEnvelopeSchema.parse(JSON.parse(line));
        if (typeof parsed.id === "number") {
          const resolver = pending.get(parsed.id);
          if (resolver) {
            pending.delete(parsed.id);
            resolver(parsed);
          }
        }
      }
      nlIdx = buffer.indexOf("\n");
    }
  });

  const rpc = (
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<z.infer<typeof rpcEnvelopeSchema>> =>
    new Promise((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`MCP RPC timeout for ${method} (id=${id})`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        res(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const initRes = await rpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    assert.ok(initRes.result);

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );

    const listRes = listResultSchema.parse((await rpc(2, "tools/list")).result);
    const toolNames = listRes.tools.map((tool) => tool.name).toSorted();
    assert.deepEqual(toolNames, ["op_delete", "op_move", "op_rename", "op_status"]);

    const renameCall = toolCallResultSchema.parse(
      (
        await rpc(3, "tools/call", {
          name: "op_rename",
          arguments: { oldName: "Session", newName: "Lease", paths: ["app.ts"] },
        })
      ).result,
    );
    assert.equal(renameCall.isError ?? false, false);
    assert.ok(readFileSync(join(repo, "app.ts"), "utf8").includes("Lease"));

    const moveCall = toolCallResultSchema.parse(
      (
        await rpc(4, "tools/call", {
          name: "op_move",
          arguments: {
            srcPath: "app.ts",
            srcStartLine: 4,
            srcEndLine: 6,
            dstPath: "helper.ts",
            dstInsertLine: 1,
          },
        })
      ).result,
    );
    assert.equal(moveCall.isError ?? false, false);
    assert.ok(readFileSync(join(repo, "helper.ts"), "utf8").includes("function helper()"));

    const deleteCall = toolCallResultSchema.parse(
      (
        await rpc(5, "tools/call", {
          name: "op_delete",
          arguments: { path: "app.ts", startLine: 4, endLine: 6 },
        })
      ).result,
    );
    assert.equal(deleteCall.isError ?? false, false);
    assert.equal(readFileSync(join(repo, "app.ts"), "utf8").includes("deadCode"), false);

    const statusCall = toolCallResultSchema.parse(
      (
        await rpc(6, "tools/call", {
          name: "op_status",
          arguments: {},
        })
      ).result,
    );
    assert.equal(statusCall.isError ?? false, false);
    const statusJson = statusPayloadSchema.parse(JSON.parse(statusCall.content[0]!.text));
    assert.equal(statusJson.steps.length, 3);
    assert.equal(statusJson.residualFileCount, 0);
  } finally {
    child.stdin.end();
    child.kill();
  }
});

void test("hooks: purr-ops init chains onto an existing executable hook without clobbering it and is idempotent", async (t) => {
  const repo = tmpDir(t, "purr-ops-hooks-");
  initRepo(repo, {
    "a.ts": "export const Session = 1;\n",
  });

  const hooksDir = join(repo, ".git", "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const markerPath = join(repo, "orig-hook-marker.txt");
  const existingPostCommit = join(hooksDir, "post-commit");
  writeFileSync(
    existingPostCommit,
    `#!/bin/sh\necho "orig-ran" >> "${markerPath}"\nif [ -n "$FAIL_ORIG" ]; then exit 42; fi\n`,
  );
  chmodSync(existingPostCommit, 0o755);

  await installPurrOpsHooks(repo);
  const afterFirstInit = readFileSync(existingPostCommit, "utf8");
  // Idempotent second init
  await installPurrOpsHooks(repo);
  const afterSecondInit = readFileSync(existingPostCommit, "utf8");
  assert.equal(afterSecondInit, afterFirstInit);

  // Run an op and commit: both original hook AND purr-ops seal must run!
  runCli(repo, ["rename", "--old", "Session", "--new", "Lease", "--paths", "a.ts"]);
  git(repo, "add", "a.ts");
  git(repo, "commit", "-qm", "commit with chained hook");

  assert.equal(readFileSync(markerPath, "utf8"), "orig-ran\n");
  const notesCommit = git(repo, "rev-parse", "--verify", OPS_NOTES_REF);
  assert.match(notesCommit, /^[0-9a-f]{40}$/);

  // Existing hook non-zero exit code must be forwarded!
  let exitCode = 0;
  try {
    execFileSync(existingPostCommit, [], {
      cwd: repo,
      env: { ...getBuilderEnv({ fixedIdentity: true }), FAIL_ORIG: "1" },
    });
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "status" in err &&
      typeof err.status === "number"
    ) {
      exitCode = err.status;
    }
  }
  assert.equal(exitCode, 42);
});

void test("e2e cli: op_move + op_rename -> plain git commit -> plain git push to bare remote transfers refs/notes/ops and verifies cleanly on a fresh clone", async (t) => {
  const grammars = await grammarsPromise;
  const root = tmpDir(t, "purr-ops-e2e-");
  const bare = join(root, "remote.git");
  const devRepo = join(root, "dev");
  const freshClone = join(root, "fresh");
  mkdirSync(bare, { recursive: true });
  mkdirSync(devRepo, { recursive: true });

  git(bare, "init", "--bare", "-q", "-b", "main");
  initRepo(devRepo, {
    "mod.ts": [
      "export function keep(Session: string) {",
      "  return Session;",
      "}",
      "export function extracted() {",
      "  return 7;",
      "}",
      "",
    ].join("\n"),
  });
  git(devRepo, "remote", "add", "origin", bare);
  git(devRepo, "push", "-q", "-u", "origin", "main");

  runCli(devRepo, ["init"]);
  runCli(devRepo, [
    "move",
    "--src",
    "mod.ts",
    "--start",
    "4",
    "--end",
    "6",
    "--dst",
    "extracted.ts",
    "--insert",
    "1",
  ]);
  runCli(devRepo, ["rename", "--old", "Session", "--new", "Lease", "--paths", "mod.ts"]);

  // Plain git commit and plain git push!
  git(devRepo, "add", "-A");
  git(devRepo, "commit", "-qm", "refactor via purr-ops cli");
  const baseCommit = git(devRepo, "rev-parse", "HEAD^");
  const headCommit = git(devRepo, "rev-parse", "HEAD");
  git(devRepo, "push", "-q", "origin", "main");

  // Clone fresh and fetch refs/notes/ops, then verify via stitchOpsForSpan and CLI verify!
  git(root, "clone", "-q", bare, freshClone);
  git(freshClone, "fetch", "-q", "origin", `${OPS_NOTES_REF}:${OPS_NOTES_REF}`);

  const verified = await stitchOpsForSpan(
    freshClone,
    baseCommit,
    headCommit,
    createRepoBlobStore(freshClone),
    grammars,
  );
  assert.equal(verified.verified, true);
  assert.equal(verified.verifiedSteps.length, 2);
  assert.equal(verified.residuals.length, 0);

  const cliVerifyOut = runCli(freshClone, ["verify", "--base", baseCommit, "--head", headCommit]);
  const parsedVerify = z
    .object({ verified: z.boolean(), verifiedSteps: z.array(z.unknown()) })
    .parse(JSON.parse(cliVerifyOut));
  assert.equal(parsedVerify.verified, true);
  assert.equal(parsedVerify.verifiedSteps.length, 2);
});
