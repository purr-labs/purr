import { useMemo } from "react";
import { useQuery, type DefaultError, type UseQueryOptions } from "@tanstack/react-query";
import type { LineBeforePayload } from "@purr/api-types";
import { api } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { lineBeforeDisabledKey, lineBeforeKey, type LineBeforeAsk } from "./keys.ts";

export type { LineBeforeAsk };

export const lineBeforeQuery = (
  ask: LineBeforeAsk,
): QueryDef<LineBeforePayload, DefaultError, ReturnType<typeof lineBeforeKey>> =>
  defineQuery({
    class: "snapshot",
    account: "local",
    queryKey: lineBeforeKey(ask),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () => {
      const params = new URLSearchParams({
        rev: ask.rev,
        path: ask.path,
        line: String(ask.line),
      });
      return api<LineBeforePayload>(
        `/api/repos/${encodeURIComponent(ask.owner)}/${encodeURIComponent(ask.repo)}/line-before?${params}`,
      );
    },
  });

const lineBeforeDisabledQueryOptions = {
  queryKey: lineBeforeDisabledKey(),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<LineBeforePayload> => Promise.reject(new Error("no lineBefore")),
};

export const fetchLineBefore = async (ask: LineBeforeAsk): Promise<LineBeforePayload> => {
  const def = lineBeforeQuery(ask);
  const answer = await queryClient.fetchQuery({ ...def, staleTime: 0 });
  if (answer.kind === "retry") {
    queryClient.removeQueries({ queryKey: def.queryKey, exact: true });
  }
  return answer;
};

export const useCachedLineBefore = (ask: LineBeforeAsk | null): LineBeforePayload | undefined => {
  const options = useMemo(
    () => (ask ? { ...lineBeforeQuery(ask), enabled: false } : lineBeforeDisabledQueryOptions),
    [ask?.owner, ask?.repo, ask?.rev, ask?.path, ask?.line, ask?.history],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const result = useQuery(options as UseQueryOptions<LineBeforePayload>);
  return result.data;
};
