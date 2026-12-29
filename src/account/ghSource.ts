import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isTenantHost } from "@purr/github-refs";

const execFileAsync = promisify(execFile);

/** The variables `gh` takes over a stored login, by what they say about which server they are for. */
const ENTERPRISE_VARIABLES = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
const GITHUB_COM_VARIABLES = ["GH_TOKEN", "GITHUB_TOKEN"];

/** The token variables that are not for `host`: any Enterprise one, and github.com's elsewhere. */
const withheldFrom = (host: string): string[] =>
  host === "github.com" ? ENTERPRISE_VARIABLES : [...ENTERPRISE_VARIABLES, ...GITHUB_COM_VARIABLES];

/**
 * `env` as `gh` is given it when asked about `host`: without the token variables that are not
 * for it. Names match in any case, as Windows reads them.
 */
export const ghEnv = (host: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const withheld = new Set(withheldFrom(host));
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !withheld.has(name.toUpperCase())),
  );
};

/**
 * The names (never the values) of the token variables set in `env` that `gh` would have used
 * for `host` and purr withholds: github.com's on a `ghe.com` tenant, the Enterprise ones on
 * any other server. None for github.com.
 */
export const ignoredTokenVariables = (
  host: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  if (host === "github.com") return [];
  const set = new Set(
    Object.entries(env)
      .filter(([, value]) => value)
      .map(([name]) => name.toUpperCase()),
  );
  const usedByGh = isTenantHost(host) ? GITHUB_COM_VARIABLES : ENTERPRISE_VARIABLES;
  return usedByGh.filter((name) => set.has(name));
};

/**
 * One `gh auth token` read. `ghAccount` pins the read to that gh account
 * (`--user`, gh ≥ 2.40); `null` reads gh's active account. The account module
 * decides what a failed pinned read falls back to. No time limit: gh may be waiting for
 * the user to unlock a keychain or keyring.
 */
export const readGhToken = async (
  host: string,
  ghAccount: string | null,
  opts?: { env?: NodeJS.ProcessEnv },
): Promise<string | null> => {
  const args = ["auth", "token", "--hostname", host];
  if (ghAccount !== null) args.push("--user", ghAccount);
  try {
    const { stdout } = await execFileAsync("gh", args, { env: ghEnv(host, opts?.env) });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
};

export interface GhAccountList {
  accounts: { name: string; active: boolean }[];
  /** false when this gh has no `--json` for `auth status` (too old to list or pin accounts) */
  supported: boolean;
  /** false when there is no `gh` to run at all */
  installed: boolean;
}

const isNotFound = (err: unknown): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";

const errorText = (err: unknown): string => {
  if (typeof err !== "object" || err === null) return "";
  const stderr = "stderr" in err ? err.stderr : undefined;
  const message = "message" in err ? err.message : undefined;
  return `${typeof stderr === "string" ? stderr : ""}\n${typeof message === "string" ? message : ""}`;
};

/** How long `gh auth status` may take: it checks each token with GitHub. */
export const GH_STATUS_TIMEOUT_MS = 5_000;

/**
 * gh's own accounts for `host`, from `gh auth status --hostname <host> --json hosts`.
 * A gh that does not answer within `timeoutMs` lists nothing.
 */
export const listGhAccounts = async (
  host: string,
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<GhAccountList> => {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "gh",
      ["auth", "status", "--hostname", host, "--json", "hosts"],
      { env: ghEnv(host, opts?.env), timeout: opts?.timeoutMs ?? GH_STATUS_TIMEOUT_MS },
    ));
  } catch (err) {
    if (isNotFound(err)) return { accounts: [], supported: true, installed: false };
    if (/unknown flag/i.test(errorText(err))) {
      return { accounts: [], supported: false, installed: true };
    }
    return { accounts: [], supported: true, installed: true };
  }
  return { accounts: parseGhAccounts(stdout, host), supported: true, installed: true };
};

export const parseGhAccounts = (stdout: string, host: string): GhAccountList["accounts"] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || !("hosts" in parsed)) return [];
  const hosts = parsed.hosts;
  if (typeof hosts !== "object" || hosts === null) return [];
  const entries: unknown = Object.entries(hosts).find(([name]) => name === host)?.[1];
  if (!Array.isArray(entries)) return [];
  const accounts: GhAccountList["accounts"] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const login = "login" in entry ? entry.login : undefined;
    const active = "active" in entry ? entry.active : undefined;
    if (typeof login !== "string" || login.length === 0) continue;
    accounts.push({ name: login, active: active === true });
  }
  return accounts;
};
