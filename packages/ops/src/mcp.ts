import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

import { createRepoBlobStore, gitBlobOid, runGit } from "./gitBlob.ts";
import {
  executeOpInWorktree,
  readWipJournal,
  resolveHeadCommitOid,
  type JournalStep,
} from "./journal.ts";
import { getTreeBlobOids } from "./notesStore.ts";
import {
  ABSENT_BLOB_OID,
  lineRangeSchema,
  reindentSchema,
  repoPathSchema,
  type BlobOid,
  type GrammarProvider,
  type OpPrimitive,
  type RepoPath,
} from "./schema.ts";
import { verifyChain, type ResidualTransition } from "./verify.ts";

export interface WorktreeOpsStatus {
  readonly headCommitOid: BlobOid;
  readonly steps: readonly JournalStep[];
  readonly verifiedStepsCount: number;
  readonly rejectedStepsCount: number;
  readonly residuals: readonly ResidualTransition[];
  readonly residualFileCount: number;
}

const readFileOrNull = async (path: string): Promise<Uint8Array | null> => {
  try {
    return new Uint8Array(await readFile(path));
  } catch {
    return null;
  }
};

/** Computes the current WIP journal status and uncommitted residual count vs HEAD. */
export const getWorktreeOpsStatus = async (
  worktreeDir: string,
  grammars?: GrammarProvider,
): Promise<WorktreeOpsStatus> => {
  const [journal, headOid] = await Promise.all([
    readWipJournal(worktreeDir),
    resolveHeadCommitOid(worktreeDir),
  ]);

  const dirtyRes = await runGit(worktreeDir, ["status", "--porcelain=v1", "-z"]);
  const trackedAndUntracked = new Set<RepoPath>();
  for (const step of journal.steps) {
    for (const p of Object.keys(step.inputs)) trackedAndUntracked.add(p);
    for (const p of Object.keys(step.outputs)) trackedAndUntracked.add(p);
  }
  if (dirtyRes.exitCode === 0) {
    const entries = dirtyRes.stdout.toString("utf8").split("\0");
    for (let i = 0; i < entries.length; i++) {
      const item = entries[i];
      if (!item || item.length < 4) continue;
      const status = item.slice(0, 2);
      const path = item.slice(3);
      if (path) trackedAndUntracked.add(path);
      if (status.startsWith("R") || status.startsWith("C")) {
        const nextPath = entries[i + 1];
        if (nextPath) trackedAndUntracked.add(nextPath);
        i++;
      }
    }
  }

  const allPaths = [...trackedAndUntracked].toSorted();
  const baseBlobs = await getTreeBlobOids(
    worktreeDir,
    headOid === ABSENT_BLOB_OID ? null : headOid,
    allPaths,
  );
  const headBlobs: Record<RepoPath, BlobOid> = {};
  for (const p of allPaths) {
    const diskBytes = await readFileOrNull(join(worktreeDir, p));
    headBlobs[p] = gitBlobOid(diskBytes);
  }

  const verification = await verifyChain(
    { baseBlobs, headBlobs, steps: journal.steps },
    createRepoBlobStore(worktreeDir),
    grammars,
  );

  return {
    headCommitOid: journal.headCommitOid,
    steps: journal.steps,
    verifiedStepsCount: verification.verifiedSteps.length,
    rejectedStepsCount: verification.rejectedSteps.length,
    residuals: verification.residuals,
    residualFileCount: new Set(verification.residuals.map((r) => r.path)).size,
  };
};

const mcpRenameArgsSchema = z.object({
  oldName: z.string().min(1),
  newName: z.string().min(1),
  paths: z.array(repoPathSchema).min(1),
  range: lineRangeSchema.optional(),
});

const mcpMoveArgsSchema = z.object({
  srcPath: repoPathSchema,
  srcStartLine: z.number().int().min(1),
  srcEndLine: z.number().int().min(1),
  dstPath: repoPathSchema,
  dstInsertLine: z.number().int().min(1),
  reindent: reindentSchema.optional(),
  deleteEmptySrc: z.boolean().optional(),
  symbolHint: z.string().optional(),
});

const mcpDeleteArgsSchema = z.object({
  path: repoPathSchema,
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  deleteFile: z.boolean().optional(),
});

const MCP_TOOLS = [
  {
    name: "op_rename",
    description:
      "Rename an AST identifier token across one or more files using Tree-sitter (leaves strings and comments untouched) and record the proof in wip.json.",
    inputSchema: {
      type: "object",
      properties: {
        oldName: { type: "string" },
        newName: { type: "string" },
        paths: { type: "array", items: { type: "string" }, minItems: 1 },
        range: {
          type: "array",
          items: { type: "integer" },
          minItems: 2,
          maxItems: 2,
        },
      },
      required: ["oldName", "newName", "paths"],
    },
  },
  {
    name: "op_move",
    description:
      "Move a contiguous 1-based line span within or across files with exact LineCorrespondence and record the proof in wip.json.",
    inputSchema: {
      type: "object",
      properties: {
        srcPath: { type: "string" },
        srcStartLine: { type: "integer", minimum: 1 },
        srcEndLine: { type: "integer", minimum: 1 },
        dstPath: { type: "string" },
        dstInsertLine: { type: "integer", minimum: 1 },
        reindent: {
          type: "object",
          properties: {
            stripPrefix: { type: "string" },
            addPrefix: { type: "string" },
          },
          required: ["stripPrefix", "addPrefix"],
        },
        deleteEmptySrc: { type: "boolean" },
        symbolHint: { type: "string" },
      },
      required: ["srcPath", "srcStartLine", "srcEndLine", "dstPath", "dstInsertLine"],
    },
  },
  {
    name: "op_delete",
    description:
      "Delete a contiguous 1-based line span (or entire file with deleteFile: true) and record the proof in wip.json.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
        deleteFile: { type: "boolean" },
      },
      required: ["path", "startLine", "endLine"],
    },
  },
  {
    name: "op_status",
    description: "Report uncommitted proof-carrying operation steps and residual count vs HEAD.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
] as const;

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.unknown().optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.unknown().optional(),
  params: z.unknown().optional(),
});

type JsonRpcRequest = z.infer<typeof jsonRpcRequestSchema>;

const toolResult = (payload: unknown, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(payload) }],
  ...(isError ? { isError: true } : {}),
});

export interface McpServerOptions {
  readonly worktreeDir: string;
  readonly grammars?: GrammarProvider;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
}

/**
 * Starts a framing-safe JSON-RPC 2.0 stdio MCP server exposing
 * `op_rename`, `op_move`, `op_delete`, and `op_status`.
 * Supports both newline-delimited JSON (MCP standard) and `Content-Length:` headers.
 */
export const serveMcpStdio = (options: McpServerOptions): Promise<void> => {
  const input = options.stdin ?? process.stdin;
  const output = options.stdout ?? process.stdout;
  let useContentLength = false;

  const sendMessage = (msg: Record<string, unknown>): void => {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      output.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      output.write(`${json}\n`);
    }
  };

  const handleToolCall = async (
    name: unknown,
    rawArgs: unknown,
  ): Promise<ReturnType<typeof toolResult>> => {
    if (name === "op_status") {
      const status = await getWorktreeOpsStatus(options.worktreeDir, options.grammars);
      return toolResult(status);
    }

    let op: OpPrimitive;
    if (name === "op_rename") {
      const parsed = mcpRenameArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid op_rename args" },
          true,
        );
      }
      op = {
        kind: "rename_id",
        oldName: parsed.data.oldName,
        newName: parsed.data.newName,
        targets: parsed.data.paths.map((p) => ({
          path: p,
          ...(parsed.data.range ? { range: parsed.data.range } : {}),
        })),
      };
    } else if (name === "op_move") {
      const parsed = mcpMoveArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid op_move args" },
          true,
        );
      }
      op = {
        kind: "move_span",
        srcPath: parsed.data.srcPath,
        srcRange: [parsed.data.srcStartLine, parsed.data.srcEndLine],
        dstPath: parsed.data.dstPath,
        dstInsertLine: parsed.data.dstInsertLine,
        ...(parsed.data.reindent ? { reindent: parsed.data.reindent } : {}),
        ...(parsed.data.deleteEmptySrc !== undefined
          ? { deleteEmptySrc: parsed.data.deleteEmptySrc }
          : {}),
        ...(parsed.data.symbolHint ? { symbolHint: parsed.data.symbolHint } : {}),
      };
    } else if (name === "op_delete") {
      const parsed = mcpDeleteArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolResult(
          { error: parsed.error.issues[0]?.message ?? "Invalid op_delete args" },
          true,
        );
      }
      op = {
        kind: "delete_span",
        path: parsed.data.path,
        range: [parsed.data.startLine, parsed.data.endLine],
        ...(parsed.data.deleteFile !== undefined ? { deleteFile: parsed.data.deleteFile } : {}),
      };
    } else {
      return toolResult({ error: `Unknown tool: ${String(name)}` }, true);
    }

    const outcome = await executeOpInWorktree(options.worktreeDir, op, options.grammars);
    if (!outcome.ok) {
      return toolResult({ ok: false, reason: outcome.reason }, true);
    }
    return toolResult({
      ok: true,
      stepId: outcome.step.id,
      summary: outcome.applyResult.summary,
      inputs: outcome.step.inputs,
      outputs: outcome.step.outputs,
    });
  };

  const handleRequest = async (rawPayload: string): Promise<void> => {
    let req: JsonRpcRequest;
    try {
      const parsed = jsonRpcRequestSchema.safeParse(JSON.parse(rawPayload));
      if (!parsed.success) {
        sendMessage({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }
      req = parsed.data;
    } catch {
      sendMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const id = req.id;
    const hasId = id !== undefined;
    const method = req.method;

    if (method === "notifications/initialized" || !hasId) {
      return;
    }

    if (method === "initialize") {
      const params =
        req.params !== null && typeof req.params === "object"
          ? (req.params as { protocolVersion?: unknown })
          : {};
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion:
            typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "@purr/ops", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      sendMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      });
      return;
    }

    if (method === "tools/call") {
      const params =
        req.params !== null && typeof req.params === "object"
          ? (req.params as { name?: unknown; arguments?: unknown })
          : {};
      const result = await handleToolCall(params.name, params.arguments);
      sendMessage({ jsonrpc: "2.0", id, result });
      return;
    }

    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  };

  return new Promise((resolveDone) => {
    let buffer: Buffer = Buffer.alloc(0);
    let queue: Promise<void> = Promise.resolve();

    const enqueue = (messageText: string): void => {
      queue = queue.then(() => handleRequest(messageText));
    };

    const drainBuffer = (flushAll: boolean): void => {
      while (buffer.length > 0) {
        // Strip leading CR/LF between newline-delimited frames.
        while (buffer.length > 0 && (buffer[0] === 0x0d || buffer[0] === 0x0a)) {
          buffer = buffer.subarray(1);
        }
        if (buffer.length === 0) break;

        const prefix = buffer.subarray(0, Math.min(32, buffer.length)).toString("ascii");
        if (prefix.toLowerCase().startsWith("content-length:")) {
          const crlfEnd = buffer.indexOf("\r\n\r\n");
          const lfEnd = buffer.indexOf("\n\n");
          let headerEnd = -1;
          let sepLen = 0;
          if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd < lfEnd)) {
            headerEnd = crlfEnd;
            sepLen = 4;
          } else if (lfEnd !== -1) {
            headerEnd = lfEnd;
            sepLen = 2;
          }
          if (headerEnd === -1) break;

          const headers = buffer.subarray(0, headerEnd).toString("ascii");
          const match = /content-length:\s*(\d+)/i.exec(headers);
          if (!match) {
            buffer = buffer.subarray(headerEnd + sepLen);
            continue;
          }
          const bodyLen = Number.parseInt(match[1] ?? "0", 10);
          const totalLen = headerEnd + sepLen + bodyLen;
          if (buffer.length < totalLen) break;

          useContentLength = true;
          const body = buffer.subarray(headerEnd + sepLen, totalLen).toString("utf8");
          buffer = buffer.subarray(totalLen);
          enqueue(body);
          continue;
        }

        const nlIndex = buffer.indexOf(0x0a);
        if (nlIndex === -1) {
          if (!flushAll) break;
          const rest = buffer.toString("utf8").trim();
          buffer = Buffer.alloc(0);
          if (rest.length > 0) enqueue(rest);
          break;
        }
        const line = buffer.subarray(0, nlIndex).toString("utf8").trim();
        buffer = buffer.subarray(nlIndex + 1);
        if (line.length > 0) enqueue(line);
      }
    };

    input.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      buffer = Buffer.concat([buffer, buf]);
      drainBuffer(false);
    });

    input.on("end", () => {
      drainBuffer(true);
      void queue.then(() => resolveDone());
    });
  });
};
