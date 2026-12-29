// previousGithubData across a tab's identity switch (PR 4a): a PR-scoped key
// looks for its PR's previous revision, not the global one.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PrActingPayload } from "@purr/api-types";
import { resetAccountRevisionForTests, setAccountRevision } from "../test/hosts.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, makeChecksPayload, makeStatus } from "../test/fixtures.tsx";
import { previousGithubData } from "./account.ts";
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import { checksKey, statusKey } from "./keys.ts";

const answer = (identityKey: string, revision: string): PrActingPayload => ({
  identityKey,
  login: identityKey,
  revision,
  notice: null,
  choices: [],
  scopes: { repo: { key: "octo/purr", label: "octo/purr" }, owner: { key: "octo", label: "octo" } },
});

/** What the acting query's `queryFn` stores for an answer. */
const adopt = (payload: PrActingPayload): void => {
  queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, payload));
};

let uninstall: () => void = () => {};
beforeEach(() => {
  uninstall = installPrScope();
});
afterEach(() => {
  uninstall();
  resetAccountRevisionForTests();
});

describe("previousGithubData", () => {
  it("a switch from a default-served identity finds the old answer as placeholder", async () => {
    // The global revision never moves: the active identity stays the default.
    await setAccountRevision("rev-default");
    adopt(answer("u-default", "rev-default"));
    const before = makeStatus({ updatedAt: "as-default" });
    queryClient.setQueryData(statusKey(fixtureRef), before);
    expect(statusKey(fixtureRef).at(-1)).toBe("account:rev-default");

    adopt(answer("u-work", "rev-work"));
    // Another tab's identity elsewhere answered meanwhile: an earlier, unrelated answer.
    queryClient.setQueryData(
      ["pr", "octo/purr#7", "status", "account:rev-other"],
      makeStatus({ updatedAt: "as-other" }),
    );
    const key = statusKey(fixtureRef);
    expect(key.at(-1)).toBe("account:rev-work");
    expect(previousGithubData(queryClient, key)).toEqual(before);
  });

  it("a checks placeholder from another identity offers no state change", async () => {
    await setAccountRevision("rev-default");
    adopt(answer("u-maintainer", "rev-default"));
    const before = makeChecksPayload({ stateActions: ["convert-to-draft", "close"] });
    queryClient.setQueryData(checksKey(fixtureRef), before);

    adopt(answer("u-reader", "rev-reader"));
    const key = checksKey(fixtureRef);
    expect(key.at(-1)).toBe("account:rev-reader");
    // The offer was the earlier viewer's permission; the rest of the observation still shows.
    expect(previousGithubData(queryClient, key)).toEqual({ ...before, stateActions: [] });
  });
});
