import {
  IDENTITY_TONES,
  isIdentityTone,
  MAX_IDENTITY_LABEL_LENGTH,
  type IdentityTone,
} from "@purr/api-types";
import type { Source } from "./account.ts";
import { storageRoot } from "../hostStorage.ts";
import { createJsonFileStore, type JsonFileRead } from "../jsonFileStore.ts";
import { join } from "node:path";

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
  /** Stable dot tone from IDENTITY_TONES; assigned on insert and preserved across edits/removals. */
  color: IdentityTone;
  /** Optional short user-configured label (trimmed non-empty, <= MAX_IDENTITY_LABEL_LENGTH). */
  label?: string;
  /**
   * ISO time the stored credential was last replaced, with a random suffix so two
   * replacements never compare equal; absent on older entries.
   */
  credentialAt?: string;
}

export type StoredIdentityInput = Omit<StoredIdentity, "color"> & { color?: IdentityTone };

export interface AccountSettingsData {
  mode: AccountMode;
  activeUserId?: string;
  identities?: StoredIdentity[];
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes a user-supplied identity label.
 * Returns `undefined` when cleared (null/empty), or throws if invalid.
 */
export function normalizeIdentityLabel(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  if (hasControlChar(raw)) {
    throw new Error("Identity label must not contain control characters");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > MAX_IDENTITY_LABEL_LENGTH) {
    throw new Error(`Identity label must be at most ${MAX_IDENTITY_LABEL_LENGTH} characters`);
  }
  return trimmed;
}

/** Deterministically picks the first unused tone in IDENTITY_TONES, cycling when all 6 are taken. */
export function nextIdentityColor(existing: readonly { color?: IdentityTone }[]): IdentityTone {
  const used = new Set<IdentityTone>();
  for (const item of existing) {
    if (item.color !== undefined && isIdentityTone(item.color)) used.add(item.color);
  }
  const unused = IDENTITY_TONES.find((tone) => !used.has(tone));
  return unused ?? IDENTITY_TONES[existing.length % IDENTITY_TONES.length]!;
}

/** Inserts or replaces by userId. Returns the previous entry when one was replaced. */
export function upsertIdentity(
  data: AccountSettingsData,
  identity: StoredIdentityInput,
): { data: AccountSettingsData; replaced: StoredIdentity | null } {
  const list = data.identities ?? [];
  const index = list.findIndex((i) => i.userId === identity.userId);
  if (index < 0) {
    const color =
      identity.color !== undefined && isIdentityTone(identity.color)
        ? identity.color
        : nextIdentityColor(list);
    const created: StoredIdentity = {
      ...identity,
      color,
    };
    if (created.label === undefined) delete created.label;
    return { data: { ...data, identities: [...list, created] }, replaced: null };
  }
  const replaced = list[index]!;
  const color =
    identity.color !== undefined && isIdentityTone(identity.color)
      ? identity.color
      : replaced.color;
  const label = "label" in identity ? identity.label : replaced.label;
  const updated: StoredIdentity = {
    ...identity,
    addedAt: replaced.addedAt ?? identity.addedAt,
    color,
    ...(label !== undefined ? { label } : {}),
  };
  if (label === undefined) delete updated.label;
  const next = list.map((i, at) => (at === index ? updated : i));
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

/** Where a host's account settings live; `env` selects the state directory. */
export const accountSettingsPath = (host: string, env?: NodeJS.ProcessEnv): string =>
  join(storageRoot("state", host, env), "settings.json");

export interface SettingsStore {
  get(): AccountSettingsData;
  /** `get()`, saying whether the settings could be read at all: `get()` answers "auto" either way. */
  read(): JsonFileRead<AccountSettingsData>;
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

function isRawStoredIdentity(v: unknown): v is StoredIdentityInput {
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

function hydrateIdentities(raw: readonly StoredIdentityInput[]): StoredIdentity[] {
  // Collect already-valid colors first so legacy entries without a color avoid colliding with them.
  const used = new Set<IdentityTone>();
  for (const item of raw) {
    if (isIdentityTone(item.color)) used.add(item.color);
  }
  const result: StoredIdentity[] = [];
  for (const item of raw) {
    let color: IdentityTone;
    if (isIdentityTone(item.color)) {
      color = item.color;
    } else {
      const unused = IDENTITY_TONES.find((tone) => !used.has(tone));
      color = unused ?? IDENTITY_TONES[result.length % IDENTITY_TONES.length]!;
      used.add(color);
    }
    let label: string | undefined;
    if (typeof item.label === "string" && !hasControlChar(item.label)) {
      const trimmed = item.label.trim();
      if (trimmed.length > 0 && trimmed.length <= MAX_IDENTITY_LABEL_LENGTH) {
        label = trimmed;
      }
    }
    const entry: StoredIdentity = {
      userId: item.userId,
      login: item.login,
      ...(item.ghAccount !== undefined ? { ghAccount: item.ghAccount } : {}),
      source: item.source,
      confirmed: item.confirmed,
      addedAt: item.addedAt,
      color,
      ...(label !== undefined ? { label } : {}),
      ...(item.credentialAt !== undefined ? { credentialAt: item.credentialAt } : {}),
    };
    result.push(entry);
  }
  return result;
}

export const createInMemorySettingsStore = (
  initial?: Omit<Partial<AccountSettingsData>, "identities"> & {
    identities?: StoredIdentityInput[];
  },
): SettingsStore => {
  let data: AccountSettingsData = {
    mode: initial?.mode ?? "auto",
    activeUserId: initial?.activeUserId,
    ...(initial?.identities ? { identities: hydrateIdentities(initial.identities) } : {}),
  };
  return {
    get(): AccountSettingsData {
      return { ...data };
    },
    read: () => ({ kind: "ok", data: { ...data } }),
    set(next: AccountSettingsData): void {
      data = { ...next };
    },
  };
};

/**
 * Settings from parsed file contents; anything unusable reads as "auto". The one decoder of a
 * stored identity: the account reads its settings with it, and the ui-state import reads which
 * identities a host stores with it.
 */
export const settingsFrom = (parsed: unknown): AccountSettingsData => {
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
      ? hydrateIdentities(parsed.identities.filter(isRawStoredIdentity))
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
