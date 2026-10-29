import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Source } from "./account.ts";

export type AccountMode = "auto" | { source: Source } | "signed-out";

export const sourceOf = (mode: AccountMode): Source | null => {
  if (mode === "signed-out") return null;
  if (mode === "auto") return "gh";
  return mode.source;
};

export interface AccountSettingsData {
  mode: AccountMode;
  activeUserId?: string;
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

export const createInMemorySettingsStore = (
  initial?: Partial<AccountSettingsData>,
): SettingsStore => {
  let data: AccountSettingsData = {
    mode: initial?.mode ?? "auto",
    activeUserId: initial?.activeUserId,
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

export const fileSettingsStore = (path: string): SettingsStore => {
  const load = (): AccountSettingsData => {
    try {
      if (!existsSync(path)) {
        return { mode: "auto" };
      }
      const raw = readFileSync(path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const mode = "mode" in parsed && isValidMode(parsed.mode) ? parsed.mode : "auto";
        const activeUserId =
          "activeUserId" in parsed && typeof parsed.activeUserId === "string"
            ? parsed.activeUserId
            : undefined;
        return { mode, activeUserId };
      }
      return { mode: "auto" };
    } catch {
      return { mode: "auto" };
    }
  };

  return {
    get(): AccountSettingsData {
      return load();
    },
    set(data: AccountSettingsData): void {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmpPath = join(dir, `.tmp-${randomUUID()}`);
      writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
      try {
        renameSync(tmpPath, path);
      } catch (err) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore
        }
        throw err;
      }
    },
  };
};
