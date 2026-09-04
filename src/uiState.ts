// Durable UI state — the browser's own view state (open tabs, which file, the
// split layout, display prefs), stored SERVER-side in the XDG state dir.
//
// Why not localStorage: `purr` binds a RANDOM port by default (`--port 0`), and
// localStorage is keyed by ORIGIN. Every relaunch is therefore a brand new
// origin, so anything kept in the browser is lost the moment you close and
// reopen purr — which is exactly the state this store exists to preserve.
// `~/.local/state/purr/ui-state.json` is origin-independent and sits next to
// the review state it belongs with.
//
// This module is deliberately schema-AGNOSTIC about what the buckets hold: a
// patch's top-level keys pass through as opaque JSON values, size-capped
// individually, per bucket, and in aggregate. `web/src/lib/uiState.ts` owns the
// schema; declaring a new key there needs NO change here.
//
// Two buckets: `global` (app-wide prefs plus the open-tab list) and `prs`,
// keyed `owner/repo#number` — the same key the web store's `prTabKey` mints.

import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { stateDir } from "./state.ts";

/** One bucket of UI state: opaque JSON values keyed by the client's schema names. */
export type UiBucket = Record<string, unknown>;

/** The `GET /api/ui-state` payload — and the merge target the PUTs patch. */
export interface UiStateBuckets {
  global: UiBucket;
  prs: Record<string, UiBucket>;
}

/**
 * The on-disk shape. `touched` is server-internal bookkeeping (last write per
 * PR, for the eviction below) and is NOT part of the API payload, which keeps
 * the client's per-PR bucket free of reserved key names — every key a client
 * writes is its own.
 */
interface StoredUiState extends UiStateBuckets {
  version: number;
  touched: Record<string, number>;
}

const VERSION = 1;

/* ------------------------------------------------------------------- caps
 *
 * Sized for the real payloads: the biggest single value by far is a Dockview
 * `toJSON()` geometry blob (a few KB for a heavily split PR), and the biggest
 * bucket is a per-PR one holding that plus a dozen scalars. Everything here is
 * an order of magnitude above what the UI legitimately writes, so a cap only
 * ever fires on a bug or a hostile page — never on real use.
 */

/** Per top-level value, serialized. A Dockview layout is the largest real one. */
export const MAX_VALUE_BYTES = 128 * 1024;
/** Per PUT body, serialized. */
export const MAX_PATCH_BYTES = 256 * 1024;
/** Per bucket AFTER the merge — repeated patches with new keys can't grow forever. */
export const MAX_BUCKET_BYTES = 512 * 1024;
/** Top-level keys per patch, and per bucket after the merge. */
export const MAX_PATCH_KEYS = 32;
export const MAX_BUCKET_KEYS = 64;
/**
 * PR buckets kept. Beyond this the least-recently-written are evicted: a
 * long-lived install opens hundreds of PRs over months, and a PR reviewed once
 * a year ago has no view state worth the bytes.
 */
export const MAX_PR_ENTRIES = 200;

/** Client-writable key names: a plain camelCase identifier, nothing exotic. */
const KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9]{0,47}$/;

const uiStateFile = (): string => join(stateDir(), "ui-state.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const EMPTY = (): StoredUiState => ({ version: VERSION, global: {}, prs: {}, touched: {} });

/** Keeps only well-shaped buckets — a hand-edited or truncated file degrades to empty. */
const asStored = (parsed: unknown): StoredUiState => {
  if (!isRecord(parsed)) return EMPTY();
  const global = isRecord(parsed.global) ? parsed.global : {};
  const prsRaw = isRecord(parsed.prs) ? parsed.prs : {};
  const prs: Record<string, UiBucket> = {};
  for (const [key, value] of Object.entries(prsRaw)) if (isRecord(value)) prs[key] = value;
  const touchedRaw = isRecord(parsed.touched) ? parsed.touched : {};
  const touched: Record<string, number> = {};
  for (const [key, value] of Object.entries(touchedRaw)) {
    if (typeof value === "number" && Number.isFinite(value)) touched[key] = value;
  }
  return { version: VERSION, global, prs, touched };
};

/** The whole store, or empty when nothing is saved (or the file is unreadable). */
export const load = (): StoredUiState => {
  const path = uiStateFile();
  if (!existsSync(path)) return EMPTY();
  try {
    return asStored(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    // A corrupt file must not brick the UI — a fresh store is a better answer
    // than a 500 on every boot, and the next write repairs it.
    return EMPTY();
  }
};

/**
 * Writes the store atomically: a temp file in the same directory, then a
 * rename. UI state is written on every debounced flush and on `pagehide`, so a
 * relaunch racing a shutdown write is routine — a half-written file would cost
 * the user everything this store exists to keep, whereas a rename is atomic
 * and leaves either the old file or the new one.
 */
export const save = (state: StoredUiState): void => {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.ui-state.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify({ ...state, version: VERSION }, null, 2));
    renameSync(temp, uiStateFile());
  } catch (error) {
    // A failed rename leaves the temp file behind; don't litter the state dir.
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // Nothing more to do — report the original failure, not the cleanup's.
    }
    throw error;
  }
};

/** The API view: the two buckets, without the server's own bookkeeping. */
export const buckets = (state: StoredUiState): UiStateBuckets => ({
  global: state.global,
  prs: state.prs,
});

const byteLength = (value: unknown): number => {
  const json = JSON.stringify(value);
  // `undefined` (and only that) has no JSON form. It cannot arrive via
  // JSON.parse, but a direct caller could pass it, and silently storing a key
  // that vanishes on write would be worse than rejecting it.
  return json === undefined ? Number.POSITIVE_INFINITY : Buffer.byteLength(json);
};

/** A checked patch, or the reason it was refused. */
export type PatchCheck = { ok: true; patch: UiBucket } | { ok: false; error: string };

/**
 * Why a returned reason rather than a thrown error: `BadRequest` (and its 400
 * mapping) lives in src/server.ts, and validation stays here so it is testable
 * without an HTTP round-trip — the same split `state.ts` uses, where the model
 * takes caller-validated input. Narrowing `unknown` to `UiBucket` in the
 * result also spares the route an unsafe type assertion.
 */
export const validatePatch = (patch: unknown): PatchCheck => {
  if (!isRecord(patch)) return { ok: false, error: "ui-state patch must be a JSON object" };
  const keys = Object.keys(patch);
  if (keys.length > MAX_PATCH_KEYS) {
    return {
      ok: false,
      error: `ui-state patch has too many keys (${keys.length} > ${MAX_PATCH_KEYS})`,
    };
  }
  for (const key of keys) {
    if (!KEY_PATTERN.test(key)) {
      return { ok: false, error: `ui-state key is not a valid name: ${key}` };
    }
    const size = byteLength(patch[key]);
    if (size > MAX_VALUE_BYTES) {
      return {
        ok: false,
        error: `ui-state value for ${key} is too large (${size} > ${MAX_VALUE_BYTES} bytes)`,
      };
    }
  }
  const total = byteLength(patch);
  if (total > MAX_PATCH_BYTES) {
    return {
      ok: false,
      error: `ui-state patch is too large (${total} > ${MAX_PATCH_BYTES} bytes)`,
    };
  }
  return { ok: true, patch };
};

/**
 * Shallow-merges `patch` over `bucket`. There are deliberately no delete
 * semantics: `null` is a MEANINGFUL value in the schema (`activeTab: null` is
 * "on the landing"), so a key is cleared by writing its empty value — `[]`,
 * `null`, `false` — never by a magic sentinel.
 */
const merged = (bucket: UiBucket, patch: UiBucket): UiBucket => ({ ...bucket, ...patch });

/** Rejects a merge result that would blow the per-bucket caps. */
const validateBucket = (bucket: UiBucket, what: string): string | null => {
  const keys = Object.keys(bucket).length;
  if (keys > MAX_BUCKET_KEYS) {
    return `${what} ui-state has too many keys (${keys} > ${MAX_BUCKET_KEYS})`;
  }
  const size = byteLength(bucket);
  if (size > MAX_BUCKET_BYTES) {
    return `${what} ui-state is too large (${size} > ${MAX_BUCKET_BYTES} bytes)`;
  }
  return null;
};

/** Either the merged bucket, or the reason the patch was refused. */
export type MergeResult = { ok: true; bucket: UiBucket } | { ok: false; error: string };

/** Applies a validated patch to the global bucket, returning the merged result. */
export const patchGlobal = (state: StoredUiState, patch: UiBucket): MergeResult => {
  const bucket = merged(state.global, patch);
  const error = validateBucket(bucket, "global");
  if (error) return { ok: false, error };
  state.global = bucket;
  return { ok: true, bucket };
};

/**
 * The canonical per-PR bucket key — `owner/repo#number`, lowercased, matching
 * the web store's `prTabKey` and `state.ts`'s case-folding rule (GitHub repo
 * names are case-insensitive, so case-variant refs must not split one PR's
 * state across two buckets).
 */
export const prKey = (owner: string, repo: string, number: number): string =>
  `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;

/** Applies a validated patch to one PR's bucket, evicting stale PRs if needed. */
export const patchPr = (state: StoredUiState, key: string, patch: UiBucket): MergeResult => {
  const bucket = merged(state.prs[key] ?? {}, patch);
  const error = validateBucket(bucket, key);
  if (error) return { ok: false, error };
  state.prs[key] = bucket;
  state.touched[key] = Date.now();
  evict(state);
  return { ok: true, bucket };
};

/**
 * Drops the least-recently-written PR buckets past `MAX_PR_ENTRIES`. A bucket
 * with no `touched` entry (written by an older purr, or hand-added) sorts
 * oldest — it is the least evidence of recent use there is.
 */
const evict = (state: StoredUiState): void => {
  const keys = Object.keys(state.prs);
  if (keys.length <= MAX_PR_ENTRIES) return;
  const stale = keys
    .toSorted((a, b) => (state.touched[a] ?? 0) - (state.touched[b] ?? 0))
    .slice(0, keys.length - MAX_PR_ENTRIES);
  for (const key of stale) {
    delete state.prs[key];
    delete state.touched[key];
  }
  // `touched` entries for PRs no longer in `prs` would otherwise accumulate.
  for (const key of Object.keys(state.touched)) {
    if (!(key in state.prs)) delete state.touched[key];
  }
};
