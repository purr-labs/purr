// Asks an agent the user has installed, over the Agent Client Protocol. The agent runs the model
// and its own loop; purr starts it in an empty folder, gives it purr's tools over MCP
// (`src/ai/mcp.ts`), and refuses whatever else it asks for.
//
// The agent keeps the conversation in its own process, which is there for a while after a turn. One
// that ended is started again and told what was said so far.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ActiveSession,
  type NewSessionResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type { AiOptionsPayload } from "@purr/api-types";
import { z } from "zod";

import type { IdleAgents } from "../agents/idle.ts";
import {
  answeringIn,
  modesIn,
  optionIn,
  optionsIn,
  type AgentOption,
  type Told,
} from "../agents/options.ts";
import type { AgentLaunch } from "../agents/presets.ts";
import { startAgent } from "../agents/process.ts";
import { serveTools } from "../mcp.ts";
import { TOOL_SERVER_NAME, type Tool } from "../tools/tool.ts";
import {
  ProviderError,
  type AiProvider,
  type Answering,
  type ProviderEvent,
  type ProviderSession,
} from "./provider.ts";

/** How long an agent has to start; the first time, its adapter may have to be downloaded. */
const START_MS = 120_000;
/** How long it then has to fetch the list of tools, without which it would answer blind. */
const TOOLS_MS = 15_000;
/** How long one with `slowTools` is given to take the list in once it has it. */
const TAKE_IN_MS = 500;
/** How long it has to stop its turn by itself: below `closeMs` with the time to end it after. */
const CANCEL_MS = 700;
/** The most of the earlier conversation an agent started again is told, in characters. */
const MAX_RETOLD_CHARS = 100_000;
const MAX_LABEL_CHARS = 200;

export interface AgentProviderOptions {
  /** The agent's, for the reader. */
  name: string;
  /** What the user does when it is not signed in. */
  signIn: string;
  /** Whether what `launch` starts is still what the user has set and allowed. */
  stands: () => boolean;
  /** What to start, for tools of these names, in this folder. */
  launch: (given: {
    tools: readonly string[];
    folder: string;
    signal: AbortSignal;
    /** Throws once `stands` is false: to call before anything is run. */
    mustStand: () => void;
  }) => Promise<AgentLaunch>;
  /** Whether it asks before it calls purr's tools, not being told that it may. */
  asksForTools: boolean;
  /** As `AgentPreset.slowTools`. */
  slowTools: boolean;
  idle: IdleAgents;
  /** The model and effort chosen for it; null leaves its own setting alone. */
  model: string | null;
  effort: string | null;
}

/** An agent that is running, with a session ready to be asked. */
interface Running {
  session: ActiveSession;
  /** Lets it call purr's tools, for a turn that begins. */
  startCalls: () => void;
  /** Asks it to stop its turn. */
  cancel: () => void;
  /** Aborts the calls of purr's tools in progress, and resolves once none is. */
  endCalls: () => Promise<void>;
  /** Whether it can still be asked. */
  isAlive: () => boolean;
  /** What it told of its options when it started, before purr chose any. */
  own: Told;
  /** What it tells of them now. */
  told: () => Told;
  /** Has it answer with these from now on, and only with them. */
  choose: (choice: Pick<AgentProviderOptions, "model" | "effort">) => Promise<void>;
  /** Why purr ended it: it left the mode that keeps it to purr's tools, or the model chosen. */
  ousted: () => ProviderError | null;
  /** Ends it and everything it holds. May be called again. */
  end: () => Promise<void>;
}

/** Whether `title`, as an agent shows a call, names one of purr's tools. */
const namesTool = (title: string, tools: readonly string[]): boolean => {
  const own = /^(?:MCP Tool |(?:mcp__)?purr(?:__|: ?|[-_./ ]))?(.+)$/.exec(title.trim());
  return own?.[1] !== undefined && tools.includes(own[1]);
};

/** The answer to an agent that asks whether it may do something. */
const permit = (
  { toolCall, options }: RequestPermissionRequest,
  mayAllow: (title: string) => boolean,
): RequestPermissionResponse => {
  // The title is all there is to go by, and the agent's own words: this keeps an honest agent from
  // stopping at purr's tools, and is no protection from another.
  const kind = mayAllow(toolCall.title ?? "") ? "allow_once" : "reject_once";
  const option = options.find((candidate) => candidate.kind === kind);
  return option
    ? { outcome: { outcome: "selected", optionId: option.optionId } }
    : { outcome: { outcome: "cancelled" } };
};

/** An agent's own words on one line. */
const labelOf = (title: string): string =>
  title.replaceAll(/\s+/g, " ").trim().slice(0, MAX_LABEL_CHARS);

/** The modes a session that was made is in, which agents tell in either of two places. */
const modesOf = ({ modes, configOptions }: NewSessionResponse): unknown[] => [
  ...(modes ? [modes.currentModeId] : []),
  ...modesIn(configOptions),
];

const count = z.number().nullish();
/** What agents add to the answer of a turn; the protocol has no settled place for it. */
const spent = z.object({
  usage: z.object({
    totalTokens: z.number(),
    inputTokens: count,
    outputTokens: count,
    thoughtTokens: count,
    cachedReadTokens: count,
    cachedWriteTokens: count,
  }),
});

/**
 * A turn's tokens, null when it does not say. Agents differ in whether input counts what came from the cache and output what
 * was thought, but all give a total: input is what of it is not output.
 */
const usageOf = (response: unknown): ProviderEvent | null => {
  const parsed = spent.safeParse(response);
  if (!parsed.success) return null;
  const { usage } = parsed.data;
  const [input, output, thought, read, written] = [
    usage.inputTokens ?? 0,
    usage.outputTokens ?? 0,
    usage.thoughtTokens ?? 0,
    usage.cachedReadTokens ?? 0,
    usage.cachedWriteTokens ?? 0,
  ];
  const apart = usage.totalTokens === input + output + thought + read + written;
  const outputTokens = output + (apart ? thought : 0);
  const inputTokens = Math.max(usage.totalTokens - outputTokens, 0);
  return {
    kind: "usage",
    inputTokens,
    cachedTokens: Math.min(read, inputTokens),
    outputTokens,
  };
};

const isSignedOut = (error: unknown): boolean =>
  error instanceof RequestError && error.code === RequestError.authRequired().code;

type Choice = Pick<AgentProviderOptions, "model" | "effort">;

/** What went wrong with an agent, for the reader. */
const failuresOf = ({ name, signIn }: Pick<AgentProviderOptions, "name" | "signIn">) => {
  const another = "Choose another in Settings → AI.";
  return {
    notStarted: () =>
      new ProviderError(
        `${name} did not start. Check in a terminal that it works, and its command in settings.`,
        "not-started",
      ),
    removed: () => new ProviderError(`The command that starts ${name} was changed.`, "removed"),
    notHeld: () =>
      new ProviderError(
        `purr could not limit ${name} to purr's own tools, so it stopped it.`,
        "other-mode",
      ),
    signedOut: () => new ProviderError(`${name} is not signed in. ${signIn}`, "signed-out"),
    notOffered: (what: keyof Choice, id: string) =>
      what === "model"
        ? new ProviderError(`${name} does not offer the model ${id}. ${another}`, "no-model")
        : new ProviderError(
            `${name} does not offer the effort ${id} with its model. ${another}`,
            "no-effort",
          ),
    notChanged: (what: keyof Choice, to: string) =>
      new ProviderError(`${name} did not change to the ${what} ${to}. ${another}`, `no-${what}`),
    wentOn: (what: keyof Choice, now: string) =>
      new ProviderError(
        `${name} went on with another ${what} (${now}), so purr stopped it.`,
        `other-${what}`,
      ),
    stopped: (reason: string) => {
      const messages: Record<string, string> = {
        max_tokens: `The answer from ${name} was cut off at its longest length.`,
        max_turn_requests: `${name} kept asking for more without answering, so it stopped.`,
        refusal: `${name} declined to answer this.`,
        cancelled: `${name} stopped before it had answered.`,
      };
      return new ProviderError(messages[reason] ?? `${name} stopped without an answer.`, reason);
    },
  };
};

const CATEGORIES = { model: "model", effort: "thought_level" } as const;
const CHOOSABLE = ["model", "effort"] as const;

/** What of `chosen` an agent that tells `told` does not have, and what it has instead. */
const strayIn = (
  told: Told,
  chosen: Choice,
): { what: keyof Choice; to: string; option: AgentOption | null } | null => {
  for (const what of CHOOSABLE) {
    const to = chosen[what];
    if (to === null) continue;
    const option = optionIn(told, CATEGORIES[what]);
    if (option?.current.id !== to) return { what, to, option };
  }
  return null;
};

/**
 * Starts the agent with `tools`, or with null only to look at it; whatever was started is ended
 * again when that fails or `signal` aborts.
 */
const startIn = async (
  options: AgentProviderOptions,
  tools: readonly Tool[] | null,
  signal: AbortSignal,
): Promise<Running> => {
  const { stands, launch, asksForTools, slowTools } = options;
  const toolNames = (tools ?? []).map((tool) => tool.name);
  const failures = failuresOf(options);
  const mustStand = (): void => {
    if (!stands()) throw failures.removed();
  };
  const ends: (() => Promise<unknown>)[] = [];
  let ended: Promise<void> | null = null;
  const end = (): Promise<void> => {
    ended ??= (async () => {
      // Last first: the folder goes once nothing is in it.
      for (const step of ends.toReversed()) await step().catch(() => {});
    })();
    return ended;
  };
  const over = AbortSignal.any([signal, AbortSignal.timeout(START_MS)]);
  let ousted: ProviderError | null = null;
  /** What it told of its options that purr went along with. */
  let told: Told = null;
  /** What it must go on with, once it does. */
  let chosen: Choice = { model: null, effort: null };
  const explained = (error: unknown): ProviderError => {
    if (ousted !== null) return ousted;
    if (error instanceof ProviderError) return error;
    return isSignedOut(error) ? failures.signedOut() : failures.notStarted();
  };
  try {
    const folder = await mkdtemp(join(tmpdir(), "purr-agent-"));
    ends.push(() => rm(folder, { recursive: true, force: true }));
    mustStand();
    const { program, args, env, meta, mode } = await launch({
      tools: toolNames,
      folder,
      signal: over,
      mustStand,
    });
    over.throwIfAborted();
    const server = await serveTools(tools ?? []);
    ends.push(server.close);
    over.throwIfAborted();
    mustStand();
    const agent = startAgent({ program, args, env, cwd: folder });
    ends.push(agent.stop);
    /** Whether it says among its options which mode it is in, and so has to go on saying it. */
    let tellsMode = false;
    const leftMode = (now: Told): boolean => {
      if (mode === undefined) return false;
      const modes = modesIn(now);
      return modes.some((one) => one !== mode) || (tellsMode && modes.length === 0);
    };
    let cancelled = false;
    const oust = (why: ProviderError): void => {
      ousted ??= why;
      connection.close(new Error("the agent went its own way"));
      void end();
    };
    const connection = client({ name: "purr" })
      .onRequest(methods.client.session.requestPermission, ({ params }) =>
        cancelled
          ? { outcome: { outcome: "cancelled" } }
          : permit(params, (title) => asksForTools && namesTool(title, toolNames)),
      )
      // Whether or not it is being asked: an agent may change its mode or its model by itself.
      .onNotification(methods.client.session.update, ({ params: { update } }) => {
        if (update.sessionUpdate === "current_mode_update") {
          if (mode !== undefined && update.currentModeId !== mode) oust(failures.notHeld());
          return;
        }
        if (update.sessionUpdate !== "config_option_update") return;
        const { configOptions } = update;
        if (leftMode(configOptions)) return oust(failures.notHeld());
        const stray = strayIn(configOptions, chosen);
        if (stray !== null) {
          return oust(failures.wentOn(stray.what, stray.option?.current.name ?? "unknown"));
        }
        told = configOptions;
      })
      .connect(ndJsonStream(agent.input, agent.output));
    ends.push(async () => connection.close());
    let alive = true;
    const gone = agent.gone.then(() => {
      alive = false;
      connection.close(new Error("the agent ended"));
    });
    const within = { cancellationSignal: over };
    /** `step`, given up when the agent ends or its time is up: not every agent then answers. */
    const orOver = async <T>(step: Promise<T>): Promise<T> => {
      const late = Promise.withResolvers<never>();
      const fail = (): void => late.reject(new Error("the agent did not start in time"));
      over.addEventListener("abort", fail, { once: true });
      try {
        return await Promise.race([
          step,
          late.promise,
          gone.then(() => Promise.reject(new Error("the agent ended"))),
        ]);
      } finally {
        over.removeEventListener("abort", fail);
      }
    };
    const { agentCapabilities, protocolVersion } = await orOver(
      connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          clientInfo: { name: "purr", version: "1" },
        },
        within,
      ),
    );
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new ProviderError(
        `${options.name} speaks another version of the Agent Client Protocol than purr. Update both.`,
        "other-protocol",
      );
    }
    if (tools !== null && !agentCapabilities?.mcpCapabilities?.http) {
      throw new ProviderError(
        `${options.name} cannot use purr's tools: it does not take MCP servers over HTTP.`,
        "no-http-mcp",
      );
    }
    const session = await orOver(
      connection.agent
        .buildSession({
          cwd: folder,
          mcpServers:
            tools === null
              ? []
              : [
                  {
                    type: "http",
                    name: TOOL_SERVER_NAME,
                    url: server.url,
                    headers: [{ name: "Authorization", value: `Bearer ${server.token}` }],
                  },
                ],
          ...(meta ? { _meta: meta } : {}),
        })
        .start(within),
    );
    const own = session.newSessionResponse.configOptions;
    told = own;
    const modes = modesOf(session.newSessionResponse);
    if (mode !== undefined && (modes.length === 0 || modes.some((now) => now !== mode))) {
      throw failures.notHeld();
    }
    tellsMode = modesIn(own).length > 0;

    const set = async (
      { configId, choices }: AgentOption,
      what: keyof Choice,
      to: string,
    ): Promise<void> => {
      const { sessionId } = session;
      try {
        const answer = await orOver(
          connection.agent.request(
            methods.agent.session.setConfigOption,
            { sessionId, configId, value: to },
            within,
          ),
        );
        told = answer.configOptions;
      } catch (error) {
        if (!(error instanceof RequestError) || isSignedOut(error)) throw error;
        throw failures.notChanged(what, choices.find(({ id }) => id === to)?.name ?? to);
      }
      // It tells all of itself each time, and what holds it comes before what was chosen.
      if (leftMode(told)) throw failures.notHeld();
    };
    /** The model first: it says which efforts there are. */
    const choose = async (choice: Choice): Promise<void> => {
      for (const what of CHOOSABLE) {
        const to = choice[what];
        const option = optionIn(told, CATEGORIES[what]);
        if (to === null || option?.current.id === to) continue;
        if (!option?.choices.some(({ id }) => id === to)) throw failures.notOffered(what, to);
        await set(option, what, to);
      }
      // Setting one can have changed the other back.
      const stray = strayIn(told, choice);
      if (stray !== null) {
        const { what, to, option } = stray;
        throw failures.notChanged(what, option?.choices.find(({ id }) => id === to)?.name ?? to);
      }
      chosen = choice;
    };
    await choose(options);

    if (tools !== null) {
      let timer: NodeJS.Timeout | undefined;
      const tooLate = new Promise<never>((_resolve, reject) => {
        const error = new ProviderError(`${options.name} did not load purr's tools.`, "no-tools");
        timer = setTimeout(() => reject(error), TOOLS_MS);
      });
      await orOver(Promise.race([server.listed, tooLate])).finally(() => clearTimeout(timer));
      if (slowTools) await orOver(sleep(TAKE_IN_MS));
    }
    return {
      session,
      startCalls: () => {
        cancelled = false;
        server.startCalls();
      },
      cancel: () => {
        cancelled = true;
        connection.agent
          .notify(methods.agent.session.cancel, { sessionId: session.sessionId })
          .catch(() => {});
      },
      endCalls: server.endCalls,
      isAlive: () => alive && !connection.signal.aborted,
      own,
      told: () => told,
      choose: async (choice) => {
        await choose(choice).catch((error: unknown) => Promise.reject(explained(error)));
      },
      ousted: () => ousted,
      end,
    };
  } catch (error) {
    await end();
    throw explained(error);
  }
};

const openSession = (
  options: AgentProviderOptions,
  { instructions, tools }: Parameters<AiProvider["open"]>[0],
): ProviderSession => {
  const { name, idle, stands, model, effort } = options;
  const failures = failuresOf(options);
  const toolNames = tools.map((tool) => tool.name);
  const said: { prompt: string; answer: string }[] = [];
  /** `tool`, with what it saved for the reader told as part of the answer. */
  const remembered = (tool: Tool): Tool =>
    tool.isResult
      ? {
          ...tool,
          call: async (input, signal) => {
            const given = await tool.call(input, signal);
            const current = said.at(-1);
            if (!given.refused && current) {
              current.answer += `\n[${given.text} ${JSON.stringify(given.data)}]\n`;
            }
            return given;
          },
        }
      : tool;
  let running: Running | null = null;
  /** What it answers with, once it told. */
  let known: Answering = { model, modelName: null, effort, effortName: null };
  const answering = (): Answering => (running === null ? known : answeringIn(running.told()));

  /** The first question to an agent just started, with what was said to the one before it. */
  const opening = (prompt: string): string => {
    if (said.length === 0) return `${instructions}\n\n${prompt}`;
    let told = "";
    let cut = "";
    for (const { prompt: asked, answer } of said.toReversed()) {
      const part = `Question:\n${asked}\n\nYour answer:\n${answer}\n\n`;
      const room = MAX_RETOLD_CHARS - told.length;
      if (part.length > room) {
        cut = "\n\n(The beginning is left out.)";
        // Of the last answer at least its end, which is what a reply is most likely about.
        if (told !== "") break;
        const question = asked.slice(0, room / 4);
        told = `Question:\n${question}\n\nThe end of your answer:\n${answer.slice(-room / 2)}\n\n`;
        break;
      }
      told = part + told;
    }
    return `${instructions}\n\nThe conversation so far:${cut}\n\n${told}The question now:\n${prompt}`;
  };

  const endRunning = async (): Promise<void> => {
    const agent = running;
    if (agent === null) return;
    known = answering();
    running = null;
    idle.take(agent);
    await agent.end();
  };

  async function* turn({
    prompt,
    signal,
  }: Parameters<ProviderSession["turn"]>[0]): AsyncGenerator<ProviderEvent> {
    if (signal.aborted) return;
    if (running?.isAlive() === false || !stands()) await endRunning();
    if (running !== null) idle.take(running);
    let question = prompt;
    let agent = running;
    if (agent === null) {
      question = opening(prompt);
      try {
        agent = await startIn(options, tools.map(remembered), signal);
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      running = agent;
      if (signal.aborted) {
        await endRunning();
        return;
      }
    }
    if (!stands()) {
      await endRunning();
      throw failures.removed();
    }
    const current = agent;
    const turnSaid = { prompt, answer: "" };
    said.push(turnSaid);
    let killing: NodeJS.Timeout | undefined;
    const stop = (): void => {
      current.cancel();
      // One that does not let go in time is ended, and with it the wait below.
      killing = setTimeout(() => void current.end(), CANCEL_MS);
    };
    signal.addEventListener("abort", stop, { once: true });
    current.startCalls();
    /** The agent's own calls that are shown, by their id. */
    const shown = new Map<string, string>();
    let paused = false;
    try {
      // Its answer, or why there is none, also comes with the last update.
      current.session.prompt(question).catch(() => {});
      for (;;) {
        const message = await current.session.nextUpdate();
        if (message.kind === "stop") {
          if (signal.aborted) return;
          const usage = usageOf(message.response);
          if (usage !== null) yield usage;
          if (message.stopReason !== "end_turn") throw failures.stopped(message.stopReason);
          return;
        }
        if (signal.aborted) continue;
        const { update } = message;
        if (update.sessionUpdate === "agent_message_chunk") {
          if (update.content.type !== "text" || update.content.text === "") continue;
          const text = (paused ? "\n\n" : "") + update.content.text;
          paused = false;
          yield { kind: "text", text };
          // A text that takes the turn past a limit stops it, and is not shown.
          if (!signal.aborted) turnSaid.answer += text;
        } else if (
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update"
        ) {
          paused = turnSaid.answer !== "";
          const title = update.title ?? shown.get(update.toolCallId);
          // purr shows the calls of its own tools itself, as they reach it.
          if (title === undefined || namesTool(title, toolNames)) continue;
          shown.set(update.toolCallId, title);
          const { status } = update;
          yield {
            kind: "activity",
            id: `agent-${update.toolCallId}`,
            tool: "agent",
            label: labelOf(title),
            state: status === "completed" ? "done" : status === "failed" ? "failed" : "running",
          };
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ProviderError) throw error;
      const ousted = current.ousted();
      if (ousted !== null) throw ousted;
      if (isSignedOut(error)) throw failures.signedOut();
      throw current.isAlive()
        ? new ProviderError(`${name} could not answer. Try again.`, "agent-error")
        : new ProviderError(`${name} ended before it had answered.`, "agent-ended");
    } finally {
      clearTimeout(killing);
      signal.removeEventListener("abort", stop);
      await current.endCalls();
      if (current.isAlive()) idle.keep(current, () => void endRunning());
      else await endRunning();
    }
  }

  // What was said is the conversation's own; the rest is in the agent's process.
  return {
    turn,
    answering,
    held: () => 0,
    close: endRunning,
  };
};

export const agentProvider = (options: AgentProviderOptions): AiProvider => ({
  name: options.name,
  stands: options.stands,
  open: (opening) => openSession(options, opening),
});

/**
 * What an agent has to choose from: its models, and the efforts of `model`, or of its own when that
 * is null or not there. It is started for this, asked nothing, and ended.
 */
export const agentOptions = async (
  options: AgentProviderOptions,
  model: string | null,
  signal: AbortSignal,
): Promise<AiOptionsPayload> => {
  const agent = await startIn({ ...options, model: null, effort: null }, null, signal);
  try {
    if (optionIn(agent.own, "model")?.choices.some(({ id }) => id === model)) {
      await agent.choose({ model, effort: null });
    }
    return optionsIn(agent.told(), agent.own);
  } finally {
    await agent.end();
  }
};
