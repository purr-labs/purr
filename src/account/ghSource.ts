import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * One `gh auth token` read. `ghAccount` pins the read to that gh account
 * (`--user`, gh ≥ 2.40); `null` reads gh's active account. The account module
 * decides what a failed pinned read falls back to.
 */
export const readGhToken = async (
  host: string,
  ghAccount: string | null,
): Promise<string | null> => {
  const args = ["auth", "token", "--hostname", host];
  if (ghAccount !== null) args.push("--user", ghAccount);
  try {
    const { stdout } = await execFileAsync("gh", args);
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
  opts?: { timeoutMs?: number },
): Promise<GhAccountList> => {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "gh",
      ["auth", "status", "--hostname", host, "--json", "hosts"],
      { timeout: opts?.timeoutMs ?? GH_STATUS_TIMEOUT_MS },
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
