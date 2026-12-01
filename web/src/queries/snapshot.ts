// Snapshot notices are window UI state. The selected snapshot remains in the
// session query; transport calls carry that pin and report 409 conflicts.
import { useCallback, useSyncExternalStore } from "react";
import type { PrRefPayload, SessionPayload, SnapshotChangedEvent } from "@purr/api-types";
import { api, apiBytes, isSnapshotChangedError, SnapshotChangedError } from "../api.ts";
import { parsePrRefKey } from "../lib/prRef.ts";
import { queryClient } from "../queryClient.ts";
import { useUi, type SnapshotUiRecord } from "../store.ts";
import { accountOfKey, isArea, keyPr, prKey, revisionOfKey, sessionKey } from "./keys.ts";
import { previousGithubData } from "./account.ts";

export { isSnapshotChangedError };
export interface ElsewhereNotice {
  pinned?: string;
}
export type MutationSnapshotDecision =
  | { kind: "accepted" }
  | { kind: "local-mismatch" }
  | { kind: "server-conflict"; requestedPin: string };

const keyOf = (pr: PrRefPayload | string): string => (typeof pr === "string" ? pr : prKey(pr));
const recordOf = (key: string): SnapshotUiRecord | undefined => useUi.getState().snapshotUi[key];
const update = (
  key: string,
  change: (record: SnapshotUiRecord | undefined) => SnapshotUiRecord | undefined,
): void => {
  useUi.setState((state) => {
    const old = state.snapshotUi;
    const next = change(old[key]);
    if (next === old[key]) return state;
    const snapshotUi = { ...old };
    if (next === undefined) delete snapshotUi[key];
    else snapshotUi[key] = next;
    return { snapshotUi };
  });
};

export const pinned = (pr: PrRefPayload | string): string | undefined => {
  const ref = typeof pr === "string" ? parsePrRefKey(pr) : pr;
  if (!ref) return undefined;
  const key = sessionKey(ref);
  return (
    queryClient.getQueryData<SessionPayload>(key)?.snapshotId ??
    previousGithubData<SessionPayload>(queryClient, key)?.snapshotId
  );
};
export const normalizePin = (pin?: string | null): string => pin ?? "unbound";
export const getNormalizedPin = (pr: PrRefPayload | string): string => normalizePin(pinned(pr));
export const evaluateMutationSnapshot = (
  pr: PrRefPayload | string,
  requestedPin: string | undefined,
  responseSnapshotId: string | undefined,
): MutationSnapshotDecision => {
  if (requestedPin === undefined) return { kind: "accepted" };
  if (getNormalizedPin(pr) !== requestedPin) return { kind: "local-mismatch" };
  if (responseSnapshotId !== undefined && normalizePin(responseSnapshotId) !== requestedPin)
    return { kind: "server-conflict", requestedPin };
  return { kind: "accepted" };
};

export const elsewhere = (pr: PrRefPayload | string): ElsewhereNotice | null => {
  const key = keyOf(pr);
  const record = recordOf(key);
  if (
    record?.hadSession &&
    !queryClient.getQueryCache().find({ queryKey: sessionKey(key), exact: true })
  )
    return null;
  return record?.notice ?? null;
};
export const markElsewhere = (pr: PrRefPayload | string, pin?: string): void => {
  const key = keyOf(pr);
  const selected = pin ?? pinned(key);
  const hadSession =
    queryClient.getQueryCache().find({ queryKey: sessionKey(key), exact: true }) !== undefined;
  update(key, (record) => ({ ...record, notice: { pinned: selected }, hadSession }));
};
export const clearElsewhere = (pr: PrRefPayload | string): void => {
  const key = keyOf(pr);
  update(key, (record) =>
    record?.notice ? { ...record, notice: undefined, hadSession: undefined } : record,
  );
};
export const closeTabSnapshot = (pr: PrRefPayload | string): void => {
  update(keyOf(pr), () => undefined);
};
/**
 * An account reset of the PRs `owns` accepts (every PR by default) forgets
 * their snapshot notices; a PR served by another identity keeps its own.
 */
export const nextEpochSnapshot = (owns: (pr: string) => boolean = () => true): void => {
  useUi.setState((state) => {
    const keys = Object.keys(state.snapshotUi);
    if (!keys.some(owns)) return state;
    return {
      snapshotUi: Object.fromEntries(
        Object.entries(state.snapshotUi).filter(([key]) => !owns(key)),
      ),
    };
  });
};
export const subscribeElsewhere = (
  pr: PrRefPayload | string | null | undefined,
  listener: () => void,
): (() => void) => {
  if (!pr) return () => {};
  const key = keyOf(pr);
  let last = elsewhere(key);
  const changed = () => {
    const next = elsewhere(key);
    if (next !== last) {
      last = next;
      listener();
    }
  };
  const offUi = useUi.subscribe(changed);
  const offCache = queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type === "removed" &&
      isArea(event.query.queryKey, "session") &&
      keyPr(event.query.queryKey) === key &&
      accountOfKey(event.query.queryKey) === revisionOfKey(event.query.queryKey)
    ) {
      closeTabSnapshot(key);
      changed();
    }
  });
  return () => {
    offUi();
    offCache();
  };
};
export const useElsewhere = (
  pr: PrRefPayload | string | null | undefined,
): ElsewhereNotice | null => {
  const key = pr ? keyOf(pr) : null;
  const subscribe = useCallback((listener: () => void) => subscribeElsewhere(key, listener), [key]);
  const get = useCallback(() => (key ? elsewhere(key) : null), [key]);
  return useSyncExternalStore(subscribe, get, () => null);
};
export const holdDuring = (pr: PrRefPayload | string, token: unknown): void => {
  update(keyOf(pr), (record) => ({
    ...record,
    refresh: { token, held: record?.refresh?.held ?? [] },
  }));
};
export const releaseHeld = (pr: PrRefPayload | string, token: unknown, newPin?: string): void => {
  const key = keyOf(pr);
  const record = recordOf(key),
    refresh = record?.refresh;
  if (!refresh || refresh.token !== token) return;
  update(key, (current) =>
    current?.refresh?.token === token ? { ...current, refresh: undefined } : current,
  );
  const selected = newPin ?? pinned(key);
  if (newPin !== undefined) clearElsewhere(key);
  for (const item of refresh.held) {
    if (item.kind === "event" ? item.snapshotId !== selected : item.requested === selected)
      markElsewhere(key, selected);
  }
};
export const onSnapshotChanged = (event: SnapshotChangedEvent): void => {
  const key = keyOf(event),
    record = recordOf(key);
  if (record?.refresh) {
    update(key, (current) =>
      current?.refresh
        ? {
            ...current,
            refresh: {
              ...current.refresh,
              held: [...current.refresh.held, { kind: "event", snapshotId: event.snapshotId }],
            },
          }
        : current,
    );
  } else if (event.snapshotId !== pinned(key)) markElsewhere(key, pinned(key));
};
export const onSnapshotConflict = (
  error: SnapshotChangedError,
  pr: PrRefPayload | string,
): void => {
  const key = keyOf(pr),
    record = recordOf(key);
  if (record?.refresh) {
    update(key, (current) =>
      current?.refresh
        ? {
            ...current,
            refresh: {
              ...current.refresh,
              held: [...current.refresh.held, { kind: "conflict", requested: error.requested }],
            },
          }
        : current,
    );
  } else if (error.requested === pinned(key)) markElsewhere(key, error.requested);
};

export const buildSnapshotUrl = (basePath: string, snapshotId: string | undefined): string => {
  if (!snapshotId || snapshotId === "unbound" || basePath.includes("snapshot=")) return basePath;
  return `${basePath}${basePath.includes("?") ? "&" : "?"}snapshot=${encodeURIComponent(snapshotId)}`;
};
export const snapshotApi = async <T = unknown>(
  ref: PrRefPayload,
  path: string,
  snapshotId: string | undefined,
  options?: RequestInit,
): Promise<T> => {
  try {
    return await api<T>(buildSnapshotUrl(path, snapshotId), options);
  } catch (error) {
    if (error instanceof SnapshotChangedError) onSnapshotConflict(error, ref);
    throw error;
  }
};

export const snapshotApiBytes = async (
  ref: PrRefPayload,
  path: string,
  snapshotId: string | undefined,
  options?: RequestInit,
  maxBytes?: number,
): Promise<Uint8Array> => {
  try {
    return await apiBytes(buildSnapshotUrl(path, snapshotId), options, maxBytes);
  } catch (error) {
    if (error instanceof SnapshotChangedError) onSnapshotConflict(error, ref);
    throw error;
  }
};
