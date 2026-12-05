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
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { isPrKeyRef, legacyKey } from "./providers/github/prKeys.ts";
import { stateDir } from "./state.ts";

/** One bucket of UI state: opaque JSON values keyed by the client's schema names. */
export type UiBucket = Record<string, unknown>;

/** The `GET /api/ui-state` payload: shared state, plus this instance's session. */
export interface UiStateBuckets {
  global: UiBucket;
  prs: Record<string, UiBucket>;
  session: UiBucket;
}

/**
 * The on-disk shape. `touched` is server-internal bookkeeping (last write per
 * PR, for the eviction below) and is NOT part of the API payload, which keeps
 * the client's per-PR bucket free of reserved key names — every key a client
 * writes is its own.
 */
interface StoredUiState {
  version: number;
  global: UiBucket;
  prs: Record<string, UiBucket>;
  /** Per-instance session buckets (the open-tab strip), keyed by `instanceKey`. */
  sessions: Record<string, UiBucket>;
  touched: Record<string, number>;
  sessionTouched: Record<string, number>;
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

/**
 * Which purr instance a session bucket belongs to.
 *
 * THE DECISION (two concurrent instances used to clobber each other's tab strip):
 * per-instance strips, keyed by the server's working directory — NOT a lock plus
 * a merge. The tab strip is a per-window working set, and running one purr per
 * repo or worktree at the same time is exactly what the random-port design is
 * for. Merging two strips would give each instance tabs the user never opened
 * there, which is a worse failure than the clobber it fixes; a lock alone would
 * serialise the writes without stopping the second instance from replacing the
 * first's list with its own, which IS the bug.
 *
 * Display prefs (theme, wrap, sort, pane sizes) deliberately stay in the shared
 * `global` bucket: those are genuinely app-wide, and last-writer-wins is not just
 * acceptable but desirable — change the theme in one window and the next launch
 * of the other picks it up.
 *
 * For the CLI the cwd is the key because it is stable across relaunches of the
 * same instance (you cd to the repo and run purr) and distinct between
 * instances. Two instances in the SAME directory share a strip, which is the
 * right answer: same project. `PURR_INSTANCE_KEY` overrides it, for tests.
 *
 * The desktop app is one instance wherever its server runs: the shell picks the
 * server's working directory for its own reasons (the bundle's `server/`
 * folder, which moves with every build location), so a cwd key would give each
 * build an empty strip. It gets a fixed key instead. No absolute path is
 * `desktop`, so it never collides with a CLI instance.
 */
export const DESKTOP_INSTANCE = "desktop";

export const instanceKey = (shell: "desktop" | undefined): string =>
  shell === "desktop" ? DESKTOP_INSTANCE : process.env.PURR_INSTANCE_KEY || process.cwd();

/** Session buckets kept, evicted least-recently-written first (see `MAX_PR_ENTRIES`). */
export const MAX_SESSIONS = 50;

/** Client-writable key names: a plain camelCase identifier, nothing exotic. */
const KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9]{0,47}$/;

/**
 * UI state lives in its OWN subdirectory, not beside the per-PR review files.
 * The state dir's top level is a namespace scanned by `listSessions` (and
 * through it the PR selector's recents tier and the attachment-repo check), and
 * a stray file there is reverse-parsed into a phantom PR — this file appeared as
 * a `ui-state/undefined#` row, ranked first because it is rewritten on every
 * flush. `listSessions` now filters positively for `owner__repo__N.json`; keeping
 * this file out of that namespace altogether is the other half of the fix, so a
 * future reader has to get it wrong twice.
 */
const UI_SUBDIR = "ui";

const uiDir = (): string => join(stateDir(), UI_SUBDIR);

const uiStateFile = (): string => join(uiDir(), "ui-state.json");

/**
 * Where this file lived before it moved into `ui/` — read once, then deleted by
 * the first `save`, so an install that ran the earlier version keeps its tabs
 * and layouts instead of silently starting over.
 */
const legacyUiStateFile = (): string => join(stateDir(), "ui-state.json");

/** Temp files from a `save` that died between write and rename (see `save`). */
const reapTempFiles = (dir: string): void => {
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(".ui-state.") || !name.endsWith(".tmp")) continue;
      try {
        unlinkSync(join(dir, name));
      } catch {
        // Already gone, or another process's live temp file. Either is fine —
        // this is opportunistic tidying, not bookkeeping anything depends on.
      }
    }
  } catch {
    // No directory yet: nothing to reap.
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const EMPTY = (): StoredUiState => ({
  version: VERSION,
  global: {},
  prs: {},
  sessions: {},
  touched: {},
  sessionTouched: {},
});

/** Every well-shaped bucket in a `Record<string, unknown>`, dropping the rest. */
const asBucketMap = (value: unknown): Record<string, UiBucket> => {
  const out: Record<string, UiBucket> = {};
  if (!isRecord(value)) return out;
  for (const [key, bucket] of Object.entries(value)) if (isRecord(bucket)) out[key] = bucket;
  return out;
};

/** Every finite number in a `Record<string, unknown>`, dropping the rest. */
const asClockMap = (value: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [key, at] of Object.entries(value)) {
    if (typeof at === "number" && Number.isFinite(at)) out[key] = at;
  }
  return out;
};

/** Keeps only well-shaped buckets — a hand-edited or truncated file degrades to empty. */
const asStored = (parsed: unknown, instance: string): StoredUiState => {
  if (!isRecord(parsed)) return EMPTY();
  const stored: StoredUiState = {
    version: VERSION,
    global: isRecord(parsed.global) ? parsed.global : {},
    prs: asBucketMap(parsed.prs),
    sessions: asBucketMap(parsed.sessions),
    touched: asClockMap(parsed.touched),
    sessionTouched: asClockMap(parsed.sessionTouched),
  };
  // Written before the tab strip became per-instance: `tabs`/`activeTab` lived in
  // the shared global bucket. Adopt them as THIS instance's session, so an
  // upgrade keeps the strip it had, and drop them from `global` so the two never
  // disagree.
  const { tabs, activeTab, ...rest } = stored.global;
  if (tabs !== undefined || activeTab !== undefined) {
    stored.global = rest;
    stored.sessions[instance] = {
      ...(tabs === undefined ? {} : { tabs }),
      ...(activeTab === undefined ? {} : { activeTab }),
      ...stored.sessions[instance],
    };
  }
  // The earlier desktop shell ran its server at `/`, so its strip was saved
  // under that cwd key. Adopt it as the desktop app's own, once.
  if (
    instance === DESKTOP_INSTANCE &&
    stored.sessions[DESKTOP_INSTANCE] === undefined &&
    stored.sessions["/"] !== undefined
  ) {
    stored.sessions[DESKTOP_INSTANCE] = stored.sessions["/"];
    delete stored.sessions["/"];
    const touched = stored.sessionTouched["/"];
    delete stored.sessionTouched["/"];
    if (touched !== undefined) stored.sessionTouched[DESKTOP_INSTANCE] = touched;
  }
  return stored;
};

/**
 * The whole store, or empty when nothing is saved (or the file is unreadable).
 * `instance` (see `instanceKey`) adopts a pre-per-instance file's strip.
 */
export const load = (instance: string): StoredUiState => {
  // The new location wins; the pre-move one is the fallback for one boot, until
  // the next `save` migrates and removes it.
  const path = existsSync(uiStateFile()) ? uiStateFile() : legacyUiStateFile();
  if (!existsSync(path)) return EMPTY();
  try {
    return asStored(JSON.parse(readFileSync(path, "utf8")), instance);
  } catch {
    // A corrupt file must not brick the UI — a fresh store is a better answer
    // than a 500 on every boot, and the next write repairs it.
    return EMPTY();
  }
};

/**
 * Writes the store atomically: a temp file in the same directory (so the same
 * filesystem, and the rename really is atomic), then a rename. UI state is
 * written on every debounced flush and on `pagehide`, so a relaunch racing a
 * shutdown write is routine — a half-written file would cost the user everything
 * this store exists to keep, whereas a rename leaves either the old file or the
 * new one, never a torn one.
 *
 * No `fsync` before the rename, deliberately. That would order this file's
 * CONTENTS against a power loss, at the price of a real disk flush several times
 * a minute while reviewing; the worst case it prevents is losing the last few
 * hundred milliseconds of "which file was I on", which the next interaction
 * rewrites anyway. Review state (src/state.ts) does not fsync either.
 */
export const save = (state: StoredUiState): void => {
  const dir = uiDir();
  mkdirSync(dir, { recursive: true });
  reapTempFiles(dir);
  const temp = join(dir, `.ui-state.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify({ ...state, version: VERSION }, null, 2));
    renameSync(temp, uiStateFile());
    // The pre-move copy is now superseded. It must go, or it stays in the
    // session namespace forever as a phantom-PR-shaped filename.
    if (existsSync(legacyUiStateFile())) unlinkSync(legacyUiStateFile());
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

/**
 * The API view: the shared buckets plus THIS instance's session, without the
 * server's own bookkeeping. The client never names the instance — that would put
 * a machine-local path on the wire for it to echo back — so the resolution
 * happens here.
 */
export const buckets = (state: StoredUiState, instance: string): UiStateBuckets => ({
  global: state.global,
  prs: state.prs,
  session: state.sessions[instance] ?? {},
});

const byteLength = (value: unknown): number => {
  const json = JSON.stringify(value);
  // `undefined` (and only that) has no JSON form. It cannot arrive via
  // JSON.parse, but a direct caller could pass it, and silently storing a key
  // that vanishes on write would be worse than rejecting it.
  return json === undefined ? Number.POSITIVE_INFINITY : Buffer.byteLength(json);
};

/**
 * A patch split into the keys that will be applied and the keys refused, or a
 * FATAL reason the whole body is unusable.
 *
 * Why per key rather than all-or-nothing: the client coalesces every change made
 * inside one debounce window into a single PUT, so `{ path, layout }` arrives
 * together. Refusing the body because `layout` blew its size cap silently
 * discarded `path` too — the user's file position, lost with no diagnosis, which
 * is exactly the state this store exists to keep. A bad value is a verdict on
 * that VALUE; its siblings did nothing wrong.
 *
 * Body-level limits stay fatal, because they describe a runaway or hostile body
 * rather than one bad field: a non-object, more keys than any schema has, or a
 * total size no legitimate coalesced patch reaches.
 */
export type PatchCheck =
  | { ok: true; patch: UiBucket; rejected: Record<string, string> }
  | { ok: false; error: string };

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
  const total = byteLength(patch);
  if (total > MAX_PATCH_BYTES) {
    return {
      ok: false,
      error: `ui-state patch is too large (${total} > ${MAX_PATCH_BYTES} bytes)`,
    };
  }
  const accepted: UiBucket = {};
  const rejected: Record<string, string> = {};
  for (const key of keys) {
    if (!KEY_PATTERN.test(key)) {
      rejected[key] = `ui-state key is not a valid name: ${key}`;
      continue;
    }
    const size = byteLength(patch[key]);
    if (size > MAX_VALUE_BYTES) {
      rejected[key] = `ui-state value for ${key} is too large (${size} > ${MAX_VALUE_BYTES} bytes)`;
      continue;
    }
    accepted[key] = patch[key];
  }
  return { ok: true, patch: accepted, rejected };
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

/**
 * The merged bucket, plus any patch keys dropped to keep it inside its caps.
 * Never a failure: a bucket that cannot take every key can still take most of
 * them, and losing the siblings of one oversized value is the bug this shape
 * exists to prevent.
 */
export interface MergeResult {
  bucket: UiBucket;
  rejected: Record<string, string>;
}

/**
 * Merges `patch` into `bucket`, dropping the LARGEST patch keys one at a time
 * until the result fits its caps. Largest-first because that is the fewest keys
 * lost for the space reclaimed, and deterministic so a retry behaves the same.
 * Bounded by the patch's own key count, which `validatePatch` has already capped.
 */
const mergeWithinCaps = (bucket: UiBucket, patch: UiBucket, what: string): MergeResult => {
  const remaining = { ...patch };
  const rejected: Record<string, string> = {};
  for (;;) {
    const candidate = merged(bucket, remaining);
    const error = validateBucket(candidate, what);
    if (!error) return { bucket: candidate, rejected };
    const keys = Object.keys(remaining);
    // Nothing left to give up: the STORED bucket is already over its cap (a
    // hand-edited file, or a shrunk cap in a new release). Refuse the whole
    // patch rather than looping — the next write of a smaller value recovers.
    if (keys.length === 0) {
      for (const key of Object.keys(patch)) rejected[key] = error;
      return { bucket, rejected };
    }
    const largest = keys.toSorted(
      (a, b) => byteLength(remaining[b]) - byteLength(remaining[a]),
    )[0]!;
    rejected[largest] = error;
    delete remaining[largest];
  }
};

/** Applies a validated patch to the global bucket, returning the merged result. */
export const patchGlobal = (state: StoredUiState, patch: UiBucket): MergeResult => {
  const result = mergeWithinCaps(state.global, patch, "global");
  state.global = result.bucket;
  return result;
};

/**
 * The canonical per-PR bucket key — `owner/repo#number`, lowercased, matching
 * the web store's `prTabKey` and `state.ts`'s case-folding rule (GitHub repo
 * names are case-insensitive, so case-variant refs must not split one PR's
 * state across two buckets).
 */
export const prKey = (owner: string, repo: string, number: number): string =>
  legacyKey({ owner, repo, number });

/** Applies a validated patch to one PR's bucket, evicting stale PRs if needed. */
export const patchPr = (state: StoredUiState, key: string, patch: UiBucket): MergeResult => {
  const result = mergeWithinCaps(state.prs[key] ?? {}, patch, key);
  state.prs[key] = result.bucket;
  state.touched[key] = Date.now();
  evict(state);
  return result;
};

/** Applies a validated patch to THIS instance's session bucket. */
export const patchSession = (
  state: StoredUiState,
  instance: string,
  patch: UiBucket,
): MergeResult => {
  const result = mergeWithinCaps(state.sessions[instance] ?? {}, patch, "session");
  state.sessions[instance] = result.bucket;
  state.sessionTouched[instance] = Date.now();
  evictSessions(state);
  return result;
};

/** Least-recently-written session buckets past `MAX_SESSIONS`, dropped. */
const evictSessions = (state: StoredUiState): void => {
  const keys = Object.keys(state.sessions);
  if (keys.length <= MAX_SESSIONS) return;
  const stale = keys
    .toSorted((a, b) => (state.sessionTouched[a] ?? 0) - (state.sessionTouched[b] ?? 0))
    .slice(0, keys.length - MAX_SESSIONS);
  for (const key of stale) {
    delete state.sessions[key];
    delete state.sessionTouched[key];
  }
};

/**
 * The PR keys any instance currently has open in a tab. These are PINNED against
 * eviction below: a tab that is open — restored into the strip at boot and not yet
 * activated, so never written this session — is by definition state the user still
 * wants, and evicting it would silently lose that tab's file and split layout the
 * moment they clicked on it.
 */
const openPrKeys = (state: StoredUiState): Set<string> => {
  const open = new Set<string>();
  for (const session of Object.values(state.sessions)) {
    if (!Array.isArray(session.tabs)) continue;
    for (const tab of session.tabs) {
      if (!isRecord(tab)) continue;
      const { owner, repo, number } = tab;
      if (typeof owner !== "string" || typeof repo !== "string") continue;
      if (typeof number !== "number") continue;
      // A stored tab no key can be built from names no bucket: the route writes only valid keys.
      if (!isPrKeyRef({ owner, repo, number })) continue;
      open.add(prKey(owner, repo, number));
    }
  }
  return open;
};

/**
 * Drops the least-recently-written PR buckets past `MAX_PR_ENTRIES`. A bucket
 * with no `touched` entry (written by an older purr, or hand-added) sorts
 * oldest — it is the least evidence of recent use there is. Buckets belonging to
 * an OPEN tab are never candidates, however old (see `openPrKeys`).
 */
const evict = (state: StoredUiState): void => {
  const pinned = openPrKeys(state);
  const keys = Object.keys(state.prs);
  if (keys.length <= MAX_PR_ENTRIES) return;
  const stale = keys
    .filter((key) => !pinned.has(key))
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
