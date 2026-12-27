// How purr finds and starts the agents it knows (`src/ai/agents/`): the command as typed, where its
// programs are, what of the environment they get, and what holds each to purr's tools. The
// programs are small scripts of the test's own.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import type { AiAgentId } from "@purr/api-types";

import { wordsOf } from "../src/ai/agents/command.ts";
import {
  AGENT_PRESETS,
  answerBytesOf,
  isInstalled,
  isRestricted,
  launchOf,
  presetOf,
} from "../src/ai/agents/presets.ts";
import { printedBy } from "../src/ai/agents/process.ts";
import { findProgram, programEnv, programPath } from "../src/ai/agents/programs.ts";
import { ProviderError } from "../src/ai/providers/provider.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

/** Programs of these names, each a shell script, in a folder of their own. */
const programs = (t: TestContext, scripts: Record<string, string>): string => {
  const dir = tmpDir(t, "purr-ai-programs-");
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  return dir;
};

const launch = async (t: TestContext, id: AiAgentId, path: string, command?: string) => {
  const preset = presetOf(id);
  const folder = tmpDir(t, "purr-ai-folder-");
  const launched = await launchOf(preset, command ?? preset.command, {
    path,
    folder,
    tools: ["read_file", "grep"],
    signal: new AbortController().signal,
  });
  return { ...launched, folder };
};

/** A Codex that has these features and servers. */
const codexWith = (features: string, servers: string, version = "0.200.0"): string =>
  `case "$1" in
    features) ${features};;
    mcp) ${servers};;
    *) echo codex-cli ${version};;
  esac`;

const FEATURES = `printf '%s\\n' 'shell_tool   stable   true' 'brand-new   under development   true' \\
  'web_search_cached   deprecated   false' 'old   removed   true'`;
const SERVERS = `echo '[{"name":"clickup","x":1},{"name":"my server"}]'`;

type Rule = readonly [action: string, resource: string, effect: string];

/** An OpenCode that puts these rules together for purr's agent. */
const openCodeWith = (rules: readonly Rule[], id = "purr-only"): string => {
  const permissions = rules.map(([action, resource, effect]) => ({ action, resource, effect }));
  const agents = [
    { id: "build", permissions: [] },
    { id, permissions },
  ];
  return `if [ "$1" = debug ]; then
    [ "$*" = "debug agents --standalone" ] && [ -f opencode.json ] && echo '${JSON.stringify(agents)}'
  else echo 2.2.5; fi`;
};

const HELD: readonly Rule[] = [
  ["shell", "*", "allow"],
  ["*", "*", "deny"],
  ["purr_read_file", "*", "allow"],
  ["purr_grep", "*", "allow"],
];

const failsWith = (expected: RegExp) => (error: unknown) => {
  assert.ok(error instanceof ProviderError, String(error));
  assert.match(error.message, expected);
  return true;
};

void test("a command is read as its words, and nothing in it is expanded", () => {
  const cases: [string, string[] | null][] = [
    ["", []],
    ["  npx  -y pkg@1.2.3 ", ["npx", "-y", "pkg@1.2.3"]],
    [`"/my apps/agy" --name='a "b" c'`, ["/my apps/agy", `--name=a "b" c`]],
    [`agy "" $HOME ~ *`, ["agy", "", "$HOME", "~", "*"]],
    [String.raw`C:\Users\me\agy.exe acp`, [String.raw`C:\Users\me\agy.exe`, "acp"]],
    [`agy "acp`, null],
    ["agy\nacp", null],
  ];
  for (const [command, words] of cases) assert.deepEqual(wordsOf(command), words, command);
});

void test("a program is found on the PATH or by its full path, never where purr runs", (t) => {
  const dir = programs(t, { agy: "exit 0" });
  mkdirSync(join(dir, "folder"));
  writeFileSync(join(dir, "text"), "", { mode: 0o644 });
  const path = ["", ".", dir].join(delimiter);
  assert.equal(findProgram("agy", path), join(dir, "agy"));
  assert.equal(findProgram(join(dir, "agy"), ""), join(dir, "agy"));
  assert.equal(findProgram("agy", relative(process.cwd(), dir)), null);
  for (const name of ["folder", "text", "none", "./agy", "../agy"]) {
    assert.equal(findProgram(name, path), null, name);
  }
});

void test("a purr started from a terminal asks no shell; the app asks the user's", async (t) => {
  const bin = tmpDir(t, "purr-ai-bin-");
  const shells = programs(t, { shell: `PATH="${bin}:$PATH"; export PATH; shift 3; eval "$1"` });
  withEnv(t, { PATH: "/usr/bin:/bin" });
  const asked = [join(shells, "none"), join(shells, "shell")];
  assert.equal(await programPath(false, asked), "/usr/bin:/bin");
  const found = (await programPath(true, asked)).split(delimiter);
  assert.equal(found[0], bin);
  assert.ok(found.includes("/usr/bin"));
});

void test("an agent gets what it runs and signs in with, and none of the user's other secrets", () => {
  const from = {
    HOME: "/home/me",
    LC_ALL: "C",
    https_proxy: "http://proxy",
    PATH: "/old",
    Path: "/older",
    GH_TOKEN: "x",
    GITHUB_TOKEN: "x",
    PURR_GH_TOKEN: "x",
    COPILOT_GITHUB_TOKEN: "copilot's own",
    ANTHROPIC_API_KEY: "claude's",
    AWS_SECRET_ACCESS_KEY: "the cloud's",
    GOOGLE_APPLICATION_CREDENTIALS: "the cloud's",
    OPENAI_API_KEY: "codex's",
    DATABASE_URL: "x",
    NPM_TOKEN: "x",
    NODE_OPTIONS: "--require /x",
    XDG_CONFIG_HOME: undefined,
  };
  const common = { HOME: "/home/me", LC_ALL: "C", https_proxy: "http://proxy", PATH: "/new" };
  const envFor = (id: AiAgentId, more: Record<string, string> = {}) => {
    const all = { ...from, ...more };
    return programEnv("/new", presetOf(id).login(all), all);
  };
  const claude = { ...common, ANTHROPIC_API_KEY: "claude's" };
  assert.deepEqual(envFor("claude-code"), claude);
  assert.deepEqual(envFor("claude-code", { CLAUDE_CODE_USE_BEDROCK: "0" }), claude);
  const bedrock = { CLAUDE_CODE_USE_BEDROCK: "1" };
  assert.deepEqual(envFor("claude-code", bedrock), {
    ...claude,
    ...bedrock,
    AWS_SECRET_ACCESS_KEY: "the cloud's",
  });
  const vertex = { CLAUDE_CODE_USE_VERTEX: "true" };
  assert.deepEqual(envFor("claude-code", vertex), {
    ...claude,
    ...vertex,
    GOOGLE_APPLICATION_CREDENTIALS: "the cloud's",
  });
  assert.deepEqual(envFor("codex"), { ...common, OPENAI_API_KEY: "codex's" });
  assert.deepEqual(envFor("copilot"), { ...common, COPILOT_GITHUB_TOKEN: "copilot's own" });
  assert.deepEqual(envFor("cursor"), common);
  // Whose it is is not known, so neither is what it would need.
  assert.deepEqual(envFor("custom", { ...bedrock, ...vertex }), common);
});

void test("each agent that can be is held to purr's tools", async (t) => {
  const path = programs(t, {
    npx: "exit 0",
    claude: "echo '2.1.358 (Claude Code)'",
    codex: codexWith(FEATURES, SERVERS),
    copilot: "echo 'GitHub Copilot CLI 1.1.0.'",
    opencode: openCodeWith(HELD),
  });

  const claude = await launch(t, "claude-code", path);
  assert.equal(claude.program, join(path, "npx"));
  assert.deepEqual(claude.args, ["-y", "@agentclientprotocol/claude-agent-acp@0.119.2"]);
  assert.equal(claude.env["CLAUDE_CODE_EXECUTABLE"], join(path, "claude"));
  assert.deepEqual(claude.meta, {
    claudeCode: { options: { tools: [], settingSources: [], strictMcpConfig: true } },
  });

  const codex = await launch(t, "codex", path);
  assert.equal(codex.env["CODEX_PATH"], join(path, "codex"));
  assert.equal(codex.env["INITIAL_AGENT_MODE"], "read-only");
  const config = JSON.parse(codex.env["CODEX_CONFIG"] ?? "");
  assert.deepEqual(config.mcp_servers, {
    clickup: { enabled: false },
    "my server": { enabled: false },
  });
  assert.equal(config.web_search, "disabled");
  // Also one that purr never heard of.
  assert.deepEqual(config.features, { shell_tool: false, "brand-new": false });

  const copilot = await launch(t, "copilot", path);
  assert.deepEqual(copilot.args, [
    "--acp",
    "--disable-builtin-mcps",
    "--available-tools=purr-read_file,purr-grep",
    "--allow-tool=purr",
  ]);

  const opencode = await launch(t, "opencode", path);
  assert.equal(opencode.mode, "purr-only");
  const written = JSON.parse(readFileSync(join(opencode.folder, "opencode.json"), "utf8"));
  assert.equal(written.default_agent, "purr-only");
  assert.deepEqual(written.agents["purr-only"].permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "purr_read_file", resource: "*", effect: "allow" },
    { action: "purr_grep", resource: "*", effect: "allow" },
  ]);
});

void test("Codex is not started when purr cannot tell what it would bring", async (t) => {
  const codexes = [
    ...["exit 1", "echo '{}'", "echo nonsense"].map((servers) => codexWith(FEATURES, servers)),
    ...[
      "exit 1",
      "true",
      "echo nonsense",
      // One it can read, and one it cannot.
      `${FEATURES}; echo 'other   maybe   on'`,
      `${FEATURES}; echo 'other true'`,
    ].map((features) => codexWith(features, SERVERS)),
  ];
  for (const codex of codexes) {
    const path = programs(t, { npx: "exit 0", codex });
    await assert.rejects(
      launch(t, "codex", path),
      failsWith(/could not tell what Codex has/),
      codex,
    );
  }
});

void test("Codex may have everything turned off already", async (t) => {
  const allOff = codexWith("echo 'shell_tool   stable   false'", SERVERS);
  const { env } = await launch(t, "codex", programs(t, { npx: "exit 0", codex: allOff }));
  assert.deepEqual(JSON.parse(env["CODEX_CONFIG"] ?? "").features, {});
});

void test("OpenCode is not started when anything but purr's tools is left to it", async (t) => {
  const opencodes = [
    // What an administrator set comes after purr's rules.
    openCodeWith([...HELD, ["shell", "*", "allow"]]),
    openCodeWith([...HELD, ["*", "*", "allow"]]),
    openCodeWith([...HELD, ["read", "/etc/*", "ask"]]),
    openCodeWith([...HELD, ["purr_*", "*", "allow"]]),
    openCodeWith(HELD.filter(([action]) => action !== "*")),
    openCodeWith([["*", "/home/*", "deny"], ...HELD.slice(2)]),
    openCodeWith(HELD, "build2"),
    `[ "$1" = debug ] && echo nonsense || echo 2.2.5`,
    `[ "$1" = debug ] || echo 2.2.5`,
  ];
  for (const opencode of opencodes) {
    const path = programs(t, { opencode });
    const launched = launch(t, "opencode", path);
    await assert.rejects(launched, failsWith(/could not limit OpenCode to purr's own/), opencode);
    // One the user agreed to start as it is starts.
    const theirs = await launch(t, "opencode", path, "opencode acp --theirs");
    assert.equal(theirs.mode, undefined);
  }
  const stricter = programs(t, { opencode: openCodeWith([...HELD, ["purr_grep", "*", "deny"]]) });
  await launch(t, "opencode", stricter);
});

void test("an agent older than the one tried has to be updated", async (t) => {
  for (const [printed, ok] of [
    ["2.1.357", false],
    ["2.0.999", false],
    ["1.9.999", false],
    ["no version", false],
    ["2.1.358", true],
    ["2.10.0", true],
    ["3.0.0", true],
  ] as const) {
    const path = programs(t, { npx: "exit 0", claude: `echo ${printed}` });
    const launched = launch(t, "claude-code", path);
    if (ok) await launched;
    else await assert.rejects(launched, failsWith(/Update Claude Code.*2\.1\.358/));
  }
});

void test("a command of the user's own counts as unrestricted, and is still held where it can be", async (t) => {
  const path = programs(t, { npx: "exit 0", agy: "exit 0", mine: "exit 0", claude: "echo 1.0.0" });
  for (const preset of AGENT_PRESETS) {
    const known = ["claude-code", "codex", "copilot", "opencode"].includes(preset.id);
    assert.equal(isRestricted(preset, preset.command), known, preset.id);
    assert.equal(isRestricted(preset, `${preset.command} --more`), false, preset.id);
  }
  const mine = await launch(t, "claude-code", path, "mine --x");
  assert.equal(mine.program, join(path, "mine"));
  assert.deepEqual(mine.args, ["--x"]);
  assert.ok(mine.meta);
  const agy = await launch(t, "antigravity", path);
  assert.deepEqual(agy.args, ["acp", "--include-default-customizations=false"]);
});

void test("each agent is answered no more at once than it was seen to show its model", () => {
  const seen = Object.fromEntries(
    AGENT_PRESETS.map((one) => [one.id, answerBytesOf(one, one.command)]),
  );
  assert.deepEqual(seen, {
    "claude-code": 20_000,
    codex: 20_000,
    copilot: 20_000,
    opencode: 20_000,
    antigravity: 10_000,
    cursor: 10_000,
    custom: 10_000,
  });
  // Another command may show less.
  for (const one of AGENT_PRESETS) assert.equal(answerBytesOf(one, "mine"), 10_000, one.id);
});

void test("what is not installed is said by name", async (t) => {
  const path = programs(t, { npx: "exit 0" });
  const claude = presetOf("claude-code");
  assert.equal(isInstalled(claude, claude.command, path), false);
  await assert.rejects(launch(t, "claude-code", path), failsWith(/did not find `claude`/));
  await assert.rejects(launch(t, "antigravity", path), failsWith(/did not find `agy`/));
  await assert.rejects(launch(t, "custom", path), failsWith(/No command is set/));
  assert.equal(isInstalled(presetOf("custom"), "", path), false);
  assert.equal(isInstalled(presetOf("custom"), "npx x", path), true);
  const both = programs(t, { npx: "exit 0", claude: "exit 0" });
  assert.equal(isInstalled(claude, claude.command, both), true);
});

void test("a program that does not answer in time, or prints without end, is ended", async (t) => {
  const path = programs(t, { slow: "echo first; sleep 30", endless: "yes" });
  const print = (name: string, ms: number, signal = new AbortController().signal) =>
    printedBy(
      { program: join(path, name), args: [], env: { PATH: process.env.PATH ?? "" }, cwd: path },
      ms,
      signal,
    );
  const before = performance.now();
  assert.equal(await print("slow", 100), null);
  assert.equal(await print("endless", 20_000), null);
  assert.equal(await print("slow", 20_000, AbortSignal.timeout(50)), null);
  assert.equal(await print("none", 20_000), null);
  assert.ok(performance.now() - before < 5000);
});

void test("purr exiting ends the agents it started, without waiting for them", async (t) => {
  const path = programs(t, { agent: "trap '' TERM; sleep 30 & echo $$ $!; wait" });
  const module = new URL("../src/ai/agents/process.ts", import.meta.url).href;
  // Another purr: starts the agent, says which processes it has, and exits.
  const purr = `
    const { startAgent } = await import(${JSON.stringify(module)});
    const { output } = startAgent({
      program: ${JSON.stringify(join(path, "agent"))}, args: [], cwd: ${JSON.stringify(path)},
      env: { PATH: process.env.PATH },
    });
    const { value } = await output.getReader().read();
    process.stdout.write(value, () => process.exit(0));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", purr]);
  const pids = stdout.trim().split(" ").map(Number);
  assert.equal(pids.length, 2);
  const isRunning = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; pids.some(isRunning); waited += 10) {
    assert.ok(waited < 5000, `still running: ${stdout}`);
    await sleep(10);
  }
});
