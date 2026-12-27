// The provider for an agent on this machine (`src/ai/providers/acp.ts`), with a real process that
// speaks the protocol and calls purr's tools over real MCP (`helpers/fakeAcpAgent.ts`).
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createIdleAgents, type IdleAgents } from "../src/ai/agents/idle.ts";
import { wordsOf } from "../src/ai/agents/command.ts";
import { programEnv } from "../src/ai/agents/programs.ts";
import { agentProvider } from "../src/ai/providers/acp.ts";
import {
  ProviderError,
  type ProviderEvent,
  type ProviderSession,
} from "../src/ai/providers/provider.ts";
import { answered, type Tool, type ToolAnswer } from "../src/ai/tools/tool.ts";
import { fakeAgentCommand, type FakeStart } from "./helpers/fakeAcpAgent.ts";
import { aborted } from "./helpers/fakeAi.ts";
import { tmpDir } from "./helpers/tmp.ts";

const readTool = (call: (input: unknown, signal: AbortSignal) => Promise<ToolAnswer>): Tool => ({
  name: "read_file",
  description: "Read a file.",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  label: () => "",
  call,
});

const open = (
  t: TestContext,
  options: {
    start?: FakeStart;
    stubborn?: boolean;
    tool?: Tool;
    asksForTools?: boolean;
    idle?: IdleAgents;
    slowTools?: boolean;
    meta?: Record<string, unknown>;
    mode?: string;
    stands?: () => boolean;
    /** Runs while what to start is found out. */
    launching?: () => void;
    command?: string;
  } = {},
): { session: ProviderSession; started: () => number } => {
  let started = 0;
  const provider = agentProvider({
    name: "Fake",
    signIn: "Run `fake login`.",
    stands: options.stands ?? (() => true),
    launch: async () => {
      started += 1;
      options.launching?.();
      const command = options.command ?? fakeAgentCommand(options.start);
      const [program = "", ...args] = wordsOf(command) ?? [];
      return {
        program,
        args: [...args, ...(options.stubborn ? ["stubborn"] : [])],
        env: programEnv(process.env.PATH ?? "", null),
        ...(options.meta ? { meta: options.meta } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
      };
    },
    asksForTools: options.asksForTools ?? false,
    slowTools: options.slowTools ?? false,
    idle: options.idle ?? createIdleAgents(),
  });
  const tool = options.tool ?? readTool(async (input) => answered(JSON.stringify(input)));
  const session = provider.open({ instructions: "Explain code.", tools: [tool] });
  t.after(() => session.close());
  return { session, started: () => started };
};

const ask = async (
  session: ProviderSession,
  prompt: string,
  signal = new AbortController().signal,
): Promise<ProviderEvent[]> => {
  const events: ProviderEvent[] = [];
  for await (const event of session.turn({ prompt, signal })) events.push(event);
  return events;
};

const textOf = (events: readonly ProviderEvent[]): string =>
  events.map((event) => (event.kind === "text" ? event.text : "")).join("");

interface About {
  pid: number;
  env: Record<string, string>;
  files: string[];
  meta: unknown;
  cwd: string;
  prompts: string[];
}

const about = async (session: ProviderSession): Promise<About> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake's own words
  JSON.parse(textOf(await ask(session, "Who? [about]"))) as About;

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (done: () => boolean, what: string): Promise<void> => {
  for (let waited = 0; !done(); waited += 10) {
    assert.ok(waited < 5000, `never happened: ${what}`);
    await sleep(10);
  }
};

const failsWith = (expected: RegExp) => (error: unknown) => {
  assert.ok(error instanceof ProviderError, String(error));
  assert.match(error.message, expected);
  return true;
};

void test("an agent answers with purr's tools, and a reply reaches the same one", async (t) => {
  const { session, started } = open(t);
  const answer = textOf(await ask(session, "What is a? [tool read_file]"));
  assert.match(answer, /^Let me look\.\n\n/);
  assert.match(answer, /\\"path\\":\\"a\\"/);
  const { prompts } = await about(session);
  assert.deepEqual(prompts, ["Explain code.\n\nWhat is a? [tool read_file]", "Who? [about]"]);
  assert.equal(started(), 1);
});

void test("an agent whose command was changed is not asked, whenever that was", async (t) => {
  const removed = {
    code: "removed",
    message: "The command that starts Fake was changed.",
  };
  const before = open(t, { stands: () => false });
  await assert.rejects(ask(before.session, "Hi? [die]"), removed);
  assert.equal(before.started(), 0);
  // While what to start is found out: nothing is.
  const ran = join(tmpDir(t, "purr-ai-ran-"), "ran");
  let allowed = true;
  const launching = open(t, {
    command: `/bin/sh -c "touch ${ran}"`,
    stands: () => allowed,
    launching: () => {
      allowed = false;
    },
  });
  await assert.rejects(ask(launching.session, "Hi?"), removed);
  assert.equal(existsSync(ran), false);
  // While its session opens, which takes it 300 ms.
  let since = Infinity;
  const opening = open(t, {
    start: "late-tools",
    stands: () => {
      since = Math.min(since, performance.now());
      return performance.now() - since < 150;
    },
  });
  await assert.rejects(ask(opening.session, "Hi? [die]"), removed);
  assert.equal(opening.started(), 1);
  // Between two questions.
  let standing = true;
  const { session } = open(t, { stands: () => standing });
  const { pid } = await about(session);
  standing = false;
  await assert.rejects(ask(session, "And now?"), removed);
  await until(() => !isRunning(pid), "it ended");
});

void test("nothing is asked before the agent has purr's tools", async (t) => {
  for (const options of [
    { start: "late-tools" },
    { start: "slow-tools", slowTools: true },
  ] as const) {
    const { session } = open(t, options);
    const answer = textOf(await ask(session, "What is a? [tool read_file]"));
    assert.match(answer, /path/, options.start);
  }
});

void test("an agent runs in an empty folder, which goes with it and all it started", async (t) => {
  const { session } = open(t, { meta: { its: "options" } });
  const { pid, files, meta, cwd } = await about(session);
  assert.deepEqual(files, ["session.json"]);
  assert.deepEqual(meta, { its: "options" });
  const child = Number(textOf(await ask(session, "Start one. [child]")));
  assert.ok(isRunning(pid) && isRunning(child));
  await session.close();
  await until(() => !isRunning(pid) && !isRunning(child), "both ended");
  assert.equal(existsSync(cwd), false);
});

void test("only the agent's own calls are reported, on one line", async (t) => {
  const { session } = open(t);
  const events = await ask(session, "Do it. [own-tool]");
  assert.deepEqual(events, [
    { kind: "activity", id: "agent-7", tool: "agent", label: "Run ls -la", state: "running" },
    { kind: "activity", id: "agent-7", tool: "agent", label: "Run ls -la", state: "failed" },
    { kind: "text", text: "Done." },
  ]);
  const used = await ask(session, "What is a? [tool read_file]");
  assert.ok(used.every(({ kind }) => kind === "text"));
});

void test("an agent may do nothing it asks for, but for purr's tools where it has to ask", async (t) => {
  const held = open(t);
  const asking = open(t, { asksForTools: true });
  const answers = async ({ session }: typeof held, title: string): Promise<string> =>
    textOf(await ask(session, `May I? [may-i ${title}]`));
  assert.equal(await answers(held, "purr: read_file"), "no");
  for (const title of ["read_file", "purr: read_file", "mcp__purr__read_file", "purr_read_file"]) {
    assert.equal(await answers(asking, title), "yes", title);
  }
  for (const title of ["rm -rf ~", "purr: read_file && rm", "other: read_file", "write_file"]) {
    assert.equal(await answers(asking, title), "no", title);
  }
});

void test("an agent is asked nothing unless its session is in the mode that is held", async (t) => {
  const held = open(t, { start: "held", mode: "held" });
  assert.equal(textOf(await ask(held.session, "Hi?")), "Answer 1");
  for (const options of [
    { start: "held", mode: "purr-only" },
    { start: "half-held", mode: "held" },
    { start: "ready", mode: "held" },
  ] as const) {
    const { session } = open(t, options);
    await assert.rejects(ask(session, "Hi?"), failsWith(/could not limit Fake to purr's own/));
  }
});

void test("an agent that leaves the mode that is held is ended, asked or not", async (t) => {
  for (const does of ["change-mode", "change-option"]) {
    const { session, started } = open(t, { start: "held", mode: "held" });
    assert.equal(textOf(await ask(session, `Stay. [${does} held]`)), "Changing.");
    const { pid } = await about(session);
    assert.equal(started(), 1);
    await assert.rejects(ask(session, `Go. [${does} build]`), failsWith(/could not limit Fake/));
    assert.equal(isRunning(pid), false);
  }
  const { session, started } = open(t, { start: "held", mode: "held" });
  const { pid } = await about(session);
  await ask(session, "Go later. [change-later build]");
  await until(() => !isRunning(pid), "it ended between turns");
  await about(session);
  assert.equal(started(), 2);
  // One that is not held may do as it likes.
  const free = open(t);
  assert.equal(textOf(await ask(free.session, "Go. [change-mode build]")), "Changing.");
});

void test("what an agent asks for once its turn is stopped is cancelled, not answered", async (t) => {
  const { session } = open(t, { asksForTools: true });
  const file = join(tmpDir(t, "purr-ai-asked-"), "outcome");
  const stop = new AbortController();
  for await (const event of session.turn({
    prompt: `Go. [ask-late ${file}]`,
    signal: stop.signal,
  })) {
    void event;
    setImmediate(() => stop.abort());
  }
  assert.equal(readFileSync(file, "utf8"), "cancelled");
  // The next turn's are answered again.
  assert.equal(textOf(await ask(session, "May I? [may-i purr: read_file]")), "yes");
});

void test("a stopped turn ends soon, and an agent that let go of it is asked again", async (t) => {
  const { session, started } = open(t);
  const stop = new AbortController();
  let seen = "";
  for await (const event of session.turn({ prompt: "Wait. [wait]", signal: stop.signal })) {
    if (event.kind === "text") seen += event.text;
    setImmediate(() => stop.abort());
  }
  assert.equal(seen, "Waiting");
  const { prompts } = await about(session);
  assert.equal(prompts.length, 2);
  assert.equal(started(), 1);
});

void test("an agent that does not let go is ended, however stubborn, and told all again", async (t) => {
  const { session, started } = open(t, { stubborn: true });
  const { pid } = await about(session);
  const stop = new AbortController();
  let stopped = 0;
  for await (const event of session.turn({ prompt: "Wait. [ignore]", signal: stop.signal })) {
    void event;
    setImmediate(() => {
      stopped = performance.now();
      stop.abort();
    });
  }
  const took = performance.now() - stopped;
  assert.ok(took < 1500, `${String(took)} ms`);
  assert.equal(isRunning(pid), false);
  const { prompts } = await about(session);
  assert.equal(started(), 2);
  assert.equal(prompts.length, 1);
  assert.match(
    prompts[0] ?? "",
    /^Explain code\.\n\nThe conversation so far:[^]*Who\?[^]*Wait\. \[ignore\][^]*Waiting[^]*The question now:\nWho\? \[about\]$/,
  );
});

void test("a stop while it starts leaves nothing behind", async (t) => {
  const { session } = open(t, { start: "silent" });
  const stop = new AbortController();
  const turn = ask(session, "Hi?", stop.signal);
  await sleep(200);
  stop.abort();
  const before = performance.now();
  assert.deepEqual(await turn, []);
  assert.ok(performance.now() - before < 1500);
});

void test("a call still running when the turn ends is over before the turn is", async (t) => {
  const events: string[] = [];
  const stop = new AbortController();
  const tool = readTool(async (_input, signal) => {
    setImmediate(() => stop.abort());
    await aborted(signal);
    await sleep(30);
    events.push("tool let go");
    return answered("late");
  });
  const { session } = open(t, { tool });
  await ask(session, "What is a? [tool read_file]", stop.signal);
  events.push("turn over");
  assert.deepEqual(events, ["tool let go", "turn over"]);
});

void test("a call the agent did not wait for ends with its turn", async (t) => {
  let running = 0;
  const file = join(tmpDir(t, "purr-ai-call-"), "running");
  const tool = readTool(async (_input, signal) => {
    running += 1;
    writeFileSync(file, "");
    await aborted(signal);
    running -= 1;
    return answered("late");
  });
  const { session } = open(t, { tool });
  let most = 0;
  const signal = new AbortController().signal;
  for await (const event of session.turn({ prompt: `Hi? [forget-tool ${file}]`, signal })) {
    if (event.kind === "text") most = running;
  }
  assert.deepEqual([most, running], [1, 0]);
});

void test("why an agent does not answer is told in purr's words", async (t) => {
  const cases: [FakeStart, string, RegExp][] = [
    ["exits", "Hi?", /Fake did not start/],
    ["no-http", "Hi?", /cannot use purr's tools/],
    ["other-protocol", "Hi?", /speaks another version/],
    ["signed-out", "Hi?", /Fake is not signed in\. Run `fake login`\./],
    ["ready", "Hi? [die]", /ended before it had answered/],
    ["ready", "Hi? [fail secret]", /could not answer/],
    ["ready", "Hi? [stop-reason refusal]", /declined/],
    ["ready", "Hi? [stop-reason length]", /cut off/],
  ];
  await Promise.all(
    cases.map(async ([start, prompt, expected]) => {
      const { session } = open(t, { start });
      await assert.rejects(ask(session, prompt), failsWith(expected));
    }),
  );
});

void test("an agent that died is started again, knowing what it had said", async (t) => {
  const { session, started } = open(t);
  await assert.rejects(ask(session, "Hi? [die]"), ProviderError);
  const { prompts } = await about(session);
  assert.equal(started(), 2);
  assert.match(prompts[0] ?? "", /Hi\? \[die\]\n\nYour answer:\nI am\n/);
});

void test("one started again is told the end of an answer too long to tell whole", async (t) => {
  const { session } = open(t);
  await ask(session, "Earlier?");
  await assert.rejects(ask(session, "Long? [long-die 150000]"), ProviderError);
  const { prompts } = await about(session);
  const [told = ""] = prompts;
  assert.match(told, /\(The beginning is left out\.\)\n\nQuestion:\nLong\? /);
  assert.match(told, /The end of your answer:\nx+The end\.\n\nThe question now:/);
  assert.doesNotMatch(told, /Earlier|The start/);
  assert.ok(told.length < 101_000, String(told.length));
});

void test("one started again is told what it had saved for the reader", async (t) => {
  // What was saved, which need not be what the model sent.
  const tool = readTool(async () => ({ ...answered("Saved as step-1."), data: { path: "b" } }));
  const { session } = open(t, { tool: { ...tool, isResult: true } });
  await ask(session, "Save it. [tool read_file]");
  await assert.rejects(ask(session, "Hi? [die]"), ProviderError);
  const { prompts } = await about(session);
  assert.match(prompts[0] ?? "", /\[Saved as step-1\. \{"path":"b"\}\]/);
});

void test("what an agent had started ends with it, also between turns", async (t) => {
  const { session, started } = open(t);
  const { pid } = await about(session);
  const child = Number(textOf(await ask(session, "Start one. [child]")));
  process.kill(pid, "SIGKILL");
  await until(() => !isRunning(child), "what it had started ended");
  await about(session);
  assert.equal(started(), 2);
});

void test("tokens are told the same way whatever the agent counts as what", async (t) => {
  const { session } = open(t);
  // As Claude Code, OpenCode and Copilot gave them.
  const cases = [
    [
      {
        totalTokens: 13838,
        inputTokens: 6,
        outputTokens: 527,
        cachedReadTokens: 8556,
        cachedWriteTokens: 4749,
      },
      { inputTokens: 13311, cachedTokens: 8556, outputTokens: 527 },
    ],
    [
      {
        totalTokens: 9150,
        inputTokens: 5818,
        outputTokens: 319,
        thoughtTokens: 1403,
        cachedReadTokens: 1610,
      },
      { inputTokens: 7428, cachedTokens: 1610, outputTokens: 1722 },
    ],
    [
      {
        totalTokens: 15285,
        inputTokens: 14778,
        outputTokens: 507,
        thoughtTokens: 241,
        cachedReadTokens: 10647,
        cachedWriteTokens: 4119,
      },
      { inputTokens: 14778, cachedTokens: 10647, outputTokens: 507 },
    ],
  ];
  for (const [given, told] of cases) {
    const events = await ask(session, `Count. [usage ${JSON.stringify(given)}]`);
    assert.deepEqual(events, [{ kind: "usage", ...told }]);
  }
});

void test("agents between turns are ended once there are too many, or after a while", async (t) => {
  const few = createIdleAgents({ most: 1 });
  const first = open(t, { idle: few });
  const second = open(t, { idle: few });
  const { pid } = await about(first.session);
  assert.equal(isRunning(pid), true);
  await about(second.session);
  await until(() => !isRunning(pid), "the first ended");
  await about(first.session);
  assert.equal(first.started(), 2);

  const short = open(t, { idle: createIdleAgents({ ms: 50 }) });
  const idle = await about(short.session);
  await until(() => !isRunning(idle.pid), "it ended after a while");
});
