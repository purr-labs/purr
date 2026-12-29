import { afterEach, describe, expect, it, vi } from "vitest";

import { createProductionQueryClient } from "./queryClient.ts";
import {
  ApiError,
  DiscardedResponseError,
  isQuickRetryable,
  isTransientError,
  SnapshotChangedError,
  api,
  apiBytes,
  apiNdjson,
  send,
  adoptionOf,
  pathKindOf,
  setUnconfirmedWriteHandler,
} from "./api.ts";
import { onAccountRevisionChange } from "./lib/hostRevisions.ts";
import { hostsQuery, rereadHost } from "./queries/hosts.ts";
import { launchQuery } from "./queries/launch.ts";
import { queryClient } from "./queryClient.ts";
import {
  hostsAnswer,
  hostsAnswerAs,
  isHostsUrl,
  launchAnswer,
  loadingHost,
  resetAccountRevisionForTests,
  setAccountRevision,
  accountRevision,
} from "./test/hosts.ts";

const respond = (
  status: number,
  body: string | null,
  headers: Record<string, string> = {},
): Response =>
  new Response(body, {
    status,
    headers: {
      ...(body === null ? {} : { "content-type": "application/json" }),
      ...headers,
    },
  });

const ndjsonResponse = (lines: string[], headers: Record<string, string> = {}): Response => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(new TextEncoder().encode(`${line}\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson",
      ...headers,
    },
  });
};

afterEach(() => {
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

describe("api transport", () => {
  it("a cancelled read of the servers cannot adopt its revision", async () => {
    await setAccountRevision("rev-1");
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => response.promise),
    );
    const read = queryClient.fetchQuery({ ...hostsQuery(), staleTime: 0 });
    void queryClient.cancelQueries({ queryKey: hostsQuery().queryKey });
    response.resolve(respond(200, JSON.stringify(hostsAnswerAs("rev-2"))));
    // What was held stands for a cancelled read (TanStack Query's `revert`).
    await expect(read).resolves.toMatchObject({ hosts: [{ revision: "rev-1" }] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(accountRevision()).toBe("rev-1");
  });

  it("resolves a 204 with no body to undefined", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(204, null)));
    await expect(send("POST", "/api/hosts/github.com/x", {})).resolves.toBeUndefined();
  });

  it("apiBytes returns Uint8Array of bytes from response", async () => {
    const raw = new Uint8Array([1, 2, 3, 4]);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(raw, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
      ),
    );
    const bytes = await apiBytes("/api/hosts/github.com/raw");
    expect(bytes).toEqual(raw);
  });

  it("apiBytes throws ApiError on non-ok response with json body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(apiBytes("/api/hosts/github.com/raw")).rejects.toThrow(ApiError);
  });

  it("keeps the whole error body on ApiError.payload", async () => {
    const body = {
      error: "pin changed",
      code: "confirm_changed",
      box: { headRefOid: "a" },
      operation: { opId: "op1" },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(409, JSON.stringify(body))));
    const error = await api("/api/hosts/github.com/x").catch((caught: unknown) => caught);
    if (!(error instanceof ApiError)) throw new Error("expected an ApiError");
    expect(error.code).toBe("confirm_changed");
    expect(error.payload).toEqual(body);
  });

  describe("a write refused for an unconfirmed source", () => {
    const refusal = (rev: string | null = null): Response =>
      respond(
        409,
        JSON.stringify({ code: "account-unconfirmed" }),
        rev === null ? {} : { "x-purr-account": rev },
      );

    let unregister: (() => void) | undefined;
    afterEach(() => {
      unregister?.();
      unregister = undefined;
    });

    it("asks only for a non-GET, non-auth request", async () => {
      // A read is never refused for an unconfirmed source, and an auth route's
      // own refusal must not open the dialog that would post another one.
      const ask = vi.fn(async () => false);
      unregister = setUnconfirmedWriteHandler(ask);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => refusal()),
      );
      await expect(api("/api/hosts/github.com/x")).rejects.toBeInstanceOf(ApiError);
      await expect(
        send("POST", "/api/hosts/github.com/auth/confirm", { identityKey: "1" }),
      ).rejects.toBeInstanceOf(ApiError);
      expect(ask).not.toHaveBeenCalled();

      await expect(send("POST", "/api/hosts/github.com/x", {})).rejects.toBeInstanceOf(
        DiscardedResponseError,
      );
      expect(ask).toHaveBeenCalledTimes(1);
    });

    it("fails closed with the refusal when nothing can ask", async () => {
      const fetchMock = vi.fn(async () => refusal());
      vi.stubGlobal("fetch", fetchMock);
      const error = await send("POST", "/api/hosts/github.com/x", {}).catch(
        (caught: unknown) => caught,
      );
      if (!(error instanceof ApiError)) throw new Error("expected an ApiError");
      expect(error.code).toBe("account-unconfirmed");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("discards a refusal for an older account at once, without asking", async () => {
      // The write left under rev.1, the account changed while it was in
      // flight, and the refusal carried no revision to discard it by.
      await setAccountRevision("rev.1");
      const ask = vi.fn(async () => true);
      unregister = setUnconfirmedWriteHandler(ask);
      const response = Promise.withResolvers<Response>();
      const fetchMock = vi.fn(() => response.promise);
      vi.stubGlobal("fetch", fetchMock);

      const write = send("POST", "/api/hosts/github.com/x", {});
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await setAccountRevision("rev.2");
      response.resolve(refusal());

      await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
      expect(ask).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("discards instead of retrying when the account changed before Keep answered", async () => {
      await setAccountRevision("rev.1");
      unregister = setUnconfirmedWriteHandler(async () => {
        await setAccountRevision("rev.2");
        return true;
      });
      const fetchMock = vi.fn(async () => refusal("rev.1"));
      vi.stubGlobal("fetch", fetchMock);

      await expect(send("POST", "/api/hosts/github.com/x", {})).rejects.toBeInstanceOf(
        DiscardedResponseError,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("the retry carries the write's original revision, even if the account changes while it waits", async () => {
    await setAccountRevision("rev-1");
    const accounts = Promise.withResolvers<Response>();
    const sent: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (isHostsUrl(url)) return accounts.promise;
        sent.push(new Headers(init?.headers).get("x-purr-account"));
        return Promise.resolve(
          sent.length === 1
            ? respond(409, JSON.stringify({ code: "account-unconfirmed" }))
            : respond(409, JSON.stringify({ code: "account-changed" }), {
                "x-purr-account": "rev-2",
              }),
        );
      }),
    );
    // As Keep is done, another window's change is being read.
    const unregister = setUnconfirmedWriteHandler(() => {
      void rereadHost("github.com");
      return Promise.resolve(true);
    });
    try {
      const write = send("POST", "/api/hosts/github.com/thing", { a: 1 });
      write.catch(() => {});
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(sent).toEqual(["rev-1"]);
      accounts.resolve(respond(200, JSON.stringify(hostsAnswerAs("rev-2"))));
      await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
      // The server refuses it, then, rather than writing as the new account.
      expect(sent).toEqual(["rev-1", "rev-1"]);
    } finally {
      unregister();
    }
  });

  it("extracts SnapshotChangedError on 409 snapshot-changed", async () => {
    const body = {
      code: "snapshot-changed",
      snapshotId: "snap-new",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(409, JSON.stringify(body))));
    const error = await api("/api/hosts/github.com/diff?snapshot=snap-old").catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SnapshotChangedError);
    if (!(error instanceof SnapshotChangedError)) throw new Error("expected SnapshotChangedError");
    expect(error.requested).toBe("snap-old");
    expect(error.current).toBe("snap-new");
  });

  it("the launch's answer sets the revision before the first mutation (spy order)", async () => {
    const events: string[] = [];

    const mockFetch = vi.fn().mockImplementation((url: string, opts?: RequestInit) => {
      const path = typeof url === "string" ? url : (url as URL).pathname;
      if (path === "/api/launch") {
        events.push("fetch:launch");
        return Promise.resolve(
          respond(200, JSON.stringify(launchAnswer(hostsAnswerAs("rev-boot-1")))),
        );
      }
      events.push(`fetch:mutation:${opts?.method}:${accountRevision()}`);
      return Promise.resolve(
        respond(200, JSON.stringify({ ok: true }), {
          "x-purr-account": "rev-boot-1",
        }),
      );
    });
    vi.stubGlobal("fetch", mockFetch);

    await queryClient.fetchQuery(launchQuery());
    events.push(`revision:${accountRevision()}`);

    // Mutation runs
    await send("POST", "/api/hosts/github.com/mutate", { test: true });

    // Verify spy order: the launch sets revision before mutation
    expect(events).toEqual([
      "fetch:launch",
      "revision:rev-boot-1",
      "fetch:mutation:POST:rev-boot-1",
    ]);

    // Verify mutation carries X-Purr-Account
    const mutationCall = mockFetch.mock.calls[1]!;
    expect(mutationCall[1]?.headers).toBeDefined();
    const headers = mutationCall[1]?.headers;
    let headerVal: string | null = null;
    if (headers instanceof Headers) {
      headerVal = headers.get("x-purr-account");
    } else if (headers && typeof headers === "object") {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const rec = headers as Record<string, string>;
      headerVal = rec["X-Purr-Account"] ?? rec["x-purr-account"] ?? null;
    }
    expect(headerVal).toBe("rev-boot-1");
  });

  it("a response stamped A arriving when current is B is discarded and the store stays B", async () => {
    await setAccountRevision("rev-A");

    let resolveFetch!: (res: Response) => void;
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });

    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (isHostsUrl(url)) {
        return Promise.resolve(respond(200, JSON.stringify(hostsAnswerAs("rev-B"))));
      }
      return fetchPromise;
    });
    vi.stubGlobal("fetch", mockFetch);

    // Request starts under revision A
    const reqPromise = api("/api/hosts/github.com/data");

    // While in flight, revision changes to B
    await setAccountRevision("rev-B");

    // Now response stamped with A arrives
    resolveFetch(
      respond(200, JSON.stringify({ data: "old" }), {
        "x-purr-account": "rev-A",
      }),
    );

    // Request should be discarded / reject
    await expect(reqPromise).rejects.toThrow();

    // Store revision remains B!
    expect(accountRevision()).toBe("rev-B");
  });

  it("concurrent triggers share one read of the server's accounts", async () => {
    await setAccountRevision("rev-A");

    let authFetchCount = 0;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (isHostsUrl(url)) {
        authFetchCount++;
        return new Promise((resolve) =>
          setTimeout(() => resolve(respond(200, JSON.stringify(hostsAnswerAs("rev-B")))), 10),
        );
      }
      // Stamped with rev-B which triggers resync
      return Promise.resolve(
        respond(200, JSON.stringify({ pr: 1 }), {
          "x-purr-account": "rev-B",
        }),
      );
    });
    vi.stubGlobal("fetch", mockFetch);

    // Fire two queries concurrently that see the new revision
    const p1 = api("/api/hosts/github.com/query1").catch(() => {});
    const p2 = api("/api/hosts/github.com/query2").catch(() => {});

    await Promise.all([p1, p2]);

    // Exactly ONE read of the accounts was made
    expect(authFetchCount).toBe(1);
    expect(accountRevision()).toBe("rev-B");
  });

  it("a read resolving before /api/launch -> no discard, no removal", async () => {
    let removalFired = false;
    const unsubscribe = onAccountRevisionChange(() => {
      removalFired = true;
    });

    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/identity")) {
        return Promise.resolve(
          respond(200, JSON.stringify({ identities: { "octo/smoke#1": { title: "PR" } } }), {
            "x-purr-account": "rev-boot-1",
          }),
        );
      }
      return Promise.resolve(respond(200, null));
    });
    vi.stubGlobal("fetch", mockFetch);

    // The read resolves BEFORE /api/launch has been called (currentRevision is null)
    expect(accountRevision()).toBeNull();
    const result = await api<{ identities: Record<string, unknown> }>(
      "/api/hosts/github.com/identity?prs=octo/smoke#1",
    );

    // No discard:
    expect(result.identities["octo/smoke#1"]).toBeDefined();
    // Adopted as bootstrap:
    expect(accountRevision()).toBe("rev-boot-1");
    // No removal listener fired (previous was null):
    expect(removalFired).toBe(false);

    unsubscribe();
  });

  it("a non-2xx response stamped with a different revision also triggers resync", async () => {
    await setAccountRevision("rev-A");

    let authFetchCount = 0;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (isHostsUrl(url)) {
        authFetchCount++;
        return Promise.resolve(respond(200, JSON.stringify(hostsAnswerAs("rev-B"))));
      }
      // Returns 500 error stamped with rev-B
      return Promise.resolve(
        respond(500, JSON.stringify({ error: "server error" }), {
          "x-purr-account": "rev-B",
        }),
      );
    });
    vi.stubGlobal("fetch", mockFetch);

    await expect(api("/api/hosts/github.com/failing")).rejects.toThrow();

    expect(authFetchCount).toBe(1);
    expect(accountRevision()).toBe("rev-B");
  });

  it("auth mutations wait for a re-read of their server under way while GET /api/hosts and /api/launch do not", async () => {
    let authResolve: ((res: Response) => void) | null = null;
    let authCallCount = 0;
    let tokenPostDispatched = false;
    let tokenPostedAs: string | null = null;
    let launchDispatched = false;
    let listDispatched = false;

    const mockFetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const path = typeof url === "string" ? url : (url as URL).pathname;
      if (path === "/api/hosts") {
        listDispatched = true;
        return Promise.resolve(respond(200, JSON.stringify(hostsAnswer(loadingHost()))));
      }
      if (path === "/api/hosts/github.com") {
        authCallCount++;
        if (authCallCount > 1) {
          return Promise.resolve(respond(200, JSON.stringify(hostsAnswerAs("rev-resynced"))));
        }
        return new Promise<Response>((resolve) => {
          authResolve = resolve;
        });
      }
      if (path === "/api/hosts/github.com/auth/token" && init?.method === "POST") {
        tokenPostDispatched = true;
        tokenPostedAs = new Headers(init.headers).get("x-purr-account");
        return Promise.resolve(
          respond(409, JSON.stringify({ code: "account-changed" }), {
            "x-purr-account": "rev-resynced",
          }),
        );
      }
      if (path === "/api/launch") {
        launchDispatched = true;
        return Promise.resolve(respond(200, "{}"));
      }
      return Promise.resolve(respond(200, "{}"));
    });
    vi.stubGlobal("fetch", mockFetch);

    await setAccountRevision("rev-1");
    const resyncPromise = rereadHost("github.com");
    await vi.waitFor(() => expect(authCallCount).toBe(1));

    // The list of servers and the launch dispatch immediately, without waiting for the re-read
    await api("/api/hosts");
    expect(listDispatched).toBe(true);
    const launchPromise = api("/api/launch");
    expect(launchDispatched).toBe(true);
    await launchPromise;

    // Auth mutation waits for the re-read
    const mutationPromise = api("/api/hosts/github.com/auth/token", { method: "POST", body: "{}" });
    expect(tokenPostDispatched).toBe(false);

    // Settle the re-read
    authResolve!(respond(200, JSON.stringify(hostsAnswerAs("rev-resynced"))));
    await resyncPromise;

    // Now it is dispatched, as the account it was issued under, which the server refuses.
    await expect(mutationPromise).rejects.toMatchObject({ status: 409, code: "account-changed" });
    expect(tokenPostDispatched).toBe(true);
    expect(tokenPostedAs).toBe("rev-1");
  });

  describe("pathKindOf", () => {
    it("matches exact pathnames without endsWith false positives", () => {
      expect(pathKindOf("/api/launch")).toBe("install");
      expect(pathKindOf("http://127.0.0.1:4000/api/launch")).toBe("install");
      expect(pathKindOf("/api/hosts")).toBe("install");
      expect(pathKindOf("http://localhost/api/hosts/github.com")).toBe("install");
      expect(pathKindOf("/api/hosts/github.com/retry")).toBe("install");
      expect(pathKindOf("/api/scopes/resolve")).toBe("install");
      expect(pathKindOf("/api/lists/browse")).toBe("install");
      expect(pathKindOf("/api/storage")).toBe("install");
      expect(pathKindOf("/api/storage/cleanup")).toBe("install");
      expect(pathKindOf("/api/hosts/github.com/storage/clones/an-id/deepen")).toBe("normal");
      expect(pathKindOf("/api/hosts/github.com/repos/octo/purr/clone")).toBe("normal");
      expect(pathKindOf("/api/ai/provider")).toBe("install");
      expect(pathKindOf("/api/ai/settings")).toBe("install");
      expect(pathKindOf("/api/pr/github.com~octo~purr~1/ai/conversations")).toBe("normal");
      expect(pathKindOf("/api/usage")).toBe("install");
      expect(pathKindOf("/api/usage/notice")).toBe("install");
      expect(pathKindOf("/api/asset-urls")).toBe("install");
      expect(pathKindOf("/api/hosts/github.com/usage")).toBe("normal");
      expect(pathKindOf("/api/hosts/github.com/user/mona")).toBe("normal");
      expect(pathKindOf("/api/hosts/github.com/auth/gh-accounts")).toBe("normal");
      expect(pathKindOf("/api/hosts/github.com/auth/token")).toBe("authMutation");
      expect(pathKindOf("/api/hosts/github.com/auth/gh")).toBe("authMutation");
      expect(pathKindOf("/api/hosts/github.com/auth/sign-out")).toBe("authMutation");
      expect(pathKindOf("/api/hosts/github.com/auth/identities/activate")).toBe("authMutation");
      expect(pathKindOf("/api/hosts/github.com/auth/identities/remove")).toBe("authMutation");
      expect(pathKindOf("/api/hosts/github.com/auth/identities/profile")).toBe("authMutation");
      expect(pathKindOf("/api/hosts/github.com/auth/confirm")).toBe("authMutation");
      expect(pathKindOf("/api/hosts/github.com/auth/keychain-retry")).toBe("authMutation");
      expect(pathKindOf("http://localhost/api/hosts/github.com/auth/keychain-retry")).toBe(
        "authMutation",
      );
      expect(pathKindOf("http://localhost/api/hosts/github.com/auth/token")).toBe("authMutation");
      expect(pathKindOf("/api/review/comments")).toBe("normal");
      expect(pathKindOf("/api/prefix/api/launch")).toBe("normal");
      expect(pathKindOf("/api/prefix/api/hosts")).toBe("normal");
    });
  });

  it("a path that should name a server and doesn't is refused, and never sent", async () => {
    const fetched = vi.fn((_path: string) => Promise.resolve(respond(200, "{}")));
    vi.stubGlobal("fetch", fetched);
    for (const path of ["/api/activity?prs=L1", "/api/repos/octo/purr/clone", "/api/prs/recent"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await expect(api(path)).rejects.toThrow(/names no server/);
    }
    expect(fetched).not.toHaveBeenCalled();
    for (const path of [
      "/api/lists/recent",
      "/api/presence",
      "/api/ui-state/global",
      "/api/usage",
      "/api/asset-urls",
      "/api/pr/L1/status",
      "/api/hosts/github.com/repos/octo/purr/clone",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await api(path);
    }
    expect(fetched).toHaveBeenCalledTimes(7);
  });

  describe("adoptionOf table", () => {
    it("install: passes whatever revision it carries and whatever the account is now", () => {
      for (const [requestRev, responseRev, currentRev] of [
        [null, null, null],
        [null, null, "rev-2"],
        ["rev-1", null, "rev-2"],
        ["rev-1", "rev-1", "rev-2"],
      ] as const) {
        expect(adoptionOf("install", requestRev, responseRev, null, currentRev)).toEqual({
          decision: "pass",
        });
      }
    });

    it("auth mutation from an older account cannot adopt its response revision", () => {
      expect(adoptionOf("authMutation", "rev-1", "rev-old", "rev-old", "rev-2")).toEqual({
        decision: "discard",
        message: "Response discarded: account changed during authentication",
      });
    });

    it("auth mutation whose account a snapshot has said already is taken", () => {
      expect(adoptionOf("authMutation", "rev-1", "rev-2", "rev-2", "rev-2")).toEqual({
        decision: "pass",
      });
    });

    it("authMutation: header/payload mismatch is discarded, a new revision adopted, the same one passed", () => {
      expect(adoptionOf("authMutation", null, "rev-header", "rev-body", null)).toEqual({
        decision: "discard",
        message: "Response discarded: account revision mismatch between header and payload",
      });
      expect(adoptionOf("authMutation", "rev-1", "rev-2", "rev-2", "rev-1")).toEqual({
        decision: "adopt",
        revision: "rev-2",
      });
      expect(adoptionOf("authMutation", "rev-1", "rev-1", "rev-1", "rev-1")).toEqual({
        decision: "pass",
      });
    });

    it("normal: passes when response has no revision header", () => {
      expect(adoptionOf("normal", "rev-1", null, null, "rev-1")).toEqual({
        decision: "pass",
      });
    });

    it("normal: adopts revision when both request and current are null (bootstrap)", () => {
      expect(adoptionOf("normal", null, "rev-1", null, null)).toEqual({
        decision: "adopt",
        revision: "rev-1",
      });
    });

    it("normal: passes when request, response, and current match", () => {
      expect(adoptionOf("normal", "rev-1", "rev-1", null, "rev-1")).toEqual({
        decision: "pass",
      });
    });

    it("normal: discard+resync when response changed and request started at then-current", () => {
      expect(adoptionOf("normal", "rev-1", "rev-2", null, "rev-1")).toEqual({
        decision: "discard+resync",
        message: "Response discarded: account revision mismatch",
      });
    });

    it("normal: discard without resync when request was already stale", () => {
      expect(adoptionOf("normal", "rev-0", "rev-2", null, "rev-1")).toEqual({
        decision: "discard",
        message: "Response discarded: account revision mismatch",
      });
    });

    it("normal: discard without resync when current changed while in flight", () => {
      expect(adoptionOf("normal", "rev-1", "rev-1", null, "rev-2")).toEqual({
        decision: "discard",
        message: "Response discarded: account revision mismatch",
      });
    });
  });

  describe("apiNdjson adoption", () => {
    it("null/null adopt: adopts revision when both request and current are null", async () => {
      expect(accountRevision()).toBeNull();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          ndjsonResponse([JSON.stringify({ kind: "entry" }), JSON.stringify({ kind: "end" })], {
            "x-purr-account": "rev-stream-1",
          }),
        ),
      );
      const records = [];
      for await (const r of apiNdjson<{ kind: string }>(
        "/api/hosts/github.com/stream",
        new AbortController().signal,
      )) {
        records.push(r);
      }
      expect(records.length).toBe(2);
      expect(accountRevision()).toBe("rev-stream-1");
    });

    it("consistent: request, response, and current match: passes without discard", async () => {
      await setAccountRevision("rev-1");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          ndjsonResponse([JSON.stringify({ kind: "entry" }), JSON.stringify({ kind: "end" })], {
            "x-purr-account": "rev-1",
          }),
        ),
      );
      const records = [];
      for await (const r of apiNdjson<{ kind: string }>(
        "/api/hosts/github.com/stream",
        new AbortController().signal,
      )) {
        records.push(r);
      }
      expect(records.length).toBe(2);
      expect(accountRevision()).toBe("rev-1");
    });

    it("in-flight revision set while request started null: discards under normal policy", async () => {
      resetAccountRevisionForTests();
      expect(accountRevision()).toBeNull();

      let resolveFetch!: (res: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
      vi.stubGlobal("fetch", vi.fn().mockReturnValue(fetchPromise));

      // Stream request starts with requestRevision = null
      const generator = apiNdjson<{ kind: string }>(
        "/api/hosts/github.com/stream",
        new AbortController().signal,
      );
      const consumePromise = (async () => {
        for await (const record of generator) {
          void record;
        }
      })();

      // While the stream is pending, current revision changes to rev-1
      await setAccountRevision("rev-1");

      // Response arrives stamped with rev-1
      resolveFetch(
        ndjsonResponse([JSON.stringify({ kind: "entry" }), JSON.stringify({ kind: "end" })], {
          "x-purr-account": "rev-1",
        }),
      );

      // Under the unified "normal" policy, requestRev (null) !== currentRev ("rev-1"),
      // so this is discarded. This is the deliberate one-policy choice.
      await expect(consumePromise).rejects.toThrow(DiscardedResponseError);
      expect(accountRevision()).toBe("rev-1");
    });

    it("request !== current with response === request: discards without resync", async () => {
      await setAccountRevision("rev-old");

      let authCalled = false;
      let resolveFetch!: (res: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (isHostsUrl(url)) {
          authCalled = true;
          return Promise.resolve(respond(200, JSON.stringify(hostsAnswerAs("rev-new"))));
        }
        return fetchPromise;
      });
      vi.stubGlobal("fetch", mockFetch);

      const generator = apiNdjson<{ kind: string }>(
        "/api/hosts/github.com/stream",
        new AbortController().signal,
      );
      const consumePromise = (async () => {
        for await (const record of generator) {
          void record;
        }
      })();

      await setAccountRevision("rev-new");

      resolveFetch(
        ndjsonResponse([JSON.stringify({ kind: "entry" }), JSON.stringify({ kind: "end" })], {
          "x-purr-account": "rev-old",
        }),
      );

      await expect(consumePromise).rejects.toThrow(DiscardedResponseError);
      expect(authCalled).toBe(false);
      expect(accountRevision()).toBe("rev-new");
    });

    it("discard uses standard message text", async () => {
      await setAccountRevision("rev-1");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          ndjsonResponse([JSON.stringify({ kind: "entry" }), JSON.stringify({ kind: "end" })], {
            "x-purr-account": "rev-2",
          }),
        ),
      );
      const generator = apiNdjson<{ kind: string }>(
        "/api/hosts/github.com/stream",
        new AbortController().signal,
      );
      await expect(async () => {
        for await (const record of generator) {
          void record;
        }
      }).rejects.toThrowError("Response discarded: account revision mismatch");
    });
  });
});

describe("rate limits", () => {
  const rateLimited = new ApiError("GitHub's rate limit is reached", 429, "rate-limited");

  it("are transient: never a verdict on what was asked for", () => {
    expect(isTransientError(rateLimited)).toBe(true);
  });

  it("are never retried at once, by the app's query client or a defined query", () => {
    expect(isQuickRetryable(rateLimited)).toBe(false);
    expect(isQuickRetryable(new ApiError("bad gateway", 502))).toBe(true);
    const retry = createProductionQueryClient().getDefaultOptions().queries?.retry;
    expect(typeof retry === "function" && retry(0, rateLimited)).toBe(false);
  });
});
