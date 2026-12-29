import { useContext, useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import { prApiPath, type UserProfilePayload } from "@purr/api-types";
import { api, ApiError } from "../api.ts";
import { GLOBAL_READ_SCOPE, globalReadPath, namedHostOf, type ReadScope } from "../lib/prRef.ts";
import { useReadScope } from "../lib/readScope.tsx";
import { previousGithubData, useHostRevision } from "./account.ts";
import { ActivePrRevisionContext, usePrRevision } from "./acting.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { userProfileKey } from "./keys.ts";
import { usePeopleRefusedIn } from "./session.ts";

const userProfilePath = (scope: ReadScope, login: string): string =>
  scope.kind === "pr"
    ? `${prApiPath(scope.pr)}/user/${encodeURIComponent(login)}`
    : globalReadPath(scope, `user/${encodeURIComponent(login)}`);

export const userProfileQuery = (
  scope: ReadScope,
  login: string,
  revision?: string | null,
): QueryDef<UserProfilePayload | null, DefaultError, ReturnType<typeof userProfileKey>> =>
  defineQuery({
    class: "on-demand",
    account: "github",
    queryKey: userProfileKey(scope, login, revision),
    staleTime: 10 * 60_000,
    queryFn: async () => {
      try {
        return await api<UserProfilePayload>(userProfilePath(scope, login));
      } catch (error) {
        if (error instanceof ApiError && error.status === 404 && error.code === "unsupported") {
          return null;
        }
        throw error;
      }
    },
  });

const userProfileDisabledQueryOptions = (scope: ReadScope, login: string) => ({
  queryKey: userProfileKey(scope, login),
  enabled: false,
  staleTime: 10 * 60_000,
  queryFn: (): Promise<UserProfilePayload | null> => Promise.reject(new Error("no user login")),
});

export const useUserProfile = (
  login: string | null,
  scopeOverride?: ReadScope,
): UseQueryResult<UserProfilePayload | null> => {
  const ctxScope = useReadScope();
  const scope = scopeOverride ?? ctxScope;
  const cleanLogin = login ?? "";
  const isEnabled = login !== null && login.length > 0;

  const client = useQueryClient();
  const globalAccount = useHostRevision(namedHostOf(scope));
  const activePr = useContext(ActivePrRevisionContext);
  const otherPrRef = scope.kind === "pr" && activePr?.pr !== scope.pr.locator ? scope.pr : null;
  const otherPrRevision = usePrRevision(otherPrRef);
  const revision =
    scope.kind === "global"
      ? globalAccount
      : activePr?.pr === scope.pr.locator
        ? activePr.revision
        : otherPrRevision;
  // A hovercard read for the routed PR is not asked where its provider is known to have no
  // profiles; any other answers `unsupported` (null) where its provider has none.
  const unoffered = usePeopleRefusedIn(scope);
  const ready = isEnabled && !unoffered && (scope.kind === "global" || revision !== undefined);

  const options = useMemo(() => {
    if (!ready) return userProfileDisabledQueryOptions(scope ?? GLOBAL_READ_SCOPE, cleanLogin);
    const q = userProfileQuery(scope, cleanLogin, revision);
    return {
      ...q,
      placeholderData: () => previousGithubData<UserProfilePayload | null>(client, q.queryKey),
      enabled: ready,
    };
  }, [scope, cleanLogin, ready, client, revision]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<UserProfilePayload | null>);
};
