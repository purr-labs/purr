import { QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListHost, ListsBrowseBody, ListsBrowsePayload } from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { heldHosts } from "../lib/hostRevisions.ts";
import {
  authOn,
  hostsAnswer,
  isHostsUrl,
  OTHER_HOST,
  readyHost,
  seedHosts,
  TEST_HOST,
} from "../test/hosts.ts";
import { listsBody, stampsNow } from "../test/lists.ts";
import { browsePrsQuery, isPageOf, moreBrowsePrs } from "./browsePrs.ts";
import { useHostsFingerprint } from "./hosts.ts";
import type { BrowseParams } from "./keys.ts";

const PARAMS: BrowseParams = {
  scope: "all",
  filter: "involves",
  state: "open",
  sort: "updated-desc",
  recentlyClosed: false,
  unresolvedThreads: false,
};
const page = (rest: Partial<ListsBrowsePayload> = {}): ListsBrowsePayload => ({
  rows: [],
  total: 0,
  stamps: stampsNow(),
  sources: [],
  hosts: [{ host: TEST_HOST, status: "ok", remote: { status: "ok" } }],
  ...rest,
});

/** Answers each list with `answer`; the servers say of themselves what the page holds, or `said`. */
const stub = (
  answer: (body: ListsBrowseBody, init?: RequestInit) => ListsBrowsePayload | Promise<Response>,
  said = () => heldHosts()!.hosts.map(({ entry }) => entry),
) => {
  const paths: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      paths.push(path);
      if (isHostsUrl(path)) {
        const [, one] = /^\/api\/hosts\/([^/]+)$/.exec(path) ?? [];
        const entries = said();
        return Response.json(
          hostsAnswer(...entries.filter(({ host }) => one === undefined || host === one)),
        );
      }
      const answered = await answer(listsBody(init), init);
      return answered instanceof Response ? answered : Response.json(answered);
    }),
  );
  return paths;
};

describe("the list over every server", () => {
  const octo = (revision: string) => readyHost(authOn(TEST_HOST, "octo", { revision }));
  const mona = readyHost(authOn(OTHER_HOST, "mona", { revision: "mona.1" }));

  beforeEach(() => seedHosts(octo("octo.1"), mona));
  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it("is as good as its best server, with the fewest requests left; a failure before a sign-out", async () => {
    const remoteOf = async (...remotes: ListHost["remote"][]) => {
      const hosts = remotes.map((remote, n) => ({ host: `h${n}`, status: "ok" as const, remote }));
      stub(() => page({ hosts }));
      return (await queryClient.fetchQuery({ ...browsePrsQuery(PARAMS), staleTime: 0 })).remote;
    };
    const signedOut = { status: "error", code: "signed-out" } as const;
    const offline = { status: "offline" } as const;
    expect(
      await remoteOf(offline, { status: "ok", remaining: 900 }, { status: "ok", remaining: 40 }),
    ).toEqual({ status: "ok", remaining: 40 });
    expect(await remoteOf(signedOut, offline)).toEqual(offline);
    expect(await remoteOf(signedOut)).toEqual(signedOut);
    expect(await remoteOf()).toEqual({ status: "skipped" });
  });

  it("a page is of the list it was asked for, which each of its parameters makes another", async () => {
    stub(() => page());
    const held = await queryClient.fetchQuery(browsePrsQuery(PARAMS));
    const others: Required<BrowseParams> = {
      scope: "github:github.com/octo",
      filter: "author",
      state: "closed",
      sort: "created-desc",
      recentlyClosed: true,
      unresolvedThreads: true,
      authors: ["octo"],
      identities: ["octo"],
      q: "octo",
    };
    for (const [name, value] of Object.entries(others)) {
      expect(isPageOf(held, { ...PARAMS, [name]: value }), name).toBe(false);
    }
    // An account that moves leaves it the same list.
    seedHosts(octo("octo.2"), mona);
    expect(isPageOf(held, { ...PARAMS })).toBe(true);
  });

  it("a read nobody waits for any more is given up", async () => {
    let signal: AbortSignal | null | undefined;
    stub((_body, init) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    });
    const leave = new QueryObserver(queryClient, browsePrsQuery(PARAMS)).subscribe(() => {});
    await waitFor(() => expect(signal).toBeDefined());
    expect(signal?.aborted).toBe(false);
    leave();
    expect(signal?.aborted).toBe(true);
  });

  it("a further page read as an account that has moved on makes the page catch up, and holds", async () => {
    const next = { [TEST_HOST]: "o1" };
    const asked: ListsBrowseBody["next"][] = [];
    const stamps = stampsNow().map((stamp) =>
      stamp.host === TEST_HOST ? { ...stamp, revision: "octo.2" } : stamp,
    );
    const paths = stub(
      (body) => {
        asked.push(body.next);
        return page({ stamps, total: asked.length });
      },
      () => [octo("octo.2"), mona],
    );
    const more = await moreBrowsePrs(PARAMS, next);
    expect(paths).toContain(`/api/hosts/${TEST_HOST}`);
    // The answer was ahead of the page, which has caught up: it holds as it is.
    expect(asked).toEqual([next]);
    expect(more.total).toBe(1);
  });

  it("typed words are asked again when a server that is loading says to", async () => {
    const loading: ListHost = { host: OTHER_HOST, status: "loading", retryAfterMs: 20 };
    const asked: (string | undefined)[] = [];
    stub(({ q }) => {
      asked.push(q);
      return page(asked.length === 1 ? { hosts: [loading] } : {});
    });
    const words = browsePrsQuery({ ...PARAMS, q: "words" });
    const leave = new QueryObserver(queryClient, words).subscribe(() => {});
    await waitFor(() => expect(asked).toEqual(["words", "words"]));
    leave();
  });

  it("to follow the accounts asks for nothing", async () => {
    queryClient.clear();
    const paths = stub(() => page());
    renderHook(() => useHostsFingerprint(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(paths).toEqual([]);
  });
});
