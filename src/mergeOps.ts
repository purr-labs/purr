// Durable merge-operation records (§3.6 of the async-merge spec). Lockless:
// every file is written once by one writer and published with link(2), so it is
// complete when visible; state is derived from the files on every read. With PR #257's
// single-process ownership per PR, these records serve handoff and crash recovery
// rather than concurrent active owners; GitHub's own 409 remains a fence against
// duplicate merges. Reads fail closed: only ENOENT is absence.

import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, rename, rm, unlink } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { mergeOpDir } from "./prFiles.ts";
import { legacyKeyAsGiven, refFromLegacyKey, type PrKeyRef } from "./providers/github/prKeys.ts";

import type {
  MergeErrorCode,
  MergeLayerOutcome,
  MergeMethod,
  MergeOperationOrigin,
  MergeOperationView,
  MergeStartAction,
} from "@purr/api-types";

export const MERGE_OP_RETENTION_MS = 10 * 60 * 1000;
export const MERGE_OP_EXPIRY_MS = 24 * 60 * 60 * 1000;
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;

export interface MergeOpClaim {
  pid: number;
  startedAt: string;
  submitDeadline: string;
  clientToken: string;
  pin: string;
  target: string;
  stacked: boolean;
  mergeSet: { number: number; nodeId: string; headOid: string }[];
  requested: {
    action: MergeStartAction;
    method?: MergeMethod;
    sha: string;
    bypass: boolean;
    commitTitle?: string;
    commitMessage?: string;
    deleteBranch: boolean;
  };
  /** The identity that started the merge; absent on records from older builds. */
  startedBy?: MergeStarter;
  /** The PR's page, as GitHub gave it when the merge started; absent on records from older builds. */
  prUrl?: string;
}
/** Who started a merge: its observations read as this identity while it is stored. */
export interface MergeStarter {
  host: string;
  userId: string;
}
export interface MergeOpSubmitted {
  outcome: "accepted" | "already" | "rejected" | "indeterminate";
  httpStatus?: number;
  status?: string;
  uuid?: string;
  details?: { message?: string; sha?: string; code?: MergeErrorCode };
  origin: MergeOperationOrigin;
  adopted?: {
    method: MergeMethod | null;
    action: string;
    bypass: boolean;
  };
  detectedAt: string;
}
export type MergeOpObservation =
  | {
      kind: "status";
      status: "pending" | "merged" | "enqueued" | "failed";
      details: { message?: string; sha?: string; code?: MergeErrorCode };
      observedAt: string;
    }
  | { kind: "error"; error: "transport" | "not_found"; observedAt: string };
export type MergeOpLayers =
  | { layers: MergeLayerOutcome[]; refreshedAt: string }
  | { error: "transport"; refreshedAt: string };
export interface MergeOpFiles {
  opId: string;
  prKey: string;
  claim: MergeOpClaim;
  submitted: MergeOpSubmitted | null;
  observations: MergeOpObservation[];
  layers: MergeOpLayers[];
  ackedAt: string | null;
  fileNames: string[];
}
export interface MergeOpStore {
  newOpId: () => string;
  writeClaim: (prKey: string, opId: string, claim: MergeOpClaim) => Promise<void>;
  writeSubmitted: (prKey: string, opId: string, submitted: MergeOpSubmitted) => Promise<void>;
  writeObservation: (prKey: string, opId: string, observation: MergeOpObservation) => Promise<void>;
  writeLayers: (prKey: string, opId: string, layers: MergeOpLayers) => Promise<void>;
  ack: (prKey: string, opId: string) => Promise<void>;
  list: (prKey: string) => Promise<MergeOpFiles[]>; // throws MergeOpStoreError on anything but ENOENT
  cleanup: (prKey: string, now: number) => Promise<void>;
}
/** Test hook: runs after the temp file is complete, before it is linked into place. */
export interface MergeOpStoreOptions {
  beforePublish?: (tmpPath: string, finalPath: string) => Promise<void>;
}

export class MergeOpStoreError extends Error {}

const hasCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const isEnoent = (error: unknown): boolean => hasCode(error, "ENOENT");

/** A merge op's PR key, on disk (`MergeOperationRead.prKey`): case as given. */
export const prKeyOf = (ref: PrKeyRef): string => legacyKeyAsGiven(ref);
export const refOfPrKey = (prKey: string): PrKeyRef => {
  const ref = refFromLegacyKey(prKey);
  if (!ref) throw new Error(`bad prKey ${prKey}`);
  return ref;
};
/** The op directory under `root` keeps the key's spelling (`prFiles.mergeOpDir`). */
const prDir = (root: string, prKey: string): string => mergeOpDir(root, refOfPrKey(prKey));

const OP_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * Proves a directory is a genuine merge-op record under the store root before deleting:
 * path strictly under merge-ops root, name matches opId hex pattern, is a real directory
 * (not a symlink), and contains a regular claim.json file (not a symlink).
 */
const isProvenOpDir = async (
  canonicalRoot: string,
  baseDir: string,
  opId: string,
): Promise<boolean> => {
  if (!OP_ID_PATTERN.test(opId)) return false;
  const opPath = resolve(join(baseDir, opId));
  if (!opPath.startsWith(canonicalRoot + sep)) return false;
  try {
    const st = await lstat(opPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const claimPath = join(opPath, "claim.json");
    const claimSt = await lstat(claimPath);
    if (!claimSt.isFile() || claimSt.isSymbolicLink()) return false;
    return true;
  } catch {
    return false;
  }
};

export const createMergeOpStore = (
  root: string,
  options: MergeOpStoreOptions = {},
): MergeOpStore => {
  // Writer identity: pid plus a random per-instance tag, so two stores in one
  // process, or a reused pid after a restart, never pick the same file name.
  const writer = `${process.pid}-${randomBytes(4).toString("hex")}`;
  let seq = 0;
  const opDir = (prKey: string, opId: string) => join(prDir(root, prKey), opId);

  const publish = async (dir: string, name: string, value: unknown): Promise<void> => {
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `${name}.tmp-${writer}-${randomBytes(4).toString("hex")}`);
    const handle = await open(tmp, "wx");
    try {
      await handle.writeFile(JSON.stringify(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await options.beforePublish?.(tmp, join(dir, name));
      await link(tmp, join(dir, name));
    } finally {
      await unlink(tmp).catch(() => {});
    }
  };

  // null means ENOENT and nothing else. A present file that fails to parse or
  // fails its shape check is an error, so a damaged record can never make an
  // admission barrier disappear.
  const readJson = async <T>(
    path: string,
    valid: (value: unknown) => value is T,
  ): Promise<T | null> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (isEnoent(error)) return null;
      throw new MergeOpStoreError(`cannot read ${path}: ${messageOf(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new MergeOpStoreError(`corrupt merge record ${path}`);
    }
    if (!valid(parsed)) throw new MergeOpStoreError(`malformed merge record ${path}`);
    return parsed;
  };

  const readDir = async (path: string): Promise<string[]> => {
    try {
      return await readdir(path);
    } catch (error) {
      if (isEnoent(error)) return [];
      throw new MergeOpStoreError(`cannot list ${path}: ${messageOf(error)}`);
    }
  };

  const readOp = async (
    prKey: string,
    base: string,
    opId: string,
  ): Promise<MergeOpFiles | null> => {
    const dir = join(base, opId);
    const names = (await readDir(dir)).filter((n) => !n.includes(".tmp-")).toSorted();
    if (!names.includes("claim.json")) return null; // being created right now
    const read = <T>(name: string, valid: (value: unknown) => value is T) =>
      readJson(join(dir, name), valid);
    const claim = await read("claim.json", isClaim);
    if (claim === null) return null; // removed between listing and reading
    const many = async <T>(prefix: string, valid: (value: unknown) => value is T): Promise<T[]> => {
      const found: (T | null)[] = await Promise.all(
        names.filter((n) => n.startsWith(prefix)).map((n) => read(n, valid)),
      );
      return found.filter((v): v is T => v !== null);
    };
    return {
      opId,
      prKey,
      fileNames: names,
      claim,
      submitted: await read("submitted.json", isSubmitted),
      observations: await many("obs-", isObservation),
      layers: await many("layers-", isLayers),
      ackedAt: (await read("ack.json", isAck))?.ackedAt ?? null,
    };
  };

  const list = async (prKey: string): Promise<MergeOpFiles[]> => {
    const base = prDir(root, prKey);
    const opIds = (await readDir(base)).filter((name) => !name.startsWith(".trash-"));
    const ops = await Promise.all(opIds.map((opId) => readOp(prKey, base, opId)));
    return ops.filter((op): op is MergeOpFiles => op !== null);
  };

  const nextName = (prefix: string) => `${prefix}-${writer}-${String(++seq).padStart(6, "0")}.json`;

  return {
    newOpId: () => randomBytes(16).toString("hex"),
    writeClaim: (prKey, opId, claim) => publish(opDir(prKey, opId), "claim.json", claim),
    writeSubmitted: (prKey, opId, submitted) =>
      publish(opDir(prKey, opId), "submitted.json", submitted),
    writeObservation: (prKey, opId, observation) =>
      publish(opDir(prKey, opId), nextName("obs"), observation),
    writeLayers: (prKey, opId, layers) => publish(opDir(prKey, opId), nextName("layers"), layers),
    ack: async (prKey, opId) => {
      try {
        await publish(opDir(prKey, opId), "ack.json", { ackedAt: new Date().toISOString() });
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
    },
    list,
    cleanup: async (prKey, now) => {
      const canonicalRoot = resolve(root);
      const base = prDir(root, prKey);
      const canonicalBase = resolve(base);
      if (!canonicalBase.startsWith(canonicalRoot + sep)) return;
      const expired = (await list(prKey)).filter(
        (op) => op.ackedAt !== null && now - Date.parse(op.ackedAt) > MERGE_OP_RETENTION_MS,
      );
      await Promise.all(
        expired.map(async (op) => {
          if (!(await isProvenOpDir(canonicalRoot, base, op.opId))) return;
          const opPath = join(base, op.opId);
          const trash = join(base, `.trash-${op.opId}-${writer}`);
          const trashPath = resolve(trash);
          if (!trashPath.startsWith(canonicalRoot + sep)) return;
          try {
            await rename(opPath, trash);
            const trashSt = await lstat(trash);
            if (trashSt.isDirectory() && !trashSt.isSymbolicLink()) {
              await rm(trash, { recursive: true, force: true });
            }
          } catch {
            // failed rename or removal ignored
          }
        }),
      );
      const opIds = await readDir(base);
      await Promise.all(
        opIds.map(async (opId) => {
          if (!(await isProvenOpDir(canonicalRoot, base, opId))) return;
          const opPath = join(base, opId);
          const temps = (await readDir(opPath).catch(() => [])).filter((n) => n.includes(".tmp-"));
          await Promise.all(
            temps.map(async (name) => {
              const tempPath = join(opPath, name);
              const info = await lstat(tempPath).catch(() => null);
              if (
                info &&
                !info.isSymbolicLink() &&
                info.isFile() &&
                now - info.mtimeMs > TEMP_MAX_AGE_MS
              )
                await unlink(tempPath).catch(() => {});
            }),
          );
        }),
      );
    },
  };
};

// Shape guards for every persisted record: the discriminated shape deriveMergeOp
// reads, with enum values checked and every timestamp a real date. A record that
// fails is an error (fail closed), never a silent absence.
const oneOf = (value: unknown, allowed: readonly string[]): boolean =>
  typeof value === "string" && allowed.includes(value);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const START_ACTIONS = ["merge", "bypass_merge", "enqueue", "merge_when_ready", "enable_auto_merge"];
const METHODS = ["MERGE", "SQUASH", "REBASE"];
const isLayerRef = (v: unknown): boolean =>
  isObject(v) && Number.isInteger(v.number) && isStr(v.nodeId) && isStr(v.headOid);
const isClaim = (v: unknown): v is MergeOpClaim =>
  isObject(v) &&
  Number.isInteger(v.pid) &&
  isTime(v.startedAt) &&
  isTime(v.submitDeadline) &&
  isStr(v.clientToken) &&
  isStr(v.pin) &&
  isStr(v.target) &&
  typeof v.stacked === "boolean" &&
  Array.isArray(v.mergeSet) &&
  v.mergeSet.length > 0 &&
  v.mergeSet.every(isLayerRef) &&
  isObject(v.requested) &&
  oneOf(v.requested.action, START_ACTIONS) &&
  (v.requested.method === undefined || oneOf(v.requested.method, METHODS)) &&
  isStr(v.requested.sha) &&
  typeof v.requested.bypass === "boolean" &&
  typeof v.requested.deleteBranch === "boolean" &&
  (v.startedBy === undefined ||
    (isObject(v.startedBy) && isStr(v.startedBy.host) && isStr(v.startedBy.userId))) &&
  (v.prUrl === undefined || isStr(v.prUrl));
const isSubmitted = (v: unknown): v is MergeOpSubmitted =>
  isObject(v) &&
  oneOf(v.outcome, ["accepted", "already", "rejected", "indeterminate"]) &&
  oneOf(v.origin, ["ours", "adopted", "observed"]) &&
  isTime(v.detectedAt) &&
  (v.uuid === undefined || isStr(v.uuid)) &&
  (v.httpStatus === undefined || Number.isInteger(v.httpStatus)) &&
  (v.status === undefined || oneOf(v.status, ["pending", "merged", "enqueued", "failed"])) &&
  (v.details === undefined || isObject(v.details));
const isObservation = (v: unknown): v is MergeOpObservation =>
  isObject(v) &&
  isTime(v.observedAt) &&
  ((v.kind === "status" &&
    oneOf(v.status, ["pending", "merged", "enqueued", "failed"]) &&
    isObject(v.details)) ||
    (v.kind === "error" && (v.error === "transport" || v.error === "not_found")));
const isLayers = (v: unknown): v is MergeOpLayers =>
  isObject(v) &&
  isTime(v.refreshedAt) &&
  ((Array.isArray(v.layers) &&
    v.layers.every(
      (l) =>
        isObject(l) && Number.isInteger(l.number) && oneOf(l.outcome, ["merged", "failed", "open"]),
    )) ||
    v.error === "transport");
const isAck = (v: unknown): v is { ackedAt: string } => isObject(v) && isTime(v.ackedAt);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: terminal merge op states
const TERMINAL = new Set(["merged", "enqueued", "failed"]);
type StatusObservation = Extract<MergeOpObservation, { kind: "status" }>;
const at = (o: { observedAt: string }) => Date.parse(o.observedAt);

/**
 * A merge operation as the server derives it: the wire's `MergeOperationView` with the op's PR
 * key (`prKeyOf`, as on disk) in place of the locator the answer names it by.
 */
export type MergeOperationRead = Omit<MergeOperationView, "locator" | "number"> & { prKey: string };

/** The first terminal status observed for an op, if any. */
const terminalOf = (files: MergeOpFiles): StatusObservation | undefined =>
  files.observations
    .filter((o): o is StatusObservation => o.kind === "status" && TERMINAL.has(o.status))
    .toSorted((a, b) => at(a) - at(b))[0];

/**
 * The named code of an op's failure, as its observer or submitter kept it; undefined when none
 * was named (a record from before codes were kept, say). The terminal status's code stays off
 * the wire: only the merge service reads it, to refuse by code.
 */
export const failureCodeOf = (files: MergeOpFiles): MergeErrorCode | undefined => {
  const terminal = terminalOf(files);
  if (terminal !== undefined)
    return terminal.status === "failed" ? terminal.details.code : undefined;
  return files.submitted?.outcome === "rejected" ? files.submitted.details?.code : undefined;
};

export const deriveMergeOp = (files: MergeOpFiles, now: number): MergeOperationRead => {
  const { claim, submitted } = files;
  const startedAt = Date.parse(claim.startedAt);
  const terminal = terminalOf(files);
  const latestNonTerminal = files.observations
    .filter((o) => !(o.kind === "status" && TERMINAL.has(o.status)))
    .toSorted((a, b) => at(a) - at(b))
    .at(-1);

  let state: MergeOperationRead["state"];
  let result: MergeOperationView["result"];
  let observation: MergeOperationView["observation"];
  if (terminal) {
    state = terminal.status;
    result = {
      ...(terminal.details.sha !== undefined && { mergeCommitOid: terminal.details.sha }),
      ...(terminal.details.message !== undefined && { message: terminal.details.message }),
    };
  } else if (submitted === null) {
    state = now <= Date.parse(claim.submitDeadline) ? "submitting" : "outcome_unknown";
  } else if (submitted.outcome === "rejected") {
    state = "failed";
    result = {
      ...(submitted.details?.message !== undefined && { message: submitted.details.message }),
      ...(submitted.details?.code !== undefined && { code: submitted.details.code }),
      ...(submitted.httpStatus !== undefined && { httpStatus: submitted.httpStatus }),
    };
  } else if (submitted.outcome === "already") {
    state = submitted.status === "enqueued" ? "enqueued" : "merged";
    result = submitted.details?.sha !== undefined ? { mergeCommitOid: submitted.details.sha } : {};
  } else if (submitted.outcome === "indeterminate" || submitted.uuid === undefined) {
    state = "outcome_unknown";
  } else if (
    files.observations.some((o) => o.kind === "error" && o.error === "not_found") ||
    now > startedAt + MERGE_OP_EXPIRY_MS
  ) {
    state = "outcome_unknown";
  } else {
    state = "pending";
    if (latestNonTerminal?.kind === "error" && latestNonTerminal.error === "transport")
      observation = "unavailable";
  }

  const goodLayers = files.layers
    .filter((l): l is Extract<MergeOpLayers, { layers: MergeLayerOutcome[] }> => "layers" in l)
    .toSorted((a, b) => Date.parse(a.refreshedAt) - Date.parse(b.refreshedAt))
    .at(-1);
  // Layers describe a definitive outcome only; an unknown outcome is never enriched.
  const layersUnavailable = claim.stacked && TERMINAL.has(state) && goodLayers === undefined;

  const view: Omit<MergeOperationRead, "revision"> = {
    opId: files.opId,
    prKey: files.prKey,
    clientToken: claim.clientToken,
    state,
    origin: submitted?.origin ?? "ours",
    startedAt: claim.startedAt,
    ...(claim.prUrl !== undefined && { url: claim.prUrl }),
    ...(submitted?.origin === "adopted" && { detectedAt: submitted.detectedAt }),
    requested: {
      action: claim.requested.action,
      ...(claim.requested.method !== undefined && { method: claim.requested.method }),
      bypass: claim.requested.bypass,
    },
    target: claim.target,
    ...(submitted?.adopted !== undefined && {
      adopted: {
        method: submitted.adopted.method,
        action: submitted.adopted.action,
        bypass: submitted.adopted.bypass,
      },
    }),
    ...(result !== undefined && { result }),
    layers: goodLayers?.layers ?? null,
    ...(layersUnavailable && { layersUnavailable: true as const }),
    ...(observation !== undefined && { observation }),
    acked: files.ackedAt !== null,
  };
  const revision = createHash("sha256")
    .update(JSON.stringify([files.fileNames, view]))
    .digest("hex")
    .slice(0, 16);
  return { ...view, revision };
};

export const isBlockingForAdmission = (
  view: MergeOperationRead,
): "in_flight" | "outcome_unknown" | null => {
  if (view.state === "submitting" || view.state === "pending") return "in_flight";
  if (view.state === "outcome_unknown" && !view.acked) return "outcome_unknown";
  return null;
};

export const isReadable = (files: MergeOpFiles, now: number): boolean =>
  files.ackedAt === null || now - Date.parse(files.ackedAt) <= MERGE_OP_RETENTION_MS;
