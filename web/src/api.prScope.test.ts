// PR-scoped requests (tab identity, PR 4a): every PR request waits for its
// PR's acting answer, names the tab's identity, and is adopted against the
// PR's own revision — never the global one.

import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUi } from "./store.ts";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { prApiPath, type PrActingPayload } from "@purr/api-types";
import { ApiError, DiscardedResponseError, api, apiBytes, apiNdjson, post } from "./api.ts";
import { getAccountRevision } from "./lib/hostRevisions.ts";
import {
  hostsAnswerAs,
  isHostsUrl,
  resetAccountRevisionForTests,
  setAccountRevision,
} from "./test/hosts.ts";
import { enqueue } from "./lib/reviewQueue.ts";
import { queryClient } from "./queryClient.ts";
import {
  actingKey,
  actingQuery,
  ensureActing,
  installPrScope,
  type ActingAnswer,
} from "./queries/acting.ts";

// A PR route is scoped only when its segment names a provider (holds a `:`), so this
// locator carries one; the client never reads what it names.
const ref = {
  locator: "test:L1",
  repoPath: "octo/purr",
  repoName: "purr",
  number: 7,
  needsAccount: true,
};
const PR = prApiPath(ref);

const acting = (over: Partial<PrActingPayload> = {}): PrActingPayload => ({
  identityKey: "u-work",
  login: "work",
  revision: "rev-work",
  notice: null,
  choices: [],
  scopes: { repo: { key: "octo/purr", label: "octo/purr" }, owner: { key: "octo", label: "octo" } },
  ...over,
});

const json = (body: unknown, status = 200, revision?: string): Response => {
  const text = JSON.stringify(body);
  const response = new Response(text, {
    status,
    headers: {
      "content-type": "application/json",
      ...(revision === undefined ? {} : { "x-purr-account": revision }),
    },
  });
  // Parsed in the test's own realm: the platform Response parses into another realm's
  // objects, which TanStack's structural sharing never treats as plain (nested objects such
  // as `scopes` would never be kept), unlike a browser's.
  response.json = () => Promise.resolve(JSON.parse(text));
  return response;
};

const ndjson = (revision: string): Response =>
  new Response(`${JSON.stringify({ kind: "end" })}\n`, {
    status: 200,
    headers: { "content-type": "application/x-ndjson", "x-purr-account": revision },
  });

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
}

/** A fetch that answers by route and records every call, with its headers. */
const server = (route: (call: Call) => Response | Promise<Response>) => {
  const calls: Call[] = [];
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: urlOf(input),
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- executeFetch passes a plain record
      headers: (init?.headers as Record<string, string> | undefined) ?? {},
    };
    calls.push(call);
    return Promise.resolve(route(call));
  });
  vi.stubGlobal("fetch", fetch);
  return {
    calls,
    actingReads: () => calls.filter((c) => c.method === "GET" && c.path === `${PR}/acting`),
    to: (tail: string) => calls.filter((c) => c.path.startsWith(`${PR}/${tail}`)),
  };
};

let uninstall: () => void = () => {};
beforeEach(() => {
  // The tab is open, so its ref says it is opened as an account.
  useUi.setState({ tabs: [ref] });
  uninstall = installPrScope();
});
afterEach(() => {
  uninstall();
  resetAccountRevisionForTests();
});

describe("PR-scoped requests", () => {
  it("every PR request names the tab's identity", async () => {
    const net = server((call) => {
      if (call.path === `${PR}/acting`) return json(acting(), 200, "rev-work");
      if (call.path.startsWith(`${PR}/raw`)) return new Response("bytes", { status: 200 });
      if (call.path.startsWith(`${PR}/line-history`)) return ndjson("rev-work");
      return json({}, 200, "rev-work");
    });
    await api(`${PR}/session`);
    await apiBytes(`${PR}/raw?path=a&rev=head`);
    const records: { kind: string }[] = [];
    const stream = apiNdjson<{ kind: string }>(
      `${PR}/line-history?path=a`,
      new AbortController().signal,
    );
    for await (const record of stream) records.push(record);
    expect(records).toEqual([{ kind: "end" }]);
    for (const tail of ["session", "raw", "line-history"]) {
      expect(net.to(tail)).toHaveLength(1);
      expect(net.to(tail)[0]!.headers["X-Purr-Identity"]).toBe("u-work");
    }
  });

  it("an unbound PR's requests name no identity", async () => {
    const net = server((call) =>
      call.path === `${PR}/acting`
        ? json(
            acting({ identityKey: null, login: null, revision: "rev-default" }),
            200,
            "rev-default",
          )
        : json({}, 200, "rev-default"),
    );
    await api(`${PR}/session`);
    expect(net.to("session")[0]!.headers["X-Purr-Identity"]).toBeUndefined();
  });

  it("the acting GET and PUT do not wait for an acting answer", async () => {
    const pending = Promise.withResolvers<Response>();
    let gets = 0;
    const net = server((call) =>
      call.method === "GET" && call.path === `${PR}/acting` && gets++ === 0
        ? pending.promise
        : json(acting({ identityKey: "u-home", revision: "rev-home" }), 200, "rev-home"),
    );
    const first = ensureActing(ref);
    await vi.waitFor(() => expect(net.actingReads()).toHaveLength(1));
    // The answer is not in: neither another GET nor the PUT waits for it.
    const switched = api(`${PR}/acting`, {
      method: "PUT",
      body: JSON.stringify({ identityKey: "x" }),
    });
    const read = api(`${PR}/acting`);
    await expect(switched).resolves.toMatchObject({ revision: "rev-home" });
    await expect(read).resolves.toMatchObject({ revision: "rev-home" });
    pending.resolve(json(acting(), 200, "rev-work"));
    await first;
  });

  it("an identical acting answer keeps previousRevision and does not re-render", async () => {
    let answer = acting({ revision: "rev-a" });
    server((call) =>
      call.path === `${PR}/acting` ? json(answer, 200, answer.revision) : json({}, 200),
    );
    const reread = () =>
      act(() => queryClient.invalidateQueries({ queryKey: actingKey(ref), refetchType: "all" }));
    let renders = 0;
    const { result } = renderHook(
      () => {
        renders++;
        return useQuery(actingQuery(ref)).data;
      },
      {
        wrapper: ({ children }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      },
    );
    await vi.waitFor(() => expect(result.current?.revision).toBe("rev-a"));
    answer = acting({ revision: "rev-b" });
    await reread();
    await vi.waitFor(() => expect(result.current?.revision).toBe("rev-b"));
    const moved = result.current;
    expect(moved).toMatchObject({ revision: "rev-b", previousRevision: "rev-a" });
    const rendersBefore = renders;
    const reads = queryClient.getQueryState(actingKey(ref))?.dataUpdateCount ?? 0;
    await reread();
    await vi.waitFor(() =>
      expect(queryClient.getQueryState(actingKey(ref))?.dataUpdateCount).toBe(reads + 1),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(queryClient.getQueryData(actingKey(ref))).toBe(moved);
    expect(result.current).toBe(moved);
    expect(result.current?.previousRevision).toBe("rev-a");
    expect(renders).toBe(rendersBefore);
  });

  it("a PR write carries the PR's revision", async () => {
    await setAccountRevision("rev-global");
    const net = server((call) =>
      call.path === `${PR}/acting`
        ? json(acting(), 200, "rev-work")
        : json({ ok: true }, 200, "rev-work"),
    );
    await post(`${PR}/reviewed`, { path: "a" });
    expect(net.to("reviewed")[0]!.headers["X-Purr-Account"]).toBe("rev-work");
    expect(getAccountRevision()).toBe("rev-global");
  });

  it("a request to a PR with no acting answer fetches it first, once", async () => {
    const net = server((call) =>
      call.path === `${PR}/acting` ? json(acting(), 200, "rev-work") : json({}, 200, "rev-work"),
    );
    await Promise.all([api(`${PR}/session`), api(`${PR}/status`), api(`${PR}/checks`)]);
    expect(net.actingReads()).toHaveLength(1);
    expect(net.calls[0]!.path).toBe(`${PR}/acting`);
    expect(net.calls).toHaveLength(4);
  });

  it("a request during an acting re-read waits for it", async () => {
    let reread: PromiseWithResolvers<Response> | null = null;
    const net = server((call) => {
      if (call.path === `${PR}/acting`)
        return reread ? reread.promise : json(acting(), 200, "rev-work");
      return json({}, 200, "rev-work");
    });
    await ensureActing(ref);
    reread = Promise.withResolvers<Response>();
    void queryClient.invalidateQueries({ queryKey: actingKey(ref), refetchType: "all" });
    const read = api(`${PR}/session`);
    await vi.waitFor(() => expect(net.actingReads()).toHaveLength(2));
    expect(net.to("session")).toHaveLength(0);
    // The same account, another identity id: the read goes out naming it.
    reread.resolve(json(acting({ identityKey: "u-work-2" }), 200, "rev-work"));
    await read;
    expect(net.to("session")[0]!.headers["X-Purr-Identity"]).toBe("u-work-2");
  });

  describe("a request never goes out under a revision it did not start with", () => {
    const rereadToHome = async () => {
      let reread: PromiseWithResolvers<Response> | null = null;
      const net = server((call) => {
        if (call.path === `${PR}/acting`)
          return reread ? reread.promise : json(acting(), 200, "rev-work");
        // The server admits a write only at the revision the PR acts as now.
        if (call.method !== "GET" && call.headers["X-Purr-Account"] !== "rev-home")
          return json({ error: "account changed", code: "account-changed" }, 409, "rev-home");
        return json({}, 200, "rev-home");
      });
      await ensureActing(ref);
      reread = Promise.withResolvers<Response>();
      void queryClient.invalidateQueries({ queryKey: actingKey(ref), refetchType: "all" });
      await vi.waitFor(() => expect(net.actingReads()).toHaveLength(2));
      const move = () =>
        reread.resolve(
          json(acting({ identityKey: "u-home", revision: "rev-home" }), 200, "rev-home"),
        );
      return { net, move };
    };

    it("a write during a re-read that moves the revision goes out under the one it was issued under: the server refuses it", async () => {
      const { net, move } = await rereadToHome();
      const write = post(`${PR}/review/comments`, { body: "as work" });
      move();
      await expect(write).rejects.toBeInstanceOf(ApiError);
      await expect(write).rejects.toMatchObject({ status: 409, code: "account-changed" });
      expect(net.to("review/comments").map((c) => c.headers["X-Purr-Account"])).toEqual([
        "rev-work",
      ]);
    });

    it("a read during a re-read that moves the revision is discarded unsent", async () => {
      const { net, move } = await rereadToHome();
      const read = api(`${PR}/session`);
      move();
      await expect(read).rejects.toBeInstanceOf(DiscardedResponseError);
      expect(net.to("session")).toHaveLength(0);
    });
  });

  it("concurrent mismatched answers re-read the PR's identity once; nothing goes out under the old revision", async () => {
    await setAccountRevision("rev-global");
    const rereads: PromiseWithResolvers<Response>[] = [];
    const session = Promise.withResolvers<Response>();
    const status = Promise.withResolvers<Response>();
    const net = server((call) => {
      if (call.path === `${PR}/acting`) {
        if (net === undefined || net.actingReads().length === 1)
          return json(acting(), 200, "rev-work");
        const reread = Promise.withResolvers<Response>();
        rereads.push(reread);
        return reread.promise;
      }
      if (call.path === `${PR}/session`) return session.promise;
      if (call.path === `${PR}/status`) return status.promise;
      return json({ ok: true }, 200, "rev-work-2");
    });
    await ensureActing(ref);
    const first = api(`${PR}/session`);
    const second = api(`${PR}/status`);
    await vi.waitFor(() => expect(net.to("status")).toHaveLength(1));
    session.resolve(json({}, 200, "rev-work-2"));
    await expect(first).rejects.toBeInstanceOf(DiscardedResponseError);
    // This one waits on the re-read the first mismatch started.
    const waiting = api(`${PR}/checks`);
    status.resolve(json({}, 200, "rev-work-2"));
    await expect(second).rejects.toBeInstanceOf(DiscardedResponseError);
    await vi.waitFor(() => expect(rereads).toHaveLength(1));
    for (const reread of rereads)
      reread.resolve(json(acting({ revision: "rev-work-2" }), 200, "rev-work-2"));
    // Started under the old revision: dropped unsent, never sent under it.
    await expect(waiting).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(net.to("checks")).toHaveLength(0);
    // The next one goes out once, under the new revision.
    await expect(api(`${PR}/checks`)).resolves.toEqual({ ok: true });
    expect(net.to("checks")).toHaveLength(1);
    expect(net.actingReads()).toHaveLength(2);
  });

  it("a PR write with no acting answer still names the global revision", async () => {
    await setAccountRevision("rev-global");
    const net = server((call) =>
      call.path === `${PR}/acting`
        ? json({ error: "signed out", code: "signed-out" }, 401)
        : json({ error: "signed out", code: "signed-out" }, 401),
    );
    await expect(post(`${PR}/review/comments`, { body: "hi" })).rejects.toMatchObject({
      status: 401,
      code: "signed-out",
    });
    expect(net.to("review/comments")[0]!.headers["X-Purr-Account"]).toBe("rev-global");
    expect(net.to("review/comments")[0]!.headers["X-Purr-Identity"]).toBeUndefined();
  });

  it("an unencoded locator path is scoped to the same PR as its encoded form", async () => {
    const net = server((call) =>
      call.path === `${PR}/acting` ? json(acting(), 200, "rev-work") : json({}, 200, "rev-work"),
    );
    await api(`/api/pr/${ref.locator}/session`);
    expect(net.actingReads()).toHaveLength(1);
    expect(net.calls.at(-1)!.headers["X-Purr-Identity"]).toBe("u-work");
  });

  it("a PR response stamped with another revision is discarded and the PR's identity re-read", async () => {
    await setAccountRevision("rev-global");
    let revision = "rev-work";
    const net = server((call) => {
      if (call.path === `${PR}/acting`) return json(acting({ revision }), 200, revision);
      return json({}, 200, "rev-work-2");
    });
    await ensureActing(ref);
    revision = "rev-work-2";
    await expect(api(`${PR}/session`)).rejects.toBeInstanceOf(DiscardedResponseError);
    await vi.waitFor(() => expect(net.actingReads()).toHaveLength(2));
    await vi.waitFor(() =>
      expect(queryClient.getQueryData<ActingAnswer>(actingKey(ref))?.revision).toBe("rev-work-2"),
    );
    // Another identity's PR: the account is not resynced.
    expect(net.calls.some((c) => isHostsUrl(c.path))).toBe(false);
  });

  it("a default-served PR's mismatched answer resyncs the account, as before", async () => {
    await setAccountRevision("rev-1");
    let revision = "rev-1";
    const net = server((call) => {
      if (call.path === "/api/hosts/github.com") return json(hostsAnswerAs("rev-2"));
      if (call.path === `${PR}/acting`)
        return json(acting({ identityKey: "u-default", revision }), 200, revision);
      return json({}, 200, "rev-2");
    });
    await ensureActing(ref);
    revision = "rev-2";
    await expect(api(`${PR}/session`)).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(net.calls.filter((c) => isHostsUrl(c.path))).toHaveLength(1);
    expect(getAccountRevision()).toBe("rev-2");
  });

  describe("an identity-changed answer re-reads the PR's identity", () => {
    const refused = (revision: string) =>
      json({ error: "This tab's identity changed", code: "identity-changed" }, 409, revision);

    it("a read whose revision moved is discarded (its views re-key to the new revision)", async () => {
      let answer = acting();
      const net = server((call) => {
        if (call.path === `${PR}/acting`) return json(answer, 200, answer.revision);
        return refused("rev-home");
      });
      await ensureActing(ref);
      answer = acting({ identityKey: "u-home", revision: "rev-home" });
      await expect(api(`${PR}/session`)).rejects.toBeInstanceOf(DiscardedResponseError);
      expect(net.actingReads()).toHaveLength(2);
      expect(net.to("session")).toHaveLength(1);
      expect(queryClient.getQueryData<ActingAnswer>(actingKey(ref))?.identityKey).toBe("u-home");
    });

    it("a read whose revision still holds goes again, once, naming the new identity", async () => {
      let answer = acting();
      const net = server((call) => {
        if (call.path === `${PR}/acting`) return json(answer, 200, answer.revision);
        return call.headers["X-Purr-Identity"] === "u-other"
          ? json({ ok: true }, 200, "rev-work")
          : refused("rev-work");
      });
      await ensureActing(ref);
      answer = acting({ identityKey: "u-other" });
      await expect(api(`${PR}/session`)).resolves.toEqual({ ok: true });
      expect(net.to("session").map((c) => c.headers["X-Purr-Identity"])).toEqual([
        "u-work",
        "u-other",
      ]);
    });

    it.each(["artifacts/search", "artifacts/load", "repo/octo/purr/highlight/bulk"])(
      "a read sent as POST (%s) goes again, or is discarded, as a GET is",
      async (tail) => {
        let answer = acting();
        const net = server((call) => {
          if (call.path === `${PR}/acting`) return json(answer, 200, answer.revision);
          return call.headers["X-Purr-Identity"] === answer.identityKey
            ? json({ ok: true }, 200, answer.revision)
            : refused(answer.revision);
        });
        await ensureActing(ref);
        answer = acting({ identityKey: "u-other" });
        await expect(post(`${PR}/${tail}`, {})).resolves.toEqual({ ok: true });
        expect(net.to(tail)).toHaveLength(2);
        answer = acting({ identityKey: "u-home", revision: "rev-home" });
        await expect(post(`${PR}/${tail}`, {})).rejects.toBeInstanceOf(DiscardedResponseError);
        expect(net.to(tail)).toHaveLength(3);
      },
    );

    it("a write is refused, never sent again as the new identity", async () => {
      let answer = acting();
      const net = server((call) => {
        if (call.path === `${PR}/acting`) return json(answer, 200, answer.revision);
        return refused("rev-home");
      });
      await ensureActing(ref);
      answer = acting({ identityKey: "u-home", revision: "rev-home" });
      const write = post(`${PR}/review/comments`, { body: "hi" });
      await expect(write).rejects.toBeInstanceOf(ApiError);
      await expect(write).rejects.toMatchObject({ status: 409, code: "identity-changed" });
      expect(net.to("review/comments")).toHaveLength(1);
      await vi.waitFor(() => expect(net.actingReads()).toHaveLength(2));
    });

    // One identity replaced outside this window (another window, the CLI): the PR's binding
    // and the account changed together, so the account is resynced, as on a mismatch.
    it.each([
      ["a read", () => api(`${PR}/session`)],
      ["a write", () => post(`${PR}/review/comments`, { body: "hi" })],
    ])("%s of a default-served PR resyncs the account", async (_, send) => {
      await setAccountRevision("rev-1");
      let answer = acting({ identityKey: "u-old", revision: "rev-1" });
      const net = server((call) => {
        if (call.path === "/api/hosts/github.com") return json(hostsAnswerAs("rev-2"));
        if (call.path === `${PR}/acting`) return json(answer, 200, answer.revision);
        return refused("rev-2");
      });
      await ensureActing(ref);
      answer = acting({ identityKey: "u-new", revision: "rev-2" });
      await expect(send()).rejects.toBeInstanceOf(Error);
      expect(net.calls.filter((c) => isHostsUrl(c.path))).toHaveLength(1);
      expect(getAccountRevision()).toBe("rev-2");
    });

    it("another identity's PR does not resync the account", async () => {
      await setAccountRevision("rev-global");
      let answer = acting();
      const net = server((call) => {
        if (call.path === `${PR}/acting`) return json(answer, 200, answer.revision);
        return refused("rev-home");
      });
      await ensureActing(ref);
      answer = acting({ identityKey: "u-home", revision: "rev-home" });
      await expect(api(`${PR}/session`)).rejects.toBeInstanceOf(DiscardedResponseError);
      expect(net.calls.some((c) => isHostsUrl(c.path))).toBe(false);
    });

    it("a review write's op is marked refused", async () => {
      let answer = acting();
      const net = server((call) => {
        if (call.path === `${PR}/acting`) return json(answer, 200, answer.revision);
        return refused("rev-home");
      });
      await ensureActing(ref);
      answer = acting({ identityKey: "u-home", revision: "rev-home" });
      const outcome = await enqueue(ref, {
        intent: {
          scope: "head",
          revs: { base: "base-sha", head: "head-sha" },
          headRevs: { base: "base-sha", head: "head-sha" },
          change: { kind: "check", verdicts: new Map([["a", true]]) },
        },
        send: ({ op, epoch }) => post(`${PR}/reviewed?op=${op}&epoch=${epoch}`, { path: "a" }),
        landed: () => {},
      });
      expect(outcome).toMatchObject({ kind: "refused", code: "identity-changed" });
      expect(net.to("reviewed")).toHaveLength(1);
    });
  });

  it("an acting answer whose header and payload disagree is discarded", async () => {
    server(() => json(acting({ revision: "rev-work" }), 200, "rev-other"));
    await expect(api(`${PR}/acting`)).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(getAccountRevision()).toBeNull();
  });

  it("a PR response never moves the global revision", async () => {
    await setAccountRevision("rev-global");
    const net = server((call) =>
      call.path === `${PR}/acting`
        ? json(acting({ revision: "rev-work" }), 200, "rev-work")
        : json({}, 200, "rev-work"),
    );
    await api(`${PR}/session`);
    await expect(api(`${PR}/acting`)).resolves.toMatchObject({ revision: "rev-work" });
    expect(getAccountRevision()).toBe("rev-global");
    expect(net.calls.some((c) => isHostsUrl(c.path))).toBe(false);
  });

  it("a PR response with no revision yet does not adopt globally either", async () => {
    server((call) =>
      call.path === `${PR}/acting`
        ? json(acting({ revision: "rev-work" }), 200, "rev-work")
        : json({}, 200, "rev-work"),
    );
    expect(getAccountRevision()).toBeNull();
    await api(`${PR}/session`);
    expect(getAccountRevision()).toBeNull();
  });

  it("a global response still adopts globally", async () => {
    const net = server(() => json({}, 200, "rev-global"));
    await api("/api/usage");
    expect(getAccountRevision()).toBe("rev-global");
    expect(net.calls[0]!.headers["X-Purr-Identity"]).toBeUndefined();
    expect(net.actingReads()).toHaveLength(0);
  });
});
