// The artifact search's request and key, and Load: whose answer goes under the key it started with.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import { prApiPath, type ArtifactSearchPayload, type PrRefPayload } from "@purr/api-types";
import { plainQuery } from "@purr/search-query";
import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { queryClient } from "../queryClient.ts";
import {
  ARTIFACT_FINGERPRINT_FIXTURE as FP,
  fixtureRef,
  renderWithData,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import { artifactSearchQuery, useLoadArtifacts } from "./artifactSearch.ts";
import { resolvePrKey } from "./keys.ts";

const other = testRef(8);
const VERSIONS = [{ key: "k1", fingerprint: FP }];
const SPEC = plainQuery("needle");

const acting = {
  identityKey: "u",
  login: "u",
  revision: "r",
  notice: null,
  choices: [],
  scopes: { repo: { key: "o/r", label: "o/r" }, owner: { key: "o", label: "o" } },
};

const found = (total: number): ArtifactSearchPayload => ({ matches: [], total, notSearched: [] });

interface Asked {
  path: string;
  body: unknown;
  signal: AbortSignal | null | undefined;
  answer: (payload: ArtifactSearchPayload, incarnation?: string) => void;
}

let uninstall: () => void;
let asked: Asked[] = [];

const bind = (ref: PrRefPayload, incarnation: string): void => {
  queryClient.setQueryData(resolvePrKey("locator", ref.locator), { ref });
  queryClient.setQueryData(actingKey(ref), adoptActing(ref, acting, incarnation));
};

const respond = (payload: unknown, incarnation: string): Response =>
  new Response(JSON.stringify(payload), {
    headers: {
      "content-type": "application/json",
      "x-purr-account": "r",
      "x-purr-incarnation": incarnation,
    },
  });

beforeEach(() => {
  uninstall = installPrScope();
  asked = [];
  resetUi({ pr: fixtureRef, routeSettled: true });
  bind(fixtureRef, "i1");
  bind(other, "i1");
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (!input.includes("/artifacts/")) return Promise.resolve(respond(acting, "i1"));
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
        asked.push({
          path: input,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          signal: init?.signal,
          answer: (payload, incarnation = "i1") => resolve(respond(payload, incarnation)),
        });
      });
    }),
  );
});

afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
  queryClient.clear();
  resetAccountRevisionForTests();
});

const queryOf = (ref: PrRefPayload = fixtureRef, incarnation = "i1") =>
  artifactSearchQuery(ref, incarnation, VERSIONS, SPEC);

const askedOf = async (route: "search" | "load", nth = 0): Promise<Asked> =>
  waitFor(() => {
    const request = asked.filter((a) => a.path.endsWith(`/artifacts/${route}`))[nth];
    if (request === undefined) throw new Error(`no ${route} request ${nth}`);
    return request;
  });

describe("artifactSearchQuery", () => {
  it("posts the versions and the query, with its signal", async () => {
    const answer = queryClient.fetchQuery(queryOf());
    const request = await askedOf("search");
    expect(request.path).toBe(`${prApiPath(fixtureRef)}/artifacts/search`);
    expect(request.body).toEqual({ versions: VERSIONS, query: SPEC });
    expect(request.signal?.aborted).toBe(false);
    const cancelled = expect(answer).rejects.toThrow();
    await queryClient.cancelQueries({ queryKey: queryOf().queryKey });
    expect(request.signal?.aborted).toBe(true);
    await cancelled;
  });

  it("is keyed by the PR, the incarnation, the versions and the query with its options", () => {
    const keys = [
      queryOf(),
      queryOf(other),
      queryOf(fixtureRef, "i2"),
      artifactSearchQuery(fixtureRef, null, VERSIONS, SPEC),
      artifactSearchQuery(fixtureRef, "i1", [{ key: "k2", fingerprint: FP }], SPEC),
      artifactSearchQuery(fixtureRef, "i1", VERSIONS, plainQuery("other")),
      artifactSearchQuery(fixtureRef, "i1", VERSIONS, { ...SPEC, matchCase: true }),
    ].map((query) => JSON.stringify(query.queryKey));
    expect(new Set(keys).size).toBe(keys.length);
    expect(JSON.stringify(queryOf().queryKey)).toBe(keys[0]);
  });

  it("is never read again by itself", () => {
    expect(queryOf().staleTime).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("useLoadArtifacts", () => {
  let mutation: ReturnType<typeof useLoadArtifacts>;
  const Probe = () => {
    mutation = useLoadArtifacts();
    const { data } = useQuery(queryOf());
    return <p>{data?.total ?? "-"}</p>;
  };
  const run = () => act(() => mutation.mutate({ versions: VERSIONS, spec: SPEC }));
  const stored = (ref: PrRefPayload = fixtureRef, incarnation = "i1") =>
    queryClient.getQueryData(queryOf(ref, incarnation).queryKey)?.total;

  it("replaces the answer shown, under the same key", async () => {
    const view = renderWithData(<Probe />, { client: queryClient });
    (await askedOf("search")).answer(found(1));
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    run();
    const request = await askedOf("load");
    expect(request.path).toBe(`${prApiPath(fixtureRef)}/artifacts/load`);
    expect(request.body).toEqual({ versions: VERSIONS, query: SPEC });
    request.answer(found(2));
    await waitFor(() => expect(view.container.textContent).toBe("2"));
    await waitFor(() => expect(mutation.data).toEqual(found(2)));
    expect(asked).toHaveLength(2);
  });

  it("isn't replaced by an ordinary answer arriving late, started before or during it", async () => {
    const view = renderWithData(<Probe />, { client: queryClient });
    const before = await askedOf("search");
    run();
    const request = await askedOf("load");
    expect(before.signal?.aborted).toBe(true);
    void queryClient.refetchQueries({ queryKey: queryOf().queryKey });
    const during = await askedOf("search", 1);
    request.answer(found(2));
    await waitFor(() => expect(view.container.textContent).toBe("2"));
    expect(during.signal?.aborted).toBe(true);
    before.answer(found(1));
    during.answer(found(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(stored()).toBe(2);
  });

  it("stores under the tab it started in when the tab is switched while it runs", async () => {
    renderWithData(<Probe />, { client: queryClient });
    run();
    const request = await askedOf("load");
    act(() => resetUi({ pr: other, routeSettled: true }));
    request.answer(found(2));
    await waitFor(() => expect(stored()).toBe(2));
    expect(stored(other)).toBeUndefined();
  });

  it("drops its answer once the PR's binding incarnation changed", async () => {
    renderWithData(<Probe />, { client: queryClient });
    (await askedOf("search")).answer(found(1));
    await waitFor(() => expect(stored()).toBe(1));
    run();
    const request = await askedOf("load");
    act(() => bind(fixtureRef, "i2"));
    // Even one stamped as the new binding's: it was asked for under the old one.
    request.answer(found(2), "i2");
    await waitFor(() => expect(mutation.isError).toBe(true));
    expect(stored()).not.toBe(2);
    expect(stored(fixtureRef, "i2")).toBeUndefined();
  });
});
