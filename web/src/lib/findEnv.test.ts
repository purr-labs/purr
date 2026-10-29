import { afterEach, expect, it, vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { rangeViewKey } from "../queries.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { projectFind } from "../store.ts";
import { appFindEnv } from "./findEnv.ts";

afterEach(() => queryClient.clear());

it("a fetched scope's range view arriving notifies find", () => {
  const scope = "since:abcd";
  resetUi({ pr: fixtureRef, scope });
  const change = vi.fn();
  const off = appFindEnv("main").watch(change);
  queryClient.setQueryData(rangeViewKey(fixtureRef, "unbound", scope, "shown"), {
    files: [],
  });
  off();
  expect(change).toHaveBeenCalled();
});

it("a projection write is not an input", () => {
  resetUi({ pr: fixtureRef });
  const change = vi.fn();
  const off = appFindEnv("main").watch(change);
  projectFind("main", { open: true, query: "x", current: null });
  off();
  expect(change).not.toHaveBeenCalled();
});
