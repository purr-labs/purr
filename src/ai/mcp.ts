// purr's tools for an agent that runs the model itself, over MCP: a server on this machine's own
// address, for one agent, which needs the token it was started with. What a call may do is the
// tool's business: the conversation refuses one outside its running turn.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { isSecret } from "../pageSecret.ts";
import { TOOL_SERVER_NAME, type Tool, type ToolAnswer } from "./tools/tool.ts";
import { traceOf } from "./trace.ts";

export interface ToolServer {
  url: string;
  /** What each request has to bear. */
  token: string;
  /** Resolves once the agent asked which tools there are: before that it would answer without. */
  listed: Promise<void>;
  /** Aborts the calls in progress, and resolves once none is. */
  endCalls: () => Promise<void>;
  close: () => Promise<void>;
}

export const serveTools = async (tools: readonly Tool[]): Promise<ToolServer> => {
  const token = randomBytes(32).toString("base64url");
  const listed = Promise.withResolvers<void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: calls in progress, each until it settles
  const calls = new Set<Promise<unknown>>();
  let ending = new AbortController();

  const run = async (name: string, input: unknown, signal: AbortSignal): Promise<ToolAnswer> => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) return { text: `There is no tool ${name}.`, refused: true };
    const call = tool.call(input, AbortSignal.any([signal, ending.signal]));
    calls.add(call);
    try {
      return await call;
    } catch (error) {
      // The conversation has ended the turn over it, in its own words for the reader.
      if (!ending.signal.aborted)
        console.error("purr: a tool for an agent failed:", traceOf(error));
      return { text: "The tool failed.", refused: true };
    } finally {
      calls.delete(call);
    }
  };

  /** One request's protocol server: nothing is kept from one to the next. */
  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const server = new Server(
      { name: TOOL_SERVER_NAME, version: "1" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => {
      listed.resolve();
      return {
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema: { ...inputSchema, type: "object" as const },
          annotations: { readOnlyHint: true, openWorldHint: false },
        })),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const { text, refused } = await run(params.name, params.arguments ?? {}, signal);
      return { content: [{ type: "text" as const, text }], isError: refused };
    });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    // Ends its call too when the agent hung up.
    res.once("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };

  const http = createServer((req, res) => {
    if (!isSecret(req.headers.authorization, `Bearer ${token}`)) {
      res.writeHead(401).end();
    } else if (req.method !== "POST") {
      // No stream of its own and no session to end: the protocol has a client go on without.
      res.writeHead(405, { allow: "POST" }).end();
    } else {
      answer(req, res).catch((error: unknown) => {
        console.error("purr: an agent's request for a tool failed:", traceOf(error));
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      });
    }
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  if (address === null || typeof address === "string") throw new Error("no port for the tools");

  const endCalls = async (): Promise<void> => {
    ending.abort();
    await Promise.allSettled(calls);
    ending = new AbortController();
  };
  return {
    url: `http://127.0.0.1:${String(address.port)}/mcp`,
    token,
    listed: listed.promise,
    endCalls,
    close: async () => {
      const closed = new Promise<void>((resolve) => http.close(() => resolve()));
      http.closeAllConnections();
      await Promise.all([closed, endCalls()]);
    },
  };
};
