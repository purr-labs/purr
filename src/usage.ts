// src/usage.ts
// Usage telemetry for purr: reports install ID, the identity list (public
// handles and company signals), version, OS and arch once a day, and again
// when an identity is added, only after the user chooses to; four independent
// off switches; fail-closed state.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { UsagePayload as WireUsagePayload, UsageProspectivePayload } from "@purr/api-types";
import { PRIVACY_URL, USAGE_ENDPOINT } from "@purr/constants";
import {
  GITHUB_HOST,
  INTERNAL_HOST,
  IP_ADDRESS,
  MAX_REPORT_IDENTITIES,
  isEnterpriseShortcode,
  isGitHubLogin,
  isWireHost,
  usageIdentitySchema,
  type UsageIdentity,
  type UsageReport,
} from "@purr/usage-wire";

import type { Account, Principal } from "./account/account.ts";
import { selectHost } from "./account/hostSelection.ts";
import { accountSettingsPath, fileSettingsStore, type StoredIdentity } from "./account/settings.ts";
import { stateDir } from "./state.ts";
import { TLDS } from "./tlds.generated.ts";
import { VERSION } from "./version.ts";

export const DISCLOSURE_VERSION = 1;

/** Shown where an install id would go before one exists. A heartbeat mints
 * the id as it sends, so there is genuinely nothing truthful to display. */
export const UNASSIGNED_INSTALL_ID = "(assigned on first send)";
export const UNRESOLVED_HOST = "(unresolved)";

/**
 * The disclosure body: one owner, shared by every surface, so the words
 * cannot drift between the terminal, the dialog and PRIVACY.md.
 *
 * The call to action is NOT part of it, because it differs: the dialog has
 * buttons, and the terminal has no way to take an affirmative answer.
 */
export const NOTICE = `purr is free to use, including at work. To understand who uses it,
purr reports: the usernames of the github.com accounts you use with
it, from when you add one until you remove it, even while its sign-in
has expired; for GitHub Enterprise accounts, only which company they
belong to (the company's GitHub server, or its enterprise shortcode),
never the username; a random install ID, purr's version, and your OS.
It reports once a day, and when you add an account or switch servers.
It never sends repo names, PR contents, diffs, or file paths.`;

/** The notice as the terminal prints it: there is no link to click there. */
export const TERMINAL_NOTICE = `${NOTICE}\n\nDetails: ${PRIVACY_URL}`;

/**
 * What the terminal adds. Printing a notice is not consent -- nobody
 * agreed to anything by having text scroll past -- so terminal-only use
 * sends nothing until someone runs the command. The GUI can take an
 * affirmative answer through its buttons, so it needs no equivalent.
 */
export const CLI_ENABLE_HINT = `Nothing is sent from the terminal until you turn it on:
  purr telemetry on        (and \`purr telemetry off\` to stop again)`;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface UsageFile {
  version: 1;
  /**
   * Null until the first send mints one. Storing an identifier on someone's
   * machine before they have agreed to be identified is the thing ePrivacy
   * Art 5(3) is about, so there is nothing to store until consent exists.
   */
  installId: string | null;
  optOut: boolean;
  /** The disclosure the user has AGREED to. Gates sending. */
  noticeVersion: number;
  /**
   * When the notice was last DISPLAYED. Suppresses reprinting it on every
   * terminal invocation; deliberately not consent, and carries no
   * identifier of its own.
   */
  noticeShownAt: string | null;
  lastAttemptAt: string | null;
  /**
   * The identities the last claimed report carried. A new one is reported at
   * once rather than a day later: someone who presses OK before signing in
   * would otherwise stay unnamed until tomorrow, or forever if they quit.
   */
  reported: UsageIdentity[] | null;
}

export type HeartbeatOutcome =
  | "state-unreadable"
  | "opted-out"
  | "no-endpoint"
  | "locked"
  | "debounced"
  | "notice-shown"
  | "notice-not-shown"
  | "sent"
  | "retired"
  | "send-failed"
  | "error";

/** Everything has a default except where the identity comes from. */
export type HeartbeatOverrides = Partial<HeartbeatDeps> & Pick<HeartbeatDeps, "identities">;

export interface HeartbeatDeps {
  env: NodeJS.ProcessEnv;
  endpoint: string;
  now: () => Date;
  fetch: typeof fetch;
  /** Read at send time, so signing out or switching accounts takes effect at once. */
  identities: () => UsageIdentity[];
  showNotice: () => boolean;
  isTTY: boolean;
  version: string;
  os: UsageReport["os"];
  arch: UsageReport["arch"];
}

/**
 * The state directory, delegated to src/state.ts so the two cannot drift --
 * install.sh and install.ps1 already re-implement this path, and three
 * copies would be two too many.
 */
export const resolveStateDir = (env: NodeJS.ProcessEnv = process.env): string => stateDir(env);

export const usagePath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(resolveStateDir(env), "usage.json");

export const lockPath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(resolveStateDir(env), "usage.lock");

/** Never creates the file. "unreadable" is a parse/IO failure, not absence. */
export const readUsage = (
  env: NodeJS.ProcessEnv = process.env,
): UsageFile | null | "unreadable" => {
  const path = usagePath(env);
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return "unreadable";
    if (typeof parsed.version !== "number") return "unreadable";
    return {
      version: 1,
      installId: typeof parsed.installId === "string" ? parsed.installId : null,
      optOut: Boolean(parsed.optOut),
      noticeVersion: typeof parsed.noticeVersion === "number" ? parsed.noticeVersion : 0,
      noticeShownAt: typeof parsed.noticeShownAt === "string" ? parsed.noticeShownAt : null,
      lastAttemptAt: typeof parsed.lastAttemptAt === "string" ? parsed.lastAttemptAt : null,
      reported: parseReported(parsed.reported),
    };
  } catch (err: any) {
    if (err && err.code === "ENOENT") return null;
    return "unreadable";
  }
};

export const loadUsage = (env: NodeJS.ProcessEnv = process.env): UsageFile => {
  const current = readUsage(env);
  if (current && current !== "unreadable") {
    return current;
  }
  const dir = resolveStateDir(env);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const created: UsageFile = {
    version: 1,
    installId: null,
    optOut: false,
    noticeVersion: 0,
    noticeShownAt: null,
    lastAttemptAt: null,
    reported: null,
  };
  writeFileSync(usagePath(env), JSON.stringify(created, null, 2));
  return created;
};

export const optedOut = (state: UsageFile | null, env: NodeJS.ProcessEnv): boolean =>
  (state?.optOut ?? false) || env.PURR_TELEMETRY === "0" || env.DO_NOT_TRACK === "1" || "CI" in env; // presence, so CI="" counts too

interface LockData {
  token: string;
  startedAt: string;
}

const acquireLock = async (
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 500,
): Promise<{ token: string; path: string } | null> => {
  const token = randomUUID();
  const dir = resolveStateDir(env);
  const path = lockPath(env);
  const deadline = Date.now() + timeoutMs;

  try {
    await mkdir(dir, { recursive: true });
  } catch {
    return null;
  }

  while (Date.now() <= deadline) {
    try {
      const handle = await open(path, "wx");
      const lockData: LockData = {
        token,
        startedAt: new Date().toISOString(),
      };
      await handle.writeFile(JSON.stringify(lockData));
      await handle.close();
      return { token, path };
    } catch (err: any) {
      if (err?.code !== "EEXIST") {
        return null;
      }
    }

    let lockAge = 0;
    let staleToken: string | null = null;
    try {
      const text = await readFile(path, "utf8");
      const data: LockData = JSON.parse(text);
      staleToken = data.token;
      lockAge = Date.now() - Date.parse(data.startedAt);
    } catch {
      lockAge = 0;
    }

    if (lockAge >= 5000 && staleToken) {
      const stolenPath = `${path}.${token}`;
      try {
        await rename(path, stolenPath);
        let confirmed = false;
        try {
          const stolenText = await readFile(stolenPath, "utf8");
          const stolenData: LockData = JSON.parse(stolenText);
          if (stolenData.token === staleToken) {
            confirmed = true;
          }
        } catch {
          confirmed = false;
        }

        if (confirmed) {
          const ourLockData: LockData = {
            token,
            startedAt: new Date().toISOString(),
          };
          await writeFile(stolenPath, JSON.stringify(ourLockData));
          await rename(stolenPath, path);
          return { token, path };
        } else {
          if (!existsSync(path)) {
            try {
              await rename(stolenPath, path);
            } catch {
              await rm(stolenPath, { force: true });
            }
          } else {
            await rm(stolenPath, { force: true });
          }
        }
      } catch {
        // Retry
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  return null;
};

const releaseLock = async (lock: { token: string; path: string }): Promise<void> => {
  try {
    const text = await readFile(lock.path, "utf8");
    const data: LockData = JSON.parse(text);
    if (data.token === lock.token) {
      await rm(lock.path, { force: true });
    }
  } catch {
    // Already gone
  }
};

export type MutatorResult<V> = {
  verdict: V;
  next?: UsageFile;
};

export type UpdateUsageOutcome<V> =
  | { verdict: "locked" }
  | { verdict: "state-unreadable" }
  | { verdict: V; state: UsageFile };

export const updateUsage = async <V extends string>(
  mutator: (state: UsageFile) => MutatorResult<V>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UpdateUsageOutcome<V>> => {
  const lock = await acquireLock(env, 500);
  if (!lock) {
    return { verdict: "locked" };
  }

  try {
    const current = readUsage(env);
    if (current === "unreadable") {
      return { verdict: "state-unreadable" };
    }

    const state: UsageFile = current ?? {
      version: 1,
      installId: null,
      optOut: false,
      noticeVersion: 0,
      noticeShownAt: null,
      lastAttemptAt: null,
      reported: null,
    };

    const res = mutator(state);
    if (res.next) {
      const dir = resolveStateDir(env);
      await mkdir(dir, { recursive: true });
      await writeFile(usagePath(env), JSON.stringify(res.next, null, 2));
      return { verdict: res.verdict, state: res.next };
    }

    return { verdict: res.verdict, state };
  } finally {
    await releaseLock(lock);
  }
};

export const setOptOut = async (
  optOut: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UsageFile | null> => {
  const res = await updateUsage(
    (state) => ({
      verdict: "updated" as const,
      next: { ...state, optOut },
    }),
    env,
  );
  if (res.verdict === "updated") {
    if (!optOut) rearmHeartbeat(env);
    return res.state;
  }
  return null;
};

/**
 * Records that the notice was put on screen, so a terminal user is not shown
 * it on every invocation. Deliberately NOT consent: it does not touch
 * noticeVersion, so nothing becomes sendable, and it mints no install id.
 */
export const markNoticeShown = async (env: NodeJS.ProcessEnv = process.env): Promise<void> => {
  await updateUsage(
    (state) => ({
      verdict: "shown" as const,
      next: { ...state, noticeShownAt: new Date().toISOString() },
    }),
    env,
  );
};

export const recordDisclosure = async (
  surface: "cli" | "gui",
  env: NodeJS.ProcessEnv = process.env,
  isTTY = process.stderr.isTTY,
  options?: { optOut?: boolean },
): Promise<boolean> => {
  if (surface === "cli" && !isTTY) {
    return false;
  }
  const res = await updateUsage(
    (state) => ({
      verdict: "recorded" as const,
      next: {
        ...state,
        noticeVersion: DISCLOSURE_VERSION,
        ...(options?.optOut !== undefined ? { optOut: options.optOut } : {}),
      },
    }),
    env,
  );
  if (res.verdict === "recorded") {
    if (!options?.optOut) rearmHeartbeat(env);
    return true;
  }
  return false;
};

/**
 * Classifies a host into a telemetry-safe string following spec §2.3.
 * Total: every input host maps to a value accepted by the endpoint's wire grammar.
 */
export const classifyHost = (host: string): string => {
  let h = host.trim().toLowerCase();

  // 1. Remove a :port suffix, then one trailing dot.
  const colonIndex = h.indexOf(":");
  if (colonIndex !== -1) {
    h = h.slice(0, colonIndex);
  }
  if (h.endsWith(".")) {
    h = h.slice(0, -1);
  }

  // 2. github.com, or any *.github.com -> "github.com".
  if (h === "github.com" || h.endsWith(".github.com")) {
    return "github.com";
  }

  // 3. Every dot-separated label one or more digits (10.0.0.5, 999.1.1.1, 1.2.3) -> "IP_ADDRESS".
  const labels = h.split(".");
  if (labels.length > 0 && labels.every((label) => /^\d+$/.test(label))) {
    return IP_ADDRESS;
  }

  // 4. Fewer than two labels, or a last label that is not a delegated
  //    top-level domain in IANA's list (ghe.acme, git.k8s, ghe.internal,
  //    git.corp.local), or arpa -> "INTERNAL_HOST".
  if (labels.length < 2) {
    return INTERNAL_HOST;
  }
  const lastLabel = labels[labels.length - 1]!;
  if (lastLabel === "arpa" || !TLDS.has(lastLabel)) {
    return INTERNAL_HOST;
  }

  // 5. Fails the wire grammar (§4.5: empty labels, leading or trailing hyphens,
  //    labels over 63 or a total over 253 characters) -> "INTERNAL_HOST".
  if (!isWireHost(h)) {
    return INTERNAL_HOST;
  }

  // 6. Otherwise the hostname as configured.
  return h;
};

/**
 * One report entry from a host already in wire form (see classifyHost) and the
 * account's login on it. Only github.com carries a name: a public handle, or
 * for an Enterprise Managed User (`<idp>_<shortcode>`) the company shortcode
 * and never the handle. A login that fits neither reduces to the host alone.
 */
const entryFor = (wireHost: string, login: string | null): UsageIdentity => {
  const anonymous: UsageIdentity = {
    provider: "github",
    host: wireHost,
    handle: null,
    company: null,
  };
  if (wireHost !== GITHUB_HOST || login === null) return anonymous;
  if (login.includes("_")) {
    const code = login.slice(login.lastIndexOf("_") + 1).toLowerCase();
    return isEnterpriseShortcode(code) ? { ...anonymous, company: code } : anonymous;
  }
  return isGitHubLogin(login) ? { ...anonymous, handle: login } : anonymous;
};

/**
 * The entry for an account on `host`. Naming requires the raw host to be
 * exactly github.com, as before: a `*.github.com` host classifies to
 * github.com but is another namespace and is never named.
 */
export const usageIdentity = (host: string, login: string | null): UsageIdentity =>
  entryFor(classifyHost(host), host === GITHUB_HOST ? login : null);

/** An entry's identity for comparison; GitHub's names are case-insensitive. */
const entryKey = (entry: UsageIdentity): string =>
  JSON.stringify([entry.provider, entry.host, entry.handle?.toLowerCase(), entry.company]);

/**
 * The entries of `lists`, one list per host, as one report carries them:
 * identical entries once, at most MAX_REPORT_IDENTITIES. Every list's first
 * comes before any list's second, so a long list costs no other host its
 * place.
 */
export const joinReported = (lists: readonly (readonly UsageIdentity[])[]): UsageIdentity[] => {
  const seen = new Set<string>();
  const longest = Math.max(0, ...lists.map((list) => list.length));
  const inTurn = Array.from({ length: longest }, (_, at) =>
    lists.flatMap((list) => list.slice(at, at + 1)),
  ).flat();
  const unique = inTurn.filter((entry) => {
    const key = entryKey(entry);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.slice(0, MAX_REPORT_IDENTITIES);
};

/**
 * What a report names of one host: one entry per stored identity, the signed-in
 * one first (added when it is not stored, as with a legacy gh install), as
 * `joinReported` limits them. Nothing stored and nobody
 * signed in reports the host alone.
 */
export const reportIdentities = (
  host: string,
  stored: readonly Pick<StoredIdentity, "userId" | "login">[],
  principal: Principal | null,
): UsageIdentity[] => {
  const entries = stored.map((identity) => ({
    userId: identity.userId,
    entry: usageIdentity(host, identity.login),
  }));
  let ordered = entries.map((e) => e.entry);
  if (principal !== null) {
    const entry = usageIdentity(host, principal.login);
    const rest = entries.filter((e) => e.userId !== principal.userId).map((e) => e.entry);
    ordered = [entry, ...rest];
  }
  if (ordered.length === 0) ordered = [usageIdentity(host, null)];
  return joinReported([ordered]);
};

/**
 * The list a report from this account would carry now. The stored identities decide who is
 * named: the signed-in user only orders them, and is added only for a legacy install whose
 * entry is not written yet. One removed elsewhere is not named, even while this process
 * still holds its sign-in. Reads no credential and asks GitHub nothing.
 */
export const accountIdentities = (
  account: Pick<Account, "state" | "host" | "identities" | "legacyUnrecorded">,
): UsageIdentity[] => {
  const state = account.state();
  const stored = account.identities();
  const principal = state.kind === "signed-in" ? state.principal : null;
  const named =
    principal !== null &&
    (stored.some((i) => i.userId === principal.userId) || account.legacyUnrecorded())
      ? principal
      : null;
  return reportIdentities(account.host().host, stored, named);
};

/** What a report reads of an account. */
export type ReportedAccount = Pick<
  Account,
  "onChange" | "state" | "host" | "identities" | "legacyUnrecorded"
>;

/**
 * What a report of several `hosts` names, for whoever sends or shows it. Each is `read` by
 * itself: one that throws is logged under its name and left out, and only when all the `configured`
 * ones threw is that the caller's to deal with. The only one configured fails as the caller's.
 * `hosts` are those there are to read, maybe not yet all of the `configured`.
 */
export const readReported = <T>(
  hosts: readonly T[],
  read: (host: T) => UsageIdentity[],
  nameOf: (host: T) => string,
  configured: number = hosts.length,
): UsageIdentity[] => {
  const [only] = hosts;
  if (only !== undefined && configured === 1) return read(only);
  const failures: unknown[] = [];
  const lists = hosts.flatMap((host) => {
    try {
      return [read(host)];
    } catch (error) {
      failures.push(error);
      console.error("purr: %s could not name its accounts", nameOf(host), error);
      return [];
    }
  });
  if (lists.length === 0 && failures.length === configured) {
    throw failures[0] ?? new Error("no host names an account");
  }
  return joinReported(lists);
};

/** `account`'s host for a log line, which must not fail in its turn. */
const loggedHost = (account: ReportedAccount): string => {
  try {
    return account.host().host;
  } catch {
    return "a host";
  }
};

/** The list a report from every host's account would carry now (`readReported`). */
export const accountsIdentities = (accounts: readonly ReportedAccount[]): UsageIdentity[] =>
  readReported(accounts, accountIdentities, loggedHost);

const currentOs = (): UsageReport["os"] => {
  switch (process.platform) {
    case "darwin":
    case "linux":
    case "win32":
    case "freebsd":
    case "openbsd":
      return process.platform;
    default:
      return "other";
  }
};

const currentArch = (): UsageReport["arch"] => {
  switch (process.arch) {
    case "arm64":
    case "x64":
    case "ia32":
    case "arm":
    case "ppc64":
    case "s390x":
      return process.arch;
    default:
      return "other";
  }
};

const defaults = (): Omit<HeartbeatDeps, "identities"> => ({
  env: process.env,
  endpoint: process.env.PURR_USAGE_ENDPOINT ?? USAGE_ENDPOINT,
  now: () => new Date(),
  fetch: globalThis.fetch,
  showNotice: () => {
    if (!process.stderr.isTTY) return false;
    // Display only. recordDisclosure is NOT called: printing text is not an
    // affirmative act, and treating it as one would mean storing an
    // identifier and sending a username on the strength of scrollback.
    const seen = readUsage(process.env);
    if (seen !== null && seen !== "unreadable" && seen.noticeShownAt) return false;
    process.stderr.write(`${TERMINAL_NOTICE}\n\n${CLI_ENABLE_HINT}\n`);
    void markNoticeShown(process.env);
    return true;
  },
  isTTY: process.stderr.isTTY,
  version: VERSION,
  os: currentOs(),
  arch: currentArch(),
});

const parseEntries = (value: unknown): UsageIdentity[] | null => {
  if (!Array.isArray(value) || value.length === 0) return null;
  const entries: UsageIdentity[] = [];
  for (const item of value) {
    const parsed = usageIdentitySchema.safeParse(item);
    if (!parsed.success) return null;
    entries.push(parsed.data);
  }
  return entries;
};

/**
 * The last report as stored: the identity list, or the single `{ login, host }`
 * an earlier build wrote. The old host was already classified when it was
 * written, so it stays as it is whenever it is a wire host (the two sentinels
 * included); re-classifying would turn IP_ADDRESS into INTERNAL_HOST and read
 * as a new host at launch. Only the login rule runs, so an old EMU login
 * becomes its shortcode. Anything else reads as nothing reported.
 */
const parseReported = (value: unknown): UsageIdentity[] | null => {
  if (Array.isArray(value)) return parseEntries(value);
  if (typeof value !== "object" || value === null) return null;
  const login = "login" in value ? value.login : undefined;
  const host = "host" in value ? value.host : undefined;
  if (typeof host !== "string") return null;
  if (login !== null && typeof login !== "string") return null;
  return [entryFor(isWireHost(host) ? host : classifyHost(host), login)];
};

const isAnonymous = (entry: UsageIdentity): boolean =>
  entry.handle === null && entry.company === null;

/**
 * Whether the list holds an identity the last report did not carry: another
 * host, or a handle or company other than those reported there. An anonymous
 * entry on a reported host is not news, and neither is a removal, so signing
 * out, or a self-hosted account switch, sends nothing. A state written before
 * identities were recorded has nothing to compare with.
 */
export const isNewIdentity = (
  current: readonly UsageIdentity[],
  reported: readonly UsageIdentity[] | null,
): boolean => {
  if (reported === null) return false;
  const covered = (entry: UsageIdentity): boolean =>
    reported.some(
      (r) =>
        r.provider === entry.provider &&
        r.host === entry.host &&
        (isAnonymous(entry) ||
          (r.handle?.toLowerCase() === entry.handle?.toLowerCase() && r.company === entry.company)),
    );
  return !current.every(covered);
};

/** The same set of entries, in any order. */
export const sameIdentities = (
  a: readonly UsageIdentity[] | null,
  b: readonly UsageIdentity[] | null,
): boolean => {
  if (a === null || b === null) return false;
  const keys = new Set(a.map(entryKey));
  return keys.size === new Set(b.map(entryKey)).size && b.every((e) => keys.has(entryKey(e)));
};

/**
 * Reports again when one of the hosts' `accounts` changes (sign-in, switch),
 * through the same heartbeat and so the same consent, opt-out and endpoint
 * gates. A report carries every account's identities, whichever changed. A
 * long-lived surface calls this once; it returns the unsubscribe.
 */
export const reportOnAccountChange = (
  accounts: readonly ReportedAccount[],
  overrides: Partial<HeartbeatDeps> = {},
): (() => void) => {
  const identities = (): UsageIdentity[] => accountsIdentities(accounts);
  const stops = accounts.map((account) => ({
    account,
    stop: account.onChange(() => void heartbeat({ ...overrides, identities })),
  }));
  return () => {
    for (const { account, stop } of stops) {
      try {
        stop();
      } catch (error) {
        console.error("purr: %s's account is still followed", loggedHost(account), error);
      }
    }
  };
};

/** The list a report would carry now; never throws. */
const readIdentities = (deps: HeartbeatDeps): UsageIdentity[] => {
  try {
    return deps.identities();
  } catch {
    return [usageIdentity(INTERNAL_HOST, null)];
  }
};

/**
 * Never rejects: callers fire it and forget it (timers, account changes),
 * so a failure writing the state file must end here, not as an unhandled
 * rejection inside the account's transition.
 */
export const heartbeat = async (overrides: HeartbeatOverrides): Promise<HeartbeatOutcome> => {
  try {
    return await runHeartbeat({ ...defaults(), ...overrides });
  } catch {
    return "error";
  }
};

const runHeartbeat = async (deps: HeartbeatDeps): Promise<HeartbeatOutcome> => {
  // Read once, before the claim: the claim compares it with the last report,
  // and the payload must carry the same identity the claim decided on.
  const identities = readIdentities(deps);
  let previouslyReported: UsageIdentity[] | null = null;

  // 1. Cheap rejection BEFORE touching the filesystem, so an opted-out
  // machine never gets a state file or an install ID.
  const first = readUsage(deps.env);
  if (first === "unreadable") return "state-unreadable";
  if (optedOut(first, deps.env)) return "opted-out";
  if (!deps.endpoint) return "no-endpoint";

  // 2. One locked decision: create-if-absent, re-check consent against the
  // state we just read under the lock, check disclosure, check the
  // debounce, and claim the window by stamping -- all atomically.
  // Re-checking matters: between step 1 and here, Settings may have
  // written optOut, and the step-1 read would authorise a send that the
  // user has just forbidden.
  const claim = await updateUsage((state) => {
    if (optedOut(state, deps.env)) return { verdict: "opted-out" as const };
    if ((state.noticeVersion ?? 0) < DISCLOSURE_VERSION) {
      return { verdict: "needs-notice" as const };
    }
    const lastAttempt = state.lastAttemptAt ? Date.parse(state.lastAttemptAt) : 0;
    if (deps.now().getTime() - lastAttempt < DAY_MS && !isNewIdentity(identities, state.reported)) {
      return { verdict: "debounced" as const };
    }
    previouslyReported = state.reported;
    return {
      verdict: "claimed" as const,
      // The id is minted here, at the first send, not when the file appears:
      // before consent there is nothing to identify and nothing to store.
      next: {
        ...state,
        installId: state.installId ?? randomUUID(),
        lastAttemptAt: deps.now().toISOString(),
        reported: identities,
      },
    };
  }, deps.env);

  if (claim.verdict === "needs-notice") {
    // Non-TTY CLI: no record, no send -- and it must stay that way on
    // every later invocation too, never talking itself into disclosed.
    return deps.showNotice() ? "notice-shown" : "notice-not-shown";
  }
  if (claim.verdict !== "claimed") return claim.verdict;

  // 3. Send.
  const sendStart = Date.now();

  // A report that never arrived must not count as reported: restore the
  // previous list, so the next chance (an account change, a restart,
  // the next CLI command) sends this one again. lastAttemptAt stays, so the
  // daily debounce still protects the endpoint.
  const failed = async (): Promise<HeartbeatOutcome> => {
    await updateUsage(
      (state) =>
        sameIdentities(state.reported, identities)
          ? { verdict: "restored" as const, next: { ...state, reported: previouslyReported } }
          : { verdict: "kept" as const },
      deps.env,
    );
    return "send-failed";
  };

  if (!deps.endpoint.startsWith("https://")) {
    return failed();
  }

  const elapsed = Date.now() - sendStart;
  const remainingBudget = Math.max(1, 2000 - elapsed);

  // Minted at claim time above; narrowed rather than asserted.
  const installId = claim.state.installId;
  if (installId === null) return "state-unreadable";

  const dispatched = readIdentities(deps);
  const payload: UsageReport = {
    installId,
    version: deps.version,
    os: deps.os,
    arch: deps.arch,
    // Read again here, after the lock wait: an identity removed meanwhile is not sent.
    identities: dispatched,
  };

  try {
    const res = await deps.fetch(deps.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(remainingBudget),
    });

    if (res.status === 410) {
      await setOptOut(true, deps.env);
      return "retired";
    }

    if (res.ok) {
      // The claim recorded the list read before the wait; what was delivered is what was sent.
      if (!sameIdentities(dispatched, identities)) {
        await updateUsage(
          (state) =>
            sameIdentities(state.reported, identities)
              ? { verdict: "revised" as const, next: { ...state, reported: dispatched } }
              : { verdict: "kept" as const },
          deps.env,
        );
      }
      return "sent";
    }
    return await failed();
  } catch {
    return await failed();
  }
};

/** The stored state, or null when absent OR unreadable -- callers that must
 * distinguish the two use readUsage directly. Collapses a ternary that
 * otherwise appears a dozen times. */
const storedFile = (env: NodeJS.ProcessEnv): UsageFile | null => {
  const file = readUsage(env);
  return file === "unreadable" ? null : file;
};

/** The one entry shown when the environment names no usable host (display only, never sent). */
const unresolvedIdentity = (): UsageIdentity => ({
  provider: "github",
  host: UNRESOLVED_HOST,
  handle: null,
  company: null,
});

/**
 * What `purr telemetry` would report with no account built: the stored
 * identities of the host the environment selects, read from settings.json
 * with no write, no keychain and no network. A legacy gh sign-in that is not
 * stored yet shows as the host alone until an account runs.
 */
export const prospectiveIdentities = (env: NodeJS.ProcessEnv = process.env): UsageIdentity[] => {
  const selection = selectHost({ env: { GH_HOST: env.GH_HOST, GH_REPO: env.GH_REPO } });
  if ("error" in selection) return [unresolvedIdentity()];
  const stored = fileSettingsStore(accountSettingsPath(selection.host, env)).get().identities ?? [];
  return reportIdentities(selection.host, stored, null);
};

/** The report's fields as the terminal and Settings show them before anything is sent. */
export const usagePayload = (
  env: NodeJS.ProcessEnv = process.env,
  identities?: UsageIdentity[],
): UsageProspectivePayload => ({
  installId: storedFile(env)?.installId ?? UNASSIGNED_INSTALL_ID,
  version: VERSION,
  os: currentOs(),
  arch: currentArch(),
  identities: identities ?? prospectiveIdentities(env),
});

export const telemetryOffReason = (
  file: UsageFile | null | "unreadable",
  env: NodeJS.ProcessEnv = process.env,
): string | null => {
  if ("CI" in env) {
    return "off because CI is set";
  }
  if (env.DO_NOT_TRACK === "1") {
    return "off because DO_NOT_TRACK is set";
  }
  if (env.PURR_TELEMETRY === "0") {
    return "off because PURR_TELEMETRY=0 is set";
  }
  if (file && file !== "unreadable" && file.optOut) {
    return "off because you turned it off";
  }
  if (file === "unreadable") {
    return "off because state file is unreadable";
  }
  // Not an opt-out, but it is still "nothing will be sent", and a status
  // line that said "enabled" here would be telling the user something
  // untrue about their own machine.
  if ((file?.noticeVersion ?? 0) < DISCLOSURE_VERSION) {
    return "not sending yet — nobody has accepted the notice (`purr telemetry on`)";
  }
  return null;
};

/** Whether a heartbeat would actually go out, which is what any status
 * display should report -- opt-out and the disclosure gate both stop it. */
export const wouldSend = (
  file: UsageFile | null | "unreadable",
  env: NodeJS.ProcessEnv = process.env,
): boolean => telemetryOffReason(file, env) === null;

export const formatTelemetryStatus = (env: NodeJS.ProcessEnv = process.env): string => {
  // readUsage, not storedFile: the "unreadable" case has its own reason
  // string, and collapsing it to null here would report the wrong one.
  const file = readUsage(env);
  const stored = file === "unreadable" ? null : file;
  const reason = telemetryOffReason(file, env) ?? "telemetry is on";
  const isOff = !wouldSend(file, env);

  const installId = stored?.installId ?? UNASSIGNED_INSTALL_ID;
  const lastAttempt = stored?.lastAttemptAt ?? "never";

  // The same builder the API serves, so the terminal and Settings can never
  // disagree about what would be sent.
  const payload = usagePayload(env);

  return [
    `status: ${isOff ? "disabled" : "enabled"} (${reason})`,
    `install id: ${installId}`,
    `last attempted: ${lastAttempt}`,
    `prospective payload: ${JSON.stringify(payload, null, 2)}`,
  ].join("\n");
};

export const getUsagePayload = (
  env: NodeJS.ProcessEnv = process.env,
  identities?: UsageIdentity[],
): WireUsagePayload => {
  // readUsage, not storedFile: "unreadable" carries its own reason string.
  const file = readUsage(env);
  const stored = file === "unreadable" ? null : file;
  const endpoint = env.PURR_USAGE_ENDPOINT ?? USAGE_ENDPOINT;
  return {
    optOut: stored?.optOut ?? false,
    effective: {
      off: !wouldSend(file, env),
      reason: telemetryOffReason(file, env),
    },
    installId: stored?.installId ?? null,
    endpoint,
    // Its own field, not derived from `effective`: until the notice is
    // accepted nothing is sent, so `effective.off` is true in exactly the
    // state the dialog exists for. Never due for an unreadable file, an
    // opt-out, or a build with nowhere to send to.
    noticeDue:
      file !== "unreadable" &&
      !optedOut(stored, env) &&
      endpoint !== "" &&
      (stored?.noticeVersion ?? 0) < DISCLOSURE_VERSION,
    lastAttemptAt: stored?.lastAttemptAt ?? null,
    noticeVersion: stored?.noticeVersion ?? 0,
    disclosureVersion: DISCLOSURE_VERSION,
    payload: usagePayload(env, identities),
    notice: NOTICE,
    privacyUrl: PRIVACY_URL,
  };
};

let scheduledTimer: ReturnType<typeof setTimeout> | null = null;
/** What a long-lived surface armed the timer with, so consent changes can re-arm it. */
let armedWith: HeartbeatOverrides | null = null;
/** Bumped by disarm, so a heartbeat already in flight does not re-arm after it. */
let armEpoch = 0;

/**
 * Re-arms the timer after consent changes, with the username source the
 * surface armed it with. A short-lived CLI process never arms one -- its
 * heartbeat runs once after the command -- so this does nothing there.
 */
const rearmHeartbeat = (env: NodeJS.ProcessEnv): void => {
  if (armedWith) scheduleHeartbeat({ ...armedWith, env });
};

/** Stops the timer and forgets what armed it: a server shutting down, or a test. */
export const disarmHeartbeat = (): void => {
  if (scheduledTimer) clearTimeout(scheduledTimer);
  scheduledTimer = null;
  armedWith = null;
  armEpoch++;
};

/**
 * Arms the daily timer and, when called by a surface (startup, a consent
 * change), reports at once if one is due. The timer's own re-arm passes
 * `immediate: false`: an immediate check there would retry a failed
 * new-identity report in a tight loop, since a failure leaves the identity
 * unreported and so "new" again.
 */
export const scheduleHeartbeat = (
  overrides: HeartbeatOverrides,
  { immediate = true }: { immediate?: boolean } = {},
): ReturnType<typeof setTimeout> | null => {
  if (scheduledTimer) {
    clearTimeout(scheduledTimer);
    scheduledTimer = null;
  }

  armedWith = overrides;
  const deps: HeartbeatDeps = { ...defaults(), ...overrides };
  const state = readUsage(deps.env);

  if (state === "unreadable" || optedOut(state, deps.env)) {
    return null;
  }
  if ((state?.noticeVersion ?? 0) < DISCLOSURE_VERSION) {
    return null;
  }
  if (!deps.endpoint) {
    return null;
  }

  const nowMs = deps.now().getTime();
  const lastAttemptMs = state?.lastAttemptAt ? Date.parse(state.lastAttemptAt) : 0;
  const dueTime = lastAttemptMs + DAY_MS;
  const delay = Math.max(60_000, dueTime - nowMs);

  const epoch = armEpoch;
  const armNext = () => {
    if (epoch === armEpoch) scheduleHeartbeat(deps, { immediate: false });
  };

  scheduledTimer = setTimeout(() => {
    void heartbeat(deps).then(() => armNext());
  }, delay);

  scheduledTimer.unref?.();

  // At once if overdue, on the first run, or when the identity is new since
  // the last report: an account signed in or a server switched while purr
  // was closed is only ever seen here, at startup.
  if (
    immediate &&
    (lastAttemptMs === 0 ||
      nowMs - lastAttemptMs >= DAY_MS ||
      isNewIdentity(readIdentities(deps), state?.reported ?? null))
  ) {
    void heartbeat(deps).then(() => armNext());
  }

  return scheduledTimer;
};
