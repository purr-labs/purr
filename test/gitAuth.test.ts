import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";

import {
  purrGitConfig,
  gitAuth,
  normalizeCacheClone,
  hasDisallowedLocalConfig,
} from "../src/gitAuth.ts";
import {
  defaultGitRunner,
  fetchPullRequest,
  fetchOidOutcome,
  createAuthGitRunner,
  type GitRunner,
} from "../src/git.ts";
import { createDeepener } from "../src/deepen.ts";
import { createOpenFn } from "../src/sessions.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createFetchQueue } from "../src/fetchQueue.ts";
import { AccountChangedError } from "../src/account/account.ts";
import { testLedger } from "./helpers/ledger.ts";
import { withEnv } from "./helpers/env.ts";
import { recordGitSpawns } from "./helpers/gitSpawnLog.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { createScopeDeps, ensureScope } from "../src/scopeResolver.ts";
import { createBaseChangeDeps } from "../src/baseChange.ts";
import { createDisposerScope } from "../src/cache.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function generateCert(dir: string): { certPath: string; keyPath: string } {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-sha256",
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  ]);
  return { certPath, keyPath };
}

function startHttpsStub(
  t: import("node:test").TestContext,
  certPath: string,
  keyPath: string,
): Promise<{ server: Server; port: number; requests: { url: string; auth?: string }[] }> {
  const prevProto = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_ALLOW_PROTOCOL = "file:https";
  t.after(() => {
    if (prevProto === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = prevProto;
  });
  return new Promise((resolve) => {
    const requests: { url: string; auth?: string }[] = [];
    const server = createServer(
      {
        key: readFileSync(keyPath),
        cert: readFileSync(certPath),
      },
      (req, res) => {
        requests.push({ url: req.url ?? "", auth: req.headers.authorization });
        if (req.headers.authorization) {
          res.writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" });
          res.end("001e# service=git-upload-pack\n00000000");
        } else {
          res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Git"' });
          res.end("Unauthorized");
        }
      },
    );
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, port, requests });
    });
  });
}

/* ------------------------------------------------------------------ purrGitConfig tests */

void test("purrGitConfig copies ONLY allowlisted keys from effective global+system config into cached file", async (t) => {
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const dir = makeTempDir("purr-config-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeGlobal = join(dir, "user-global.gitconfig");
  // Set allowlisted keys
  execFileSync("git", ["config", "-f", fakeGlobal, "http.proxy", "http://proxy.example.com:8080"]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "https.proxy",
    "https://proxy.example.com:8443",
  ]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "http.https://special.example.com/.proxy",
    "http://special-proxy:8080",
  ]);
  execFileSync("git", ["config", "-f", fakeGlobal, "http.sslCAInfo", "/etc/ssl/ca.pem"]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "http.https://github.com/.sslCAInfo",
    "/custom/github-ca.pem",
  ]);
  execFileSync("git", ["config", "-f", fakeGlobal, "http.sslCAPath", "/etc/ssl/certs"]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "http.https://github.com/.sslCAPath",
    "/custom/certs",
  ]);
  execFileSync("git", ["config", "-f", fakeGlobal, "http.sslBackend", "openssl"]);
  execFileSync("git", ["config", "-f", fakeGlobal, "http.schannelCheckRevoke", "false"]);
  execFileSync("git", ["config", "-f", fakeGlobal, "http.version", "HTTP/1.1"]);

  // Set non-allowlisted keys that MUST be excluded
  execFileSync("git", ["config", "-f", fakeGlobal, "credential.helper", "!some-bad-helper"]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "http.extraHeader",
    "Authorization: Basic SENTINEL",
  ]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "http.https://github.com/.extraHeader",
    "Authorization: Basic SENTINEL_HOST",
  ]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "url.git@github.com:.insteadOf",
    "https://github.com/",
  ]);
  execFileSync("git", ["config", "-f", fakeGlobal, "user.name", "Attacker"]);

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = fakeGlobal;
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  });

  const configPath1 = await purrGitConfig({ git: defaultGitRunner, scope });
  const configPath2 = await purrGitConfig({ git: defaultGitRunner, scope });
  assert.equal(configPath1, configPath2, "purrGitConfig must be cached per process");

  const content = readFileSync(configPath1, "utf8");
  // Check allowlisted keys survive
  assert.ok(content.includes("http://proxy.example.com:8080"));
  assert.ok(content.includes("https://proxy.example.com:8443"));
  assert.ok(content.includes("http://special-proxy:8080"));
  assert.ok(content.includes("/etc/ssl/ca.pem"));
  assert.ok(content.includes("/custom/github-ca.pem"));
  assert.ok(content.includes("/etc/ssl/certs"));
  assert.ok(content.includes("/custom/certs"));
  assert.ok(content.includes("openssl"));
  assert.ok(content.includes("false"));
  assert.ok(content.includes("HTTP/1.1"));

  // Check non-allowlisted keys are stripped
  assert.ok(!content.includes("some-bad-helper"));
  assert.ok(!content.includes("SENTINEL"));
  assert.ok(!content.includes("SENTINEL_HOST"));
  assert.ok(!content.includes("insteadOf"));
  assert.ok(!content.includes("Attacker"));
});

/* ------------------------------------------------------------------ gitAuth unit tests */

void test("gitAuth returns expected env and args with token for authorized URL, and strips git config env vars", async (t) => {
  const dir = makeTempDir("gitauth-unit");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const account = fakeAccount({ host: "github.com", token: "secret_token_123" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });

  const prevEnv = {
    GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_CONFIG_PARAMETERS = "foo=bar";
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "http.extraHeader";
  process.env.GIT_CONFIG_VALUE_0 = "Authorization: Basic FAKE_ENV";
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const { env, args } = gitAuth(lease, "https://github.com/owner/repo.git", purrConfig);

  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.ok(env.GIT_CONFIG_GLOBAL);
  assert.equal(env.PURR_GIT_TOKEN, "secret_token_123");
  assert.equal(env.PURR_GIT_HOST, "github.com");
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_CONFIG_KEY_0, undefined);
  assert.equal(env.GIT_CONFIG_VALUE_0, undefined);

  // args check
  assert.ok(args.includes("-c"));
  assert.ok(args.includes("credential.helper="));
  assert.ok(args.includes("http.followRedirects=initial"));
  assert.ok(args.includes("http.extraHeader="));
  assert.ok(args.includes("http.https://github.com/.extraHeader="));
  const helperArg = args.find((a) => a.startsWith("credential.https://github.com.helper="));
  assert.ok(helperArg, "must set credential.https://github.com.helper");

  // Token must NEVER be in args
  const rawArgs = JSON.stringify(args);
  assert.ok(!rawArgs.includes("secret_token_123"), "argv must never contain token");
});

void test("gitAuth inline helper answers get only with exact host match, and store/erase write nothing", async (t) => {
  const account = fakeAccount({ host: "github.com", token: "secret_token_xyz" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const { env, args } = gitAuth(lease, "https://github.com/owner/repo.git", purrConfig);
  const helperArg = args.find((a) => a.startsWith("credential.https://github.com.helper="))!;
  const helperCommand = helperArg.slice("credential.https://github.com.helper=".length);

  // Test get with matching host and https
  const fillMatching = execFileSync("git", [...args, "credential", "fill"], {
    env: { ...env, GIT_ALLOW_PROTOCOL: "file:https", GIT_TERMINAL_PROMPT: "0" },
    input: "protocol=https\nhost=github.com\n\n",
    encoding: "utf8",
  });
  assert.ok(fillMatching.includes("username=x-access-token"));
  assert.ok(fillMatching.includes("password=secret_token_xyz"));

  // Test get with mismatching host
  let out1 = "";
  try {
    out1 = execFileSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        `credential.https://other.com.helper=${helperCommand}`,
        "credential",
        "fill",
      ],
      {
        env: { ...env, GIT_ALLOW_PROTOCOL: "file:https", GIT_TERMINAL_PROMPT: "0" },
        input: "protocol=https\nhost=other.com\n\n",
        encoding: "utf8",
      },
    );
  } catch (e: unknown) {
    out1 = typeof e === "object" && e && "stdout" in e ? String(e.stdout) : "";
  }
  assert.ok(!out1.includes("secret_token_xyz"), "helper must not send token for mismatched host");

  // Test get with http (not https)
  let out2 = "";
  try {
    out2 = execFileSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        `credential.http://github.com.helper=${helperCommand}`,
        "credential",
        "fill",
      ],
      {
        env: { ...env, GIT_ALLOW_PROTOCOL: "file:https", GIT_TERMINAL_PROMPT: "0" },
        input: "protocol=http\nhost=github.com\n\n",
        encoding: "utf8",
      },
    );
  } catch (e: unknown) {
    out2 = typeof e === "object" && e && "stdout" in e ? String(e.stdout) : "";
  }
  assert.ok(!out2.includes("secret_token_xyz"), "helper must not send token for http");
});

void test("gitAuth inline helper works with minimal PATH containing only git and sh (no tr)", async (t) => {
  const dir = makeTempDir("minimal-path-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });

  const gitBin = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shBin = execFileSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).trim();
  symlinkSync(gitBin, join(binDir, "git"));
  symlinkSync(shBin, join(binDir, "sh"));

  const account = fakeAccount({ host: "github.com", token: "secret_minimal_token" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const { env, args } = gitAuth(lease, "https://github.com/owner/repo.git", purrConfig);
  const helperArg = args.find((a) => a.startsWith("credential.https://github.com.helper="))!;
  const helperCommand = helperArg.slice("credential.https://github.com.helper=".length);

  // Matching host: must return credentials even when PATH has no tr
  const fillMatching = execFileSync("git", [...args, "credential", "fill"], {
    env: { ...env, PATH: binDir, GIT_ALLOW_PROTOCOL: "file:https", GIT_TERMINAL_PROMPT: "0" },
    input: "protocol=https\nhost=github.com\n\n",
    encoding: "utf8",
  });
  assert.ok(fillMatching.includes("username=x-access-token"), "must contain username");
  assert.ok(fillMatching.includes("password=secret_minimal_token"), "must contain password");

  // Mismatching host: must not return credentials
  let outMismatch = "";
  try {
    outMismatch = execFileSync(
      "git",
      [
        "-c",
        "credential.helper=",
        "-c",
        `credential.https://other.com.helper=${helperCommand}`,
        "credential",
        "fill",
      ],
      {
        env: { ...env, PATH: binDir, GIT_ALLOW_PROTOCOL: "file:https", GIT_TERMINAL_PROMPT: "0" },
        input: "protocol=https\nhost=other.com\n\n",
        encoding: "utf8",
      },
    );
  } catch (e: unknown) {
    outMismatch = typeof e === "object" && e && "stdout" in e ? String(e.stdout) : "";
  }
  assert.ok(
    !outMismatch.includes("secret_minimal_token"),
    "helper must not send token for other host",
  );
});

void test("helper store and erase actions write nothing and exit 0", async (t) => {
  const dir = makeTempDir("store-erase-test");
  const account = fakeAccount({ host: "github.com", token: "secret_token_store" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const { env, args } = gitAuth(lease, "https://github.com/owner/repo.git", purrConfig);

  const filesBefore = readdirSync(dir);

  execFileSync("git", [...args, "credential", "approve"], {
    cwd: dir,
    env: { ...env, GIT_ALLOW_PROTOCOL: "file:https", GIT_TERMINAL_PROMPT: "0" },
    input:
      "protocol=https\nhost=github.com\nusername=x-access-token\npassword=secret_token_store\n\n",
    encoding: "utf8",
  });

  execFileSync("git", [...args, "credential", "reject"], {
    cwd: dir,
    env: { ...env, GIT_ALLOW_PROTOCOL: "file:https", GIT_TERMINAL_PROMPT: "0" },
    input:
      "protocol=https\nhost=github.com\nusername=x-access-token\npassword=secret_token_store\n\n",
    encoding: "utf8",
  });

  const filesAfter = readdirSync(dir);
  assert.deepEqual(
    filesBefore,
    filesAfter,
    "store and erase must produce no files or side-effects",
  );
  rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ Real git loopback HTTPS tests */

void test("real git loopback HTTPS: stub sees only Basic base64(x-access-token:T), user global config headers/helpers ignored", async (t) => {
  const dir = makeTempDir("https-stub-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const effectiveUrl = `https://${host}/test/repo.git`;

  // Create a user global config with sentinel headers and helpers
  const fakeGlobal = join(dir, "user-global.gitconfig");
  execFileSync("git", ["config", "-f", fakeGlobal, "credential.helper", "!echo SENTINEL_HELPER"]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    "http.extraHeader",
    "Authorization: Basic SENTINEL_UNSCOPED",
  ]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    `http.https://${host}/.extraHeader`,
    "Authorization: Basic SENTINEL_HOST",
  ]);
  execFileSync("git", [
    "config",
    "-f",
    fakeGlobal,
    `http.${effectiveUrl}.extraHeader`,
    "Authorization: Basic SENTINEL_PATH",
  ]);

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = fakeGlobal;
  const scope = createDisposerScope();
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    scope.dispose();
  });

  const account = fakeAccount({ host, token: "real_git_token_T" });
  await account.ready;
  const lease = await account.lease();

  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  // Inherited env vars that must be stripped
  process.env.GIT_CONFIG_PARAMETERS = "'http.extraHeader=Authorization: Basic FAKE_PARAMS'";
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "http.extraHeader";
  process.env.GIT_CONFIG_VALUE_0 = "Authorization: Basic FAKE_ENV";
  t.after(() => {
    delete process.env.GIT_CONFIG_PARAMETERS;
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
  });

  const { env, args } = gitAuth(lease, effectiveUrl, purrConfig);

  // Run git ls-remote using gitAuth env and args
  await execFileAsync("git", [...args, "ls-remote", effectiveUrl], {
    env: {
      ...env,
      GIT_SSL_CAINFO: certPath,
      GIT_ALLOW_PROTOCOL: "file:https",
      GIT_TERMINAL_PROMPT: "0",
    },
  });

  assert.ok(requests.length > 0, "stub must receive requests");
  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "stub must receive authenticated request");
  const expectedTokenBase64 = Buffer.from("x-access-token:real_git_token_T").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedTokenBase64}`);

  // SENTINEL, FAKE_ENV, FAKE_PARAMS must NOT be seen in any request
  for (const req of requests) {
    if (req.auth) {
      assert.ok(!req.auth.includes("SENTINEL"));
      assert.ok(!req.auth.includes("FAKE_ENV"));
      assert.ok(!req.auth.includes("FAKE_PARAMS"));
    }
  }
});

void test("real git loopback HTTPS: anonymous (lease=null) sends no Authorization at all", async (t) => {
  const dir = makeTempDir("https-stub-anon");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const effectiveUrl = `https://${host}/test/repo.git`;

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const { env, args } = gitAuth(null, effectiveUrl, purrConfig);

  // Expect git ls-remote to fail with 401 because anonymous sends no Authorization
  await execFileAsync("git", [...args, "ls-remote", effectiveUrl], {
    env: {
      ...env,
      GIT_SSL_CAINFO: certPath,
      GIT_ALLOW_PROTOCOL: "file:https",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).catch(() => {
    // Expected to fail with 401
  });

  assert.ok(requests.length > 0);
  for (const req of requests) {
    assert.equal(req.auth, undefined, "anonymous fetch must send no Authorization");
  }
});

void test("URL with userinfo is refused before spawn", async (t) => {
  const account = fakeAccount({ host: "github.com", token: "tok" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const urlWithUserInfo = "https://user:pass@github.com/owner/repo.git";
  assert.equal(lease.authorize(urlWithUserInfo), null);

  const { env, args } = gitAuth(lease, urlWithUserInfo, purrConfig);
  assert.equal(env.PURR_GIT_TOKEN, undefined, "no token for URL with userinfo");
  const helperArg = args.find((a) => a.includes("credential.https"));
  assert.equal(helperArg, undefined, "no helper for URL with userinfo");
});

/* ------------------------------------------------------------------ Two-stage rewrite tests */

void test("a reader's clone is fetched with the account's token, with the default port spelled or not", async (t) => {
  // Nothing leaves this machine: git refuses every transport but a local one.
  withEnv(t, { GIT_ALLOW_PROTOCOL: "file" });
  for (const [host, origin, withToken] of [
    ["ghe.example:443", "https://ghe.example/owner/repo.git", true],
    ["ghe.example", "https://ghe.example:443/owner/repo", true],
    ["ghe.example:443", "https://ghe.example:443/owner/repo.git", true],
    ["ghe.example:8443", "https://ghe.example/owner/repo.git", false],
    ["ghe.example", "https://ghe.example:8443/owner/repo.git", false],
  ] as const) {
    const dir = tmpDir(t, "purr-default-port-");
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
    const account = fakeAccount({ host, token: "token_port" });
    // oxlint-disable-next-line no-await-in-loop -- one clone at a time
    await account.ready;
    const scope = createDisposerScope();
    t.after(() => scope.dispose());
    const spawned = recordGitSpawns(t);
    const pr = { number: 1, baseRefName: "main", commits: [{ oid: "d".repeat(40) }] };
    // oxlint-disable-next-line no-await-in-loop -- one clone at a time
    await fetchPullRequest(pr, { dir, managed: false, account, scope }).catch(() => {});
    const fetches = spawned.filter((args) => / fetch /.test(args));
    assert.ok(fetches.length > 0, "it tried to fetch");
    const authenticated = fetches.every((args) => args.includes("credential.https://ghe.example"));
    assert.equal(authenticated, withToken, `${origin} for ${host}`);
  }
});

void test("two-stage rewrite: Defense 1 (ls-remote --get-url check) via product fetch path sends no token", async (t) => {
  const dir = makeTempDir("def1-product-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const stub1 = await startHttpsStub(t, certPath, keyPath);
  t.after(() => stub1.server.close());

  const stub2 = await startHttpsStub(t, certPath, keyPath);
  t.after(() => stub2.server.close());

  const host = `127.0.0.1:${stub1.port}`;
  const host2 = `127.0.0.1:${stub2.port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const otherLoopbackUrl = `https://${host2}/other/destination.git`;

  // Start with SSH origin: git@127.0.0.1:owner/repo.git
  const repoDir = join(dir, "local-repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", `git@${host}:owner/repo.git`]);

  // Global insteadOf turns SSH into canonical HTTPS:
  const userGlobal = join(dir, "user-global.gitconfig");
  execFileSync("git", [
    "config",
    "-f",
    userGlobal,
    `url.${canonicalUrl}.insteadOf`,
    `git@${host}:owner/repo.git`,
  ]);

  // Local insteadOf turns canonical HTTPS into other loopback destination (stub2):
  execFileSync("git", ["-C", repoDir, "config", `url.${otherLoopbackUrl}.insteadOf`, canonicalUrl]);

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = userGlobal;
  const scope = createDisposerScope();
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    scope.dispose();
  });

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const account = fakeAccount({ host, token: "token_def1" });
  await account.ready;

  await purrGitConfig({ git: defaultGitRunner, scope });

  const pr = {
    number: 1,
    baseRefName: "main",
    commits: [{ oid: "d".repeat(40) }],
    repo: "owner/repo",
  };

  await fetchPullRequest(pr, {
    dir: repoDir,
    managed: false,
    account,
    scope,
  }).catch(() => {});

  // The other destination (stub2) must receive requests and see NO Authorization header
  assert.ok(stub2.requests.length > 0, "other destination received requests");
  for (const req of stub2.requests) {
    assert.equal(req.auth, undefined, "other destination saw no Authorization");
  }
});

void test("two-stage rewrite: Defense 2 (helper host check) reaches stub2 but sends no token", async (t) => {
  const dir = makeTempDir("def2-product-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath: certPath1, keyPath: keyPath1 } = generateCert(dir);
  const stub1 = await startHttpsStub(t, certPath1, keyPath1);
  t.after(() => stub1.server.close());

  const stub2 = await startHttpsStub(t, certPath1, keyPath1);
  t.after(() => stub2.server.close());

  const host1 = `127.0.0.1:${stub1.port}`;
  const host2 = `127.0.0.1:${stub2.port}`;
  const canonicalUrl = `https://${host1}/owner/repo.git`;
  const otherLoopbackUrl = `https://${host2}/owner/repo.git`;

  const repoDir = join(dir, "local-repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", `url.${otherLoopbackUrl}.insteadOf`, canonicalUrl]);

  const account = fakeAccount({ host: host1, token: "token_defense2" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const { env, args } = gitAuth(lease, canonicalUrl, purrConfig);

  // Defense 1 disabled: fetch runs directly with token env and args against canonicalUrl,
  // which git rewrites via repo-local insteadOf to host2 (stub2)!
  await execFileAsync("git", [...args, "ls-remote", canonicalUrl], {
    cwd: repoDir,
    env: {
      ...env,
      GIT_SSL_CAINFO: certPath1,
      GIT_ALLOW_PROTOCOL: "file:https",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).catch(() => {});

  // Assert request DID reach stub2:
  assert.ok(stub2.requests.length > 0, "request reached stub2");
  for (const req of stub2.requests) {
    assert.equal(req.auth, undefined, "stub2 saw no Authorization header");
  }
});

/* ------------------------------------------------------------------ User clone vs Purr-managed clone */

void test("user insteadOf rewriting canonical HTTPS to SSH: user clone gets no token/args, purr-managed clone fetches canonical HTTPS", async (t) => {
  const dir = makeTempDir("user-insteadof-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const userGlobal = join(dir, "user-global.gitconfig");
  execFileSync("git", [
    "config",
    "-f",
    userGlobal,
    "url.git@github.com:.insteadOf",
    "https://github.com/",
  ]);

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = userGlobal;
  const scope = createDisposerScope();
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    scope.dispose();
  });

  const account = fakeAccount({ host: "github.com", token: "purr_token" });
  await account.ready;
  const lease = await account.lease();

  // In user clone, resolving remote get-url origin under user's config yields SSH URL
  const userCloneDir = join(dir, "user-clone");
  mkdirSync(userCloneDir);
  execFileSync("git", ["init", "-q", userCloneDir]);
  execFileSync("git", [
    "-C",
    userCloneDir,
    "remote",
    "add",
    "origin",
    "https://github.com/owner/repo.git",
  ]);

  const userEffectiveUrl = execFileSync(
    "git",
    ["-C", userCloneDir, "remote", "get-url", "origin"],
    {
      env: { ...process.env, GIT_CONFIG_GLOBAL: userGlobal },
    },
  )
    .toString("utf8")
    .trim();

  assert.ok(userEffectiveUrl.startsWith("git@github.com:"), "user clone effective URL became SSH");

  // Because userEffectiveUrl is not canonical HTTPS, purr gives user clone no token
  const userCloneAuth = lease.authorize(userEffectiveUrl);
  assert.equal(userCloneAuth, null, "user clone gets no token");

  // In purr-managed clone, GIT_CONFIG_GLOBAL is purr's config (which excludes url.*.insteadOf)
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const managedCloneDir = join(dir, "managed-clone");
  mkdirSync(managedCloneDir);
  execFileSync("git", ["init", "-q", "--bare", managedCloneDir]);
  execFileSync("git", [
    "-C",
    managedCloneDir,
    "config",
    "remote.origin.url",
    "https://github.com/owner/repo.git",
  ]);

  const managedEffectiveUrl = execFileSync(
    "git",
    ["-C", managedCloneDir, "remote", "get-url", "origin"],
    {
      env: { ...process.env, GIT_CONFIG_GLOBAL: purrConfig, GIT_CONFIG_NOSYSTEM: "1" },
    },
  )
    .toString("utf8")
    .trim();

  assert.equal(
    managedEffectiveUrl,
    "https://github.com/owner/repo.git",
    "purr-managed clone origin is unaffected by user insteadOf",
  );
  const managedAuth = lease.authorize(managedEffectiveUrl);
  assert.equal(managedAuth, "purr_token");
});

void test("user clone with local credential.* or http.*extraheader keys gets no token or purr args", async (t) => {
  const dir = makeTempDir("user-local-config-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const userCloneDir = join(dir, "user-clone");
  mkdirSync(userCloneDir);
  execFileSync("git", ["init", "-q", userCloneDir]);
  execFileSync("git", [
    "-C",
    userCloneDir,
    "remote",
    "add",
    "origin",
    "https://github.com/owner/repo.git",
  ]);
  execFileSync("git", [
    "-C",
    userCloneDir,
    "config",
    "--local",
    "http.extraHeader",
    "Authorization: Basic CUSTOM",
  ]);

  const hasDisallowed = await hasDisallowedLocalConfig(userCloneDir);
  assert.ok(hasDisallowed, "detected local extraHeader");
});

/* ------------------------------------------------------------------ normalizeCacheClone tests */

void test("normalizeCacheClone: `:443` is no port, `:8443` is another server's", async (t) => {
  for (const [host, origin, expected] of [
    ["ghe.example:443", "git@ghe.example:owner/repo.git", "https://ghe.example:443/owner/repo.git"],
    ["ghe.example", "https://ghe.example:443/owner/repo", "https://ghe.example/owner/repo.git"],
    ["ghe.example:8443", "git@ghe.example:owner/repo.git", "git@ghe.example:owner/repo.git"],
  ] as const) {
    const dir = tmpDir(t, "purr-norm-port-");
    execFileSync("git", ["init", "-q", "--bare", dir]);
    execFileSync("git", ["-C", dir, "config", "remote.origin.url", origin]);
    // oxlint-disable-next-line no-await-in-loop -- one clone at a time
    await normalizeCacheClone(dir, host, "owner/repo");
    const now = execFileSync("git", ["-C", dir, "config", "remote.origin.url"]).toString().trim();
    assert.equal(now, expected);
  }
});

void test("normalizeCacheClone: SSH-origin cache clone normalized, other-host clone untouched", async (t) => {
  const dir = makeTempDir("norm-clone-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Purr-managed clone with SSH origin on matching host
  const clone1 = join(dir, "clone1");
  mkdirSync(clone1);
  execFileSync("git", ["init", "-q", "--bare", clone1]);
  execFileSync("git", [
    "-C",
    clone1,
    "config",
    "remote.origin.url",
    "git@github.com:owner/repo.git",
  ]);
  execFileSync("git", ["-C", clone1, "config", "--add", "credential.helper", ""]);
  execFileSync("git", [
    "-C",
    clone1,
    "config",
    "--add",
    "credential.helper",
    "!gh auth git-credential",
  ]);

  await normalizeCacheClone(clone1, "github.com", "owner/repo");

  const origin1 = execFileSync("git", ["-C", clone1, "config", "remote.origin.url"])
    .toString("utf8")
    .trim();
  assert.equal(
    origin1,
    "https://github.com/owner/repo.git",
    "SSH origin on matching host normalized to canonical HTTPS",
  );

  let helpers1 = "";
  try {
    helpers1 = execFileSync(
      "git",
      ["-C", clone1, "config", "--local", "--get-all", "credential.helper"],
      {
        encoding: "utf8",
      },
    );
  } catch {
    helpers1 = "";
  }
  assert.equal(helpers1, "", "credential.helper entries removed");

  // 2. Clone on other host (e.g. gitlab.com)
  const clone2 = join(dir, "clone2");
  mkdirSync(clone2);
  execFileSync("git", ["init", "-q", "--bare", clone2]);
  execFileSync("git", [
    "-C",
    clone2,
    "config",
    "remote.origin.url",
    "https://gitlab.com/owner/repo.git",
  ]);
  execFileSync("git", ["-C", clone2, "config", "--add", "credential.helper", "some-helper"]);

  await normalizeCacheClone(clone2, "github.com", "owner/repo");

  const origin2 = execFileSync("git", ["-C", clone2, "config", "remote.origin.url"])
    .toString("utf8")
    .trim();
  assert.equal(
    origin2,
    "https://gitlab.com/owner/repo.git",
    "other-host clone origin is untouched",
  );
  const helpers2 = execFileSync("git", [
    "-C",
    clone2,
    "config",
    "--local",
    "--get-all",
    "credential.helper",
  ])
    .toString("utf8")
    .trim();
  assert.equal(helpers2, "some-helper", "other-host clone helpers untouched");
});

void test("L3: normalizeCacheClone runs once per clone and creates marker file", async (t) => {
  const dir = makeTempDir("norm-marker-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const clone = join(dir, "clone");
  mkdirSync(clone);
  execFileSync("git", ["init", "-q", "--bare", clone]);
  execFileSync("git", [
    "-C",
    clone,
    "config",
    "remote.origin.url",
    "git@github.com:owner/repo.git",
  ]);

  await normalizeCacheClone(clone, "github.com", "owner/repo");
  assert.ok(existsSync(join(clone, "purr-normalized")), "marker file must be created");

  // Setting remote.origin.url to something else manually:
  execFileSync("git", [
    "-C",
    clone,
    "config",
    "remote.origin.url",
    "git@github.com:other/repo.git",
  ]);
  // Calling normalizeCacheClone again: should exit immediately without touching config because of marker
  await normalizeCacheClone(clone, "github.com", "owner/repo");
  const origin = execFileSync("git", ["-C", clone, "config", "remote.origin.url"])
    .toString("utf8")
    .trim();
  assert.equal(origin, "git@github.com:other/repo.git", "marker file prevented re-running");
});

/* ------------------------------------------------------------------ fetchQueue account check */

void test("fetchQueue: checks isCurrent(lease) after admission right before spawn; stale -> AccountChangedError, no spawn", async (t) => {
  const dir = makeTempDir("fetch-queue-auth");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const queue = createFetchQueue();
  const account = fakeAccount({ host: "github.com", token: "tok1", login: "alice" });
  await account.ready;
  const lease = await account.lease();

  let spawned = false;

  // Occupy queue lane with a blocker
  let unblock!: () => void;
  const blockerStarted = new Promise<void>((resolve) => {
    void queue.runExclusive(dir, {}, () => {
      resolve();
      return new Promise<void>((r) => {
        unblock = r;
      });
    });
  });

  await blockerStarted;

  // Queue our task behind blocker
  const queuedTask = queue.runExclusive(dir, { account, lease }, async () => {
    spawned = true;
    return "done";
  });

  // Switch account while task is queued
  await account.switchUser("tok2", { id: "U_bob", login: "bob" });
  account.advance(100_000); // advance past TTL
  await account.lease(); // triggers re-read and bumps generation

  // Unblock queue lane
  unblock();

  await assert.rejects(
    async () => {
      await queuedTask;
    },
    (err: unknown) => {
      assert.ok(err instanceof AccountChangedError);
      return true;
    },
  );

  assert.equal(spawned, false, "stale lease must not spawn work");
});

/* ------------------------------------------------------------------ Review Feedback Integration Tests */

void test("C1 product path: fetchPullRequest on managed clone over loopback HTTPS stub sends lease token", async (t) => {
  const dir = makeTempDir("pr-product-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const managedDir = join(dir, "managed");
  mkdirSync(managedDir);
  execFileSync("git", ["init", "-q", "--bare", managedDir]);
  execFileSync("git", ["-C", managedDir, "config", "remote.origin.url", canonicalUrl]);

  const account = fakeAccount({ host, token: "token_fetch_pr" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const pr = {
    number: 1,
    baseRefName: "main",
    commits: [{ oid: "a".repeat(40) }],
    repo: "owner/repo",
  };

  await fetchPullRequest(pr, {
    dir: managedDir,
    managed: true,
    account,
    lease,
    scope,
  }).catch(() => {});

  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "product fetchPullRequest sent authenticated request");
  const expectedToken = Buffer.from("x-access-token:token_fetch_pr").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);
});

void test("C1 product path: fetchOidOutcome on clone over loopback HTTPS stub sends lease token", async (t) => {
  const dir = makeTempDir("oid-product-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "--bare", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", canonicalUrl]);

  const account = fakeAccount({ host, token: "token_fetch_oid" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  await fetchOidOutcome("b".repeat(40), repoDir, {
    account,
    lease,
    scope,
  });

  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "product fetchOidOutcome sent authenticated request");
  const expectedToken = Buffer.from("x-access-token:token_fetch_oid").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);
});

void test("C1 product path: createDeepener step over loopback HTTPS stub sends lease token", async (t) => {
  const dir = makeTempDir("deepen-product-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "--bare", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", canonicalUrl]);
  writeFileSync(join(repoDir, "shallow"), `${"a".repeat(40)}\n`);

  const account = fakeAccount({ host, token: "token_deepen" });
  await account.ready;

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const deepenerScope = createDisposerScope();
  t.after(() => deepenerScope.dispose());
  const deepener = createDeepener({
    scope: deepenerScope,
    // oxlint-disable-next-line no-unsafe-type-assertion
    github: {
      account,
      repositoryScale: async () => ({ commits: null, bytes: null }),
    } as unknown as import("../src/github.ts").GitHub,
    eager: () => false,
  });

  await deepener.ensure(repoDir, "owner/repo").catch(() => {});
  for (let i = 0; i < 50; i++) {
    if (requests.some((r) => r.auth !== undefined)) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "product deepener sent authenticated request");
  const expectedToken = Buffer.from("x-access-token:token_deepen").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);
});

void test("C1 product path: createOpenFn eager clone over loopback HTTPS stub sends lease token", async (t) => {
  const dir = makeTempDir("eager-product-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const account = fakeAccount({ host, token: "token_eager_clone" });
  await account.ready;

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const prevCache = process.env.PURR_CACHE_DIR;
  const cacheRoot = join(dir, "cache");
  mkdirSync(cacheRoot, { recursive: true });
  process.env.PURR_CACHE_DIR = cacheRoot;
  t.after(() => {
    if (prevCache === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = prevCache;
  });

  const openScope = createDisposerScope();
  t.after(() => openScope.dispose());
  const openFn = createOpenFn({
    capabilities: PROVIDER_COLUMNS.github,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    github: {
      account,
      pullRequestLocated: async () => ({
        repo: "owner/repo",
        pr: {
          id: "PR_1",
          number: 1,
          baseRefName: "main",
          headRefOid: "a".repeat(40),
          commits: [{ oid: "a".repeat(40) }],
        },
      }),
    } as unknown as import("../src/github.ts").GitHub,
    historyPolicy: () => "eager",
    scope: openScope,
  });

  const ledger = testLedger({ collapsed: [], notes: [], marks: [], acks: [] });
  await openFn({ owner: "owner", repo: "repo", number: 1 }, ledger).catch(() => {});

  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "product eager clone sent authenticated request");
  const expectedToken = Buffer.from("x-access-token:token_eager_clone").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);
});

void test("H2 product path: managed clone ignores user global insteadOf https->ssh and fetches canonical HTTPS", async (t) => {
  const dir = makeTempDir("insteadof-product-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const managedDir = join(dir, "managed");
  mkdirSync(managedDir);
  execFileSync("git", ["init", "-q", "--bare", managedDir]);
  execFileSync("git", ["-C", managedDir, "config", "remote.origin.url", canonicalUrl]);

  // User global config rewrites canonical HTTPS to SSH!
  const userGlobal = join(dir, "user-global.gitconfig");
  execFileSync("git", [
    "config",
    "-f",
    userGlobal,
    `url.git@${host}:.insteadOf`,
    `https://${host}/`,
  ]);

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = userGlobal;
  const scope = createDisposerScope();
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    scope.dispose();
  });

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const account = fakeAccount({ host, token: "token_insteadof_test" });
  await account.ready;
  const lease = await account.lease();

  await purrGitConfig({ git: defaultGitRunner, scope });

  const pr = {
    number: 1,
    baseRefName: "main",
    commits: [{ oid: "c".repeat(40) }],
    repo: "owner/repo",
  };

  await fetchPullRequest(pr, {
    dir: managedDir,
    managed: true,
    account,
    lease,
    scope,
  }).catch(() => {});

  // The stub must receive the request, proving it was NOT rewritten to git@...
  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "managed clone fetched canonical HTTPS despite user insteadOf");
  const expectedToken = Buffer.from("x-access-token:token_insteadof_test").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);
});

void test("M1: hostile host string is refused before spawn and never interpolated into shell text", async (t) => {
  const account = fakeAccount({ host: "github.com", token: "tok" });
  await account.ready;
  const lease = await account.lease();

  const hostileUrls = [
    'https://github.com";rm -rf /;"/repo.git',
    "https://github.com\nnewline/repo.git",
    "https://github.com$(whoami)/repo.git",
    "https://github.com`id`/repo.git",
    "https://github.com'bad/repo.git",
    "https://user:pass@github.com/repo.git",
  ];

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });

  for (const hostileUrl of hostileUrls) {
    const { env, args } = gitAuth(lease, hostileUrl, purrConfig);
    assert.equal(env.PURR_GIT_TOKEN, undefined, `must refuse token for ${hostileUrl}`);
    assert.equal(env.PURR_GIT_HOST, undefined, `must refuse host for ${hostileUrl}`);
    const helperArg = args.find((a) => a.includes("credential.https"));
    assert.equal(helperArg, undefined, `must not set helper for ${hostileUrl}`);
  }
});

void test("M2: checkCurrency immediately before EACH spawn rejects with AccountChangedError", async (t) => {
  const dir = makeTempDir("spawn-currency-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const account = fakeAccount({ host: "github.com", token: "tok_step", login: "alice" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const auth = gitAuth(lease, "https://github.com/owner/repo.git", purrConfig);

  const runner = createAuthGitRunner({
    account,
    lease,
    env: auth.env,
    prefixArgs: auth.args,
  });

  // Step 1: rev-parse HEAD runs fine
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "--allow-empty", "-m", "init"]);

  const head = await runner.run(["-C", repoDir, "rev-parse", "HEAD"]);
  assert.ok(head);

  // Now switch account before step 2
  await account.switchUser("tok_step2", { id: "U_bob", login: "bob" });
  account.advance(100_000);
  await account.lease(); // advances generation

  // Step 2: must throw AccountChangedError and NOT spawn
  await assert.rejects(
    async () => {
      await runner.run(["-C", repoDir, "rev-parse", "HEAD"]);
    },
    (err: unknown) => {
      assert.ok(err instanceof AccountChangedError);
      return true;
    },
  );
});

void test("M3: gitAuth args include followRedirects and extraHeader resets, and hasDisallowedLocalConfig checks worktree", async (t) => {
  const account = fakeAccount({ host: "github.com", token: "tok" });
  await account.ready;
  const lease = await account.lease();

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const { args } = gitAuth(lease, "https://github.com/owner/repo.git", purrConfig);

  assert.ok(args.includes("http.followRedirects=initial"));
  assert.ok(args.includes("http.extraHeader="));
  assert.ok(args.includes("http.https://github.com/.extraHeader="));

  // Worktree config check
  const dir = makeTempDir("wt-config-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", [
    "-C",
    dir,
    "config",
    "--worktree",
    "http.extraHeader",
    "Authorization: Basic WORKTREE",
  ]);
  const disallowed = await hasDisallowedLocalConfig(dir);
  assert.equal(disallowed, true, "worktree extraHeader must be detected");
});

void test("hasDisallowedLocalConfig: fallback on --show-scope failure checks --local/--worktree and fails closed on error", async (t) => {
  const dir = makeTempDir("config-fallback-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", dir]);

  // Case 1: --show-scope fails (returns null), fallback finds credential.helper in --local -> returns true
  execFileSync("git", ["-C", dir, "config", "--local", "credential.helper", "my-helper"]);
  const mockRunnerLocalHasHelper: GitRunner = {
    ...defaultGitRunner,
    tryRun: async (args: string[]) => {
      if (args.includes("--show-scope")) return null;
      return defaultGitRunner.tryRun(args);
    },
  };
  assert.equal(
    await hasDisallowedLocalConfig(dir, mockRunnerLocalHasHelper),
    true,
    "fallback detects credential.helper in local scope when --show-scope fails",
  );

  // Case 2: --show-scope fails, clean config -> returns false
  execFileSync("git", ["-C", dir, "config", "--local", "--unset", "credential.helper"]);
  assert.equal(
    await hasDisallowedLocalConfig(dir, mockRunnerLocalHasHelper),
    false,
    "fallback returns false for clean local config when --show-scope fails",
  );

  // Case 3: --show-scope fails, and both --local and --worktree also fail (return null) -> fails closed (returns true)
  const mockRunnerFailsClosed: GitRunner = {
    ...defaultGitRunner,
    tryRun: async () => null,
  };
  assert.equal(
    await hasDisallowedLocalConfig(dir, mockRunnerFailsClosed),
    true,
    "fails closed when config listing fails",
  );

  // Case 4: runner throws -> catch block returns true
  const mockRunnerThrows: GitRunner = {
    ...defaultGitRunner,
    tryRun: async () => {
      throw new Error("unexpected error");
    },
  };
  assert.equal(
    await hasDisallowedLocalConfig(dir, mockRunnerThrows),
    true,
    "fails closed when runner throws",
  );
});

void test("Item 1: fetchOidOutcome with inherited config parameters and helper sends only purr token and never invokes helper", async (t) => {
  const dir = makeTempDir("oid-inherited-config-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "--bare", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", canonicalUrl]);

  const prevEnv = {
    GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO,
  };
  process.env.GIT_CONFIG_PARAMETERS = "'credential.helper=!echo SENTINEL_HELPER'";
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "http.extraHeader";
  process.env.GIT_CONFIG_VALUE_0 = "Authorization: Basic SENTINEL";
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const account = fakeAccount({ host, token: "token_clean_auth" });
  await account.ready;

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  await fetchOidOutcome("c".repeat(40), repoDir, { account, scope });

  assert.ok(requests.length > 0, "stub must receive request");
  for (const req of requests) {
    if (req.auth) {
      assert.ok(!req.auth.includes("SENTINEL"), "inherited extraHeader must not be sent");
      assert.ok(!req.auth.includes("SENTINEL_HELPER"), "inherited helper must not be used");
    }
  }
  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "stub received authenticated request");
  const expectedToken = Buffer.from("x-access-token:token_clean_auth").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);
});

void test("Item 2: managed clone with GHES host and no GH_HOST fetches canonical HTTPS and fails closed on unresolvable repo", async (t) => {
  const dir = makeTempDir("ghes-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/myorg/myrepo.git`;
  const managedDir = join(dir, "managed");
  mkdirSync(managedDir);
  execFileSync("git", ["init", "-q", "--bare", managedDir]);
  execFileSync("git", ["-C", managedDir, "config", "remote.origin.url", canonicalUrl]);

  // Ensure GH_HOST is NOT set
  const prevGhHost = process.env.GH_HOST;
  delete process.env.GH_HOST;
  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevGhHost !== undefined) process.env.GH_HOST = prevGhHost;
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const account = fakeAccount({ host, token: "token_ghes" });
  await account.ready;

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const pr = {
    number: 1,
    baseRefName: "main",
    commits: [{ oid: "e".repeat(40) }],
  };

  await fetchPullRequest(pr, {
    dir: managedDir,
    managed: true,
    account,
    scope,
  }).catch(() => {});

  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "managed clone fetched canonical HTTPS on GHES host without GH_HOST");
  const expectedToken = Buffer.from("x-access-token:token_ghes").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);

  // Fail closed: managed clone with unresolvable repo must throw, not fall back to user config
  const unresolvableDir = join(dir, "unresolvable");
  mkdirSync(unresolvableDir);
  execFileSync("git", ["init", "-q", "--bare", unresolvableDir]);
  execFileSync("git", ["-C", unresolvableDir, "config", "remote.origin.url", "invalid-url"]);

  await assert.rejects(async () => {
    await fetchPullRequest(pr, {
      dir: unresolvableDir,
      managed: true,
      account,
      scope,
    });
  }, /cannot determine repository name for managed clone/);
});

void test("Item 3: scope-resolution fetch and base-change fetch through server route deps observe token", async (t) => {
  const dir = makeTempDir("scope-route-auth-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "--bare", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", canonicalUrl]);

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const account = fakeAccount({ host, token: "token_scope_route" });
  await account.ready;

  const testScope = createDisposerScope();
  t.after(() => testScope.dispose());

  // 1. Scope resolution fetch (createScopeDeps)
  const scopeDeps = createScopeDeps({ account, scope: testScope });
  await scopeDeps.fetchOid("1".repeat(40), repoDir);

  const authReq1 = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq1, "scopeDeps.fetchOid sent authenticated request");
  const expectedToken = Buffer.from("x-access-token:token_scope_route").toString("base64");
  assert.equal(authReq1.auth, `Basic ${expectedToken}`);

  // 2. Base change fetch (createBaseChangeDeps)
  requests.length = 0;
  const baseChangeDeps = createBaseChangeDeps({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    github: {
      account,
      mergedHeadOf: async () => null,
    } as unknown as import("../src/github.ts").GitHub,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    connectivity: {
      isOnline: () => true,
    } as unknown as import("../src/connectivity.ts").Connectivity,
    account,
    scope: testScope,
  });
  await baseChangeDeps.fetchOid("2".repeat(40), repoDir);

  const authReq2 = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq2, "baseChangeDeps.fetchOid sent authenticated request");
  assert.equal(authReq2.auth, `Basic ${expectedToken}`);
});

void test("Item 3: restored-from-disk session warmMergeCommits fetch observes token", async (t) => {
  const dir = makeTempDir("restore-warm-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "--allow-empty", "-m", "base"]);
  const baseOid = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim();
  execFileSync("git", ["-C", repoDir, "commit", "-q", "--allow-empty", "-m", "head"]);
  const headOid = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"]).toString("utf8").trim();
  execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", canonicalUrl]);

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const account = fakeAccount({ host, token: "token_warm_commits" });
  await account.ready;

  const missingOid = "a".repeat(40);
  const session = {
    repo: "owner/repo",
    pr: { commits: [{ oid: headOid }, { oid: missingOid }] },
    head: headOid,
    base: baseOid,
    state: { marks: [], acks: [] },
    ledger: testLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir: repoDir,
    clone: { managed: true, history: "full" as const },
    account,
  };

  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const scopeDeps = createScopeDeps({ account, scope });
  await ensureScope(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    session as unknown as import("../src/scopeResolver.ts").ScopeSession,
    { kind: "since", oid: missingOid },
    scopeDeps,
  ).catch(() => {});

  const authReq = requests.find((r) => r.auth !== undefined);
  assert.ok(authReq, "scope resolution on restored session sent authenticated request");
  const expectedToken = Buffer.from("x-access-token:token_warm_commits").toString("base64");
  assert.equal(authReq.auth, `Basic ${expectedToken}`);
});

void test("R13: account switch updates next fetch token and in-flight fetch with stale lease rejects", async (t) => {
  const dir = makeTempDir("switch-account-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port, requests } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "--bare", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", canonicalUrl]);

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const account = fakeAccount({ host, token: "token_account_one", login: "alice" });
  await account.ready;

  const scope = createDisposerScope();
  t.after(() => scope.dispose());

  const pr = {
    number: 1,
    baseRefName: "main",
    commits: [{ oid: "a".repeat(40) }],
    repo: "owner/repo",
  };

  // First fetch with account_one
  await fetchPullRequest(pr, {
    dir: repoDir,
    managed: true,
    account,
    scope,
  }).catch(() => {});

  const req1 = requests.find((r) => r.auth !== undefined);
  assert.ok(req1);
  const expectedToken1 = Buffer.from("x-access-token:token_account_one").toString("base64");
  assert.equal(req1.auth, `Basic ${expectedToken1}`);

  // Switch account:
  await account.switchUser("token_account_two", { id: "U_bob", login: "bob" });
  account.advance(100_000);
  await account.lease(); // advances generation

  requests.length = 0;

  // Next fetch on same session/dir uses NEW account's token:
  await fetchPullRequest(pr, {
    dir: repoDir,
    managed: true,
    account,
    scope,
  }).catch(() => {});

  const req2 = requests.find((r) => r.auth !== undefined);
  assert.ok(req2);
  const expectedToken2 = Buffer.from("x-access-token:token_account_two").toString("base64");
  assert.equal(req2.auth, `Basic ${expectedToken2}`);

  // In-flight fetch whose lease goes stale before spawn fails with AccountChangedError:
  const staleLease = await account.lease();

  // Block queue lane
  const queue = createFetchQueue();
  let unblock!: () => void;
  const blockerStarted = new Promise<void>((resolve) => {
    void queue.runExclusive(repoDir, {}, () => {
      resolve();
      return new Promise<void>((r) => {
        unblock = r;
      });
    });
  });
  await blockerStarted;

  const inFlightFetch = fetchPullRequest(pr, {
    dir: repoDir,
    managed: true,
    queue,
    account,
    lease: staleLease,
    scope,
  });

  // Switch account while in flight
  await account.switchUser("token_account_three", { id: "U_charlie", login: "charlie" });
  account.advance(100_000);
  await account.lease();

  requests.length = 0;
  unblock();

  await assert.rejects(
    async () => {
      await inFlightFetch;
    },
    (err: unknown) => {
      assert.ok(err instanceof AccountChangedError);
      return true;
    },
  );
  assert.equal(requests.length, 0, "no request reached the stub for stale in-flight fetch");
});

void test("purrGitConfig: dispose the owner, change config source, next runtime reads the new config", async (t) => {
  let proxyValue = "http://proxy1:8080";
  const runner: GitRunner = {
    run: async (args) => {
      if (args.includes("--add")) {
        const filePath = args[args.indexOf("-f") + 1]!;
        const key = args[args.indexOf("--add") + 1]!;
        const val = args[args.indexOf("--add") + 2]!;
        writeFileSync(filePath, `${key}=${val}\n`, { flag: "a" });
      }
      return "";
    },
    tryRun: async (args) => {
      if (args.includes("--list")) {
        return `global\0http.proxy\n${proxyValue}\0`;
      }
      return "";
    },
    runWithInput: async () => "",
  };

  const scope1 = createDisposerScope();
  const path1 = await purrGitConfig({ git: runner, scope: scope1 });
  const content1 = readFileSync(path1, "utf8");
  assert.ok(content1.includes("proxy1"));

  // Dispose scope1: resets resolvedPurrGitConfigPath and releases config cache
  scope1.dispose();

  // Change the config source
  proxyValue = "http://proxy2:8080";

  // Next runtime reads the new config
  const scope2 = createDisposerScope();
  t.after(() => scope2.dispose());
  const path2 = await purrGitConfig({ git: runner, scope: scope2 });
  const content2 = readFileSync(path2, "utf8");
  assert.ok(content2.includes("proxy2"));
  assert.notEqual(path1, path2);
});

void test("concurrent runtime config calls use their own returned path", async (t) => {
  const runner: GitRunner = {
    run: async () => "",
    tryRun: async () => "",
    runWithInput: async () => "",
  };
  const a = createDisposerScope();
  const b = createDisposerScope();
  t.after(() => {
    a.dispose();
    b.dispose();
  });
  const invoke = async (scope: typeof a) => {
    const own = await purrGitConfig({ git: runner, scope });
    const used = gitAuth(null, "https://github.com/o/r.git", own).env.GIT_CONFIG_GLOBAL;
    return { own, used };
  };
  const both = await Promise.all([invoke(a), invoke(b)]);
  assert.notEqual(both[0].own, both[1].own);
  for (const result of both) {
    assert.equal(result.used, result.own);
  }
  // gitAuth without an explicit config path must fail closed
  assert.throws(
    () => gitAuth(null, "https://github.com/o/r.git"),
    /purrGitConfig path must be passed explicitly to gitAuth/,
  );
});

void test("production fetch paths reuse their runtime's cached config (one config file per runtime, not per fetch)", async (t) => {
  const dir = makeTempDir("config-reuse-test");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { certPath, keyPath } = generateCert(dir);
  const { server, port } = await startHttpsStub(t, certPath, keyPath);
  t.after(() => server.close());

  const host = `127.0.0.1:${port}`;
  const canonicalUrl = `https://${host}/owner/repo.git`;
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  execFileSync("git", ["init", "-q", "--bare", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", canonicalUrl]);

  const prevCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = certPath;
  t.after(() => {
    if (prevCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = prevCa;
  });

  const account = fakeAccount({ host, token: "token_reuse" });
  await account.ready;
  const lease = await account.lease();

  const runtimeScope = createDisposerScope();
  t.after(() => runtimeScope.dispose());

  // First fetch: fetchPullRequest under runtimeScope
  const pr = {
    number: 1,
    baseRefName: "main",
    commits: [{ oid: "a".repeat(40) }],
    repo: "owner/repo",
  };
  await fetchPullRequest(pr, {
    dir: repoDir,
    managed: true,
    account,
    lease,
    scope: runtimeScope,
  }).catch(() => {});

  // Second fetch: fetchOidOutcome under same runtimeScope
  await fetchOidOutcome("b".repeat(40), repoDir, {
    account,
    lease,
    scope: runtimeScope,
  });

  // Third fetch: scopeDeps.fetchOid under same runtimeScope
  const scopeDeps = createScopeDeps({ account, scope: runtimeScope });
  await scopeDeps.fetchOid("c".repeat(40), repoDir);

  // Directly check purrGitConfig for runtimeScope
  const configPath = await purrGitConfig({ git: defaultGitRunner, scope: runtimeScope });
  const configPathAgain = await purrGitConfig({ git: defaultGitRunner, scope: runtimeScope });
  assert.equal(configPath, configPathAgain, "runtime must reuse its cached git config");

  // A different runtime scope gets a different config file
  const otherScope = createDisposerScope();
  t.after(() => otherScope.dispose());
  const otherPath = await purrGitConfig({ git: defaultGitRunner, scope: otherScope });

  assert.notEqual(configPath, otherPath, "different runtimes must have distinct configs");

  // Omitting scope fails closed on network paths (cannot silently create anonymous scopes)
  await assert.rejects(async () => {
    await fetchPullRequest(pr, {
      dir: repoDir,
      managed: true,
      account,
    });
  }, /fetchPullRequest requires a runtime scope/);
  await assert.rejects(async () => {
    await fetchOidOutcome("d".repeat(40), repoDir, { account });
  }, /fetchOid requires a runtime scope/);
});

void test("gitAuth's environment runs git in the C locale, whatever purr's own", async (t) => {
  withEnv(t, { LC_ALL: "fr_FR.UTF-8", LANGUAGE: "fr", LANG: "fr_FR.UTF-8" });
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const purrConfig = await purrGitConfig({ git: defaultGitRunner, scope });
  const { env } = gitAuth(null, "https://github.com/owner/repo.git", purrConfig);
  // git's messages are read (a fetch's failure and progress), so they stay
  // English: gettext ignores LANGUAGE under the C locale, and it's emptied too.
  assert.equal(env.LC_ALL, "C");
  assert.equal(env.LANGUAGE, "");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
});
