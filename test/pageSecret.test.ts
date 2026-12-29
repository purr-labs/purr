// The secret that tells a page purr opened from any other program on this machine: what needs it,
// and that it reaches the browser without a command line, a log or a served page showing it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { PAGE_SECRET_HEADER, PAGE_SECRET_PARAM } from "@purr/api-types";

import { showPage } from "../src/pageSecret.ts";
import { changeRoutesOf, pageSecretOf, startServer } from "../src/server.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { eventually, startWith } from "./helpers/multiAccountServer.ts";
import { tmpDir } from "./helpers/tmp.ts";

const posixOnly = { skip: process.platform === "win32" };

void test("every AI route refuses a request without the page's secret, and no other route asks for it", async (t) => {
  const s = await startWith(t, "purr-page-secret-", {}, {});
  const routes = (changeRoutesOf(s.server) ?? []).map(({ key }) => key);
  const ai = routes.filter((key) => /^\w+ ai\//.test(key));
  assert.ok(ai.length >= 7);
  const secret = pageSecretOf(s.server);
  const older = await startWith(t, "purr-page-secret-older-", {}, {});
  const { origin } = new URL(s.pr);
  const send = (method: string, path: string, headers: Record<string, string>) =>
    fetch(path, { method, headers, ...(method === "GET" ? {} : { body: "{}" }) });
  const targets = ai.map((key): [string, string] => {
    const [method = "", tail = ""] = key.split(" ");
    return [method, `${s.pr}/${tail.replaceAll(/:\w+/g, "x")}`];
  });
  // Whatever is served under it later is covered from the start.
  targets.push(["GET", `${origin}/api/ai/settings`], ["GET", `${origin}/api/ai/provider`]);
  for (const [method, path] of targets) {
    const without: Record<string, string>[] = [
      {},
      { origin, "sec-fetch-site": "same-origin" },
      { [PAGE_SECRET_HEADER]: pageSecretOf(older.server) },
      { [PAGE_SECRET_HEADER]: `${secret}x` },
    ];
    for (const wrong of without) {
      const refused = await send(method, path, wrong);
      assert.equal(refused.status, 403, `${method} ${path} ${JSON.stringify(wrong)}`);
      const answer: unknown = await refused.json();
      assert.equal(Reflect.get(Object(answer), "code"), "ai-unknown-page");
    }
    const known = await send(method, path, { [PAGE_SECRET_HEADER]: secret });
    assert.notEqual(known.status, 403, `${method} ${path}`);
  }
  for (const path of [`${s.pr}/session`, `${origin}/api/boot`, `${origin}/`]) {
    const answer = await fetch(path);
    assert.notEqual(answer.status, 403, path);
    assert.ok(!(await answer.text()).includes(secret), path);
    assert.ok(!JSON.stringify([...answer.headers]).includes(secret), path);
  }
});

/** Starts purr as `purr` in a terminal does, with `open` on PATH running `script`. */
const launch = async (
  t: TestContext,
  options: { open: boolean; script?: string; terminal?: boolean },
) => {
  const bin = tmpDir(t, "purr-page-bin-");
  const seen = join(tmpDir(t, "purr-page-seen-"), "seen");
  writeFileSync(join(bin, "open"), `#!/bin/sh\n${options.script ?? "exit 0"}\n`, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, SEEN: seen });
  // Most machines' default, under which a file is everyone's to read unless it says otherwise.
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  const printed: string[] = [];
  const shown: string[] = [];
  t.mock.method(console, "log", (line: string) => printed.push(line));
  const gh = fakeGitHub(t, {});
  const server = await startServer({
    initial: null,
    port: 0,
    github: gh.github,
    connectivity: gh.connectivity,
    account: gh.account,
  });
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${String(address.port)}`;
  const secret = pageSecretOf(server);
  const removeFile = showPage({
    address: base,
    secret,
    open: options.open,
    showLink: options.terminal === false ? undefined : (link) => void shown.push(link),
  });
  server.on("close", removeFile);
  return {
    server,
    secret,
    base,
    link: `${base}/#${PAGE_SECRET_PARAM}=${secret}`,
    printed,
    shown,
    seen,
  };
};

void test(
  "the browser is opened on a private file that leads to the page, gone with the server",
  posixOnly,
  async (t) => {
    const { server, secret, base, link, printed, shown, seen } = await launch(t, {
      open: true,
      script: `env > "$SEEN.env"
ls -ld "$(dirname "$1")" "$1" | cut -c1-10 > "$SEEN.modes"
cp "$1" "$SEEN.html"
echo "$@" > "$SEEN.tmp"; mv "$SEEN.tmp" "$SEEN"`,
    });
    await eventually(() => existsSync(seen), "the browser opened");
    const args = readFileSync(seen, "utf8").trim();
    assert.ok(!args.includes(secret), "a command line is there for every user to read");
    assert.ok(!readFileSync(`${seen}.env`, "utf8").includes(secret));
    assert.deepEqual(readFileSync(`${seen}.modes`, "utf8").trim().split("\n"), [
      "drwx------",
      "-rw-------",
    ]);
    assert.ok(readFileSync(`${seen}.html`, "utf8").includes(`url=${link}"`));
    assert.ok(printed.includes(`  ${base}`));
    assert.ok(!printed.join("\n").includes(secret));
    assert.deepEqual(shown, [], "the browser has it");
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
    assert.ok(!existsSync(dirname(args)));
  },
);

void test(
  "without a browser the terminal gets the whole link, and the log never",
  posixOnly,
  async (t) => {
    for (const options of [{ open: false }, { open: true, script: "exit 1" }]) {
      const { link, secret, printed, shown } = await launch(t, options);
      await eventually(() => shown.length > 0, "the link shown");
      assert.deepEqual(shown, [link]);
      assert.ok(!printed.join("\n").includes(secret));
      // Nobody at a terminal: the address alone, and what it leaves out.
      const unseen = await launch(t, { ...options, terminal: false });
      await eventually(
        () => unseen.printed.some((line) => line.includes("terminal")),
        "it says so",
      );
      assert.ok(unseen.printed.includes(`  ${unseen.base}`));
      assert.ok(!unseen.printed.join("\n").includes(unseen.secret));
    }
  },
);

void test(
  "a file that cannot be deleted costs neither the link nor the server",
  posixOnly,
  async (t) => {
    const held = join(tmpDir(t, "purr-page-held-"), "dir");
    withEnv(t, { HELD: held });
    const { link, shown, server } = await launch(t, {
      open: true,
      script: 'dirname "$1" > "$HELD"; chmod 500 "$(dirname "$1")"; exit 1',
    });
    await eventually(() => shown.length > 0, "the link shown");
    const dir = readFileSync(held, "utf8").trim();
    t.after(() => {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true });
    });
    assert.ok(existsSync(dir), "it was held");
    assert.deepEqual(shown, [link]);
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  },
);

void test("purr whose output is not a terminal writes no secret to it", posixOnly, async (t) => {
  const bin = tmpDir(t, "purr-page-gh-");
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const child = spawn(process.execPath, ["bin/purr.ts", "--no-open"], {
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      PURR_STATE_DIR: tmpDir(t, "purr-page-state-"),
      PURR_CACHE_DIR: tmpDir(t, "purr-page-cache-"),
      PURR_GC: "0",
      PURR_TELEMETRY: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let output = "";
  const started = Promise.withResolvers<void>();
  child.once("exit", () => started.resolve());
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (text: string) => {
      output += text;
      if (/in a terminal|#/.test(output)) started.resolve();
    });
  }
  await started.promise;
  assert.match(output, /http:\/\/127\.0\.0\.1:\d+\n/);
  assert.ok(!output.includes(PAGE_SECRET_PARAM), output);
});
