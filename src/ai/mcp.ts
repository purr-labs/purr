// purr's tools for an agent that runs the model itself, over MCP: a server on this machine's own
// address, for one agent, which needs the token it was started with. What a call may do is the
// tool's business: the conversation refuses one outside its running turn.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { isSecret } from "../pageSecret.ts";
import { refused, TOOL_SERVER_NAME, type Tool, type ToolAnswer } from "./tools/tool.ts";
import { traceOf } from "./trace.ts";

export interface ToolServer {
  url: string;
  /** What each request has to bear. */
  token: string;
  /** Resolves once the agent asked which tools there are: before that it would answer without. */
  listed: Promise<void>;
  /** Lets the agent call tools, for a turn that begins. */
  startCalls: () => void;
  /** Aborts the calls in progress, and resolves once none is; no other is taken until a start. */
  endCalls: () => Promise<void>;
  close: () => Promise<void>;
}

const PATH = "/mcp";

export const serveTools = async (tools: readonly Tool[]): Promise<ToolServer> => {
  const token = randomBytes(32).toString("base64url");
  const listed = Promise.withResolvers<void>();
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: calls in progress, each until it settles
  const calls = new Set<Promise<unknown>>();
  /** Aborts when the turn that may call tools is over; null before the first. */
  let turn: AbortController | null = null;

  const run = async (
    name: string,
    input: unknown,
    signal: AbortSignal,
    asking: AbortSignal | undefined,
  ): Promise<ToolAnswer> => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) return refused(`There is no tool ${name}.`);
    // The request may have taken until the next turn to get here.
    if (asking === undefined || asking.aborted) return refused("This turn is over.");
    const call = tool.call(input, AbortSignal.any([signal, asking]));
    calls.add(call);
    try {
      return await call;
    } catch (error) {
      // The conversation has ended the turn over it, in its own words for the reader.
      if (!asking.aborted) console.error("purr: a tool for an agent failed:", traceOf(error));
      return refused("The tool failed.");
    } finally {
      calls.delete(call);
    }
  };

  /** One request's protocol server: nothing is kept from one to the next. */
  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // The turn it was sent in, whenever the rest of it is read.
    const asking = turn?.signal;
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
      const given = await run(params.name, params.arguments ?? {}, signal, asking);
      return { content: [{ type: "text" as const, text: given.text }], isError: given.refused };
    });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    // Ends its call too when the agent hung up.
    res.once("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };

  let host = "";
  const http = createServer((req, res) => {
    if (req.headers.origin !== undefined || req.headers.host !== host) {
      // A page in a browser, or a name that was made to lead here: an agent is neither.
      res.writeHead(403).end();
    } else if (!isSecret(req.headers.authorization, `Bearer ${token}`)) {
      res.writeHead(401).end();
    } else if (req.url !== PATH) {
      res.writeHead(404).end();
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
  host = `127.0.0.1:${String(address.port)}`;

  const endCalls = async (): Promise<void> => {
    turn?.abort();
    await Promise.allSettled(calls);
  };
  return {
    url: `http://${host}${PATH}`,
    token,
    listed: listed.promise,
    startCalls: () => {
      turn = new AbortController();
    },
    endCalls,
    close: async () => {
      const closed = new Promise<void>((resolve) => http.close(() => resolve()));
      http.closeAllConnections();
      await Promise.all([closed, endCalls()]);
    },
  };
};
