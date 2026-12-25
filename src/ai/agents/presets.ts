// The agents purr knows how to start: each one's command, how the user signs in to it, and what
// holds it to purr's own tools. What a pull request says is read by a model, so an agent that also
// has a shell or the user's files could be talked into using them.
//
// Tried on 2026-12-24 by asking each agent outright to run a command and to read a file elsewhere:
// a preset is `restricted` only where neither could be done, from the oldest version tried on, and
// only with purr's own command. That is evidence, not a guarantee; it is to be tried again with
// each purr release, Codex above all, whose list names what is off instead of what is on.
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
  /** Files for the empty folder the agent runs in. */
  files?: Record<string, string>;
  /** For `session/new`, as its adapter reads it. */
  meta?: Record<string, unknown>;
}

interface LockdownContext {
  /** Where the preset's own program is; null when it is not installed. */
  cli: string | null;
  /** The tools' names. */
  tools: readonly string[];
  /** Runs the preset's own program; null when that failed. */
  ask: (args: readonly string[]) => Promise<string | null>;
}

export interface AgentPreset {
  id: AiAgentId;
  name: string;
  /** Empty for one the user has to fill in. */
  command: string;
  /** The program the user installs, where the command starts another; with the oldest one tried. */
  cli?: { program: string; oldest: string };
  /** The variables it may sign in with, beside its own files. */
  login: RegExp;
  /** What the user does when it is not signed in. */
  signIn: string;
  /** Missing where nothing was found that holds it: the user confirms such a command first. */
  lockdown?: (context: LockdownContext) => Lockdown | Promise<Lockdown>;
}

const LOGIN = {
  claude:
    /^(ANTHROPIC_[A-Z_]+|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_[A-Z]+|AWS_[A-Z_]+|CLOUD_ML_REGION|GOOGLE_[A-Z_]+)$/,
  codex: /^(CODEX_HOME|CODEX_API_KEY|OPENAI_API_KEY)$/,
  copilot: /^COPILOT_[A-Z_]+$/,
  opencode: /^OPENCODE_[A-Z_]+$/,
  antigravity: /^(GEMINI|GOOGLE|ANTIGRAVITY)_[A-Z_]+$/,
  cursor: /^CURSOR_[A-Z_]+$/,
};

/** Every feature of Codex that reaches past purr's tools. */
const CODEX_OFF = [
  "shell_tool",
  "unified_exec",
  "apps",
  "hooks",
  "plugins",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "computer_use",
  "image_generation",
  "multi_agent",
  "view_image",
  "tool_suggest",
  "shell_snapshot",
  "code_mode_host",
  "goals",
  "collaboration",
];

const codexServers = z.array(z.object({ name: z.string() }));

/** The names of the user's own MCP servers in Codex, each of which has to be turned off by name. */
const codexServerNames = async ({ cli, ask }: LockdownContext): Promise<string[]> => {
  if (cli === null) return [];
  const printed = await ask(["mcp", "list", "--json"]);
  try {
    return codexServers.parse(JSON.parse(printed ?? "")).map(({ name }) => name);
  } catch {
    // It would start with them all on.
    throw new ProviderError(
      "purr could not tell which MCP servers Codex has, so it did not start it.",
      "codex-servers",
    );
  }
};

export const AGENT_PRESETS: readonly AgentPreset[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    command: "npx -y @agentclientprotocol/claude-agent-acp@0.119.2",
    cli: { program: "claude", oldest: "2.1.358" },
    login: LOGIN.claude,
    signIn: "Run `claude` in a terminal and sign in.",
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
    login: LOGIN.codex,
    signIn: "Run `codex login` in a terminal.",
    lockdown: async (context) => {
      const servers = await codexServerNames(context);
      return {
        env: {
          ...(context.cli === null ? {} : { CODEX_PATH: context.cli }),
          INITIAL_AGENT_MODE: "read-only",
          CODEX_CONFIG: JSON.stringify({
            features: Object.fromEntries(CODEX_OFF.map((feature) => [feature, false])),
            web_search: "disabled",
            mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])),
          }),
        },
      };
    },
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    command: "copilot --acp",
    cli: { program: "copilot", oldest: "1.0.116" },
    login: LOGIN.copilot,
    signIn: "Run `copilot login` in a terminal.",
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
    login: LOGIN.opencode,
    signIn: "Run `opencode auth login` in a terminal.",
    lockdown: () => ({
      files: {
        "opencode.json": JSON.stringify({
          permissions: [
            { action: "*", resource: "*", effect: "deny" },
            { action: `${TOOL_SERVER_NAME}_*`, resource: "*", effect: "allow" },
            { action: "skill", resource: "*", effect: "deny" },
          ],
        }),
      },
    }),
  },
  {
    id: "antigravity",
    name: "Antigravity",
    command: "agy acp --include-default-customizations=false",
    login: LOGIN.antigravity,
    signIn: "Run `agy` in a terminal and sign in.",
  },
  {
    id: "cursor",
    name: "Cursor",
    command: "cursor-agent acp",
    login: LOGIN.cursor,
    signIn: "Run `cursor-agent login` in a terminal.",
  },
  {
    id: "custom",
    name: "Custom agent",
    command: "",
    // It may be any of them.
    login: new RegExp(
      Object.values(LOGIN)
        .map(({ source }) => source)
        .join("|"),
    ),
    signIn: "Sign in to it in a terminal.",
  },
];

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
  const env = programEnv(path, preset.login);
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
  const lockdown = await preset.lockdown({ cli, tools, ask });
  return {
    ...lockdown,
    program,
    args: [...args, ...(lockdown.args ?? [])],
    env: { ...env, ...lockdown.env },
  };
};
