import { api, ApiError, apiNdjson } from "../api.ts";
import { repoReadPath, type ReadScope } from "../lib/prRef.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { sessionQuery } from "./session.ts";

/** Message shown when a scoped repo read names a repository other than the change's own. */
export const REPO_MISMATCH_MESSAGE = "This file belongs to another repository";

export const isRepoMismatchError = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status === 400 && error.code === "repo-mismatch";

const repoMismatchError = (cause: ApiError): ApiError =>
  new ApiError(REPO_MISMATCH_MESSAGE, 400, "repo-mismatch", undefined, undefined, cause.payload);

/**
 * Refreshes the change's canonical repository after a `400 repo-mismatch` answer: if the PR's
 * repository was renamed/moved from `requestedRepo` to a new canonical repo, returns that new
 * canonical repo so the caller can retry once under the same PR scope. Otherwise returns null
 * (never falls back to a global read).
 */
const resolveRenamedRepo = async (
  scope: Extract<ReadScope, { kind: "pr" }>,
  requestedRepo: string,
): Promise<string | null> => {
  const cachedSession = queryClient.getQueryData(sessionQuery(scope.pr).queryKey);
  const tab = useUi.getState().tabs.find((t) => t.locator === scope.pr.locator);
  const previousRepo = cachedSession?.repo ?? tab?.repoPath ?? null;
  let freshRepo: string | null = null;
  try {
    const fresh = await queryClient.fetchQuery({ ...sessionQuery(scope.pr), staleTime: 0 });
    freshRepo = fresh.repo || fresh.ref.repoPath || null;
  } catch {
    return null;
  }
  if (
    freshRepo !== null &&
    previousRepo !== null &&
    previousRepo.toLowerCase() === requestedRepo.toLowerCase() &&
    freshRepo.toLowerCase() !== requestedRepo.toLowerCase()
  ) {
    return freshRepo;
  }
  return null;
};

/**
 * Issues a repo-read JSON request under `scope` (`repoReadPath(scope, repoPath) + tail`).
 * On `400 repo-mismatch` for a PR scope, refreshes the PR's canonical repository once; if it
 * still differs, throws `ApiError` with `REPO_MISMATCH_MESSAGE` and never falls back to global.
 */
export const scopedRepoApi = async <T>(
  scope: ReadScope,
  repoPath: string,
  tail: string,
  options?: RequestInit,
): Promise<T> => {
  try {
    return await api<T>(`${repoReadPath(scope, repoPath)}${tail}`, options);
  } catch (error) {
    if (scope.kind !== "pr" || !isRepoMismatchError(error)) throw error;
    const renamed = await resolveRenamedRepo(scope, repoPath);
    if (renamed === null) throw repoMismatchError(error);
    try {
      return await api<T>(`${repoReadPath(scope, renamed)}${tail}`, options);
    } catch (retryError) {
      if (isRepoMismatchError(retryError)) throw repoMismatchError(retryError);
      throw retryError;
    }
  }
};

/**
 * Issues a repo-read NDJSON stream under `scope`, with the same `repo-mismatch` handling as
 * `scopedRepoApi` (never falls back to global).
 */
export async function* scopedRepoApiNdjson<T extends { kind: string }>(
  scope: ReadScope,
  repoPath: string,
  tail: string,
  signal: AbortSignal,
): AsyncGenerator<T> {
  try {
    yield* apiNdjson<T>(`${repoReadPath(scope, repoPath)}${tail}`, signal);
  } catch (error) {
    if (scope.kind !== "pr" || !isRepoMismatchError(error)) throw error;
    const renamed = await resolveRenamedRepo(scope, repoPath);
    if (renamed === null) throw repoMismatchError(error);
    try {
      yield* apiNdjson<T>(`${repoReadPath(scope, renamed)}${tail}`, signal);
    } catch (retryError) {
      if (isRepoMismatchError(retryError)) throw repoMismatchError(retryError);
      throw retryError;
    }
  }
}
