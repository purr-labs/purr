import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Principal } from "./account.ts";

export interface FingerprintStore {
  get(fp: string): Principal | null;
  set(fp: string, p: Principal): void;
}

export const fingerprint = (token: string): string => {
  return createHash("sha256").update(token).digest("hex");
};

export const fileFingerprintStore = (path: string): FingerprintStore => {
  const load = (): Record<string, Principal> => {
    try {
      const raw = readFileSync(path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const result: Record<string, Principal> = {};
        for (const [key, val] of Object.entries(parsed)) {
          if (
            typeof val === "object" &&
            val !== null &&
            "host" in val &&
            typeof val.host === "string" &&
            "userId" in val &&
            typeof val.userId === "string" &&
            "login" in val &&
            typeof val.login === "string"
          ) {
            result[key] = { host: val.host, userId: val.userId, login: val.login };
          }
        }
        return result;
      }
      return {};
    } catch {
      return {};
    }
  };

  return {
    get(fp: string): Principal | null {
      const data = load();
      return data[fp] ?? null;
    },
    set(fp: string, p: Principal): void {
      const data = load();
      data[fp] = p;
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmpPath = join(dir, `.tmp-${randomUUID()}`);
      writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // ignore
      }
      renameSync(tmpPath, path);
      try {
        chmodSync(path, 0o600);
      } catch {
        // ignore
      }
    },
  };
};
