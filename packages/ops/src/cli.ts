#!/usr/bin/env bun
import { resolve } from "node:path";

import { createRepoBlobStore } from "./gitBlob.ts";
import { createWasmGrammarProvider } from "./grammars.ts";
import { installPurrOpsHooks } from "./hooks.ts";
import { executeOpInWorktree } from "./journal.ts";
import { getWorktreeOpsStatus, serveMcpStdio } from "./mcp.ts";
import { sealWorktreeCommit, syncNotesWithRemote } from "./notesStore.ts";
import { rewriteOpsAfterCommits, stitchOpsForSpan, type RewriteCommitPair } from "./stitch.ts";

interface ParsedFlags {
  readonly flags: Map<string, string[]>;
  readonly booleans: Set<string>;
}

const parseFlags = (args: readonly string[]): ParsedFlags => {
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      const arr = flags.get(key) ?? [];
      arr.push(next);
      flags.set(key, arr);
      i++;
    } else {
      booleans.add(key);
    }
  }
  return { flags, booleans };
};

const flagOne = (parsed: ParsedFlags, name: string): string | undefined =>
  parsed.flags.get(name)?.[0];

const flagInt = (parsed: ParsedFlags, name: string): number | undefined => {
  const raw = flagOne(parsed, name);
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    throw new Error(`--${name} must be an integer, got '${raw}'`);
  }
  return n;
};

const requireFlag = (parsed: ParsedFlags, name: string): string => {
  const val = flagOne(parsed, name);
  if (!val) throw new Error(`Missing required flag --${name}`);
  return val;
};

const requireInt = (parsed: ParsedFlags, name: string): number => {
  const val = flagInt(parsed, name);
  if (val === undefined) throw new Error(`Missing required flag --${name}`);
  return val;
};

const readStdinText = async (): Promise<string> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) {
    if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, "utf8"));
    } else if (chunk instanceof Uint8Array) {
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString("utf8");
};

const main = async (): Promise<number> => {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    process.stderr.write(
      "Usage: purr-ops <init|move|rename|delete|status|seal|rewrite|verify|sync|mcp> [flags]\n",
    );
    return command ? 0 : 1;
  }

  const parsed = parseFlags(rest);
  const worktreeDir = resolve(flagOne(parsed, "dir") ?? process.cwd());

  if (command === "init") {
    const res = await installPurrOpsHooks(worktreeDir);
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return 0;
  }

  if (command === "seal") {
    const commit = flagOne(parsed, "commit") ?? "HEAD";
    const res = await sealWorktreeCommit(worktreeDir, commit);
    process.stdout.write(
      `${JSON.stringify({ sealed: Boolean(res), bundleOid: res?.bundleOid ?? null })}\n`,
    );
    return 0;
  }

  if (command === "sync") {
    const remote = flagOne(parsed, "remote") ?? "origin";
    await syncNotesWithRemote(worktreeDir, remote);
    process.stdout.write(`${JSON.stringify({ ok: true, remote })}\n`);
    return 0;
  }

  const grammars = await createWasmGrammarProvider();

  if (command === "mcp") {
    await serveMcpStdio({ worktreeDir, grammars });
    return 0;
  }

  if (command === "status") {
    const status = await getWorktreeOpsStatus(worktreeDir, grammars);
    process.stdout.write(`${JSON.stringify(status)}\n`);
    return 0;
  }

  if (command === "move") {
    const srcPath = requireFlag(parsed, "src");
    const srcStart = requireInt(parsed, "start");
    const srcEnd = requireInt(parsed, "end");
    const dstPath = requireFlag(parsed, "dst");
    const dstInsertLine = requireInt(parsed, "insert");
    const stripPrefix = flagOne(parsed, "strip");
    const addPrefix = flagOne(parsed, "add");
    const deleteEmptySrc = parsed.booleans.has("delete-empty");
    const symbolHint = flagOne(parsed, "hint");

    const outcome = await executeOpInWorktree(
      worktreeDir,
      {
        kind: "move_span",
        srcPath,
        srcRange: [srcStart, srcEnd],
        dstPath,
        dstInsertLine,
        ...(stripPrefix !== undefined || addPrefix !== undefined
          ? { reindent: { stripPrefix: stripPrefix ?? "", addPrefix: addPrefix ?? "" } }
          : {}),
        ...(deleteEmptySrc ? { deleteEmptySrc: true } : {}),
        ...(symbolHint ? { symbolHint } : {}),
      },
      grammars,
    );
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    return outcome.ok ? 0 : 1;
  }

  if (command === "rename") {
    const oldName = requireFlag(parsed, "old");
    const newName = requireFlag(parsed, "new");
    const rawPaths = [
      ...(parsed.flags.get("paths") ?? []).flatMap((p) => p.split(",")),
      ...(parsed.flags.get("path") ?? []),
    ]
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (rawPaths.length === 0) {
      throw new Error("Missing --paths or --path for rename");
    }
    const startLine = flagInt(parsed, "start");
    const endLine = flagInt(parsed, "end");
    const range: [number, number] | undefined =
      startLine !== undefined && endLine !== undefined ? [startLine, endLine] : undefined;

    const outcome = await executeOpInWorktree(
      worktreeDir,
      {
        kind: "rename_id",
        oldName,
        newName,
        targets: rawPaths.map((p) => ({ path: p, ...(range ? { range } : {}) })),
      },
      grammars,
    );
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    return outcome.ok ? 0 : 1;
  }

  if (command === "delete") {
    const path = requireFlag(parsed, "path");
    const startLine = requireInt(parsed, "start");
    const endLine = requireInt(parsed, "end");
    const deleteFile = parsed.booleans.has("delete-file");

    const outcome = await executeOpInWorktree(
      worktreeDir,
      {
        kind: "delete_span",
        path,
        range: [startLine, endLine],
        ...(deleteFile ? { deleteFile: true } : {}),
      },
      grammars,
    );
    process.stdout.write(`${JSON.stringify(outcome)}\n`);
    return outcome.ok ? 0 : 1;
  }

  if (command === "rewrite") {
    const stdinText = await readStdinText();
    const pairs: RewriteCommitPair[] = [];
    for (const line of stdinText.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (
        parts[0] &&
        parts[1] &&
        /^[0-9a-f]{40}$/.test(parts[0]) &&
        /^[0-9a-f]{40}$/.test(parts[1])
      ) {
        pairs.push({ oldCommit: parts[0], newCommit: parts[1] });
      }
    }
    const sealedCount = await rewriteOpsAfterCommits(worktreeDir, pairs, grammars);
    process.stdout.write(`${JSON.stringify({ sealedCount })}\n`);
    return 0;
  }

  if (command === "verify") {
    const baseRev = flagOne(parsed, "base") ?? "HEAD^";
    const headRev = flagOne(parsed, "head") ?? "HEAD";
    const result = await stitchOpsForSpan(
      worktreeDir,
      baseRev,
      headRev,
      createRepoBlobStore(worktreeDir),
      grammars,
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.verified ? 0 : 1;
  }

  throw new Error(`Unknown command: ${command}`);
};

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`purr-ops error: ${message}\n`);
    process.exitCode = 1;
  });
