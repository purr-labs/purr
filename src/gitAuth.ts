import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lease } from "./account/account.ts";
import { isSameServer } from "./account/hostProfile.ts";
import { defaultGitRunner, createGitRunner, githubGitDir, type GitRunner, gitEnv } from "./git.ts";
import { isInsideLocalNamespace } from "./providers/local/namespace.ts";
import { parseRepoUrl, defaultSshHostOf } from "./repoResolve.ts";
import { createCache, type Cache, type DisposerScope } from "./cache.ts";

export const isAllowlistedGitConfigKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  if (
    lower === "http.proxy" ||
    lower === "https.proxy" ||
    lower === "http.sslcainfo" ||
    lower === "http.sslcapath" ||
    lower === "http.sslbackend" ||
    lower === "http.schannelcheckrevoke" ||
    lower === "http.version"
  ) {
    return true;
  }
  if (lower.startsWith("http.")) {
    const suffix = lower.endsWith(".proxy")
      ? ".proxy"
      : lower.endsWith(".sslcainfo")
        ? ".sslcainfo"
        : lower.endsWith(".sslcapath")
          ? ".sslcapath"
          : null;
    if (suffix) {
      const middle = key.slice(5, key.length - suffix.length);
      if (middle.length > 0) return true;
    }
  }
  return false;
};

const VALID_HOST_PATTERN = /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/i;

const createPurrGitConfigCache = (scope: DisposerScope): Cache<string, string> =>
  createCache<string, string>(
    {
      name: "purr-git-config",
      invalidation: {
        on: "never",
        why: "system git configuration allowlist is process-scoped",
      },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 1,
    },
    { scope },
    (k) => k,
  );

// oxlint-disable-next-line purr/no-adhoc-state -- index: purr git config caches by scope
const purrGitConfigCaches = new WeakMap<DisposerScope, Cache<string, string>>();

const purrGitConfigCacheOf = (scope: DisposerScope): Cache<string, string> => {
  let cache = purrGitConfigCaches.get(scope);
  if (!cache) {
    cache = createPurrGitConfigCache(scope);
    purrGitConfigCaches.set(scope, cache);
  }
  return cache;
};

/**
 * Path to a purr-written global config: ONLY allowlisted keys copied from the user's
 * effective global+system config — http.proxy, https.proxy, http.<url>.proxy,
 * http.sslCAInfo, http.<url>.sslCAInfo, http.sslCAPath, http.<url>.sslCAPath,
 * http.sslBackend, http.schannelCheckRevoke, http.version; cached per runtime scope.
 */
export const purrGitConfig = async (
  scopeOrDeps: DisposerScope | { git?: GitRunner; scope: DisposerScope },
): Promise<string> => {
  const scope = "dispose" in scopeOrDeps ? scopeOrDeps : scopeOrDeps.scope;
  const runner =
    "dispose" in scopeOrDeps ? defaultGitRunner : (scopeOrDeps.git ?? defaultGitRunner);
  const cache = purrGitConfigCacheOf(scope);
  const answer = await cache.get("", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "purr-git-config-"));
    const configPath = join(configDir, "purr-global.gitconfig");
    writeFileSync(configPath, "");

    // From the process's working directory, so an `includeIf.gitdir:` matching it applies;
    // from GitHub's own directory when that is inside a local provider namespace, whose git
    // reads no global or system config.
    const at = isInsideLocalNamespace(process.cwd()) ? ["-C", githubGitDir()] : [];
    const raw = await runner.tryRun([
      ...at,
      "config",
      "--includes",
      "--list",
      "--show-scope",
      "-z",
    ]);
    if (raw) {
      const tokens = raw.split("\0");
      for (let i = 0; i < tokens.length - 1; i += 2) {
        const tokenScope = tokens[i]!;
        const pair = tokens[i + 1]!;
        if (tokenScope !== "system" && tokenScope !== "global") continue;
        const newlineIdx = pair.indexOf("\n");
        const key = newlineIdx === -1 ? pair : pair.slice(0, newlineIdx);
        const value = newlineIdx === -1 ? "" : pair.slice(newlineIdx + 1);
        if (isAllowlistedGitConfigKey(key)) {
          await runner.run([...at, "config", "-f", configPath, "--add", key, value]);
        }
      }
    }
    return { kind: "ok", value: configPath };
  });
  return answer.value;
};

const INLINE_HELPER_SCRIPT =
  "!f() { " +
  '[ "$1" = "get" ] || exit 0; ' +
  'proto=""; h=""; port=""; ' +
  'while IFS="=" read -r k v || [ -n "$k" ]; do ' +
  '[ -z "$k" ] && break; ' +
  'case "$k" in ' +
  'protocol) proto="$v" ;; ' +
  'host) h="$v" ;; ' +
  'port) port="$v" ;; ' +
  "esac; " +
  "done; " +
  'case "$proto" in [Hh][Tt][Tt][Pp][Ss]) ;; *) exit 0 ;; esac; ' +
  '[ -n "$port" ] && [ "$port" != "443" ] && [ "${h#*:$port}" = "$h" ] && h="$h:$port"; ' +
  'case "$h" in *:443) h="${h%:443}" ;; esac; ' +
  'h_lower=""; rem="$h"; ' +
  'while [ -n "$rem" ]; do ' +
  'c="${rem%"${rem#?}"}"; rem="${rem#?}"; ' +
  'case "$c" in ' +
  "A) c=a;; B) c=b;; C) c=c;; D) c=d;; E) c=e;; F) c=f;; G) c=g;; " +
  "H) c=h;; I) c=i;; J) c=j;; K) c=k;; L) c=l;; M) c=m;; N) c=n;; " +
  "O) c=o;; P) c=p;; Q) c=q;; R) c=r;; S) c=s;; T) c=t;; U) c=u;; " +
  "V) c=v;; W) c=w;; X) c=x;; Y) c=y;; Z) c=z;; " +
  "esac; " +
  'h_lower="$h_lower$c"; ' +
  "done; " +
  'if [ -n "$PURR_GIT_HOST" ] && [ "$h_lower" = "$PURR_GIT_HOST" ]; then ' +
  'printf "username=x-access-token\\npassword=%s\\n" "$PURR_GIT_TOKEN"; ' +
  "fi; " +
  "}; f";

/**
 * Computes env and args for git authentication.
 *
 * env: GIT_CONFIG_GLOBAL=<purrGitConfig>, GIT_CONFIG_NOSYSTEM=1, and REMOVES inherited
 *      GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT and every GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n;
 *      PURR_GIT_TOKEN and PURR_GIT_HOST only when lease?.authorize(effectiveUrl) is non-null.
 * args: -c http.followRedirects=initial -c credential.helper= -c http.extraHeader=
 *       -c http.https://<host>/.extraHeader=
 *       -c credential.https://<host>.helper=<inline helper> (with token)
 */
export const gitAuth = (
  lease: Lease | null,
  effectiveUrl: string,
  purrConfigPath?: string,
  baseEnv: NodeJS.ProcessEnv = gitEnv(),
): { env: Record<string, string>; args: string[] } => {
  if (!purrConfigPath) {
    throw new Error("purrGitConfig path must be passed explicitly to gitAuth");
  }
  const configPath = purrConfigPath;

  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(effectiveUrl);
  } catch {
    parsedUrl = null;
  }

  let token: string | null = null;
  let authHost = "";
  if (
    parsedUrl &&
    parsedUrl.protocol === "https:" &&
    parsedUrl.username === "" &&
    parsedUrl.password === "" &&
    VALID_HOST_PATTERN.test(parsedUrl.host)
  ) {
    authHost = parsedUrl.host.toLowerCase();
    token = lease ? lease.authorize(effectiveUrl) : null;
  }

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (
      key === "GIT_CONFIG_PARAMETERS" ||
      key === "GIT_CONFIG_COUNT" ||
      /^GIT_CONFIG_(KEY|VALUE)_\d+$/i.test(key)
    ) {
      continue;
    }
    env[key] = value;
  }

  env.GIT_CONFIG_GLOBAL = configPath;
  env.GIT_CONFIG_NOSYSTEM = "1";

  if (token && authHost) {
    env.PURR_GIT_TOKEN = token;
    env.PURR_GIT_HOST = authHost;
  } else {
    delete env.PURR_GIT_TOKEN;
    delete env.PURR_GIT_HOST;
  }

  const args: string[] = [
    "-c",
    "http.followRedirects=initial",
    "-c",
    "credential.helper=",
    "-c",
    "http.extraHeader=",
  ];
  if (authHost) {
    args.push("-c", `http.https://${authHost}/.extraHeader=`);
  }
  if (token && authHost) {
    args.push("-c", `credential.https://${authHost}.helper=${INLINE_HELPER_SCRIPT}`);
  }

  return { env, args };
};

export const canonicalHttpsUrl = (host: string, ownerRepo: string): string =>
  `https://${host.toLowerCase()}/${ownerRepo}.git`;

export const normalizeCacheClone = async (
  dir: string,
  host: string,
  ownerRepo: string,
  deps: { git?: GitRunner; sshHostOf?: (alias: string) => Promise<string> } = {},
): Promise<void> => {
  const marker = join(dir, "purr-normalized");
  if (existsSync(marker)) return;

  const runner = deps.git ?? defaultGitRunner;
  const origin = (await runner.tryRun(["-C", dir, "config", "remote.origin.url"]))?.trim();
  if (!origin) return;

  const sshHostOf = deps.sshHostOf ?? defaultSshHostOf;
  const parsed = await parseRepoUrl(origin, sshHostOf, host);
  if (!parsed) return;

  if (!isSameServer(parsed.host, host)) {
    return;
  }

  const canonical = canonicalHttpsUrl(host, ownerRepo);
  if (origin !== canonical) {
    await runner.run(["-C", dir, "config", "remote.origin.url", canonical]);
  }

  await runner.tryRun(["-C", dir, "config", "--local", "--unset-all", "credential.helper"]);

  try {
    writeFileSync(marker, "");
  } catch {
    // Non-fatal if marker file write fails
  }
};

export const hasDisallowedLocalConfig = async (
  dir: string,
  runner = defaultGitRunner,
): Promise<boolean> => {
  try {
    const raw = await runner.tryRun(["-C", dir, "config", "--list", "--show-scope", "-z"]);
    if (raw !== null) {
      const tokens = raw.split("\0");
      for (let i = 0; i < tokens.length - 1; i += 2) {
        const scope = tokens[i]!;
        const pair = tokens[i + 1]!;
        if (scope !== "local" && scope !== "worktree") continue;
        const newlineIdx = pair.indexOf("\n");
        const key = (newlineIdx === -1 ? pair : pair.slice(0, newlineIdx)).toLowerCase();
        if (key.startsWith("credential.") || key.includes("extraheader")) {
          return true;
        }
      }
      return false;
    }
    const local = await runner.tryRun(["-C", dir, "config", "--local", "--list", "-z"]);
    const worktree = await runner.tryRun(["-C", dir, "config", "--worktree", "--list", "-z"]);
    if (local === null && worktree === null) {
      return true;
    }
    const all = ((local ?? "") + "\0" + (worktree ?? "")).split("\0").filter(Boolean);
    return all.some((entry) => {
      const newlineIdx = entry.indexOf("\n");
      const key = (newlineIdx === -1 ? entry : entry.slice(0, newlineIdx)).toLowerCase();
      return key.startsWith("credential.") || key.includes("extraheader");
    });
  } catch {
    return true;
  }
};

export const resolveEffectiveOriginUrl = async (
  dir: string,
  runner = defaultGitRunner,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> => {
  const r = env ? createGitRunner(env) : runner;
  const raw = await r.tryRun(["-C", dir, "remote", "get-url", "origin"]);
  return raw ? raw.trim() : null;
};

export const verifyUrlUnchanged = async (
  url: string,
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    args?: string[];
    runner?: GitRunner;
  } = {},
): Promise<boolean> => {
  const { cwd, env, args = [] } = options;
  if (cwd && !existsSync(cwd)) return false;
  const cmd = [...args, "ls-remote", "--get-url", url];
  const fullArgs = cwd && existsSync(cwd) ? ["-C", cwd, ...cmd] : cmd;
  const runner = createGitRunner(env ?? gitEnv(), []);
  const result = await runner.tryRun(fullArgs);
  if (!result) return false;
  return result.trim() === url;
};
