import {
  queryOptions,
  type DefaultError,
  type QueryKey,
  type UndefinedInitialDataOptions,
} from "@tanstack/react-query";
import { SNAPSHOT_BINDING_ROUTES } from "@purr/api-types";
import { isQuickRetryable, isTransientError } from "../api.ts";
import {
  type BaseDefineQueryOptions,
  type PlainDefineQueryOptions,
  type QueryDef,
  type QueryMeta,
  type StreamDef,
  type StreamDefineQueryOptions,
  getClassDefaults,
  isTerminalError,
  defaultRefetchInterval,
  QUICK_RETRY_COUNT,
} from "./defineTypes.ts";

export type {
  QueryClass,
  QueryAccount,
  QueryDefBrand,
  StreamDefBrand,
  QueryMeta,
  BaseQueryDef,
  QueryDef,
  StreamDef,
  BaseDefineQueryOptions,
  StreamDefineQueryOptions,
  PlainDefineQueryOptions,
  DefineQueryOptions,
  ClassDefaults,
} from "./defineTypes.ts";

export {
  isTerminalError,
  getClassDefaults,
  defaultRefetchInterval,
  isDegradedData,
  extractNextAttemptAt,
  MIN_DEGRADED_DELAY_MS,
  MAX_DEGRADED_DELAY_MS,
} from "./defineTypes.ts";

export function defineQuery<
  TQueryFnData = unknown,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
>(
  def: StreamDefineQueryOptions<TQueryFnData, TKey, TAttempt>,
): StreamDef<TQueryFnData, DefaultError, TKey, TAttempt>;

export function defineQuery<
  TQueryFnData = unknown,
  TKey extends QueryKey = QueryKey,
  TAttempt = void,
>(
  def: PlainDefineQueryOptions<TQueryFnData, TKey, TAttempt>,
): QueryDef<TQueryFnData, DefaultError, TKey, TAttempt>;

export function defineQuery(
  def: BaseDefineQueryOptions<unknown, QueryKey, unknown> & {
    stream?: true;
  },
): unknown {
  if (def.snapshotId !== undefined) {
    if (!def.route || !SNAPSHOT_BINDING_ROUTES.has(def.route)) {
      throw new Error(`Route "${def.route ?? "undefined"}" is not a snapshot binding route`);
    }
  }

  const terminal = def.terminal ?? isTerminalError;
  const classDefaults = getClassDefaults(def.class);

  const {
    class: queryClass,
    account,
    terminal: _customTerminal,
    stream,
    route,
    snapshotId,
    recoverOnReconnect,
    placement,
    historyDependent,
    captureAttempt,
    onAdopt,
    ...restDef
  } = def;

  const meta: QueryMeta<unknown, unknown> = {
    class: queryClass,
    account,
    terminal,
    ...(stream ? { stream: true } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(recoverOnReconnect ? { recoverOnReconnect: true } : {}),
    ...(placement ? { placement: true } : {}),
    ...(historyDependent ? { historyDependent: true } : {}),
    ...(captureAttempt !== undefined ? { captureAttempt } : {}),
    ...(onAdopt !== undefined ? { onAdopt } : {}),
  };

  const customRetry = restDef.retry;
  // A number lowers how many times a passing failure is retried.
  const quickRetries = typeof customRetry === "number" ? customRetry : QUICK_RETRY_COUNT;
  const retry = (count: number, error: DefaultError): boolean =>
    (typeof customRetry === "function" && !isTransientError(error) && customRetry(count, error)) ||
    (count < quickRetries && isQuickRetryable(error) && !terminal(error));

  const resolved: UndefinedInitialDataOptions<unknown, DefaultError, unknown> = {
    refetchInterval: defaultRefetchInterval,
    refetchIntervalInBackground: false,
    ...classDefaults,
    ...restDef,
    ...(customRetry !== false ? { retry } : {}),
    meta,
  };

  return queryOptions(resolved);
}
