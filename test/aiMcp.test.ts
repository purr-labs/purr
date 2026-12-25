// purr's tools as an agent gets them (`src/ai/mcp.ts`), with the protocol's own client.
import assert from "node:assert/strict";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

import { serveTools, type ToolServer } from "../src/ai/mcp.ts";
import { answered, defineTool, refused, type Tool } from "../src/ai/tools/tool.ts";
import { aborted } from "./helpers/fakeAi.ts";

const upper = defineTool({
  name: "upper",
  description: "Upper case.",
  input: z.strictObject({ text: z.string() }),
  run: async ({ text }) => (text === "" ? refused("Nothing to do.") : answered(text.toUpperCase())),
});

/** A server for `tools`, in the middle of a turn. */
const serve = async (t: TestContext, tools: Tool[]): Promise<ToolServer> => {
  const server = await serveTools(tools);
  t.after(() => server.close());
  server.startCalls();
  return server;
};

const CALL = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "upper", arguments: { text: "a" } },
});

const headersFor = (token?: string): Record<string, string> => ({
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
});

const connect = async (t: TestContext, { url, token }: ToolServer): Promise<Client> => {
  const client = new Client({ name: "test", version: "1" });
  const headers = { Authorization: `Bearer ${token}` };
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
  );
  t.after(() => client.close());
  return client;
};

void test("an agent lists purr's tools and calls them", async (t) => {
  const server = await serve(t, [upper]);
  let listed = false;
  void server.listed.then(() => (listed = true));
  const client = await connect(t, server);
  assert.equal(listed, false);
  const { tools } = await client.listTools();
  await server.listed;
  assert.deepEqual(
    tools.map(({ name, description }) => [name, description]),
    [["upper", "Upper case."]],
  );
  assert.deepEqual(tools[0]?.inputSchema.required, ["text"]);

  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });
  assert.deepEqual(await call("upper", { text: "a" }), {
    content: [{ type: "text", text: "A" }],
    isError: false,
  });
  assert.deepEqual(await call("upper", { text: "" }), {
    content: [{ type: "text", text: "Nothing to do." }],
    isError: true,
  });
  assert.equal((await call("upper", { text: 7 })).isError, true);
  assert.equal((await call("rm", {})).isError, true);
});

void test("only who has the token gets anything, and only by POST", async (t) => {
  let called = 0;
  const server = await serve(t, [{ ...upper, call: async () => ((called += 1), answered("no")) }]);
  const other = await serve(t, [upper]);
  for (const authorization of [
    undefined,
    "Bearer ",
    "Bearer x",
    server.token,
    `Bearer ${other.token}`,
  ]) {
    const response = await fetch(server.url, {
      method: "POST",
      body: CALL,
      headers: { ...headersFor(), ...(authorization ? { authorization } : {}) },
    });
    assert.equal(response.status, 401);
    assert.equal(await response.text(), "");
  }
  const headers = headersFor(server.token);
  const post = (url: string, more: Record<string, string> = {}) =>
    fetch(url, { method: "POST", body: CALL, headers: { ...headers, ...more } });
  const { host, port, origin } = new URL(server.url);
  assert.equal(host, `127.0.0.1:${port}`);
  // A browser's request, even of a page that knows the token.
  assert.equal((await post(server.url, { origin })).status, 403);
  assert.equal((await post(server.url, { origin, authorization: "" })).status, 403);
  assert.equal((await post(server.url, { origin: "null" })).status, 403);
  assert.equal((await post(server.url, { host: `purr.example:${port}` })).status, 403);
  assert.equal((await post(`${origin}/other`)).status, 404);
  assert.equal((await fetch(server.url, { headers })).status, 405);
  assert.equal(called, 0);
  assert.equal((await post(server.url)).status, 200);
  assert.equal(called, 1);
});

void test("a call is taken only in the turn it was sent in", async (t) => {
  let called = 0;
  const server = await serve(t, [{ ...upper, call: async () => ((called += 1), answered("A")) }]);
  const client = await connect(t, server);
  const call = async (): Promise<string> =>
    JSON.stringify(await client.callTool({ name: "upper", arguments: { text: "a" } }));
  assert.match(await call(), /"A"/);

  // One whose body is still under way when the next turn begins.
  const answer = Promise.withResolvers<string>();
  const late = request(server.url, {
    method: "POST",
    headers: { ...headersFor(server.token), "content-length": String(CALL.length) },
  });
  late.once("error", answer.reject);
  late.once("response", (response) => {
    let text = "";
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => (text += chunk));
    response.once("end", () => answer.resolve(text));
  });
  late.write(CALL.slice(0, 20));
  await sleep(150);

  await server.endCalls();
  assert.match(await call(), /This turn is over/);
  server.startCalls();
  late.end(CALL.slice(20));
  assert.match(await answer.promise, /This turn is over/);
  assert.equal(called, 1);
  assert.match(await call(), /"A"/);
});

void test("a failure is not told to the model, nor its words to the log", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const failing: Tool = { ...upper, call: async () => Promise.reject(new Error("secret words")) };
  const client = await connect(t, await serve(t, [failing]));
  const answer = await client.callTool({ name: "upper", arguments: { text: "a" } });
  assert.equal(answer.isError, true);
  assert.doesNotMatch(JSON.stringify(answer), /secret/);
  assert.equal(logged.mock.callCount(), 1);
  assert.doesNotMatch(String(logged.mock.calls[0]?.arguments), /secret/);
});

void test("calls end when they are ended, the agent hangs up, or the server closes", async (t) => {
  let running = 0;
  const slow: Tool = {
    ...upper,
    call: async (_input, signal) => {
      running += 1;
      await aborted(signal);
      running -= 1;
      return answered("late");
    },
  };
  const server = await serve(t, [slow]);
  const until = async (done: () => boolean): Promise<void> => {
    while (!done()) await sleep(2);
  };
  const started = (): Promise<void> => until(() => running > 0);
  const call = (client: Client) =>
    client.callTool({ name: "upper", arguments: { text: "a" } }).catch(() => null);

  const client = await connect(t, server);
  const first = call(client);
  await started();
  await server.endCalls();
  assert.equal(running, 0);
  assert.ok(await first);
  // It can be asked again in the next turn.
  server.startCalls();
  void call(client);
  await started();
  await client.close();
  await until(() => running === 0);

  void call(await connect(t, server));
  await started();
  await server.close();
  assert.equal(running, 0);
});
