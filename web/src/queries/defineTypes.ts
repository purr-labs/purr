import {
  type DefaultError,
  type Query,
  type QueryKey,
  type QueryKeyWithDataTag,
  type UndefinedInitialDataOptions,
} from "@tanstack/react-query";
import { ApiError, isRateLimitActive, isRateLimitedError, isTransientError } from "../api.ts";

export type QueryClass = "snapshot" | "resolution" | "live" | "on-demand";
export type QueryAccount = "viewer" | "github" | "local";

declare const brandSymbol: unique symbol;

export interface QueryDefBrand {
  readonly [brandSymbol]?: { readonly query: true };
}

export interface StreamDefBrand {
  readonly [brandSymbol]: { readonly stream: true };
}

export interface QueryMeta<TQueryFnData = unknown, TAttempt = void> extends Record<
  string,
  unknown
> {
  class: QueryClass;
  account: QueryAccount;
  terminal: (error: unknown) => boolean;
  stream?: true;
  route?: string;
  snapshotId?: string;
  recoverOnReconnect?: true;
  placement?: true;
  historyDependent?: true;
  captureAttempt?: () => TAttempt;
  onAdopt?: (a: { prev: TQueryFnData | undefined; next: TQueryFnData; attempt: TAttempt }) => void;
}

export type BaseQueryDef<
  TQueryFnData = unknown,
  TError = DefaultError,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
> = UndefinedInitialDataOptions<TQueryFnData, TError, TQueryFnData, TKey> &
  QueryKeyWithDataTag<TKey, TQueryFnData, TError> & {
    meta: QueryMeta<TQueryFnData, TAttempt>;
  };

export type QueryDef<
  TQueryFnData = unknown,
  TError = DefaultError,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
> = BaseQueryDef<TQueryFnData, TError, TKey, TAttempt> & QueryDefBrand;

export type StreamDef<
  TQueryFnData = unknown,
  TError = DefaultError,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
> = BaseQueryDef<TQueryFnData, TError, TKey, TAttempt> & StreamDefBrand;

export type BaseDefineQueryOptions<
  TQueryFnData = unknown,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
> = Omit<UndefinedInitialDataOptions<TQueryFnData, DefaultError, TQueryFnData, TKey>, "meta"> & {
  class: QueryClass;
  account: QueryAccount;
  terminal?: (error: unknown) => boolean;
  route?: string;
  snapshotId?: string;
  recoverOnReconnect?: true;
  placement?: true;
  historyDependent?: true;
  captureAttempt?: () => TAttempt;
  onAdopt?: (a: { prev: TQueryFnData | undefined; next: TQueryFnData; attempt: TAttempt }) => void;
};

export type StreamDefineQueryOptions<
  TQueryFnData = unknown,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
> = BaseDefineQueryOptions<TQueryFnData, TKey, TAttempt> & {
  stream: true;
};

export type PlainDefineQueryOptions<
  TQueryFnData = unknown,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
> = BaseDefineQueryOptions<TQueryFnData, TKey, TAttempt> & {
  stream?: never;
};

export type DefineQueryOptions<
  TQueryFnData = unknown,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
> =
  | StreamDefineQueryOptions<TQueryFnData, TKey, TAttempt>
  | PlainDefineQueryOptions<TQueryFnData, TKey, TAttempt>;

export const isTerminalError = (error: unknown): boolean => {
  // A rate limit is terminal only while in force: once its deadline passes,
  // focus and remount may ask again. Quick retries skip it regardless.
  if (isRateLimitedError(error)) return isRateLimitActive(error);
  if (error instanceof ApiError) {
    if (error.status >= 400 && error.status < 500) {
      return true;
    }
    if (
      error.code === "signed-out" ||
      error.code === "account-changed" ||
      error.code === "deepen_disabled" ||
      error.code === "snapshot-changed"
    ) {
      return true;
    }
  }
  if (typeof error === "object" && error !== null) {
    const err = error as { status?: unknown; code?: unknown; name?: unknown };
    if (typeof err.status === "number" && err.status >= 400 && err.status < 500) {
      return true;
    }
    if (
      err.code === "signed-out" ||
      err.code === "account-changed" ||
      err.code === "deepen_disabled" ||
      err.code === "snapshot-changed" ||
      err.name === "SnapshotChangedError"
    ) {
      return true;
    }
  }
  return false;
};

export interface ClassDefaults {
  staleTime?: number;
  retryOnMount?: boolean | ((query: Query) => boolean);
  refetchOnMount?: boolean;
  refetchOnWindowFocus?: boolean | ((query: Query) => boolean | "always");
  refetchOnReconnect?: boolean;
  refetchInterval?: number | false | ((query: Query) => number | false | undefined);
  refetchIntervalInBackground?: boolean;
}

export const getClassDefaults = (queryClass: QueryClass): ClassDefaults => {
  switch (queryClass) {
    case "snapshot":
      return {
        staleTime: Infinity,
        retryOnMount: (query) => {
          if (query.state.error !== null) {
            const meta = query.options?.meta ?? query.meta;
            const terminalFn =
              typeof meta === "object" &&
              meta !== null &&
              "terminal" in meta &&
              typeof meta.terminal === "function"
                ? meta.terminal
                : isTerminalError;
            if (terminalFn(query.state.error)) {
              return false;
            }
          }
          return true;
        },
        refetchOnMount: false,
        refetchOnWindowFocus: isRecoverableError,
        refetchOnReconnect: false,
      };
    case "resolution":
      return {
        staleTime: Infinity,
        retryOnMount: false,
        refetchOnMount: false,
        refetchOnWindowFocus: isRecoverableError,
        refetchOnReconnect: false,
      };
    case "live":
      return {
        staleTime: 0,
        refetchOnWindowFocus: true,
      };
    case "on-demand":
      return {
        staleTime: 0,
      };
    default:
      return {};
  }
};

export const QUICK_RETRY_COUNT = 3;
export const MIN_DEGRADED_DELAY_MS = 1_000;
export const MAX_DEGRADED_DELAY_MS = 600_000;

export const isDegradedData = (data: unknown): boolean => {
  if (data && typeof data === "object") {
    const d = data as { remote?: { status?: unknown } };
    if (d.remote && typeof d.remote === "object" && typeof d.remote.status === "string") {
      return d.remote.status !== "ok";
    }
  }
  return false;
};

export const extractNextAttemptAt = (data: unknown): string | number | null | undefined => {
  if (data && typeof data === "object") {
    const d = data as {
      nextAttemptAt?: string | number | null;
      remote?: { nextAttemptAt?: string | number | null };
    };
    if (d.nextAttemptAt !== undefined) return d.nextAttemptAt;
    if (d.remote && d.remote.nextAttemptAt !== undefined) return d.remote.nextAttemptAt;
  }
  return undefined;
};

export const isRecoverableError = (query: Query): boolean => {
  if (query.state.status !== "error" || !isTransientError(query.state.error)) return false;
  const terminal = query.meta?.terminal;
  return !(typeof terminal === "function"
    ? terminal(query.state.error)
    : isTerminalError(query.state.error));
};

export const defaultRefetchInterval = (query: Query<any, any, any, any>): number | false => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const meta = (query.options?.meta ?? query.meta) as QueryMeta | undefined;
  const queryClass = meta?.class;

  // Success recovery: degraded on-demand answers retry at server deadline.
  if (query.state.status === "success") {
    if (isDegradedData(query.state.data)) {
      if (queryClass !== undefined && queryClass !== "on-demand") {
        return false;
      }
      const rawNext = extractNextAttemptAt(query.state.data);
      if (rawNext === null || rawNext === undefined) {
        return false;
      }
      const now = Date.now();
      let diff: number;
      if (typeof rawNext === "number") {
        diff = rawNext > 1_000_000_000_000 ? rawNext - now : rawNext;
      } else if (typeof rawNext === "string") {
        const parsed = Date.parse(rawNext);
        if (Number.isNaN(parsed)) return false;
        diff = parsed - now;
      } else {
        return false;
      }
      return Math.min(MAX_DEGRADED_DELAY_MS, Math.max(MIN_DEGRADED_DELAY_MS, diff));
    }

    return false;
  }

  return false;
};
