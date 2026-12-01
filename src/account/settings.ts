import type { Source } from "./account.ts";
import { createJsonFileStore } from "../jsonFileStore.ts";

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
 * The settings file, on the shared JSON file store: read again only when its stat signature
 * changes (identity membership is checked on every multi-identity PR request). A failed read
 * answers "auto" for that call alone, as before. `parse` reads the file's text (default
 * `JSON.parse`).
 */
export const fileSettingsStore = (
  path: string,
  options?: { parse?: (text: string) => unknown },
): SettingsStore =>
  createJsonFileStore<AccountSettingsData>(path, {
    decode: settingsFrom,
    empty: () => ({ mode: "auto" }),
    parse: options?.parse,
  });
