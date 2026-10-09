// The reader's whitespace mode (spec 2026-10-07 §3). The server owns it:
// it decides what a review write keeps and what counts. Each review
// operation reads it ONCE at its start (`currentWhitespaceMode`) and passes
// that value down; nothing reads it mid-flight. A toggle is an atomic set
// plus a broadcast, outside every write chain.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WhitespaceMode } from "@purr/api-types";
import { publishWhitespaceModeChanged } from "./events.ts";
import { stateDir } from "./state.ts";

const FILE = "whitespace-mode.json";
let mode: WhitespaceMode = "shown";

export const isWhitespaceMode = (value: unknown): value is WhitespaceMode =>
  value === "shown" || value === "hidden";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Reads the persisted mode; anything unreadable is "shown". Called once at boot. */
export const loadWhitespaceMode = (dir: string = stateDir()): void => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, FILE), "utf8"));
    const value = isRecord(parsed) ? parsed.mode : undefined;
    mode = isWhitespaceMode(value) ? value : "shown";
  } catch {
    mode = "shown";
  }
};

export const currentWhitespaceMode = (): WhitespaceMode => mode;

/** Sets the mode, announces it at once, and persists it (temp file + rename). */
export const setWhitespaceMode = async (
  next: WhitespaceMode,
  dir: string = stateDir(),
): Promise<void> => {
  mode = next;
  publishWhitespaceModeChanged({ mode: next });
  try {
    const path = join(dir, FILE);
    const tmp = `${path}.${randomUUID()}.tmp`;
    await mkdir(dir, { recursive: true });
    await writeFile(tmp, JSON.stringify({ mode: next }));
    await rename(tmp, path);
  } catch (error) {
    console.error(
      `could not persist whitespace mode to disk: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};
