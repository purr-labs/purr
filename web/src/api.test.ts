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
  getAccountRevision,
  setAccountRevision,
  resetAccountRevisionForTests,
  onAccountRevisionChange,
  adoptionOf,
  pathKindOf,
  resyncAuth,
  setUnconfirmedWriteHandler,
} from "./api.ts";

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
  it("a cancelled auth response cannot adopt its revision", async () => {
    await setAccountRevision("rev-1");
    const response = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => response.promise),
    );
    const controller = new AbortController();
    const read = api("/api/auth", { signal: controller.signal });
    controller.abort();
    response.resolve(respond(200, JSON.stringify({ revision: "rev-2" })));
    await expect(read).rejects.toThrow();
    expect(getAccountRevision()).toBe("rev-1");
  });

  it("resolves a 204 with no body to undefined", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(204, null)));
    await expect(send("POST", "/api/x", {})).resolves.toBeUndefined();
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
    const bytes = await apiBytes("/api/raw");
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
    await expect(apiBytes("/api/raw")).rejects.toThrow(ApiError);
  });

  it("keeps the whole error body on ApiError.payload", async () => {
    const body = {
      error: "pin changed",
      code: "confirm_changed",
      box: { headRefOid: "a" },
      operation: { opId: "op1" },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(409, JSON.stringify(body))));
    const error = await api("/api/x").catch((caught: unknown) => caught);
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
      await expect(api("/api/x")).rejects.toBeInstanceOf(ApiError);
      await expect(send("POST", "/api/auth/confirm", { identityKey: "1" })).rejects.toBeInstanceOf(
        ApiError,
      );
      expect(ask).not.toHaveBeenCalled();

      await expect(send("POST", "/api/x", {})).rejects.toBeInstanceOf(DiscardedResponseError);
      expect(ask).toHaveBeenCalledTimes(1);
    });

    it("fails closed with the refusal when nothing can ask", async () => {
      const fetchMock = vi.fn(async () => refusal());
      vi.stubGlobal("fetch", fetchMock);
      const error = await send("POST", "/api/x", {}).catch((caught: unknown) => caught);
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

      const write = send("POST", "/api/x", {});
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

      await expect(send("POST", "/api/x", {})).rejects.toBeInstanceOf(DiscardedResponseError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("extracts SnapshotChangedError on 409 snapshot-changed", async () => {
    const body = {
      code: "snapshot-changed",
      snapshotId: "snap-new",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(409, JSON.stringify(body))));
    const error = await api("/api/diff?snapshot=snap-old").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SnapshotChangedError);
    if (!(error instanceof SnapshotChangedError)) throw new Error("expected SnapshotChangedError");
    expect(error.requested).toBe("snap-old");
    expect(error.current).toBe("snap-new");
  });

  it("normal boot sets the revision before the first mutation (spy order)", async () => {
    const events: string[] = [];

    const mockFetch = vi.fn().mockImplementation((url: string, opts?: RequestInit) => {
      const path = typeof url === "string" ? url : (url as URL).pathname;
      if (path === "/api/boot") {
        events.push("fetch:boot");
        return Promise.resolve(
          respond(200, JSON.stringify({ revision: "rev-boot-1" }), {
            "x-purr-account": "rev-boot-1",
          }),
        );
      }
      events.push(`fetch:mutation:${opts?.method}:${getAccountRevision()}`);
      return Promise.resolve(
        respond(200, JSON.stringify({ ok: true }), {
          "x-purr-account": "rev-boot-1",
        }),
      );
    });
    vi.stubGlobal("fetch", mockFetch);

    // Boot runs
    await api("/api/boot");
    events.push(`revision:${getAccountRevision()}`);

    // Mutation runs
    await send("POST", "/api/mutate", { test: true });

    // Verify spy order: boot sets revision before mutation
    expect(events).toEqual(["fetch:boot", "revision:rev-boot-1", "fetch:mutation:POST:rev-boot-1"]);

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
      if (url.includes("/api/auth")) {
        return Promise.resolve(
          respond(200, JSON.stringify({ revision: "rev-B" }), {
            "x-purr-account": "rev-B",
          }),
        );
      }
      return fetchPromise;
    });
    vi.stubGlobal("fetch", mockFetch);

    // Request starts under revision A
    const reqPromise = api("/api/data");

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
    expect(getAccountRevision()).toBe("rev-B");
  });

  it("concurrent triggers share one auth read", async () => {
    await setAccountRevision("rev-A");

    let authFetchCount = 0;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/auth") {
        authFetchCount++;
        return new Promise((resolve) =>
          setTimeout(
            () =>
              resolve(
                respond(
                  200,
                  JSON.stringify({
                    revision: "rev-B",
                    state: "signed-in",
                    login: "octocat",
                  }),
                  { "x-purr-account": "rev-B" },
                ),
              ),
            10,
          ),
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
    const p1 = api("/api/query1").catch(() => {});
    const p2 = api("/api/query2").catch(() => {});

    await Promise.all([p1, p2]);

    // Exactly ONE /api/auth read was made
    expect(authFetchCount).toBe(1);
    expect(getAccountRevision()).toBe("rev-B");
  });

  it("an identity GET resolving before /api/boot -> no discard, no removal", async () => {
    let removalFired = false;
    const unsubscribe = onAccountRevisionChange(() => {
      removalFired = true;
    });

    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/api/prs/identity")) {
        return Promise.resolve(
          respond(200, JSON.stringify({ identities: { "octo/smoke#1": { title: "PR" } } }), {
            "x-purr-account": "rev-boot-1",
          }),
        );
      }
      return Promise.resolve(respond(200, null));
    });
    vi.stubGlobal("fetch", mockFetch);

    // Identity GET resolves BEFORE /api/boot has been called (currentRevision is null)
    expect(getAccountRevision()).toBeNull();
    const result = await api<{ identities: Record<string, unknown> }>(
      "/api/prs/identity?prs=octo/smoke#1",
    );

    // No discard:
    expect(result.identities["octo/smoke#1"]).toBeDefined();
    // Adopted as bootstrap:
    expect(getAccountRevision()).toBe("rev-boot-1");
    // No removal listener fired (previous was null):
    expect(removalFired).toBe(false);

    unsubscribe();
  });

  it("a non-2xx response stamped with a different revision also triggers resync", async () => {
    await setAccountRevision("rev-A");

    let authFetchCount = 0;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      if (url === "/api/auth") {
        authFetchCount++;
        return Promise.resolve(
          respond(
            200,
            JSON.stringify({
              revision: "rev-B",
              state: "signed-in",
              login: "octocat",
            }),
            { "x-purr-account": "rev-B" },
          ),
        );
      }
      // Returns 500 error stamped with rev-B
      return Promise.resolve(
        respond(500, JSON.stringify({ error: "server error" }), {
          "x-purr-account": "rev-B",
        }),
      );
    });
    vi.stubGlobal("fetch", mockFetch);

    await expect(api("/api/failing")).rejects.toThrow();

    expect(authFetchCount).toBe(1);
    expect(getAccountRevision()).toBe("rev-B");
  });

  it("when /api/boot header and body revision differ, it is not adopted, boot is discarded, and resync via /api/auth is triggered", async () => {
    let authCalled = false;
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      const path = typeof url === "string" ? url : (url as URL).pathname;
      if (path === "/api/boot" || path.endsWith("/api/boot")) {
        return Promise.resolve(
          respond(200, JSON.stringify({ revision: "rev-body-A" }), {
            "x-purr-account": "rev-header-B",
          }),
        );
      }
      if (path === "/api/auth" || path.endsWith("/api/auth")) {
        authCalled = true;
        return Promise.resolve(
          respond(200, JSON.stringify({ revision: "rev-consistent-B" }), {
            "x-purr-account": "rev-consistent-B",
          }),
        );
      }
      return Promise.resolve(respond(200, "{}"));
    });
    vi.stubGlobal("fetch", mockFetch);

    await expect(api("/api/boot")).rejects.toThrow(DiscardedResponseError);
    expect(authCalled).toBe(true);
  });

  it("auth mutations wait for in-flight resyncAuth while GET /api/auth and /api/boot do not", async () => {
    let authResolve: ((res: Response) => void) | null = null;
    let authCallCount = 0;
    let tokenPostDispatched = false;
    let bootDispatched = false;

    const mockFetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const path = typeof url === "string" ? url : (url as URL).pathname;
      if (path === "/api/auth" && (!init?.method || init.method === "GET")) {
        authCallCount++;
        return new Promise<Response>((resolve) => {
          authResolve = resolve;
        });
      }
      if (path === "/api/auth/token" && init?.method === "POST") {
        tokenPostDispatched = true;
        return Promise.resolve(
          respond(200, JSON.stringify({ state: "signed-in", revision: "rev-fresh" }), {
            "x-purr-account": "rev-fresh",
          }),
        );
      }
      if (path === "/api/boot") {
        bootDispatched = true;
        return Promise.resolve(
          respond(200, JSON.stringify({ revision: "rev-boot" }), {
            "x-purr-account": "rev-boot",
          }),
        );
      }
      return Promise.resolve(respond(200, "{}"));
    });
    vi.stubGlobal("fetch", mockFetch);

    // Trigger resyncAuth
    const resyncPromise = resyncAuth();
    expect(authCallCount).toBe(1);

    // Boot dispatches immediately without waiting for inFlightAuth
    const bootPromise = api("/api/boot");
    expect(bootDispatched).toBe(true);
    await bootPromise;

    // Auth mutation waits for inFlightAuth
    const mutationPromise = api("/api/auth/token", { method: "POST", body: "{}" });
    expect(tokenPostDispatched).toBe(false);

    // Settle resyncAuth
    authResolve!(
      respond(200, JSON.stringify({ revision: "rev-resynced" }), {
        "x-purr-account": "rev-resynced",
      }),
    );
    await resyncPromise;

    // Now the mutation should proceed and be dispatched
    await mutationPromise;
    expect(tokenPostDispatched).toBe(true);
  });

  describe("pathKindOf", () => {
    it("matches exact pathnames without endsWith false positives", () => {
      expect(pathKindOf("/api/boot")).toBe("boot");
      expect(pathKindOf("http://127.0.0.1:4000/api/boot")).toBe("boot");
      expect(pathKindOf("/api/auth")).toBe("auth");
      expect(pathKindOf("http://localhost/api/auth")).toBe("auth");
      expect(pathKindOf("/api/auth/token")).toBe("authMutation");
      expect(pathKindOf("/api/auth/gh")).toBe("authMutation");
      expect(pathKindOf("/api/auth/sign-out")).toBe("authMutation");
      expect(pathKindOf("/api/auth/identities/activate")).toBe("authMutation");
      expect(pathKindOf("/api/auth/identities/remove")).toBe("authMutation");
      expect(pathKindOf("/api/auth/identities/profile")).toBe("authMutation");
      expect(pathKindOf("/api/auth/confirm")).toBe("authMutation");
      expect(pathKindOf("/api/auth/keychain-retry")).toBe("authMutation");
      expect(pathKindOf("http://localhost/api/auth/keychain-retry")).toBe("authMutation");
      expect(pathKindOf("http://localhost/api/auth/token")).toBe("authMutation");
      expect(pathKindOf("/api/review/comments")).toBe("normal");
      expect(pathKindOf("/api/prefix/api/boot")).toBe("normal");
      expect(pathKindOf("/api/prefix/api/auth")).toBe("normal");
    });
  });

  describe("adoptionOf table", () => {
    it("boot: header/payload mismatch -> discard+resync", () => {
      expect(adoptionOf("boot", null, "rev-header", "rev-body", null)).toEqual({
        decision: "discard+resync",
        message: "Response discarded: account revision mismatch between header and payload",
      });
    });

    it("boot: adopts revision when current is null", () => {
      expect(adoptionOf("boot", null, "rev-1", "rev-1", null)).toEqual({
        decision: "adopt",
        revision: "rev-1",
      });
      expect(adoptionOf("boot", null, "rev-1", null, null)).toEqual({
        decision: "adopt",
        revision: "rev-1",
      });
      expect(adoptionOf("boot", null, null, "rev-1", null)).toEqual({
        decision: "adopt",
        revision: "rev-1",
      });
    });

    it("boot: passes when current revision is already set", () => {
      expect(adoptionOf("boot", null, "rev-1", "rev-1", "rev-1")).toEqual({
        decision: "pass",
      });
    });

    it("auth: header/payload mismatch -> discard without resync loop", () => {
      expect(adoptionOf("auth", null, "rev-header", "rev-body", null)).toEqual({
        decision: "discard",
        message: "Response discarded: account revision mismatch between header and payload",
      });
    });

    it("auth: adopts new revision differing from current", () => {
      expect(adoptionOf("auth", "rev-1", "rev-2", "rev-2", "rev-1")).toEqual({
        decision: "adopt",
        revision: "rev-2",
      });
    });

    it("auth: passes when revision matches current", () => {
      expect(adoptionOf("auth", "rev-1", "rev-1", "rev-1", "rev-1")).toEqual({
        decision: "pass",
      });
    });

    it("auth mutation from an older account cannot adopt its response revision", () => {
      expect(adoptionOf("authMutation", "rev-1", "rev-old", "rev-old", "rev-2")).toEqual({
        decision: "discard",
        message: "Response discarded: account changed during authentication",
      });
    });

    it("authMutation: shares auth adoption policy", () => {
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
      expect(getAccountRevision()).toBeNull();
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
        "/api/stream",
        new AbortController().signal,
      )) {
        records.push(r);
      }
      expect(records.length).toBe(2);
      expect(getAccountRevision()).toBe("rev-stream-1");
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
        "/api/stream",
        new AbortController().signal,
      )) {
        records.push(r);
      }
      expect(records.length).toBe(2);
      expect(getAccountRevision()).toBe("rev-1");
    });

    it("in-flight revision set while request started null: discards under normal policy", async () => {
      resetAccountRevisionForTests();
      expect(getAccountRevision()).toBeNull();

      let resolveFetch!: (res: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
      vi.stubGlobal("fetch", vi.fn().mockReturnValue(fetchPromise));

      // Stream request starts with requestRevision = null
      const generator = apiNdjson<{ kind: string }>("/api/stream", new AbortController().signal);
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
      expect(getAccountRevision()).toBe("rev-1");
    });

    it("request !== current with response === request: discards without resync", async () => {
      await setAccountRevision("rev-old");

      let authCalled = false;
      let resolveFetch!: (res: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      const mockFetch = vi.fn().mockImplementation((url: string) => {
        if (url === "/api/auth") {
          authCalled = true;
          return Promise.resolve(
            respond(200, JSON.stringify({ revision: "rev-new" }), {
              "x-purr-account": "rev-new",
            }),
          );
        }
        return fetchPromise;
      });
      vi.stubGlobal("fetch", mockFetch);

      const generator = apiNdjson<{ kind: string }>("/api/stream", new AbortController().signal);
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
      expect(getAccountRevision()).toBe("rev-new");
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
      const generator = apiNdjson<{ kind: string }>("/api/stream", new AbortController().signal);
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
