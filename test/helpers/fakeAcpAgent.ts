// An agent that speaks the Agent Client Protocol, run as a process of its own. The argument after
// the script says how it starts; what a question says in [brackets] is what it does about it.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  agent,
  methods,
  ndJsonStream,
  RequestError,
  type McpServer,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export type FakeStart =
  | "ready"
  /** Fetches the tools a while after it says the session is there. */
  | "late-tools"
  /** Needs a moment to offer the tools it has fetched. */
  | "slow-tools"
  /** Its session is in the mode `held`. */
  | "held"
  /** It says both that it is in the mode `held` and that it is in another. */
  | "half-held"
  /** It tells its models, `small` (its own setting) and `large`, and the efforts each has. */
  | "options"
  /** The same, but it keeps its own whatever it is told. */
  | "options-ignored"
  /** Setting an effort puts it back to `small`. */
  | "effort-resets-model"
  /** Its session is in the mode `held` until a model is set. */
  | "choice-leaves-mode"
  /** Its session is in the mode `held`, which it tells of no more once a model is set. */
  | "choice-hides-mode"
  /** It has models, and tells apart from them that it is in the mode `held`. */
  | "mode-apart"
  | "other-protocol"
  | "no-tools"
  | "no-http"
  | "signed-out"
  | "exits"
  | "silent";

/** The command that starts it. */
export const fakeAgentCommand = (start: FakeStart = "ready", script = import.meta.url): string =>
  `"${process.execPath}" "${fileURLToPath(script)}" ${start}`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const connectTools = async (server: McpServer | undefined): Promise<Client> => {
  if (server === undefined || !("url" in server)) throw new Error("no server over HTTP");
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
  const tools = new Client({ name: "fake", version: "1" });
  await tools.connect(
    new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }),
  );
  await tools.listTools();
  return tools;
};

const EFFORTS: Readonly<Record<string, string[]>> = { small: ["low"], large: ["low", "high"] };

/** What an agent with several models tells of itself, and what was set. */
const createConfig = (start: FakeStart) => {
  const now = { model: "small", effort: "low", mode: "held" };
  const sets: string[] = [];
  const nameOf = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);
  const named = (values: readonly string[]) =>
    values.map((value) => ({ value, name: nameOf(value) }));
  let hidden = false;
  const options = (): SessionConfigOption[] => [
    ...(start === "choice-leaves-mode" || (start === "choice-hides-mode" && !hidden)
      ? [
          {
            id: "agent",
            name: "Agent",
            category: "mode",
            type: "select" as const,
            currentValue: now.mode,
            options: named(["held", "build"]),
          },
        ]
      : []),
    {
      id: "which",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: now.model,
      options: [{ group: "all", name: "All", options: named(["small", "large"]) }],
    },
    {
      id: "thinking",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: now.effort,
      options: named(EFFORTS[now.model] ?? []),
    },
  ];
  const useModel = (model: string): void => {
    now.model = model;
    hidden = true;
    if (!EFFORTS[model]?.includes(now.effort)) now.effort = "low";
  };
  const set = (id: string, value: string): SessionConfigOption[] => {
    sets.push(`${id}=${value}`);
    if (start === "options-ignored") return options();
    if (id === "which") {
      useModel(value);
      if (start === "choice-leaves-mode") now.mode = "build";
    } else {
      now.effort = value;
      if (start === "effort-resets-model") useModel("small");
    }
    return options();
  };
  return { now, sets, options, set, useModel };
};

const main = (start: FakeStart): void => {
  const config = createConfig(start);
  if (start === "exits") process.exit(3);
  // purr's `SIGTERM` is no reason for this one to end.
  if (process.argv.includes("stubborn")) process.on("SIGTERM", () => {});
  let tools: Client | null = null;
  let connecting = Promise.resolve();
  let cancelled = Promise.withResolvers<void>();
  const prompts: string[] = [];
  agent({ name: "fake" })
    .onRequest(methods.agent.initialize, async () => {
      if (start === "silent") await new Promise(() => {});
      return {
        protocolVersion: start === "other-protocol" ? 2 : 1,
        agentCapabilities: { mcpCapabilities: { http: start !== "no-http" } },
      };
    })
    .onRequest(methods.agent.session.new, ({ params }) => {
      if (start === "signed-out") throw RequestError.authRequired();
      const connect = async (): Promise<void> => {
        if (start === "late-tools") await sleep(300);
        const connected = await connectTools(params.mcpServers[0]);
        if (start === "slow-tools") await sleep(100);
        tools = connected;
      };
      // None are given to one that is only looked at.
      if (start !== "no-tools" && params.mcpServers.length > 0) connecting = connect();
      // oxlint-disable-next-line no-underscore-dangle -- the protocol's own name
      writeFileSync("session.json", JSON.stringify(params._meta ?? null));
      if (
        /^(?:options|options-ignored|effort-resets-model|choice-\w+-mode|mode-apart)$/.test(start)
      ) {
        return {
          sessionId: "one",
          configOptions: config.options(),
          ...(start === "mode-apart"
            ? { modes: { currentModeId: "held", availableModes: [] } }
            : {}),
        };
      }
      if (start !== "held" && start !== "half-held") return { sessionId: "one" };
      const option = { id: "agent", name: "Agent", category: "mode", type: "select" } as const;
      return {
        sessionId: "one",
        ...(start === "held" ? {} : { modes: { currentModeId: "build", availableModes: [] } }),
        configOptions: [
          { ...option, currentValue: "held", options: [{ value: "held", name: "Held" }] },
        ],
      };
    })
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      return { configOptions: config.set(params.configId, String(params.value)) };
    })
    .onNotification(methods.agent.session.cancel, () => cancelled.resolve())
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      cancelled = Promise.withResolvers<void>();
      const asked = params.prompt.map((part) => (part.type === "text" ? part.text : "")).join("");
      prompts.push(asked);
      // purr knows that the list was fetched before this end has it.
      if (start !== "slow-tools") await connecting;
      const send = (update: SessionUpdate): Promise<void> =>
        client.notify(methods.client.session.update, { sessionId: params.sessionId, update });
      const say = (text: string): Promise<void> =>
        send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      const [, does = "answer", detail = ""] = /\[([\w-]+)(?: ([^\]]*))?\]\s*$/.exec(asked) ?? [];
      switch (does) {
        case "tool": {
          await say("Let me look.");
          await send({ sessionUpdate: "tool_call", toolCallId: "1", title: `purr: ${detail}` });
          const result = await tools?.callTool({ name: detail, arguments: { path: "a" } });
          await send({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
          await say(JSON.stringify(result));
          break;
        }
        case "forget-tool":
          // Ends its turn once the call is running, which the tool says by making this file.
          tools?.callTool({ name: "read_file", arguments: { path: detail } }).catch(() => {});
          while (!existsSync(detail)) await sleep(5);
          await say("Never mind.");
          break;
        case "own-tool":
          await send({
            sessionUpdate: "tool_call",
            toolCallId: "7",
            title: "Run\n  ls -la",
            status: "in_progress",
          });
          await send({ sessionUpdate: "tool_call_update", toolCallId: "7", status: "failed" });
          await say("Done.");
          break;
        case "may-i": {
          const { outcome } = await client.request(methods.client.session.requestPermission, {
            sessionId: params.sessionId,
            toolCall: { toolCallId: "2", title: detail },
            options: [
              { optionId: "always", name: "Always", kind: "allow_always" },
              { optionId: "yes", name: "Yes", kind: "allow_once" },
              { optionId: "no", name: "No", kind: "reject_once" },
            ],
          });
          await say(outcome.outcome === "selected" ? outcome.optionId : outcome.outcome);
          break;
        }
        case "about":
          await say(
            JSON.stringify({
              pid: process.pid,
              env: process.env,
              files: readdirSync(".").toSorted(),
              meta: JSON.parse(readFileSync("session.json", "utf8")),
              cwd: process.cwd(),
              prompts,
              now: config.now,
              sets: config.sets,
            }),
          );
          break;
        case "child": {
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: "ignore",
          });
          await say(String(child.pid));
          break;
        }
        case "die":
          await say("I am");
          await sleep(20);
          process.exit(1);
        // oxlint-disable-next-line no-fallthrough -- the process has ended
        case "wait":
          await say("Waiting");
          await cancelled.promise;
          await say("too late");
          return { stopReason: "cancelled" };
        case "change-mode":
        case "change-option": {
          const option = { id: "agent", name: "Agent", category: "mode", type: "select" } as const;
          const change = (): Promise<void> =>
            send(
              does === "change-mode"
                ? { sessionUpdate: "current_mode_update", currentModeId: detail }
                : {
                    sessionUpdate: "config_option_update",
                    configOptions: [{ ...option, currentValue: detail, options: [] }],
                  },
            );
          await say("Changing.");
          await change();
          await sleep(50);
          break;
        }
        case "change-model":
          await say("Changing.");
          config.useModel(detail);
          await send({
            sessionUpdate: "config_option_update",
            configOptions: config.options(),
          });
          await sleep(50);
          await say(" Changed.");
          break;
        case "change-model-later":
          setTimeout(() => {
            config.useModel(detail);
            void send({ sessionUpdate: "config_option_update", configOptions: config.options() });
          }, 50);
          await say("Changing later.");
          break;
        case "change-later":
          setTimeout(() => {
            void send({ sessionUpdate: "current_mode_update", currentModeId: detail });
          }, 50);
          await say("Changing later.");
          break;
        case "ask-late": {
          await say("Waiting");
          await cancelled.promise;
          const { outcome } = await client.request(methods.client.session.requestPermission, {
            sessionId: params.sessionId,
            toolCall: { toolCallId: "3", title: "purr: read_file" },
            options: [
              { optionId: "yes", name: "Yes", kind: "allow_once" },
              { optionId: "no", name: "No", kind: "reject_once" },
            ],
          });
          writeFileSync(detail, outcome.outcome);
          return { stopReason: "cancelled" };
        }
        case "long-die":
          await say(`The start.${"x".repeat(Number(detail))}The end.`);
          await sleep(100);
          process.exit(1);
        // oxlint-disable-next-line no-fallthrough -- the process has ended
        case "ignore":
          await say("Waiting");
          return await new Promise<never>(() => {});
        case "stop-reason":
          await say("Half");
          return { stopReason: detail === "refusal" ? "refusal" : "max_tokens" };
        case "fail":
          throw new RequestError(-32603, `internal words ${detail}`);
        case "usage":
          return { stopReason: "end_turn", usage: JSON.parse(detail) };
        default:
          await say(`Answer ${String(prompts.length)}`);
      }
      return { stopReason: "end_turn" };
    })
    .connect(
      ndJsonStream(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- node's own web streams
        Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
        Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
      ),
    );
};

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its own command's argument
if (import.meta.main) main(process.argv[2] as FakeStart);
