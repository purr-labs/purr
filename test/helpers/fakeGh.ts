// An args-recording fake `gh` for node:test: records every invocation's argv
// and answers from a queue of canned stdout payloads.
//
// Callers that fire several gh calls concurrently (e.g. `Promise.all`, as
// `reviewPayload` does) spawn multiple fake-gh processes at once, and there is
// no guarantee about which one's process the OS schedules first — so plain
// call-order (FIFO) queuing cannot reliably pin a specific response to a
// specific logical query. `respondWhen` answers by content instead: it matches a
// substring against the invocation's GraphQL query text — or, for a call that has
// none, against its argv — so each concurrent call gets the response for what it
// actually asked, regardless of scheduling order. Both queues are also safe under concurrent claims: each
// gh process claims its slot via an exclusive (`wx`) file create — atomic at
// the OS level — rather than a JS-level read-modify-write.
//
// `respond` (plain FIFO) still exists for the common case of one gh call per
// test, where order is trivially deterministic.

import type { TestContext } from "node:test";
import {
  writeFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { tmpDir } from "./tmp.ts";

export interface RecordedCall {
  args: string[];
  /** The stdin body, captured only for `--input -` calls (JSON GraphQL bodies). */
  stdin?: string;
}

export interface FakeGh {
  /** Every gh invocation so far, as raw argv arrays. */
  calls: () => string[][];
  /** Every gh invocation with its captured stdin (for `--input -` calls). */
  recorded: () => RecordedCall[];
  /**
   * Queues stdout payloads, consumed FIFO by calls that don't match any
   * `respondWhen` rule. `"!error"` fails the call with a generic stderr;
   * `"!error:<stderr>"` fails it with that exact stderr (e.g. a network
   * shape for connectivity-classifier tests); `"!partial:<body>"` answers
   * `<body>` on stdout AND exits non-zero with gh's own
   * `gh: <first errors[].message>` line — which is exactly what real gh does
   * for a GraphQL 200 carrying both `data` and per-alias `errors[]` (verified
   * live against a 50-alias document; see `github.pullRequestIdentities`).
   * Fine for one gh call per test; concurrent calls should use `respondWhen`
   * instead, since FIFO order across concurrently-spawned processes is not
   * deterministic.
   */
  respond: (...payloads: string[]) => void;
  /**
   * Answers only calls whose content contains `match`: the GraphQL query text (from
   * `-f query=...` or the `--input -` stdin body) for a GraphQL call, and the joined
   * ARGV for everything else — so a REST call can be named too, which is what makes
   * it possible to exercise a REST write under `defaultDeny` at all.
   *
   * Rules are tried in the order registered and each is consumed at most once —
   * register one per expected concurrent call.
   */
  respondWhen: (match: string, payload: string) => void;
  /**
   * Like `respondWhen`, but repeats indefinitely without being consumed.
   * Matching calls always receive this payload (latest-registered repeat rule wins),
   * unless overridden by a matching one-time `respondWhen` rule.
   */
  respondAlways: (match: string, payload: string) => void;
  /**
   * `respondWhen`, but the matching call holds its answer until `release()`:
   * the process signals `reached()` once it has matched, then waits. Lets a
   * test act while a caller is awaiting that exact call. Removing the fake's
   * scratch dir on teardown releases it too, so a failing test never leaves a
   * fake `gh` process waiting.
   */
  respondWhenGated: (
    match: string,
    payload: string,
  ) => { reached: () => Promise<void>; release: () => void };
  idle: (timeoutMs?: number) => Promise<void>;
}

export interface FakeGhOptions {
  /**
   * Refuses (exit 1), for a test that means to exercise READS only:
   *
   *   1. any call no `respondWhen` rule and no queued FIFO payload answers;
   *   2. any GraphQL body containing `mutation` that no `respondWhen` rule
   *      matched — the FIFO queue does NOT satisfy this one;
   *   3. any REST WRITE that no rule matched — `gh api --method POST|PATCH|PUT|
   *      DELETE`, and the implicit-POST form `gh api <endpoint> -f x=y` (gh
   *      switches to POST as soon as a field is supplied, with no `--method` to
   *      grep for).
   *
   * Rule 3 used to be missing while this comment claimed the implicit-POST case
   * was covered — it was named as the motivating example and then only GraphQL
   * bodies were actually inspected, so a REST write would have been answered from
   * the FIFO queue like any read. `github.removeReviewRequest` is exactly that
   * shape, so the gap was reachable, not theoretical.
   *
   * Why a content-matched rule is the only way through for 2 and 3: a test that
   * means to exercise a write NAMES it (`respondWhen("mergePullRequest", …)`), so
   * the intent is in the test's own text and a reviewer can see it. A queued FIFO
   * payload says nothing about which call consumed it, which is precisely the
   * accident default-deny exists to catch.
   *
   * This is the backbone of the merge layer's "no test may ever merge a real PR"
   * rule (§4.5 of the merge design): a merge test that forgets its rule cannot
   * quietly reach the real `gh` — noRealGh.ts blocks real gh on PATH — and cannot quietly
   * pass against the fake either.
   *
   * NOT anchored: `respondWhen` matches a SUBSTRING of the query text, so a rule
   * could in principle green-light a body it did not mean to name. Every caller in
   * this repo passes a deliberate fragment (`"user(login:"`, `"reviewThreads(first:50"`),
   * so anchoring on operation names would be a repo-wide test refactor for a
   * precision gain that rules 2 and 3 already deliver the safety half of.
   */
  defaultDeny?: boolean;
}

/**
 * Installs a fake `gh` first on PATH that records each call's argv and
 * answers from canned responses (content-matched and/or FIFO); uninstalled
 * after the test.
 */
export const installFakeGh = (
  t: TestContext,
  { defaultDeny = false }: FakeGhOptions = {},
): FakeGh => {
  const dir = tmpDir(t, "purr-fake-gh-");
  const responses = join(dir, "responses.json");
  const rules = join(dir, "rules.json");
  writeFileSync(responses, "[]");
  writeFileSync(rules, "[]");
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
// Only \`--input -\` calls have a body on stdin; reading otherwise would block
// forever on the parent's never-closed pipe. \`--input <path>\` (the attachment
// upload) reads a FILE, so its stdin must be left alone.
const inputAt = args.indexOf("--input");
const stdin = inputAt >= 0 && args[inputAt + 1] === "-" ? fs.readFileSync(0, "utf8") : undefined;

// Atomically claims a slot: an exclusive create is either the process's own
// (success) or already someone else's (EEXIST) — never ambiguous, so no
// shared counter or queue ever needs a racy read-modify-write.
const claim = (name) => {
  try {
    fs.writeFileSync(path.join(dir, name), "", { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  }
};

let index = 0;
while (!claim(\`claim-\${index}\`)) index++;
fs.writeFileSync(
  path.join(dir, \`call-\${index}.json\`),
  JSON.stringify(stdin === undefined ? { args } : { args, stdin }),
);
process.on("exit", () => {
  try {
    fs.writeFileSync(path.join(dir, \`\${index}.done\`), "");
  } catch {}
});

const queryArg = args.find((a) => typeof a === "string" && a.startsWith("query="));
let queryText = queryArg ? queryArg.slice("query=".length) : undefined;
if (queryText === undefined && stdin !== undefined) {
  try {
    queryText = JSON.parse(stdin).query;
  } catch {
    // stdin wasn't the expected {query, variables} shape; fall through to FIFO.
  }
}

let next;
let matched = false;
// GraphQL calls match on their QUERY TEXT; everything else matches on its ARGV.
// Without the argv half, a REST call had no way to be named by a rule at all — which
// made \`defaultDeny\`'s "a content-matched rule is the one way through" false for
// REST writes, since no rule could ever match one. Found by testing the helper.
const matchTarget = queryText !== undefined ? queryText : args.join(" ");
{
  const allRules = JSON.parse(fs.readFileSync(${JSON.stringify(rules)}, "utf8"));
  for (let i = 0; i < allRules.length; i++) {
    if (allRules[i].repeat) continue;
    if (!matchTarget.includes(allRules[i].match)) continue;
    if (!claim(\`claim-rule-\${i}\`)) continue; // already consumed by a concurrent sibling
    next = allRules[i].payload;
    matched = true;
    const gate = allRules[i].gate;
    if (gate) {
      fs.writeFileSync(path.join(dir, gate + ".reached"), "");
      const pause = new Int32Array(new SharedArrayBuffer(4));
      // A removed scratch dir (teardown) releases the gate too.
      const open = path.join(dir, gate + ".open");
      while (fs.existsSync(dir) && !fs.existsSync(open)) Atomics.wait(pause, 0, 0, 5);
    }
    break;
  }
  if (!matched) {
    for (let i = allRules.length - 1; i >= 0; i--) {
      if (!allRules[i].repeat) continue;
      if (!matchTarget.includes(allRules[i].match)) continue;
      next = allRules[i].payload;
      matched = true;
      break;
    }
  }
}
if (!matched) {
  const queue = JSON.parse(fs.readFileSync(${JSON.stringify(responses)}, "utf8"));
  next = queue[index];
}
if (${JSON.stringify(defaultDeny)}) {
  const body = [queryText, stdin].filter((text) => typeof text === "string").join("\\n");
  // A mutation gets through ONLY on a content-matched rule — never on the FIFO
  // queue, and never unanswered. See \`FakeGhOptions.defaultDeny\`.
  if (/mutation/.test(body) && !matched) {
    process.stderr.write("fake gh (default-deny): refused an unregistered mutation body");
    process.exit(1);
  }
  // The REST half of the same rule. \`gh api\` switches to POST the moment a field
  // is supplied, so there is no \`--method\` to look for in the implicit case —
  // \`-f\`/\`-F\`/\`--field\`/\`--raw-field\` on a non-graphql endpoint IS the write.
  const isGraphql = args.includes("graphql");
  const explicitWrite = args.some((a, i) =>
    a === "--method" || a === "-X" ? /^(POST|PATCH|PUT|DELETE)$/i.test(args[i + 1] ?? "") : false,
  );
  const implicitWrite =
    !isGraphql && args.some((a) => a === "-f" || a === "-F" || a === "--field" || a === "--raw-field");
  if (args[0] === "api" && (explicitWrite || implicitWrite) && !matched) {
    process.stderr.write(
      "fake gh (default-deny): refused an unregistered REST write: " + args.join(" "),
    );
    process.exit(1);
  }
  if (next === undefined) {
    process.stderr.write("fake gh (default-deny): no rule for: " + args.join(" "));
    process.exit(1);
  }
}
// \`!partial:<body>\` reproduces gh's own behaviour for a GraphQL response that
// carries BOTH data and \`errors[]\` (a per-alias NOT_FOUND, verified live): the
// body goes to stdout, gh's own \`gh: <first error message>\` line to stderr, and
// the process exits NON-ZERO even though the response was HTTP 200.
if (typeof next === "string" && next.startsWith("!partial:")) {
  const body = next.slice("!partial:".length);
  process.stdout.write(body);
  let message = "gh: request failed";
  try {
    const first = JSON.parse(body).errors?.[0]?.message;
    if (first) message = "gh: " + first;
  } catch {
    // not JSON; the generic message stands
  }
  process.stderr.write(message);
  process.exit(1);
}
if (typeof next === "string" && next.startsWith("!error")) {
  process.stderr.write(next.startsWith("!error:") ? next.slice("!error:".length) : "gh: kaboom");
  process.exit(1);
}
process.stdout.write(next ?? "{}");
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;
  t.after(() => {
    process.env.PATH = previousPath;
  });
  let gates = 0;
  const addRule = (rule: {
    match: string;
    payload: string;
    gate?: string;
    repeat?: boolean;
  }): void => {
    // oxlint-disable-next-line no-unsafe-type-assertion -- the fake itself wrote this JSON
    const allRules = JSON.parse(readFileSync(rules, "utf8")) as unknown[];
    const tmp = `${rules}.tmp.${Math.random()}`;
    writeFileSync(tmp, JSON.stringify([...allRules, rule]));
    renameSync(tmp, rules);
  };
  const recorded = (): RecordedCall[] =>
    readdirSync(dir)
      .filter((name) => name.startsWith("call-"))
      .toSorted((a, b) => Number(a.slice(5, -5)) - Number(b.slice(5, -5)))
      // oxlint-disable-next-line no-unsafe-type-assertion -- the fake itself wrote this JSON
      .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as RecordedCall);
  return {
    recorded,
    calls: () => recorded().map((call) => call.args),
    respond: (...payloads) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the fake itself wrote this JSON
      const queue = JSON.parse(readFileSync(responses, "utf8")) as string[];
      const tmp = `${responses}.tmp.${Math.random()}`;
      writeFileSync(tmp, JSON.stringify([...queue, ...payloads]));
      renameSync(tmp, responses);
    },
    respondWhen: (match, payload) => addRule({ match, payload }),
    respondAlways: (match, payload) => addRule({ match, payload, repeat: true }),
    respondWhenGated: (match, payload) => {
      const gate = `gate-${gates++}`;
      addRule({ match, payload, gate });
      const release = (): void => writeFileSync(join(dir, `${gate}.open`), "");
      const reached = async (): Promise<void> => {
        const deadline = Date.now() + 10_000;
        while (!existsSync(join(dir, `${gate}.reached`))) {
          if (Date.now() > deadline) throw new Error(`no gh call matched gated rule "${match}"`);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      return { reached, release };
    },
    idle: async (timeoutMs = 5_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (!existsSync(dir)) return;
        const files = readdirSync(dir);
        const calls = files.filter((f) => f.startsWith("call-"));
        const dones = files.filter((f) => f.endsWith(".done"));
        if (calls.length === dones.length) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("Timed out waiting for fake gh to be idle");
    },
  };
};
