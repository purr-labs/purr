// The agents purr knows how to start: each one's command, how the user signs in to it, and what
// holds it to purr's own tools. What a pull request says is read by a model, so an agent that also
// has a shell or the user's files could be talked into using them.
//
// Tried on 2026-12-24 by asking each agent outright to run a command and to read a file elsewhere:
// a preset is `restricted` only where neither could be done, from the oldest version tried on, and
// only with purr's own command. Claude and Copilot are told the tools they have; what Codex and
// OpenCode would have is asked of them before each start, so that a later version's news are off
// as well. That is evidence, not a guarantee; it is to be tried again with each purr release.
//
// How much of a tool's answer each shows its model was tried on 2026-12-27, with answers of a
// known size: Antigravity all of 10,000 bytes but not of 10,400, Copilot of 20,300 but not of
// 21,000, Codex of 36,000 but not of 40,000, Claude of 40,000 but not of 50,000, and OpenCode of
// 45,000, the longest tried.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AiAgentId } from "@purr/api-types";
import { z } from "zod";

import { ProviderError } from "../providers/provider.ts";
import { TOOL_SERVER_NAME } from "../tools/tool.ts";
import { wordsOf } from "./command.ts";
import { printedBy } from "./process.ts";
import { findProgram, programEnv } from "./programs.ts";

/** What a preset adds to its command to hold the agent to purr's tools. */
interface Lockdown {
  args?: string[];
  env?: Record<string, string>;
  /** For `session/new`, as its adapter reads it. */
  meta?: Record<string, unknown>;
  /** The mode its session has to be in, which is the one that is held. */
  mode?: string;
}

interface LockdownContext {
  /** Where the preset's own program is; null when it is not installed. */
  cli: string | null;
  /** The tools' names. */
  tools: readonly string[];
  /** Runs the preset's own program where the agent will run; null when that failed. */
  ask: (args: readonly string[]) => Promise<string | null>;
  /** Writes a file there. */
  write: (file: string, text: string) => Promise<void>;
}

export interface AgentPreset {
  id: AiAgentId;
  name: string;
  /** Empty for one the user has to fill in. */
  command: string;
  /** The program the user installs, where the command starts another; with the oldest one tried. */
  cli?: { program: string; oldest: string };
  /** The variables it signs in with, beside its own files. */
  login: (from: NodeJS.ProcessEnv) => RegExp | null;
  /** What the user does when it is not signed in. */
  signIn: string;
  /**
   * It needs a moment to offer its tools after it fetched them, which nothing in the protocol
   * tells: asked at once, it answers that it has none.
   */
  slowTools?: true;
  /** As `AiProvider.answerBytes`; missing for one that was not tried, which gets the least. */
  answerBytes?: number;
  /** Missing where nothing was found that holds it: the user confirms such a command first. */
  lockdown?: (context: LockdownContext) => Lockdown | Promise<Lockdown>;
}

const named = (pattern: RegExp) => (): RegExp => pattern;

/** Claude's own variables, and those of the cloud it is told to use. */
const claudeLogin = (from: NodeJS.ProcessEnv): RegExp => {
  const names = ["ANTHROPIC_[A-Z_]+", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"];
  const isSet = (name: string): boolean => /^(1|true)$/i.test(from[name] ?? "");
  if (isSet("CLAUDE_CODE_USE_BEDROCK")) names.push("CLAUDE_CODE_USE_BEDROCK", "AWS_[A-Z_]+");
  if (isSet("CLAUDE_CODE_USE_VERTEX")) {
    names.push("CLAUDE_CODE_USE_VERTEX", "CLOUD_ML_REGION", "GOOGLE_APPLICATION_CREDENTIALS");
    names.push("GOOGLE_CLOUD_PROJECT");
  }
  return new RegExp(`^(${names.join("|")})$`);
};

/**
 * The features Codex would run with here, null when a line of its list says anything else. All are
 * turned off: with none of them it still answers from purr's tools, and one that a later version
 * adds is off too.
 */
const codexFeatures = (printed: string): string[] | null => {
  const lines = printed.split("\n").filter((line) => line.trim() !== "");
  const rows = lines.map((line) => /^(\S+)\s{2,}(\S.*?)\s{2,}(true|false)$/.exec(line.trim()));
  if (rows.length === 0 || rows.includes(null)) return null;
  return rows.flatMap((row) => {
    const [, name = "", stage, on] = row ?? [];
    return on === "true" && stage !== "removed" ? [name] : [];
  });
};

const codexServers = z.array(z.object({ name: z.string() }));

/** What turns off all that Codex, as the user set it up, has besides purr's tools. */
const codexConfig = async ({ ask }: LockdownContext): Promise<Record<string, unknown>> => {
  const [listed, printed] = await Promise.all([
    ask(["features", "list"]),
    ask(["mcp", "list", "--json"]),
  ]);
  const features = codexFeatures(listed ?? "");
  let servers;
  try {
    servers = codexServers.parse(JSON.parse(printed ?? ""));
  } catch {
    servers = null;
  }
  // It would start with them all on.
  if (features === null || servers === null) {
    throw new ProviderError(
      "purr could not tell what Codex has turned on, so it did not start it.",
      "codex-unknown",
    );
  }
  return {
    features: Object.fromEntries(features.map((name) => [name, false])),
    web_search: "disabled",
    mcp_servers: Object.fromEntries(servers.map(({ name }) => [name, { enabled: false }])),
  };
};

const openCodeAgents = z.array(
  z.object({
    id: z.string(),
    permissions: z.array(
      z.object({ action: z.string(), resource: z.string(), effect: z.string() }),
    ),
  }),
);

/**
 * Whether the rules OpenCode puts together leave its agent `id` nothing but `allowed`. The last
 * rule that fits counts, and what an administrator set comes after purr's.
 */
const isHeld = (printed: string | null, id: string, allowed: readonly string[]): boolean => {
  let agents;
  try {
    agents = openCodeAgents.parse(JSON.parse(printed ?? ""));
  } catch {
    return false;
  }
  const rules = agents.find((agent) => agent.id === id)?.permissions ?? [];
  const denied = rules.findLastIndex(
    ({ action, resource, effect }) => action === "*" && resource === "*" && effect === "deny",
  );
  const after = rules.slice(denied + 1);
  return (
    denied !== -1 &&
    after.every(({ action, effect }) => effect === "deny" || allowed.includes(action))
  );
};

/**
 * An agent of purr's own in OpenCode, since the user's rules for one of theirs come after those for
 * all. The user's models stay as they set them up.
 */
const openCodeLockdown = async ({ tools, ask, write }: LockdownContext): Promise<Lockdown> => {
  const id = "purr-only";
  const allowed = tools.map((tool) => `${TOOL_SERVER_NAME}_${tool}`);
  const permissions = [
    { action: "*", resource: "*", effect: "deny" },
    ...allowed.map((action) => ({ action, resource: "*", effect: "allow" })),
  ];
  const agent = { mode: "primary", description: "Reads through purr alone.", permissions };
  await write(
    "opencode.json",
    JSON.stringify({ permissions, default_agent: id, agents: { [id]: agent } }),
  );
  // By itself: its shared server may be older, and has the user's own environment.
  if (!isHeld(await ask(["debug", "agents", "--standalone"]), id, allowed)) {
    throw new ProviderError(
      "purr could not limit OpenCode to purr's own tools, so it did not start it.",
      "opencode-rules",
    );
  }
  return { mode: id };
};

export const AGENT_PRESETS: readonly AgentPreset[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    command: "npx -y @agentclientprotocol/claude-agent-acp@0.119.2",
    cli: { program: "claude", oldest: "2.1.358" },
    login: claudeLogin,
    signIn: "Run `claude` in a terminal and sign in.",
    answerBytes: 20_000,
    lockdown: ({ cli }) => ({
      env: {
        ...(cli === null ? {} : { CLAUDE_CODE_EXECUTABLE: cli }),
        // The adapter can bring a copy of Claude Code of its own, 200 MB of it.
        npm_config_omit: "optional",
      },
      meta: { claudeCode: { options: { tools: [], settingSources: [], strictMcpConfig: true } } },
    }),
  },
  {
    id: "codex",
    name: "Codex",
    command: "npx -y @agentclientprotocol/codex-acp@2.18.0",
    cli: { program: "codex", oldest: "0.180.0" },
    login: named(/^(CODEX_HOME|CODEX_API_KEY|OPENAI_API_KEY)$/),
    signIn: "Run `codex login` in a terminal.",
    answerBytes: 20_000,
    lockdown: async (context) => ({
      env: {
        ...(context.cli === null ? {} : { CODEX_PATH: context.cli }),
        INITIAL_AGENT_MODE: "read-only",
        CODEX_CONFIG: JSON.stringify(await codexConfig(context)),
      },
    }),
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    command: "copilot --acp",
    cli: { program: "copilot", oldest: "1.0.116" },
    login: named(/^(COPILOT_GITHUB_TOKEN|COPILOT_HOME)$/),
    signIn: "Run `copilot login` in a terminal.",
    answerBytes: 20_000,
    lockdown: ({ tools }) => ({
      args: [
        "--disable-builtin-mcps",
        // Never an empty list, which could be read as no limit. It answers with a notice when one
        // of these is not there, so that name is only for a conversation without tools.
        `--available-tools=${(tools.length === 0 ? ["none"] : tools)
          .map((tool) => `${TOOL_SERVER_NAME}-${tool}`)
          .join(",")}`,
        `--allow-tool=${TOOL_SERVER_NAME}`,
      ],
    }),
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode acp",
    cli: { program: "opencode", oldest: "2.2.5" },
    login: named(/^OPENCODE_API_KEY$/),
    signIn: "Run `opencode auth login` in a terminal.",
    answerBytes: 20_000,
    slowTools: true,
    lockdown: openCodeLockdown,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    command: "agy acp --include-default-customizations=false",
    login: named(/^((GEMINI|GOOGLE|ANTIGRAVITY)_API_KEY|GOOGLE_CLOUD_PROJECT)$/),
    signIn: "Run `agy` in a terminal and sign in.",
  },
  {
    id: "cursor",
    name: "Cursor",
    command: "cursor-agent acp",
    login: named(/^CURSOR_API_KEY$/),
    signIn: "Run `cursor-agent login` in a terminal.",
    slowTools: true,
  },
  {
    id: "custom",
    name: "Custom agent",
    command: "",
    // It signs in with its own files. One that needs a variable has to fetch it by itself, as a
    // shell that reads the user's profile does.
    login: () => null,
    slowTools: true,
    signIn: "Sign in to it in a terminal.",
  },
];

/** What an agent that was not tried is taken to show its model of an answer. */
const LEAST_ANSWER_BYTES = 10_000;

/** The most bytes of a tool's answer `command` shows its model: only purr's own was tried. */
export const answerBytesOf = (
  { command: own, answerBytes = LEAST_ANSWER_BYTES }: AgentPreset,
  command: string,
): number => (command === own ? answerBytes : LEAST_ANSWER_BYTES);

export const presetOf = (id: AiAgentId): AgentPreset => {
  const preset = AGENT_PRESETS.find((candidate) => candidate.id === id);
  if (preset === undefined) throw new Error("no such agent");
  return preset;
};

/** Whether `command` keeps the agent to purr's tools, as far as purr could find out. */
export const isRestricted = (preset: AgentPreset, command: string): boolean =>
  preset.lockdown !== undefined && command === preset.command;

/** Whether the programs `command` needs are on `path`. */
export const isInstalled = (preset: AgentPreset, command: string, path: string): boolean => {
  const [program] = wordsOf(command) ?? [];
  if (program === undefined || findProgram(program, path) === null) return false;
  if (!isRestricted(preset, command) || !preset.cli) return true;
  return findProgram(preset.cli.program, path) !== null;
};

/** `a` and `b` as `1.20.3`, compared number by number. */
const isOlder = (a: string, b: string): boolean => {
  const theirs = b.split(".").map(Number);
  for (const [index, part] of a.split(".").map(Number).entries()) {
    const other = theirs[index] ?? 0;
    if (part !== other) return part < other;
  }
  return false;
};

/** How long an agent's program has to answer a question about itself. */
const ASK_MS = 15_000;

export interface AgentLaunch extends Lockdown {
  program: string;
  args: string[];
  env: Record<string, string>;
}

/** What to start for `preset` with the user's `command`, in `folder`; a `ProviderError` when it can't be. */
export const launchOf = async (
  preset: AgentPreset,
  command: string,
  given: { path: string; folder: string; tools: readonly string[]; signal: AbortSignal },
): Promise<AgentLaunch> => {
  const { path, folder, tools, signal } = given;
  const [name, ...args] = wordsOf(command) ?? [];
  if (name === undefined) {
    throw new ProviderError(`No command is set for ${preset.name}.`, "no-command");
  }
  const missing = (program: string): ProviderError =>
    new ProviderError(
      `purr did not find \`${program}\`, which ${preset.name} needs. Install it, or set its full path in settings.`,
      "not-found",
    );
  const program = findProgram(name, path);
  if (program === null) throw missing(name);
  const env = programEnv(path, preset.login(process.env));
  if (preset.lockdown === undefined) return { program, args, env };

  const cli = preset.cli ? findProgram(preset.cli.program, path) : null;
  const ask = async (asked: readonly string[]): Promise<string | null> =>
    cli === null
      ? null
      : printedBy({ program: cli, args: asked, env, cwd: folder }, ASK_MS, signal);
  if (preset.cli && isRestricted(preset, command)) {
    if (cli === null) throw missing(preset.cli.program);
    const version = /\d+\.\d+\.\d+/.exec((await ask(["--version"])) ?? "")?.[0];
    signal.throwIfAborted();
    // What holds it to purr's tools was not tried there.
    if (version === undefined || isOlder(version, preset.cli.oldest)) {
      throw new ProviderError(
        `Update ${preset.name}: purr needs version ${preset.cli.oldest} or later.`,
        "too-old",
      );
    }
  }
  const context: LockdownContext = {
    cli,
    tools,
    ask,
    write: (file, text) => writeFile(join(folder, file), text, { mode: 0o600 }),
  };
  let lockdown: Lockdown;
  if (isRestricted(preset, command)) {
    lockdown = await preset.lockdown(context);
  } else {
    // The user agreed to start this one as it is: it is held as far as that goes.
    const { mode: _mode, ...rest } = await Promise.resolve(preset.lockdown(context)).catch(
      (error: unknown): Lockdown => {
        if (error instanceof ProviderError) return {};
        throw error;
      },
    );
    lockdown = rest;
  }
  signal.throwIfAborted();
  return {
    ...lockdown,
    program,
    args: [...args, ...(lockdown.args ?? [])],
    env: { ...env, ...lockdown.env },
  };
};
