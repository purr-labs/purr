// Two purr processes over one state directory, each with both hosts: a PR belongs to the process
// that opened it, and the same `octo/smoke#1` on the other host is another PR.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { prApiPath, type SessionPayload } from "@purr/api-types";

import {
  HOSTS,
  otherThan,
  startTwoEngines,
  type Host,
  type TwoEngines,
} from "./helpers/twoEngines.ts";

interface Second {
  port: number;
  proc: ChildProcess;
  /** Its answer for that host's PR. */
  session: (host: Host) => Promise<Response>;
}

/** A second purr over `two`'s directories, its engines in the other order. */
const startSecond = async (
  t: TestContext,
  two: TwoEngines,
  order: readonly Host[],
): Promise<Second> => {
  const proc = spawn(
    process.execPath,
    [join(import.meta.dirname, "helpers", "twoEnginesChild.ts"), two.root, two.head, ...order],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => {
    if (proc.exitCode === null) proc.kill("SIGKILL");
  });
  const port = await new Promise<number>((resolve, reject) => {
    let said = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      said += chunk.toString();
      const match = /PORT=(\d+)/.exec(said);
      if (match) resolve(Number(match[1]));
    });
    proc.on("exit", (code) => reject(new Error(`exited before listening (${code})`)));
  });
  return {
    port,
    proc,
    session: (host) =>
      fetch(`http://127.0.0.1:${port}${prApiPath({ locator: two.locator(host) })}/session`),
  };
};

const refusedFor = async (answer: Response, owner: number): Promise<void> => {
  const text = await answer.text();
  assert.equal(answer.status, 409, text);
  const body: unknown = JSON.parse(text);
  assert.partialDeepStrictEqual(body, { code: "owned_elsewhere", owner: { port: owner } });
};

const reviewedIn = async (answer: Response): Promise<string[]> => {
  const text = await answer.text();
  assert.equal(answer.status, 200, text);
  // oxlint-disable-next-line no-unsafe-type-assertion -- the server's own JSON
  const { headFiles } = JSON.parse(text) as SessionPayload;
  return headFiles.filter(({ reviewed }) => reviewed).map(({ path }) => path);
};

const CASES = HOSTS.flatMap((host) =>
  (["as-listed", "reversed"] as const).map((order) => ({ host, other: otherThan(host), order })),
);
for (const { host, other, order } of CASES) {
  const [firstEngine, lastEngine] = order === "as-listed" ? HOSTS : HOSTS.toReversed();
  const name = `a PR of ${host} is one process's, and ${other}'s of that name another's`;
  void test(`${name} (${firstEngine} first)`, async (t) => {
    const two = await startTwoEngines(t, { order });
    const first = Number(new URL(two.base).port);
    const second = await startSecond(t, two, [lastEngine, firstEngine]);

    await two.open(host);
    await refusedFor(await second.session(host), first);
    assert.deepEqual(await reviewedIn(await second.session(other)), []);
    await refusedFor(await fetch(`${two.pr[other]}/session`), second.port);
    // Each still has the one it opened.
    await two.open(host);
    assert.equal((await second.session(other)).status, 200);
    const ownerOf = (of: Host): unknown => {
      const owner: unknown = JSON.parse(readFileSync(two.fileOf(of, ".owner.json"), "utf8"));
      return owner;
    };
    assert.partialDeepStrictEqual(ownerOf(host), { pid: process.pid, port: first });
    assert.partialDeepStrictEqual(ownerOf(other), { pid: second.proc.pid, port: second.port });

    // What the first did is on its host alone when the second takes the PR over.
    const marked = await fetch(`${two.pr[host]}/reviewed`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-purr-account": two.gh[host].account.revision(),
      },
      body: JSON.stringify({
        path: "file.txt",
        commit: "head",
        reviewed: true,
        expectedHead: two.head,
        mode: "shown",
      }),
    });
    assert.equal(marked.status, 200, await marked.text());
    await two.close();
    assert.deepEqual(await reviewedIn(await second.session(host)), ["file.txt"]);
    assert.deepEqual(await reviewedIn(await second.session(other)), []);

    const ended = once(second.proc, "exit");
    second.proc.stdin?.end();
    assert.deepEqual(await ended, [0, null], "it sent each host its own token alone");
    for (const each of HOSTS) assert.ok(!existsSync(two.fileOf(each, ".owner.json")), each);
  });
}
