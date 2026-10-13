// Spec §3 Contract Table tests for fakeGh.
// Verifies the behaviour of fakeGh before and after in-process migration.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { installFakeGh, type FakeGhOptions, type FakeGh } from "./helpers/fakeGh.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import type { TestContext } from "node:test";
import { skipOnBun } from "./helpers/runtime.ts";

const RUNS_EXEC_PATH = "it runs a child through process.execPath, which is Bun here";

/** Whether `pid` still exists (a zombie included). */
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Resolves with the child's exit code, or rejects (after killing it) if it outlives `ms`. */
const exitWithin = (child: ChildProcess, ms: number): Promise<number | null> =>
  new Promise((resolve, reject) => {
    const watchdog = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child did not exit on its own within ${ms} ms`));
    }, ms);
    child.on("close", (code) => {
      clearTimeout(watchdog);
      resolve(code);
    });
  });

interface RunGhResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

const runGh = (
  args: string[],
  options?: {
    stdin?: string | Buffer;
    keepStdinOpen?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): {
  child: ChildProcess;
  done: Promise<RunGhResult>;
} => {
  const child = spawn("gh", args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: options?.env ?? process.env,
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  if (options?.stdin !== undefined) {
    child.stdin.write(options.stdin);
    if (!options.keepStdinOpen) {
      child.stdin.end();
    }
  } else if (!options?.keepStdinOpen) {
    child.stdin.end();
  }

  const done = new Promise<RunGhResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    });
  });

  return { child, done };
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

interface ContractHarness {
  name: string;
  setup: (
    t: TestContext,
    options?: FakeGhOptions,
  ) => {
    gh: FakeGh;
    run: (
      args: string[],
      options?: {
        stdin?: string | Buffer;
        keepStdinOpen?: boolean;
        env?: NodeJS.ProcessEnv;
      },
    ) => {
      child?: ChildProcess;
      done: Promise<RunGhResult>;
    };
  };
}

const TRANSPORTS: readonly ContractHarness[] = [
  {
    name: "process",
    setup: (t, options) => {
      const gh = installFakeGh(t, options);
      return {
        gh,
        run: (args, opt) => runGh(args, opt),
      };
    },
  },
  {
    name: "in-process",
    setup: (t, options) => {
      const fake = fakeGitHub(t, options);
      return {
        gh: fake,
        run: (args, opt) => {
          const done = (async (): Promise<RunGhResult> => {
            try {
              const input =
                typeof opt?.stdin === "string"
                  ? opt.stdin
                  : Buffer.isBuffer(opt?.stdin)
                    ? opt.stdin.toString("utf8")
                    : undefined;
              const res = await fake.transport(args, {
                input,
                maxBuffer: 64 * 1024 * 1024,
              });
              return {
                code: 0,
                stdout: Buffer.from(res.stdout, "utf8"),
                stderr: Buffer.from(res.stderr, "utf8"),
              };
            } catch (err: unknown) {
              const code = isRecord(err) && typeof err.code === "number" ? err.code : 1;
              const stdout = Buffer.from(
                isRecord(err) && typeof err.stdout === "string" ? err.stdout : "",
                "utf8",
              );
              const stderr = Buffer.from(
                isRecord(err) && typeof err.stderr === "string"
                  ? err.stderr
                  : err instanceof Error
                    ? err.message
                    : "",
                "utf8",
              );
              return { code, stdout, stderr };
            }
          })();
          return { done };
        },
      };
    },
  },
];

for (const { name: transportName, setup } of TRANSPORTS) {
  // --- §3 Contract Table Row: rules ---

  void test(`rules: one-shot rules match oldest-first and are claimed once (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respondWhen("shared-target", "oldest-rule");
    gh.respondWhen("shared-target", "newer-rule");

    const first = await run(["api", "shared-target", "1"]).done;
    assert.equal(first.code, 0);
    assert.equal(first.stdout.toString("utf8"), "oldest-rule");

    const second = await run(["api", "shared-target", "2"]).done;
    assert.equal(second.code, 0);
    assert.equal(second.stdout.toString("utf8"), "newer-rule");
  });

  void test(`rules: one-shot beats repeat rule regardless of registration order (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    // Repeat registered first
    gh.respondAlways("target-a", "repeat-payload-a");
    gh.respondWhen("target-a", "oneshot-payload-a");

    const firstA = await run(["api", "target-a", "1"]).done;
    assert.equal(firstA.code, 0);
    assert.equal(firstA.stdout.toString("utf8"), "oneshot-payload-a");

    const secondA = await run(["api", "target-a", "2"]).done;
    assert.equal(secondA.code, 0);
    assert.equal(secondA.stdout.toString("utf8"), "repeat-payload-a");

    // One-shot registered first
    gh.respondWhen("target-b", "oneshot-payload-b");
    gh.respondAlways("target-b", "repeat-payload-b");

    const firstB = await run(["api", "target-b", "1"]).done;
    assert.equal(firstB.code, 0);
    assert.equal(firstB.stdout.toString("utf8"), "oneshot-payload-b");

    const secondB = await run(["api", "target-b", "2"]).done;
    assert.equal(secondB.code, 0);
    assert.equal(secondB.stdout.toString("utf8"), "repeat-payload-b");
  });

  void test(`rules: repeat rules match newest-first and repeat indefinitely (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respondAlways("repeat-target", "older-repeat");
    gh.respondAlways("repeat-target", "newer-repeat");

    for (let i = 0; i < 3; i++) {
      const res = await run(["api", "repeat-target", String(i)]).done;
      assert.equal(res.code, 0);
      assert.equal(res.stdout.toString("utf8"), "newer-repeat");
    }
  });

  void test(`rules: GraphQL matches on query text, non-GraphQL matches on joined argv (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respondWhen("viewerLogin", "graphql-by-query-arg");
    gh.respondWhen("mutationDelete", "graphql-by-stdin");
    gh.respondWhen("repos/purr/pulls", "rest-by-argv");

    const res1 = await run(["api", "graphql", "-f", "query={ viewerLogin }"]).done;
    assert.equal(res1.code, 0);
    assert.equal(res1.stdout.toString("utf8"), "graphql-by-query-arg");

    const res2 = await run(["api", "graphql", "--input", "-"], {
      stdin: JSON.stringify({ query: "mutation mutationDelete { deleteItem }" }),
    }).done;
    assert.equal(res2.code, 0);
    assert.equal(res2.stdout.toString("utf8"), "graphql-by-stdin");

    const res3 = await run(["api", "repos/purr/pulls", "--limit", "10"]).done;
    assert.equal(res3.code, 0);
    assert.equal(res3.stdout.toString("utf8"), "rest-by-argv");
  });

  // --- §3 Contract Table Row: indexing ---

  void test(`indexing: an unmatched call answers queue[index] with rule-answered calls counted (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("zero", "one", "two");
    gh.respondWhen("rule-call", "rule-answered");

    // Call 0: matches rule
    const res0 = await run(["rule-call"]).done;
    assert.equal(res0.code, 0);
    assert.equal(res0.stdout.toString("utf8"), "rule-answered");

    // Call 1: unmatched -> answers queue[1] ("one"), NOT queue[0] ("zero")
    const res1 = await run(["unmatched-call-1"]).done;
    assert.equal(res1.code, 0);
    assert.equal(res1.stdout.toString("utf8"), "one");

    // Call 2: unmatched -> answers queue[2] ("two")
    const res2 = await run(["unmatched-call-2"]).done;
    assert.equal(res2.code, 0);
    assert.equal(res2.stdout.toString("utf8"), "two");
  });

  // --- §3 Contract Table Row: gates ---

  void test(`gates: claimed once; subsequent matching calls fall through (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    const gate = gh.respondWhenGated("gated-target", "gated-payload");
    gh.respondWhen("gated-target", "second-rule-payload");

    const call1 = run(["gated-target", "first"]);
    await gate.reached();

    // Call 2 matches same string, but gate was claimed once, so it hits the second rule
    const call2 = run(["gated-target", "second"]);
    const res2 = await call2.done;
    assert.equal(res2.code, 0);
    assert.equal(res2.stdout.toString("utf8"), "second-rule-payload");

    // Release first call
    gate.release();
    const res1 = await call1.done;
    assert.equal(res1.code, 0);
    assert.equal(res1.stdout.toString("utf8"), "gated-payload");
  });

  void test(`gates: reached() resolves after arrival and release unblocks the call (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    const gate = gh.respondWhenGated("hold-me", "released-payload");

    let reached = false;
    const call = run(["api", "hold-me"]);
    await gate.reached();
    reached = true;

    // Verify call has not resolved before release
    let resolvedEarly = false;
    void call.done.then(() => {
      resolvedEarly = !released;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(resolvedEarly, false);
    assert.equal(reached, true);

    let released = false;
    released = true;
    gate.release();

    const res = await call.done;
    assert.equal(res.code, 0);
    assert.equal(res.stdout.toString("utf8"), "released-payload");
  });

  void test(`gates: release before arrival works immediately (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    const gate = gh.respondWhenGated("pre-release", "pre-released-payload");
    gate.release();

    const res = await run(["api", "pre-release"]).done;
    assert.equal(res.code, 0);
    assert.equal(res.stdout.toString("utf8"), "pre-released-payload");
  });

  void test(`gates: teardown releases held call with its payload (${transportName})`, async (t) => {
    let donePromise: Promise<RunGhResult> | undefined;

    await t.test("nested context", async (subT) => {
      const { gh, run } = setup(subT);
      const gate = gh.respondWhenGated("teardown-target", "teardown-payload");
      const { done } = run(["api", "teardown-target"]);
      donePromise = done;
      await gate.reached();
      // Intentionally finish subtest without calling gate.release()
    });

    const res = await donePromise!;
    assert.equal(res.code, 0);
    assert.equal(res.stdout.toString("utf8"), "teardown-payload");
  });

  // --- §3 Contract Table Row: deny (defaultDeny) ---

  void test(`deny: unmatched mutation bodies fail even with queued payloads (${transportName})`, async (t) => {
    const { gh, run } = setup(t, { defaultDeny: true });
    gh.respond("{}", "{}", "{}");

    // Query argument form
    const res1 = await run([
      "api",
      "graphql",
      "-f",
      "query=mutation { mergePullRequest(input: $input) { clientMutationId } }",
    ]).done;
    assert.equal(res1.code, 1);
    assert.match(res1.stderr.toString("utf8"), /refused an unregistered mutation body/);

    // Stdin JSON form
    const res2 = await run(["api", "graphql", "--input", "-"], {
      stdin: JSON.stringify({
        query: "mutation { mergePullRequest(input: $input) { clientMutationId } }",
      }),
    }).done;
    assert.equal(res2.code, 1);
    assert.match(res2.stderr.toString("utf8"), /refused an unregistered mutation body/);

    // Stdin raw text form
    const res3 = await run(["api", "graphql", "--input", "-"], {
      stdin: "mutation { mergePullRequest(input: $input) { clientMutationId } }",
    }).done;
    assert.equal(res3.code, 1);
    assert.match(res3.stderr.toString("utf8"), /refused an unregistered mutation body/);
  });

  void test(`deny: explicit and implicit REST writes fail even with queued payloads (${transportName})`, async (t) => {
    const { gh, run } = setup(t, { defaultDeny: true });
    gh.respond("{}", "{}", "{}", "{}", "{}", "{}", "{}", "{}");

    // Explicit methods: POST, PATCH, PUT, DELETE with --method and -X
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const res = await run(["api", "--method", method, "repos/o/r/labels"]).done;
      assert.equal(res.code, 1);
      assert.match(res.stderr.toString("utf8"), /refused an unregistered REST write/);
    }
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const res = await run(["api", "-X", method, "repos/o/r/labels"]).done;
      assert.equal(res.code, 1);
      assert.match(res.stderr.toString("utf8"), /refused an unregistered REST write/);
    }

    // Implicit writes: -f, -F, --field, --raw-field on non-graphql endpoint
    for (const fieldFlag of ["-f", "-F", "--field", "--raw-field"]) {
      const res = await run(["api", "repos/o/r/issues/1/comments", fieldFlag, "body=test"]).done;
      assert.equal(res.code, 1);
      assert.match(res.stderr.toString("utf8"), /refused an unregistered REST write/);
    }
  });

  void test(`deny: unanswered calls fail under defaultDeny (${transportName})`, async (t) => {
    const { gh, run } = setup(t, { defaultDeny: true });
    void gh;
    // No payloads queued, no rules registered
    const res = await run(["api", "repos/o/r/pulls"]).done;
    assert.equal(res.code, 1);
    assert.match(res.stderr.toString("utf8"), /no rule for: api repos\/o\/r\/pulls/);
  });

  // --- §3 Contract Table Row: payload forms ---

  void test(`payload forms: exact stdout, stderr, and status for !partial:, !error, !error:<stderr>, and {} default (${transportName})`, async (t) => {
    const { gh, run } = setup(t);

    // !partial: with JSON error message
    const partialJson = JSON.stringify({
      errors: [{ message: "field not found" }],
      data: { item: 1 },
    });
    gh.respond(`!partial:${partialJson}`);
    const res1 = await run(["api", "call1"]).done;
    assert.equal(res1.code, 1);
    assert.equal(res1.stdout.toString("utf8"), partialJson);
    assert.equal(res1.stderr.toString("utf8"), "gh: field not found");

    // !partial: with non-JSON body
    gh.respond("!partial:plain error body");
    const res2 = await run(["api", "call2"]).done;
    assert.equal(res2.code, 1);
    assert.equal(res2.stdout.toString("utf8"), "plain error body");
    assert.equal(res2.stderr.toString("utf8"), "gh: request failed");

    // !error (default generic)
    gh.respond("!error");
    const res3 = await run(["api", "call3"]).done;
    assert.equal(res3.code, 1);
    assert.equal(res3.stdout.length, 0);
    assert.equal(res3.stderr.toString("utf8"), "gh: kaboom");

    // !error:<stderr>
    gh.respond("!error:fatal: network down");
    const res4 = await run(["api", "call4"]).done;
    assert.equal(res4.code, 1);
    assert.equal(res4.stdout.length, 0);
    assert.equal(res4.stderr.toString("utf8"), "fatal: network down");

    // default {} when unanswered and defaultDeny is false
    const res5 = await run(["api", "call5"]).done;
    assert.equal(res5.code, 0);
    assert.equal(res5.stdout.toString("utf8"), "{}");
    assert.equal(res5.stderr.length, 0);
  });

  void test(`payload forms: !enoent is literal stdout on success (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("!enoent");

    const res = await run(["api", "literal-enoent"]).done;
    assert.equal(res.code, 0);
    assert.equal(res.stdout.toString("utf8"), "!enoent");
    assert.equal(res.stderr.length, 0);
  });

  void test(`payload forms: !error:!enoent fails with literal !enoent stderr (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("!error:!enoent");

    const res = await run(["api", "error-enoent"]).done;
    assert.equal(res.code, 1);
    assert.equal(res.stdout.length, 0);
    assert.equal(res.stderr.toString("utf8"), "!enoent");
  });

  // --- §3 Contract Table Row: bytes ---

  void test(`bytes: stdout with NUL, quotes, $(), backticks, %, backslashes, Unicode, trailing newlines round-trips exactly (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    const complex =
      "NUL:\0 quotes:'\"' cmd:$(whoami) backtick:`id` pct:%s%d%% backslash:\\\\\\n uni:你好🌍🚀\u2028\u2029 trailing:\n\n\r\n";
    gh.respond(complex);

    const res = await run(["api", "bytes-test"]).done;
    assert.equal(res.code, 0);
    assert.deepEqual(res.stdout, Buffer.from(complex, "utf8"));
    assert.equal(res.stderr.length, 0);
  });

  void test(`bytes: 1 MB body round-trips byte-exact on stdout (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    const chunk = "abcdef0123456789\0\n\"'`$%\\你好\n";
    const repetitions = Math.ceil((1024 * 1024) / Buffer.byteLength(chunk, "utf8"));
    const oneMb = chunk.repeat(repetitions);
    const expectedBuffer = Buffer.from(oneMb, "utf8");

    gh.respond(oneMb);

    const res = await run(["api", "1mb-test"]).done;
    assert.equal(res.code, 0);
    assert.deepEqual(res.stdout, expectedBuffer);
    assert.equal(res.stderr.length, 0);
  });

  void test(`bytes: small stderr and !partial: bodies with special characters round-trip exactly (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    const specialChars =
      "NUL:\0 quotes:'\"' cmd:$(whoami) backtick:`id` pct:%s backslash:\\\\ uni:こんにちは trailing:\n\n";

    // small stderr via !error:<stderr>
    gh.respond(`!error:${specialChars}`);
    const res1 = await run(["api", "err-special"]).done;
    assert.equal(res1.code, 1);
    assert.equal(res1.stdout.length, 0);
    assert.deepEqual(res1.stderr, Buffer.from(specialChars, "utf8"));

    // small !partial: with JSON containing special characters
    const partialBody = JSON.stringify({
      errors: [{ message: specialChars }],
      data: { value: specialChars },
    });
    gh.respond(`!partial:${partialBody}`);
    const res2 = await run(["api", "partial-special"]).done;
    assert.equal(res2.code, 1);
    assert.deepEqual(res2.stdout, Buffer.from(partialBody, "utf8"));
    assert.deepEqual(res2.stderr, Buffer.from(`gh: ${specialChars}`, "utf8"));
  });

  // --- §3 Contract Table Row: input ---

  void test(`input: stdin read only for --input - and recorded (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("ok");

    const stdinData = JSON.stringify({ query: "query { test }" });
    const res = await run(["api", "graphql", "--input", "-"], { stdin: stdinData }).done;
    assert.equal(res.code, 0);
    assert.equal(res.stdout.toString("utf8"), "ok");

    const [call] = gh.recorded();
    assert.deepEqual(call?.args, ["api", "graphql", "--input", "-"]);
    assert.equal(call?.stdin, stdinData);
  });

  void test(`input: --input <path> leaves stdin unread and unrecorded (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("ok");

    // Send stdin to the pipe, but with --input /path/to/file instead of -
    const res = await run(["api", "graphql", "--input", "/path/to/query.json"], {
      stdin: "unconsumed stdin content",
    }).done;
    assert.equal(res.code, 0);
    assert.equal(res.stdout.toString("utf8"), "ok");

    const [call] = gh.recorded();
    assert.deepEqual(call?.args, ["api", "graphql", "--input", "/path/to/query.json"]);
    assert.equal(call?.stdin, undefined);
  });

  void test(`input: parent keeping stdin open without --input - still returns promptly (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("ok");

    // Spawn with stdin pipe open and never closed
    const res = await run(["api", "user"], { keepStdinOpen: true }).done;
    assert.equal(res.code, 0);
    assert.equal(res.stdout.toString("utf8"), "ok");

    const [call] = gh.recorded();
    assert.deepEqual(call?.args, ["api", "user"]);
    assert.equal(call?.stdin, undefined);
  });

  // --- §3 Contract Table Row: records ---

  void test(`records: arrival-order records and stdin present only when read (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("1", "2", "3");

    await run(["call", "first"]).done;
    await run(["call", "second", "--input", "-"], { stdin: "second-stdin" }).done;
    await run(["call", "third"]).done;

    assert.deepEqual(gh.calls(), [
      ["call", "first"],
      ["call", "second", "--input", "-"],
      ["call", "third"],
    ]);

    assert.deepEqual(gh.recorded(), [
      { args: ["call", "first"] },
      { args: ["call", "second", "--input", "-"], stdin: "second-stdin" },
      { args: ["call", "third"] },
    ]);
  });

  void test(`records: recorded() and calls() return fresh snapshots (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    gh.respond("ok");
    await run(["api", "user"]).done;

    const calls1 = gh.calls();
    const calls2 = gh.calls();
    assert.notEqual(calls1, calls2);
    assert.deepEqual(calls1, calls2);

    const recorded1 = gh.recorded();
    const recorded2 = gh.recorded();
    assert.notEqual(recorded1, recorded2);
    assert.deepEqual(recorded1, recorded2);

    // Mutating the returned array does not affect subsequent calls
    calls1.push(["mutated"]);
    assert.equal(gh.calls().length, 1);
    recorded1.push({ args: ["mutated"] });
    assert.equal(gh.recorded().length, 1);
  });

  // --- §3 Contract Table Row: idle ---

  void test(`idle: waits for unfinished calls and times out as today (${transportName})`, async (t) => {
    const { gh, run } = setup(t);
    const gate = gh.respondWhenGated("idle-gate", "done");

    const call = run(["idle-gate"]);
    await gate.reached();

    // Call is still unfinished, idle(50) should time out
    await assert.rejects(
      async () => {
        await gh.idle(50);
      },
      { message: "Timed out waiting for fake gh to be idle" },
    );

    // Release the call and verify idle completes
    gate.release();
    await call.done;
    await gh.idle();
  });
}

// --- §3 New Transport Tests ---

void test("new transport: 1 MB stderr and 1 MB !partial bodies round-trip exactly", async (t) => {
  const gh = installFakeGh(t);
  const chunk = "err0123456789\0\n\"'`$%\\你好\n";
  const repetitions = Math.ceil((1024 * 1024) / Buffer.byteLength(chunk, "utf8"));
  const oneMb = chunk.repeat(repetitions);
  const expectedBuffer = Buffer.from(oneMb, "utf8");

  // 1 MB stderr
  gh.respond(`!error:${oneMb}`);
  const errRes = await runGh(["api", "1mb-stderr"]).done;
  assert.equal(errRes.code, 1);
  assert.equal(errRes.stdout.length, 0);
  assert.deepEqual(errRes.stderr, expectedBuffer);

  // 1 MB !partial
  gh.respond(`!partial:${oneMb}`);
  const partRes = await runGh(["api", "1mb-partial"]).done;
  assert.equal(partRes.code, 1);
  assert.deepEqual(partRes.stdout, expectedBuffer);
  assert.deepEqual(partRes.stderr, Buffer.from("gh: request failed", "utf8"));
});

void test("new transport: killed server or truncated response fails the call", async (t) => {
  // Killed server: socket unlinked/unavailable
  await t.test("killed server", async (subT) => {
    installFakeGh(subT);
    const ghDir = process.env.PATH!.split(":")[0]!;
    const sockFile = join(ghDir, "gh.sock");
    rmSync(sockFile);

    const res = await runGh(["api", "user"]).done;
    assert.equal(res.code, 1);
    assert.match(res.stderr.toString("utf8"), /fake gh: transport failure/);
  });

  // Truncated response: server closes connection or returns empty status
  await t.test("truncated response", async (subT) => {
    installFakeGh(subT);
    const ghDir = process.env.PATH!.split(":")[0]!;
    const sockFile = join(ghDir, "gh.sock");
    const origSock = join(ghDir, "gh.sock.orig");
    renameSync(sockFile, origSock);

    const truncServer = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("");
    });
    truncServer.listen(sockFile);
    subT.after(() => {
      truncServer.close();
      try {
        renameSync(origSock, sockFile);
      } catch {}
    });

    const res = await runGh(["api", "user"]).done;
    assert.equal(res.code, 1);
    assert.match(res.stderr.toString("utf8"), /fake gh: transport failure/);
  });
});

void test("new transport: a .curlrc redirecting output changes nothing", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("clean-payload");

  const ghDir = process.env.PATH!.split(":")[0]!;
  const hostileDir = join(ghDir, "hostile-home");
  mkdirSync(hostileDir);
  writeFileSync(join(hostileDir, ".curlrc"), "output = /dev/null\n");

  const res = await runGh(["api", "user"], {
    env: { ...process.env, HOME: hostileDir, CURL_HOME: hostileDir },
  }).done;

  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString("utf8"), "clean-payload");
});

void test("new transport: client paused between status and cat during teardown still gets its payload", async (t) => {
  let donePromise: Promise<RunGhResult> | undefined;

  await t.test("client paused during teardown", async (subT) => {
    const gh = installFakeGh(subT);
    gh.respond("paused-client-payload");

    const ghDir = process.env.PATH!.split(":")[0]!;
    const call = runGh(["api", "user"], {
      env: { ...process.env, FAKE_GH_PAUSE_BEFORE_CAT: "1" },
    });
    donePromise = call.done;

    let callDirName: string | undefined;
    while (!callDirName) {
      const entries = readdirSync(ghDir);
      const c = entries.find((e) => e.startsWith("c."));
      if (c && existsSync(join(ghDir, c, "status_received"))) {
        callDirName = c;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }

    const unpauseFile = join(ghDir, callDirName, "unpause");
    setTimeout(() => {
      writeFileSync(unpauseFile, "");
    }, 50).unref();
  });

  const res = await donePromise!;
  assert.equal(res.code, 0);
  assert.equal(res.stdout.toString("utf8"), "paused-client-payload");
});

void test("new transport: unreadable payload file fails even with status 0", async (t) => {
  const gh = installFakeGh(t);
  gh.respond("normal-payload");

  const ghDir = process.env.PATH!.split(":")[0]!;
  const call = runGh(["api", "user"], {
    env: { ...process.env, FAKE_GH_PAUSE_BEFORE_CAT: "1" },
  });

  let callDirName: string | undefined;
  while (!callDirName) {
    const entries = readdirSync(ghDir);
    const c = entries.find((e) => e.startsWith("c."));
    if (c && existsSync(join(ghDir, c, "status_received"))) {
      callDirName = c;
      break;
    }
    await new Promise((r) => setTimeout(r, 5));
  }

  const stdoutPath = join(ghDir, callDirName, "stdout");
  chmodSync(stdoutPath, 0o000);
  writeFileSync(join(ghDir, callDirName, "unpause"), "");

  const res = await call.done;
  try {
    chmodSync(stdoutPath, 0o600);
  } catch {}

  assert.equal(res.code, 1);
});

void test("new transport: successful probe selects the sh client", async () => {
  if (process.env.PURR_FAKE_GH_FORCE_FALLBACK === "1") return;
  const { fakeGhTransport } = await import("./helpers/fakeGh.ts");
  assert.equal(fakeGhTransport, "sh");
});

void test("new transport: forced probe failure selects the Node fallback, which passes the contract table", async (t) => {
  if (skipOnBun(t, RUNS_EXEC_PATH)) return;
  if (process.env.PURR_FAKE_GH_FORCE_FALLBACK === "1") {
    const { fakeGhTransport } = await import("./helpers/fakeGh.ts");
    assert.equal(fakeGhTransport, "node");
    return;
  }

  // A nested `node --test` that inherits NODE_TEST_CONTEXT believes it is
  // recursive, runs nothing and exits 0: clear it, and check the count.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const child = spawn(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "--import",
      "./test/helpers/noRealGh.ts",
      "test/fakeGhContract.test.ts",
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...env, PURR_FAKE_GH_FORCE_FALLBACK: "1" },
    },
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
  child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  const stdoutStr = Buffer.concat(stdoutChunks).toString("utf8");
  const stderrStr = Buffer.concat(stderrChunks).toString("utf8");
  assert.equal(code, 0, `Node fallback contract suite failed:\n${stdoutStr}\n${stderrStr}`);
  // Every test ran: none skipped, all passed, and at least one per
  // top-level `void test(` in this file.
  const tally = (name: string): number =>
    Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(stdoutStr)?.[1] ?? -1);
  const defined = readFileSync("test/fakeGhContract.test.ts", "utf8").match(
    /^void test\(/gm,
  )!.length;
  assert.equal(tally("skipped"), 0, "the fallback run skipped tests");
  assert.equal(tally("pass"), tally("tests"), "the fallback run did not pass every test");
  assert.ok(
    tally("tests") >= defined,
    `the fallback run ran ${tally("tests")} of ${defined}+ tests`,
  );
});

// --- Transport Defect Regression Tests ---

void test("regression 1: fallback client treats premature socket destruction and Content-Length mismatch as transport failure", async (t) => {
  const gh = installFakeGh(t);
  void gh;
  const ghDir = process.env.PATH!.split(":")[0]!;
  const sockFile = join(ghDir, "gh.sock");
  const origSock = join(ghDir, "gh.sock.orig");
  renameSync(sockFile, origSock);

  const rawServer = createNetServer((socket) => {
    socket.on("data", () => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 20\r\nConnection: close\r\n\r\n0\n");
      socket.destroy();
    });
  });
  rawServer.listen(sockFile);
  t.after(() => {
    rawServer.close();
    try {
      renameSync(origSock, sockFile);
    } catch {}
  });

  const res = await runGh(["api", "user"], {
    env: { ...process.env, PURR_FAKE_GH_FORCE_FALLBACK: "1" },
  }).done;

  assert.equal(res.code, 1);
  assert.match(res.stderr.toString("utf8"), /fake gh: transport failure/);
});

void test("regression 2: failing stdin read exits 1 before sending and records nothing", async (t) => {
  const gh = installFakeGh(t, { defaultDeny: true });
  gh.respond("{}");

  const ghDir = process.env.PATH!.split(":")[0]!;
  const dummyFile = join(ghDir, "writeonly.tmp");
  writeFileSync(dummyFile, "");
  const fd = openSync(dummyFile, "w");
  t.after(() => {
    try {
      closeSync(fd);
    } catch {}
  });

  const child = spawn("gh", ["api", "graphql", "--input", "-"], {
    stdio: [fd, "pipe", "pipe"],
  });

  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(code, 1);
  assert.equal(gh.recorded().length, 0);
});

void test("regression 3: probe timeout kills process group and child process exits within 7s", async (t) => {
  // Its own scratch dir: no fake gh is installed here, so the first PATH entry
  // is a real directory of the user's (it once held a stray shim this way).
  const shimDir = tmpDir(t, "purr-curl-shim-");
  const curlShim = join(shimDir, "curl");
  const shimPid = join(shimDir, "curl.pid");
  // `exec` keeps the shim's pid: the sleeping "curl" is exactly that process.
  writeFileSync(curlShim, `#!/bin/sh\necho $$ > "${shimPid}"\nexec sleep 20\n`, {
    mode: 0o755,
  });

  const start = performance.now();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import("./test/helpers/fakeGh.ts").then(m => { console.log("TRANSPORT:" + m.fakeGhTransport); });',
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      // The probe must really run here, even inside the forced-fallback run.
      env: {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH}`,
        PURR_FAKE_GH_FORCE_FALLBACK: "",
      },
    },
  );

  const stdoutChunks: Buffer[] = [];
  child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));

  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  const elapsed = (performance.now() - start) / 1000;
  const stdoutStr = Buffer.concat(stdoutChunks).toString("utf8");

  assert.equal(code, 0);
  assert.match(stdoutStr, /TRANSPORT:node/);
  assert.ok(elapsed < 7, `child took ${elapsed.toFixed(1)}s, expected < 7s`);
  // The importer exiting is not enough: the probe's curl must be gone too.
  const curlPid = Number(readFileSync(shimPid, "utf8"));
  for (let i = 0; i < 40 && isAlive(curlPid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(isAlive(curlPid), false, "the probe's curl outlived the timeout");
});

void test("regression 4: teardown destroys stalled connection and reports straggler", async () => {
  const start = performance.now();
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createConnection } from "node:net";
import { installFakeGh } from "./test/helpers/fakeGh.ts";

let teardown;
const t = { after: (fn) => { teardown = fn; } };
installFakeGh(t);

const sock = process.env.PATH.split(":")[0] + "/gh.sock";
const client = createConnection(sock, () => {
  client.write("POST /call/c.stalled HTTP/1.1\\r\\nHost: fake-gh\\r\\nContent-Length: 100\\r\\n\\r\\npartial");
});

setTimeout(async () => {
  try {
    await teardown();
  } catch (err) {
    console.error("TEARDOWN_ERROR:" + err.message);
    process.exitCode = 2;
  }
  // No process.exit(): a connection teardown left open keeps this process
  // alive, and the parent's watchdog fails the test.
  client.on("error", () => {});
}, 50);`,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PURR_FAKE_GH_TEARDOWN_TIMEOUT_MS: "300" },
    },
  );

  const stderrChunks: Buffer[] = [];
  child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));

  const code = await exitWithin(child, 5_000);
  const elapsed = (performance.now() - start) / 1000;
  const stderrStr = Buffer.concat(stderrChunks).toString("utf8");

  assert.equal(code, 2);
  assert.match(stderrStr, /TEARDOWN_ERROR:fake gh: timed out waiting for/);
  assert.ok(elapsed < 3, `child took ${elapsed.toFixed(1)}s, expected < 3s`);
});

void test("regression 5: fallback client enforces total deadline against trickling server", async (t) => {
  installFakeGh(t);
  const ghDir = process.env.PATH!.split(":")[0]!;
  const sockFile = join(ghDir, "gh.sock");
  const origSock = join(ghDir, "gh.sock.orig");
  renameSync(sockFile, origSock);

  // Keeps the connection busy past the deadline, one header byte every 20 ms
  // for ~1.5 s, then answers a valid success (status 0, empty output). A
  // deadline that resets on traffic lets that success through; a total
  // deadline fails the call at ~100 ms.
  const trickleServer = createNetServer((conn) => {
    let request = "";
    let answering = false;
    conn.on("data", (chunk: Buffer) => {
      request += chunk.toString("latin1");
      const head = request.indexOf("\r\n\r\n");
      if (answering || head < 0) return;
      const length = Number(/content-length: *(\d+)/i.exec(request)?.[1] ?? "0");
      if (request.length < head + 4 + length) return;
      answering = true;
      const callName = /^POST \/call\/(\S+)/.exec(request)?.[1] ?? "";
      writeFileSync(join(ghDir, callName, "stdout"), "");
      writeFileSync(join(ghDir, callName, "stderr"), "");
      const response = `HTTP/1.1 200 OK\r\nX-Pad: ${"a".repeat(60)}\r\nContent-Length: 1\r\n\r\n0`;
      let at = 0;
      const tick = setInterval(() => {
        if (conn.destroyed || at >= response.length) {
          clearInterval(tick);
          if (!conn.destroyed) conn.end();
          return;
        }
        conn.write(response[at++]!);
      }, 20);
      conn.on("close", () => clearInterval(tick));
    });
    conn.on("error", () => {});
  });
  trickleServer.listen(sockFile);
  t.after(() => {
    trickleServer.close();
    try {
      renameSync(origSock, sockFile);
    } catch {}
  });

  const start = performance.now();
  const res = await runGh(["api", "user"], {
    env: {
      ...process.env,
      PURR_FAKE_GH_FORCE_FALLBACK: "1",
      FAKE_GH_FALLBACK_TIMEOUT_MS: "100",
    },
  }).done;
  const elapsedMs = performance.now() - start;

  assert.equal(res.code, 1, "the trickled success got through: the deadline is not total");
  assert.match(res.stderr.toString("utf8"), /fake gh: transport failure/);
  assert.ok(
    elapsedMs < 600,
    `the call ended after ${elapsedMs.toFixed(0)} ms, not at its 100 ms deadline`,
  );
});
