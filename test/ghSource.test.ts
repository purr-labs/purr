import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { AuthPayload } from "@purr/api-types";
import { ghEnv, listGhAccounts, readGhToken } from "../src/account/ghSource.ts";
import { startServer } from "../src/server.ts";
import { withEnv } from "./helpers/env.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";
import { tmpDir } from "./helpers/tmp.ts";

const VARIABLES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const;
const HOSTS = ["github.com", "acme.ghe.com", "ghe.example.com", "ghe.example.com:8443"];

/**
 * A `gh` that notes which of the four token variables it was started with (names only), then
 * runs `body`. `env` is made up, with all four variables set: nothing of this process's own
 * environment reaches it.
 */
const fakeGhProgram = (t: TestContext, body: string) => {
  const dir = tmpDir(t, "purr-gh-env-");
  const seen = join(dir, "seen");
  const script = join(dir, "gh");
  writeFileSync(
    script,
    `#!/bin/sh
: > "$SEEN"
for name in ${VARIABLES.join(" ")}; do
  eval "set_=\\\${$name+yes}"
  [ -n "$set_" ] && echo "$name" >> "$SEEN"
done
${body}
`,
  );
  chmodSync(script, 0o755);
  const env: NodeJS.ProcessEnv = {
    PATH: [dir, "/usr/bin", "/bin"].join(delimiter),
    GH_CONFIG_DIR: dir,
    SEEN: seen,
    ...Object.fromEntries(VARIABLES.map((name) => [name, "from-the-environment"])),
  };
  const names = (): string[] => readFileSync(seen, "utf8").split("\n").filter(Boolean);
  return { dir, env, names };
};

// oxlint-disable-next-line no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
const authOf = (body: string): AuthPayload => JSON.parse(body) as AuthPayload;

/** The token variables `gh` is started with, by each of purr's two `gh` calls. */
const variablesGiven = async (t: TestContext, host: string): Promise<string[][]> => {
  const gh = fakeGhProgram(t, "echo answer");
  assert.equal(await readGhToken(host, null, { env: gh.env }), "answer");
  const token = gh.names();
  await listGhAccounts(host, { env: gh.env });
  return [token, gh.names()];
};

void test("gh is given GH_TOKEN and GITHUB_TOKEN for github.com only", async (t) => {
  for (const host of HOSTS) {
    const expected = host === "github.com" ? ["GH_TOKEN", "GITHUB_TOKEN"] : [];
    for (const given of await variablesGiven(t, host)) {
      assert.deepEqual(
        given.filter((name) => name === "GH_TOKEN" || name === "GITHUB_TOKEN"),
        expected,
        host,
      );
    }
  }
});

void test("gh is never given GH_ENTERPRISE_TOKEN or GITHUB_ENTERPRISE_TOKEN", async (t) => {
  for (const host of HOSTS) {
    for (const given of await variablesGiven(t, host)) {
      assert.deepEqual(
        given.filter((name) => name.includes("ENTERPRISE")),
        [],
        host,
      );
    }
  }
});

void test("ghEnv leaves the rest of the environment, and the one it was given, as they were", () => {
  const env = {
    PATH: "/bin",
    HOME: "/home/x",
    GH_CONFIG_DIR: "/config",
    HTTPS_PROXY: "http://proxy",
    GH_TOKEN: "a",
    // Windows reads a variable's name in any case.
    Gh_Enterprise_Token: "b",
  };
  assert.deepEqual(ghEnv("ghe.example.com", env), {
    PATH: "/bin",
    HOME: "/home/x",
    GH_CONFIG_DIR: "/config",
    HTTPS_PROXY: "http://proxy",
  });
  assert.equal(env.GH_TOKEN, "a");
  assert.equal(env.Gh_Enterprise_Token, "b");
});

void test("a login stored with gh auth login --hostname still works", async (t) => {
  // As gh does: a token variable wins over the stored login.
  const gh = fakeGhProgram(
    t,
    `[ -n "$GH_ENTERPRISE_TOKEN$GH_TOKEN" ] && echo from-the-environment && exit 0
cat "$GH_CONFIG_DIR/$4"`,
  );
  writeFileSync(join(gh.dir, "ghe.example.com"), "stored-login\n");
  assert.equal(await readGhToken("ghe.example.com", null, { env: gh.env }), "stored-login");
});

void test("a signed-out server names the token variables purr ignored for it", async (t) => {
  const values: Record<string, string | undefined> = Object.fromEntries(
    VARIABLES.map((name) => [name, undefined]),
  );
  withEnv(t, values);
  const ignored = (body: string): string[] | undefined => authOf(body).ignoredTokenVariables;
  const answer = async (host: string): Promise<{ signedOut: string; signedIn: string }> => {
    const gh = fakeGitHub(t, { host });
    const server = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: gh.github,
      connectivity: gh.connectivity,
    });
    t.after(() => void server.close());
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const get = async (route: string): Promise<string> =>
      await (await fetch(`http://127.0.0.1:${address.port}/api/${route}`)).text();
    const signedIn = await get("auth");
    gh.account.state = () => ({ kind: "signed-out", reason: "none" });
    const signedOut = await get("auth");
    assert.deepEqual(ignored(await get("boot")), ignored(signedOut), "the boot says the same");
    return { signedOut, signedIn };
  };
  const enterprise = await answer("ghe.example.com");
  assert.ok(!("ignoredTokenVariables" in authOf(enterprise.signedOut)), "none is set");

  // Set one at a time, so each server is seen to ignore only what gh would have used for it.
  withEnv(t, { GITHUB_TOKEN: "not-to-be-shown" });
  const notForIt = await answer("ghe.example.com");
  assert.equal(ignored(notForIt.signedOut), undefined, "gh never used it there");

  withEnv(t, Object.fromEntries(VARIABLES.map((name) => [name, "not-to-be-shown"])));
  const set = await answer("ghe.example.com");
  assert.deepEqual(ignored(set.signedOut), ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]);
  assert.ok(!set.signedOut.includes("not-to-be-shown"), "names only");
  assert.equal(ignored(set.signedIn), undefined);

  const tenant = await answer("acme.ghe.com");
  assert.deepEqual(ignored(tenant.signedOut), ["GH_TOKEN", "GITHUB_TOKEN"]);

  assert.equal(ignored((await answer("github.com")).signedOut), undefined);
});
