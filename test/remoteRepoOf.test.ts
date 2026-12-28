import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { remoteRepoOf, remoteUrlFor } from "../src/git.ts";
import { withEnv } from "./helpers/env.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { recordGitSpawns } from "./helpers/gitSpawnLog.ts";
import { tmpDir } from "./helpers/tmp.ts";

const cloneOf = (t: TestContext, url: string): string => {
  const dir = tmpDir(t, "purr-remote-repo-");
  builderGit("init", "-q", dir);
  builderGit("-C", dir, "config", "remote.origin.url", url);
  return dir;
};

/** An ssh resolver answering `resolved`, and the aliases it was asked about. */
const fakeSsh = (resolved: string) => {
  const asked: string[] = [];
  return {
    asked,
    sshHostOf: async (alias: string): Promise<string> => {
      asked.push(alias);
      return resolved;
    },
  };
};

const cases: [url: string, host: string, expected: string | null][] = [
  ["https://github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["https://www.github.com/octo/smoke", "github.com", "octo/smoke"], // normalizeHost's rule
  ["git@github.com:octo/smoke.git", "github.com", "octo/smoke"],
  ["https://notgithub.com/octo/smoke.git", "github.com", null],
  ["https://ghe.example/octo/smoke.git", "github.com", null],
  ["https://ghe.example:8443/octo/smoke.git", "ghe.example:8443", "octo/smoke"],
  ["https://ghe.example:8443/octo/smoke.git", "ghe.example", null],
  // `:443` is no port, on either side: one server, however the account or the remote spells it.
  ["https://ghe.example/octo/smoke.git", "ghe.example:443", "octo/smoke"],
  ["https://ghe.example:443/octo/smoke.git", "ghe.example", "octo/smoke"],
  ["https://ghe.example:443/octo/smoke.git", "ghe.example:443", "octo/smoke"],
  ["https://ghe.example/octo/smoke.git", "ghe.example:8443", null],
  ["https://ghe.example:8443/octo/smoke.git", "ghe.example:443", null],
  ["https://github.com:443/octo/smoke.git", "github.com", "octo/smoke"],
  ["git@ghe.example:octo/smoke.git", "ghe.example:443", "octo/smoke"],
  ["git@ghe.example:octo/smoke.git", "ghe.example:8443", null],
  ["/srv/ghe.example/octo/smoke.git", "ghe.example:443", "octo/smoke"],
  ["/srv/ghe.example:443/octo/smoke.git", "ghe.example", "octo/smoke"],
  ["/srv/www.github.com/octo/smoke.git", "github.com", null],
  // The host as one of the path's segments is not the remote's host.
  ["https://ghe.example/github.com/octo/smoke.git", "github.com", null],
  ["git@notgithub.com:octo/smoke.git", "github.com", null],
  ["https://user@github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["ssh://git@github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["github.com:octo/smoke.git", "github.com", "octo/smoke"],
  ["https://github.com/Octo/Smoke.git", "github.com", "Octo/Smoke"],
  ["https://github.com/octo/smoke.git/", "github.com", "octo/smoke"],
  ["git@github.com:octo/smoke/", "github.com", "octo/smoke"],
  // An ssh user `parseRepoUrl` does not read: never taken for a repository of the host asked for.
  ["a+b@github.com:octo/smoke.git", "github.com", null],
  // Over ssh to an absolute path: the host is the one before the colon.
  ["git@github.com:/octo/smoke.git", "github.com", "octo/smoke"],
  ["git@evil.example:/srv/github.com/octo/smoke.git", "github.com", null],
  ["nas:/srv/git/github.com/octo/smoke.git", "github.com", null],
  ["evil.example:/github.com/octo/smoke", "github.com", null],
  ["ssh://git@evil.example/github.com/octo/smoke.git", "github.com", null],
  // Every scheme git itself fetches with, and no other: what an unknown one reaches is not known.
  ["http://github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["git://github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["ftp://ghe.example/octo/smoke.git", "ghe.example", "octo/smoke"],
  ["ftps://ghe.example/octo/smoke.git", "ghe.example", "octo/smoke"],
  ["git+ssh://git@github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["ssh+git://git@github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["evil://github.com/octo/smoke.git", "github.com", null],
  ["git+https://github.com/octo/smoke.git", "github.com", null],
  ["httpx://github.com/octo/smoke.git", "github.com", null],
  ["ws://github.com/octo/smoke.git", "github.com", null],
  ["codecommit::https://github.com/octo/smoke.git", "github.com", null],
  // A local mirror, laid out as host/owner/repo.
  ["/srv/github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["/srv/github.com/octo/smoke.git/", "github.com", "octo/smoke"],
  ["github.com/octo/smoke", "github.com", "octo/smoke"],
  ["C:/mirror/github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["file:///srv/github.com/octo/smoke.git", "github.com", "octo/smoke"],
  ["/srv/ghe.example:8443/octo/smoke.git", "ghe.example:8443", "octo/smoke"],
  ["/srv/notgithub.com/octo/smoke.git", "github.com", null],
  ["/srv/github.com/octo/smoke.git", "ghe.example", null],
  ["/srv/github.com/mirrors/octo/smoke.git", "github.com", null],
  // A path that names no host is nobody's.
  ["/octo/smoke.git", "github.com", null],
  ["octo/smoke", "github.com", null],
  ["file:///octo/smoke.git", "github.com", null],
];

for (const [url, host, expected] of cases) {
  void test(`origin ${url} read for ${host} is ${expected ?? "no repository of it"}`, async (t) => {
    const ssh = fakeSsh("unasked.example");
    assert.equal(await remoteRepoOf(cloneOf(t, url), host, ssh.sshHostOf), expected);
    assert.deepEqual(ssh.asked, [], "no alias here needs resolving");
  });
}

void test("a clone with no origin names no repository", async (t) => {
  const dir = tmpDir(t, "purr-remote-repo-");
  builderGit("init", "-q", dir);
  assert.equal(await remoteRepoOf(dir, "github.com"), null);
});

const aliases: [url: string, resolved: string, asked: string[], expected: string | null][] = [
  ["git@work.github.com:octo/smoke.git", "github.com", ["work.github.com"], "octo/smoke"],
  // Its own name folds into github.com for a web host, never for an ssh one.
  ["git@work.github.com:octo/smoke.git", "work.github.com", ["work.github.com"], null],
  ["git@work.github.com:octo/smoke.git", "ghe.example", ["work.github.com"], null],
  ["git@github.com-work:octo/smoke.git", "github.com", [], null],
  ["ssh+git://git@work.github.com/octo/smoke.git", "ghe.example", ["work.github.com"], null],
  // GitHub's ssh over the https port.
  [
    "ssh://git@ssh.github.com:443/octo/smoke.git",
    "ssh.github.com",
    ["ssh.github.com"],
    "octo/smoke",
  ],
];

for (const [url, resolved, asked, expected] of aliases) {
  void test(`origin ${url} with ssh naming ${resolved} is ${expected ?? "no repository of it"}`, async (t) => {
    const ssh = fakeSsh(resolved);
    assert.equal(await remoteRepoOf(cloneOf(t, url), "github.com", ssh.sshHostOf), expected);
    assert.deepEqual(ssh.asked, asked);
  });
}

void test("the URL a cache clone is made with is its host's, and reads back as its repository", async (t) => {
  for (const host of ["ghe.example:8443", "ghe.example:443", "ghe.example"]) {
    const url = remoteUrlFor("octo/smoke", host);
    assert.equal(url, `https://${host}/octo/smoke.git`);
    // oxlint-disable-next-line no-await-in-loop -- one git at a time
    assert.equal(await remoteRepoOf(cloneOf(t, url), host), "octo/smoke");
  }
});

const rewrites: [what: string, origin: string, base: string, insteadOf: string][] = [
  [
    "a caching mirror in place of github.com",
    "https://github.com/octo/smoke.git",
    "https://git-cache.example/github.com/",
    "https://github.com/",
  ],
  [
    "a mirror that names no host",
    "https://github.com/octo/smoke.git",
    "/srv/mirrors/",
    "https://github.com/",
  ],
  ["a prefix that stands for github.com", "gh:octo/smoke", "https://github.com/", "gh:"],
];

for (const [what, origin, base, insteadOf] of rewrites) {
  void test(`a git config rewriting URLs keeps a clone's repository: ${what}`, async (t) => {
    const config = join(tmpDir(t, "purr-rewrite-"), "gitconfig");
    builderGit("config", "-f", config, `url.${base}.insteadOf`, insteadOf);
    const dir = cloneOf(t, origin);
    withEnv(t, { GIT_CONFIG_GLOBAL: config });
    assert.equal(await remoteRepoOf(dir, "github.com"), "octo/smoke");
    assert.equal(await remoteRepoOf(dir, "ghe.example"), null);
  });
}

void test("of several configured URLs, the first names the repository", async (t) => {
  const config = join(tmpDir(t, "purr-rewrite-"), "gitconfig");
  builderGit("config", "-f", config, "url./srv/mirrors/.insteadOf", "https://github.com/");
  const dir = cloneOf(t, "https://github.com/octo/smoke.git");
  builderGit(
    "-C",
    dir,
    "config",
    "--add",
    "remote.origin.url",
    "https://github.com/octo/other.git",
  );
  withEnv(t, { GIT_CONFIG_GLOBAL: config });
  assert.equal(await remoteRepoOf(dir, "github.com"), "octo/smoke");
});

void test("the configured URL is read only when the one git uses names no repository", async (t) => {
  const dir = cloneOf(t, "https://github.com/octo/smoke.git");
  const spawned = recordGitSpawns(t);
  assert.equal(await remoteRepoOf(dir, "github.com"), "octo/smoke");
  assert.deepEqual(spawned, [`-C ${dir} remote get-url origin`]);
});
