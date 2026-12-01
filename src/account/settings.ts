import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Source } from "./account.ts";

export type AccountMode = "auto" | { source: Source } | "signed-out";

export const sourceOf = (mode: AccountMode): Source | null => {
  if (mode === "signed-out") return null;
  if (mode === "auto") return "gh";
  return mode.source;
};

export interface StoredIdentity {
  userId: string;
  login: string; // GitHub login last verified
  ghAccount?: string; // gh's account name, when source is "gh"
  source: Source;
  confirmed: boolean;
  addedAt: string; // ISO
  /**
   * ISO time the stored credential was last replaced, with a random suffix so two
   * replacements never compare equal; absent on older entries.
   */
  credentialAt?: string;
}

export interface AccountSettingsData {
  mode: AccountMode;
  activeUserId?: string;
  identities?: StoredIdentity[];
}

/** Inserts or replaces by userId. Returns the previous entry when one was replaced. */
export function upsertIdentity(
  data: AccountSettingsData,
  identity: StoredIdentity,
): { data: AccountSettingsData; replaced: StoredIdentity | null } {
  const list = data.identities ?? [];
  const index = list.findIndex((i) => i.userId === identity.userId);
  if (index < 0) return { data: { ...data, identities: [...list, identity] }, replaced: null };
  const replaced = list[index] ?? null;
  const next = list.map((i, at) =>
    at === index ? { ...identity, addedAt: replaced?.addedAt ?? identity.addedAt } : i,
  );
  return { data: { ...data, identities: next }, replaced };
}

/** Makes userId active: mode {source}, activeUserId. Throws if unknown. */
export function setActive(data: AccountSettingsData, userId: string): AccountSettingsData {
  const found = data.identities?.find((i) => i.userId === userId);
  if (!found) throw new Error(`Unknown identity ${userId}`);
  return { ...data, mode: { source: found.source }, activeUserId: userId };
}

/** Removes userId only (the account decides what becomes active). */
export function withoutIdentity(data: AccountSettingsData, userId: string): AccountSettingsData {
  return { ...data, identities: (data.identities ?? []).filter((i) => i.userId !== userId) };
}

/** Most recently added identity other than userId, or null. */
export function nextAfter(data: AccountSettingsData, userId: string): StoredIdentity | null {
  let best: StoredIdentity | null = null;
  for (const i of data.identities ?? []) {
    if (i.userId === userId) continue;
    if (best === null || i.addedAt >= best.addedAt) best = i;
  }
  return best;
}

export function activeIdentity(data: AccountSettingsData): StoredIdentity | null {
  if (data.activeUserId === undefined) return null;
  return data.identities?.find((i) => i.userId === data.activeUserId) ?? null;
}

export interface SettingsStore {
  get(): AccountSettingsData;
  set(data: AccountSettingsData): void;
}

function isValidSource(s: unknown): s is Source {
  return s === "gh" || s === "app" || s === "token";
}

function isValidMode(m: unknown): m is AccountMode {
  if (m === "auto" || m === "signed-out") return true;
  if (typeof m === "object" && m !== null && "source" in m && isValidSource(m.source)) {
    return true;
  }
  return false;
}

function isStoredIdentity(v: unknown): v is StoredIdentity {
  if (typeof v !== "object" || v === null) return false;
  const { userId, login, source, confirmed, addedAt } = v as Partial<Record<string, unknown>>;
  const ghAccount = "ghAccount" in v ? v.ghAccount : undefined;
  const credentialAt = "credentialAt" in v ? v.credentialAt : undefined;
  return (
    typeof userId === "string" &&
    typeof login === "string" &&
    isValidSource(source) &&
    typeof confirmed === "boolean" &&
    typeof addedAt === "string" &&
    (ghAccount === undefined || typeof ghAccount === "string") &&
    (credentialAt === undefined || typeof credentialAt === "string")
  );
}

export const createInMemorySettingsStore = (
  initial?: Partial<AccountSettingsData>,
): SettingsStore => {
  let data: AccountSettingsData = {
    mode: initial?.mode ?? "auto",
    activeUserId: initial?.activeUserId,
    ...(initial?.identities ? { identities: initial.identities } : {}),
  };
  return {
    get(): AccountSettingsData {
      return { ...data };
    },
    set(next: AccountSettingsData): void {
      data = { ...next };
    },
  };
};

/** Settings from parsed file contents; anything unusable reads as "auto". */
const settingsFrom = (parsed: unknown): AccountSettingsData => {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { mode: "auto" };
  }
  const mode = "mode" in parsed && isValidMode(parsed.mode) ? parsed.mode : "auto";
  const activeUserId =
    "activeUserId" in parsed && typeof parsed.activeUserId === "string"
      ? parsed.activeUserId
      : undefined;
  const identities =
    "identities" in parsed && Array.isArray(parsed.identities)
      ? parsed.identities.filter(isStoredIdentity)
      : undefined;
  return identities ? { mode, activeUserId, identities } : { mode, activeUserId };
};

/**
 * The file's version: its stat signature and inode; "missing" when it does not exist; null
 * when the stat failed for another reason, so nothing may be memoized.
 */
const versionOf = (path: string): { signature: string; ino: bigint } | "missing" | null => {
  try {
    const s = statSync(path, { bigint: true });
    return { signature: `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, ino: s.ino };
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : null;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : null;
  }
};

/**
 * The settings file, read again only when its stat signature changes. Identity membership
 * is checked on every multi-identity PR request, and another purr process can rewrite the
 * file at any time, so neither an in-process cache nor a TTL would be correct: a stat is.
 * Not `fs.watch`: its events arrive late and differ by platform, so reads would go stale.
 * Only a successful read or a missing file is memoized; a failed read answers "auto" for
 * that call alone, as before. `parse` reads the file's text (default `JSON.parse`).
 */
export const fileSettingsStore = (
  path: string,
  options?: { parse?: (text: string) => unknown },
): SettingsStore => {
  const parse = options?.parse ?? JSON.parse;
  let memo: { signature: string; data: AccountSettingsData } | null = null;

  /** The file's settings; null when it could not be read or parsed. */
  const read = (): AccountSettingsData | null => {
    try {
      return settingsFrom(parse(readFileSync(path, "utf8")));
    } catch {
      return null;
    }
  };

  return {
    get(): AccountSettingsData {
      const version = versionOf(path);
      const signature = version === "missing" ? "missing" : (version?.signature ?? null);
      if (signature === null || memo?.signature !== signature) {
        const data: AccountSettingsData | null = version === "missing" ? { mode: "auto" } : read();
        if (signature === null || data === null) {
          memo = null;
          return data ?? { mode: "auto" };
        }
        memo = { signature, data };
      }
      // A copy: no caller can change what the next get returns.
      return structuredClone(memo.data);
    },
    set(data: AccountSettingsData): void {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmpPath = join(dir, `.tmp-${randomUUID()}`);
      const text = JSON.stringify(data, null, 2);
      writeFileSync(tmpPath, text, { mode: 0o600 });
      let written: bigint;
      try {
        written = statSync(tmpPath, { bigint: true }).ino;
        renameSync(tmpPath, path);
      } catch (err) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
      // What was written, as a read would see it, without reading the file back. Another
      // writer may hold a different lock (keychain vs file fallback), so the version counts
      // only when its inode is still this write's; otherwise the next get reads the file.
      const version = versionOf(path);
      memo =
        version !== null && version !== "missing" && version.ino === written
          ? { signature: version.signature, data: settingsFrom(JSON.parse(text)) }
          : null;
    },
  };
};
