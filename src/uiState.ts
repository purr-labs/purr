// Durable UI state — the browser's own view state (open tabs, which file, the
// split layout, display prefs), stored SERVER-side in the XDG state dir.
//
// Why not localStorage: `purr` binds a RANDOM port by default (`--port 0`), and
// localStorage is keyed by ORIGIN. Every relaunch is therefore a brand new
// origin, so anything kept in the browser is lost the moment you close and
// reopen purr — which is exactly the state this store exists to preserve.
// `~/.local/state/purr/ui/` is origin-independent and sits next to
// the review state it belongs with.
//
// This module is deliberately schema-AGNOSTIC about what the buckets hold: a
// patch's top-level keys pass through as opaque JSON values, size-capped
// individually, per bucket, and in aggregate. `web/src/lib/uiState.ts` owns the
// schema; declaring a new key there needs NO change here.
//
// Buckets: `global` (app-wide prefs), `prs` keyed by the PR's locator, and
// `sessions` (each instance's open-tab strip).
//
// Two files. `ui/ui-state.json` is v1, keyed by host-less legacy keys and bare
// user ids; `ui/ui-state.v2.json` is v2, keyed by locators and identity keys.
// This server reads and writes only v2. It builds v2 once from v1 (see
// src/uiStateImport.ts) and never writes or deletes a v1 file afterwards, so a
// downgraded purr still finds its own state where it left it.

import { parseLocalLocator } from "./providers/localLocator.ts";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
  linkSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { refFromLocator } from "./providers/github/prKeys.ts";
import { prScopes, scopeNames, type ScopeHosts } from "./scopes.ts";
import { stateDir } from "./state.ts";
import {
  fsImportEvidence,
  ImportInputUnreadable,
  importInput,
  translateUiState,
  type UiStateShape,
} from "./uiStateImport.ts";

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
type StoredUiState = UiStateShape;

const VERSION = 2;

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

/** The v2 store: the only file this server writes. */
const uiStateFile = (): string => join(uiDir(), "ui-state.v2.json");

/** The v1 store, read once by the import and never written or deleted here. */
const v1UiStateFile = (): string => join(uiDir(), "ui-state.json");

/**
 * Where the v1 file lived before it moved into `ui/`: the import's fallback
 * when `ui/ui-state.json` is missing. Never deleted here, so a downgrade to the
 * purr that last wrote it still reads it.
 */
const legacyUiStateFile = (): string => join(stateDir(), "ui-state.json");

/**
 * Temp files from a `save` that died between write and rename (see `save`), and
 * from an import that died between write and publish (`.ui-state.import.*`).
 */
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
const asShaped = (parsed: unknown): StoredUiState => {
  if (!isRecord(parsed)) return EMPTY();
  return {
    version: VERSION,
    global: isRecord(parsed.global) ? parsed.global : {},
    prs: asBucketMap(parsed.prs),
    sessions: asBucketMap(parsed.sessions),
    touched: asClockMap(parsed.touched),
    sessionTouched: asClockMap(parsed.sessionTouched),
  };
};

/**
 * A v1 file as THIS instance reads it: well-shaped buckets, with the strip of a
 * file older than per-instance sessions adopted (see `adoptDesktopRoot` too).
 */
const asStoredV1 = (parsed: unknown, instance: string): StoredUiState => {
  const stored = asShaped(parsed);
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
  return adoptDesktopRoot(stored, instance);
};

/**
 * Applies to v1 and v2 alike: a v2 imported by a CLI server keeps the `/`
 * strip under its own key until the desktop app first loads it.
 */
const adoptDesktopRoot = (stored: StoredUiState, instance: string): StoredUiState => {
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

/** Options for `load`; tests inject the import's clock. */
export interface LoadOptions {
  /** The time an imported bucket with no clock of its own is stamped with. */
  now?: () => number;
}

const isErrnoException = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error;

/**
 * The v1 file the import reads: `ui/`, else the pre-move path. `absent` when neither exists
 * (an install with no UI state: an empty import). `corrupt` when one reads but is not JSON: it
 * imports as empty, as an older purr loads such a file, and stays on disk as it is. `failed`
 * when one exists but does not read (EACCES, EISDIR, EIO…): its content may be fine and read
 * later, so it must not become a completed, empty v2.
 */
type V1Read =
  | { status: "absent" }
  | { status: "read"; value: unknown }
  | { status: "corrupt"; path: string; error: unknown }
  | { status: "failed"; path: string; error: unknown };

const readV1 = (): V1Read => {
  for (const path of [v1UiStateFile(), legacyUiStateFile()]) {
    let text: string | undefined;
    try {
      text = importInput.text(path);
    } catch (error) {
      return { status: "failed", path, error };
    }
    if (text === undefined) continue;
    try {
      return { status: "read", value: JSON.parse(text) };
    } catch (error) {
      return { status: "corrupt", path, error };
    }
  }
  return { status: "absent" };
};

/**
 * Stores served while the import waits on a v1 file that did not read: `save` refuses them, so
 * no write publishes a v2 that would stand in for the user's state. The next load tries again.
 * An older purr would write over such a file only where it can replace a file it cannot read,
 * losing it; an empty v2 would hide it the same way, as no import runs once v2 exists.
 */
const awaitingImport = new WeakSet<StoredUiState>();

/**
 * Builds v2 from v1 and publishes it, unless another process published first.
 *
 * The publish is an EXCLUSIVE link of a complete temp file to the v2 name: a
 * link fails with EEXIST when the name exists, so of two processes importing at
 * once exactly one lands, whole, and the other discards its own import and
 * reads the winner's. A rename would replace the winner's file (and any write
 * made to it since) with the loser's.
 *
 * Returns the import when it could not be published and no v2 exists either
 * (an unwritable state dir): the UI still gets its state, and the next load
 * tries again.
 */
const importV1 = (instance: string, now: number): StoredUiState | "unread" | undefined => {
  const v1 = readV1();
  if (v1.status === "failed" || v1.status === "corrupt") {
    const reason = v1.error instanceof Error ? v1.error.message : String(v1.error);
    if (v1.status === "failed") {
      console.warn(
        `purr: ${v1.path} did not read (${reason}); its UI state is imported once it does`,
      );
      return "unread";
    }
    console.warn(`purr: ${v1.path} is not valid JSON (${reason}); UI state starts empty`);
  }
  const value = v1.status === "read" ? v1.value : {};
  let imported: UiStateShape;
  try {
    imported = translateUiState(asStoredV1(value, instance), fsImportEvidence(), now);
  } catch (error) {
    if (!(error instanceof ImportInputUnreadable)) throw error;
    console.warn(`purr: ${error.message}; UI state is imported once it does`);
    return "unread";
  }
  const dir = uiDir();
  const temp = join(dir, `.ui-state.import.${process.pid}.${randomUUID()}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, JSON.stringify(imported, null, 2));
    linkSync(temp, uiStateFile());
    return undefined;
  } catch (error) {
    if (isErrnoException(error) && error.code === "EEXIST") return undefined;
    // Lost some other way (a reaper took the temp file, say): a published v2
    // still wins over this process's own import.
    return existsSync(uiStateFile()) ? undefined : imported;
  } finally {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // Left for `reapTempFiles`.
    }
  }
};

/**
 * The whole store, or empty when nothing is saved (or the file is unreadable).
 * `instance` (see `instanceKey`) adopts a pre-per-instance file's strip.
 *
 * The first load that finds no v2 file imports v1 into it (`importV1`); every
 * load after that reads v2 only, whatever an older purr writes to v1 since.
 */
export const load = (instance: string, options: LoadOptions = {}): StoredUiState => {
  if (!existsSync(uiStateFile())) {
    const unpublished = importV1(instance, (options.now ?? Date.now)());
    if (unpublished === "unread") {
      const waiting = EMPTY();
      awaitingImport.add(waiting);
      return waiting;
    }
    if (unpublished) return unpublished;
  }
  try {
    return adoptDesktopRoot(asShaped(JSON.parse(readFileSync(uiStateFile(), "utf8"))), instance);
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
  if (awaitingImport.has(state)) {
    throw new Error("UI state is not saved until the earlier UI state file reads");
  }
  const dir = uiDir();
  mkdirSync(dir, { recursive: true });
  reapTempFiles(dir);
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

/**
 * `session` with each saved tab's server and scopes (`PrRefPayload`), as its locator says them: a
 * tab saved by an older purr has none, and the finder's chip filters the tabs from the first
 * paint. `hosts` are the servers purr has now, which a tab's may be none of. A tab whose locator
 * names no GitHub PR is left as it is, for the client to judge.
 */
const withTabHosts = (session: UiBucket, hosts: Pick<ScopeHosts, "only" | "serves">): UiBucket => {
  const { tabs } = session;
  if (!Array.isArray(tabs)) return session;
  const named = tabs.map((tab: unknown): unknown => {
    const located =
      isRecord(tab) && typeof tab.locator === "string" ? refFromLocator(tab.locator) : null;
    if (!isRecord(tab) || located === null) return tab;
    const { host, ref } = located;
    return { ...tab, host, scopes: prScopes(host, ref, scopeNames(host, hosts)) };
  });
  return { ...session, tabs: named };
};

/**
 * The API view: the shared buckets plus THIS instance's session, without the
 * server's own bookkeeping. The client never names the instance — that would put
 * a machine-local path on the wire for it to echo back — so the resolution
 * happens here. What is added to the saved tabs is the view's alone: nothing saved changes.
 */
export const buckets = (
  state: StoredUiState,
  instance: string,
  hosts: Pick<ScopeHosts, "only" | "serves">,
): UiStateBuckets => ({
  global: state.global,
  prs: state.prs,
  session: withTabHosts(state.sessions[instance] ?? {}, hosts),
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
 * mapping) lives with the routes, and validation stays here so it is testable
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
 * The per-change bucket key for a locator: the locator itself when it is one `refFromLocator`
 * reads, or a local change's in its canonical spelling (so one change has one bucket), else
 * null. Read by syntax alone: no provider, binding or session is consulted.
 */
export const prBucketKey = (value: string): string | null => {
  if (refFromLocator(value) !== null) return value;
  return parseLocalLocator(value) !== null ? value : null;
};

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
export const openLocators = (state: Pick<StoredUiState, "sessions">): Set<string> =>
  new Set(Object.values(state.sessions).flatMap(tabLocators));

/** The PRs in the tabs of one session, or of a patch to it. */
export const tabLocators = ({ tabs }: UiBucket): string[] =>
  Array.isArray(tabs)
    ? tabs.flatMap((tab: unknown) =>
        isRecord(tab) && typeof tab.locator === "string" ? [tab.locator] : [],
      )
    : [];

/**
 * `openLocators` of what is on disk now; null when that cannot be told. `load` answers an empty
 * store then, which would say that nothing is open.
 */
export const readOpenLocators = (): ReadonlySet<string> | null => {
  try {
    const stored: unknown = JSON.parse(readFileSync(uiStateFile(), "utf8"));
    if (!isRecord(stored) || !isRecord(stored.sessions)) return null;
    return openLocators({ sessions: asBucketMap(stored.sessions) });
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "ENOENT") return null;
    // A file that is still to be imported has them, but not by these names.
    const isImported = [v1UiStateFile(), legacyUiStateFile()].every((path) => !existsSync(path));
    return isImported ? new Set() : null;
  }
};

/**
 * Drops the least-recently-written PR buckets past `MAX_PR_ENTRIES`. A bucket
 * with no `touched` entry (written by an older purr, or hand-added) sorts
 * oldest — it is the least evidence of recent use there is. Buckets belonging to
 * an OPEN tab are never candidates, however old (see `openLocators`).
 */
const evict = (state: StoredUiState): void => {
  const pinned = openLocators(state);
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
