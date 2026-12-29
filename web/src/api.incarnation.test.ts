// A scoped answer is adopted only under the binding incarnation the tab holds: the PR's acting
// answer is the one thing that moves it, and an answer read under an ended binding is dropped
// (JSON, bytes, stream records and write answers alike) and read again.

import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  BINDING_INCARNATION_HEADER,
  REBOUND_TEXT,
  prApiPath,
  type PrActingPayload,
} from "@purr/api-types";
import {
  ApiError,
  DiscardedResponseError,
  IncarnationEndedError,
  api,
  apiBytes,
  apiNdjson,
  captureWriteBinding,
  incarnationOfPr,
  post,
} from "./api.ts";
import { resetAccountRevisionForTests } from "./test/hosts.ts";
import { queryClient } from "./queryClient.ts";
import {
  actingKey,
  adoptActing,
  ensureActing,
  installPrScope,
  staleActing,
} from "./queries/acting.ts";
import { defineQuery } from "./queries/define.ts";
import { assetUrlsKey, prKey, resolvePrKey, userProfileKey } from "./queries/keys.ts";
import { prReadScope } from "./lib/prRef.ts";

const ref = { locator: "test:L1", repoPath: "octo/purr", repoName: "purr", number: 7 };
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

const headers = (incarnation: string | null): Record<string, string> => ({
  "x-purr-account": "rev-work",
  ...(incarnation === null ? {} : { [BINDING_INCARNATION_HEADER]: incarnation }),
});

const json = (body: unknown, incarnation: string | null, status = 200): Response => {
  const text = JSON.stringify(body);
  const response = new Response(text, {
    status,
    headers: { "content-type": "application/json", ...headers(incarnation) },
  });
  response.json = () => Promise.resolve(JSON.parse(text));
  return response;
};

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** A fetch answering by route; `bound` is the server's live incarnation, which acting reports. */
const server = (
  route: (
    path: string,
    method: string,
    headers: Record<string, string>,
  ) => Response | Promise<Response>,
) => {
  const calls: { path: string; method: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const call = {
        path: urlOf(input),
        method: (init?.method ?? "GET").toUpperCase(),
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- executeFetch passes a plain record
        headers: (init?.headers as Record<string, string> | undefined) ?? {},
      };
      calls.push(call);
      return Promise.resolve(route(call.path, call.method, call.headers));
    }),
  );
  return {
    actingReads: () => calls.filter((c) => c.method === "GET" && c.path === `${PR}/acting`),
    to: (tail: string) => calls.filter((c) => c.path.startsWith(`${PR}/${tail}`)),
  };
};

let uninstall: () => void = () => {};
beforeEach(() => {
  uninstall = installPrScope();
  // The server has read the locator: a GitHub PR, which needs an account.
  queryClient.setQueryData(resolvePrKey("locator", ref.locator), {
    ref: { ...ref, repoOwner: "octo", needsAccount: true },
  });
});
afterEach(() => {
  uninstall();
  queryClient.clear();
  resetAccountRevisionForTests();
});

describe("binding incarnation adoption", () => {
  it("drops a JSON answer read under an ended incarnation after asking acting once", async () => {
    const net = server((path) =>
      path === `${PR}/acting` ? json(acting(), "i2") : json({ body: "as A" }, "i1"),
    );
    await ensureActing(ref);
    const reads = net.actingReads().length;
    await expect(api(`${PR}/session`)).rejects.toBeInstanceOf(IncarnationEndedError);
    expect(net.actingReads()).toHaveLength(reads + 1);
  });

  it("adopts an answer newer than the tab's once acting catches up", async () => {
    let live = "i1";
    const net = server((path) =>
      path === `${PR}/acting` ? json(acting(), live) : json({ body: "as B" }, "i2"),
    );
    await ensureActing(ref);
    live = "i2";
    await expect(api(`${PR}/session`)).resolves.toEqual({ body: "as B" });
    expect(net.actingReads()).toHaveLength(2);
  });

  it("drops bytes read under an ended incarnation", async () => {
    server((path) =>
      path === `${PR}/acting`
        ? json(acting(), "i2")
        : new Response("A's bytes", { status: 200, headers: headers("i1") }),
    );
    await ensureActing(ref);
    await expect(apiBytes(`${PR}/raw?path=a.png&rev=h`)).rejects.toBeInstanceOf(
      IncarnationEndedError,
    );
  });

  it("drops bytes whose binding ended while their body was read", async () => {
    let live = "i1";
    server((path) => {
      if (path === `${PR}/acting`) return json(acting(), live);
      const response = new Response("A's bytes", { status: 200, headers: headers("i1") });
      const read = response.arrayBuffer.bind(response);
      // The tab rebinds after the headers were adopted, before the body ends.
      response.arrayBuffer = async () => {
        live = "i2";
        await queryClient.fetchQuery({
          queryKey: actingKey(ref),
          queryFn: () => Promise.resolve(adoptActing(ref, acting(), "i2")),
          staleTime: 0,
        });
        return read();
      };
      return response;
    });
    await ensureActing(ref);
    await expect(apiBytes(`${PR}/raw?path=a.png&rev=h`)).rejects.toBeInstanceOf(
      IncarnationEndedError,
    );
  });

  it("never yields a stream record once the stream's binding has ended", async () => {
    let live = "i1";
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "a" })}\n`));
        // The second record arrives after the tab rebinds.
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "b" })}\n`));
          controller.close();
        }, 20);
      },
    });
    server((path) =>
      path === `${PR}/acting`
        ? json(acting(), live)
        : new Response(stream, {
            status: 200,
            headers: { "content-type": "application/x-ndjson", ...headers("i1") },
          }),
    );
    await ensureActing(ref);
    const records: string[] = [];
    const reading = (async () => {
      for await (const record of apiNdjson<{ kind: string }>(
        `${PR}/line-history?path=a`,
        new AbortController().signal,
      )) {
        records.push(record.kind);
        if (record.kind === "a") {
          live = "i2";
          await queryClient.fetchQuery({
            queryKey: actingKey(ref),
            queryFn: () => Promise.resolve(adoptActing(ref, acting(), "i2")),
            staleTime: 0,
          });
        }
      }
    })();
    await expect(reading).rejects.toBeInstanceOf(IncarnationEndedError);
    expect(records).toEqual(["a"]);
  });

  it("drops a write's answer read under an ended incarnation", async () => {
    server((path) =>
      path === `${PR}/acting` ? json(acting(), "i2") : json({ threads: ["as A"] }, "i1"),
    );
    await ensureActing(ref);
    await expect(post(`${PR}/review/comments`, { body: "x" })).rejects.toBeInstanceOf(
      IncarnationEndedError,
    );
  });

  it("a write whose binding moved while it waited goes out under the one it was issued under: the server refuses it", async () => {
    let actingReads = 0;
    const rebound = Promise.withResolvers<void>();
    const net = server(async (path, _method, sent) => {
      if (path !== `${PR}/acting`) {
        // The server admits a write only under the PR's live incarnation.
        if (sent[BINDING_INCARNATION_HEADER] !== "i2")
          return json({ error: REBOUND_TEXT, code: "rebound" }, "i2", 409);
        return json({ threads: [] }, "i2");
      }
      actingReads += 1;
      if (actingReads === 1) return json(acting(), "i1");
      await rebound.promise;
      return json(acting(), "i2");
    });
    await ensureActing(ref);
    // The acting answer is read again (a rebind in flight); the write issued now waits for it.
    staleActing(prKey(ref));
    const write = post(`${PR}/review/comments`, { body: "x" });
    rebound.resolve();
    await expect(write).rejects.toMatchObject({ code: "rebound", message: REBOUND_TEXT });
    expect(net.to("review/comments").map((c) => c.headers[BINDING_INCARNATION_HEADER])).toEqual([
      "i1",
    ]);
  });

  it.each(["artifacts/search", "artifacts/load", "repo/octo/purr/highlight/bulk"])(
    "a read sent as POST (%s) whose binding moved while it waited is never sent",
    async (tail) => {
      let live = "i1";
      const net = server((path) => json(path === `${PR}/acting` ? acting() : {}, live));
      await ensureActing(ref);
      live = "i2";
      staleActing(prKey(ref));
      await expect(post(`${PR}/${tail}`, {})).rejects.toBeInstanceOf(DiscardedResponseError);
      expect(net.to(tail)).toHaveLength(0);
      // Issued again, under the binding as it is now, it goes out.
      await expect(post(`${PR}/${tail}`, {})).resolves.toEqual({});
    },
  );

  it("a write names the incarnation of the binding its gesture captured, not the PR's at send", async () => {
    let live = "i1";
    const net = server((path) => json(path === `${PR}/acting` ? acting() : {}, live));
    await ensureActing(ref);
    const gesture = captureWriteBinding(prKey(ref));
    live = "i2";
    await ensureActing(ref).then(() => staleActing(prKey(ref)));
    await vi.waitFor(() => expect(incarnationOfPr(prKey(ref))).toBe("i2"));
    await post(`${PR}/review/comments`, { body: "x" }, gesture).catch(() => undefined);
    await post(`${PR}/review/comments`, { body: "y" }).catch(() => undefined);
    expect(net.to("review/comments").map((c) => c.headers[BINDING_INCARNATION_HEADER])).toEqual([
      "i1",
      "i2",
    ]);
  });

  it("a query whose answer was dropped reads again under the current incarnation", async () => {
    let answered = "i1";
    const net = server((path) => {
      if (path === `${PR}/acting`) return json(acting(), "i2");
      const response = json({ as: answered }, answered);
      answered = "i2";
      return response;
    });
    await ensureActing(ref);
    const { result } = renderHook(
      () =>
        useQuery(
          defineQuery({
            class: "on-demand",
            account: "github",
            queryKey: ["pr", prKey(ref), "session-probe"],
            retryDelay: 0,
            queryFn: () => api<{ as: string }>(`${PR}/session`),
          }),
        ),
      {
        wrapper: ({ children }) =>
          createElement(QueryClientProvider, { client: queryClient }, children),
      },
    );
    await vi.waitFor(() => expect(result.current.data).toEqual({ as: "i2" }));
    expect(net.to("session")).toHaveLength(2);
  });
});

describe("binding-gone on a scoped read", () => {
  it("asks acting again and retries the read once", async () => {
    let gone = 1;
    const net = server((path) => {
      if (path === `${PR}/acting`) return json(acting(), "i1");
      if (gone-- > 0) return json({ code: "binding-gone", error: "gone" }, null, 409);
      return json({ name: "Octo" }, "i1");
    });
    await ensureActing(ref);
    const reads = net.actingReads().length;
    await expect(api(`${PR}/user/octo`)).resolves.toEqual({ name: "Octo" });
    expect(net.to("user/octo")).toHaveLength(2);
    expect(net.actingReads()).toHaveLength(reads + 1);
  });

  it("surfaces a second binding-gone as the read's error", async () => {
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(acting(), "i1")
        : json({ code: "binding-gone", error: "gone" }, null, 409),
    );
    await ensureActing(ref);
    const failure = await api(`${PR}/user/octo`).catch((error: unknown) => error);
    expect(failure instanceof ApiError && failure.code).toBe("binding-gone");
    expect(net.to("user/octo")).toHaveLength(2);
  });

  it("sends an artifact search again, though it is a POST", async () => {
    let gone = 1;
    const net = server((path) => {
      if (path === `${PR}/acting`) return json(acting(), "i1");
      if (gone-- > 0) return json({ code: "binding-gone", error: "gone" }, null, 409);
      return json({ total: 0 }, "i1");
    });
    await ensureActing(ref);
    await expect(post(`${PR}/artifacts/search`, {})).resolves.toEqual({ total: 0 });
    expect(net.to("artifacts/search")).toHaveLength(2);
  });

  it("never sends a minting request again by itself", async () => {
    const net = server((path) =>
      path === `${PR}/acting`
        ? json(acting(), "i1")
        : json({ code: "binding-gone", error: "gone" }, null, 409),
    );
    await ensureActing(ref);
    await expect(post(`${PR}/asset-urls`, { incarnation: "i0", urls: [] })).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(net.to("asset-urls")).toHaveLength(1);
  });
});

describe("a rebind retires what the old binding read", () => {
  it("clears profiles, minted URLs and other revisions' placeholders in one step", async () => {
    server((path) => (path === `${PR}/acting` ? json(acting(), "i1") : json({}, "i1")));
    await ensureActing(ref);
    const scope = prReadScope(ref);
    const profile = userProfileKey(scope, "octo", "rev-work");
    const minted = assetUrlsKey(ref, "i1", "published", [
      "https://github.com/user-attachments/assets/x",
    ]);
    const older = ["pr", prKey(ref), "session", "account:rev-old"];
    const other = ["pr", "test:L2", "session", "account:rev-old"];
    queryClient.setQueryData(profile, { login: "octo", name: "As A" });
    queryClient.setQueryData(minted, { urls: [{ kind: "minted", url: "/a" }] });
    queryClient.setQueryData(older, { as: "old" });
    queryClient.setQueryData(other, { as: "other PR" });
    act(() => {
      queryClient.setQueryData(actingKey(ref), adoptActing(ref, acting(), "i2"));
    });
    expect(queryClient.getQueryData(profile)).toBeUndefined();
    expect(queryClient.getQueryData(minted)).toBeUndefined();
    expect(queryClient.getQueryData(older)).toBeUndefined();
    expect(queryClient.getQueryData(other)).toEqual({ as: "other PR" });
  });
});
