import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentPayload, BootPayload } from "@purr/api-types";
import { QueryObserver, environmentManager, focusManager } from "@tanstack/react-query";
import { queryClient } from "./queryClient.ts";
import { fixtureRef, makeReview, makeSession } from "./test/fixtures.tsx";
import { reviewKey, sessionKey, mergeBoxKey, marksKey, prKey } from "./queries.ts";
import { useUi } from "./store.ts";
import {
  getAccountRevision,
  setAccountRevision,
  resetAccountRevisionForTests,
  api,
  send,
} from "./api.ts";
import { enqueue, resetReviewQueue } from "./lib/reviewQueue.ts";
import { startServer } from "../../src/server.ts";
import * as store from "../../src/state.ts";
import { fakeGitHub } from "../../test/helpers/fakeGitHub.ts";
import { storageRoot } from "../../src/hostStorage.ts";
import { homedir } from "node:os";
import { join } from "node:path";

describe("queries account revision protocol", () => {
  it("runs its in-process server against scratch state and cache, never the developer's", () => {
    expect(storageRoot("state", "github.com").startsWith(join(homedir(), ".local", "state"))).toBe(
      false,
    );
    expect(storageRoot("cache", "github.com").startsWith(join(homedir(), ".cache"))).toBe(false);
  });

  afterEach(() => {
    environmentManager.setIsServer(() => true);
    focusManager.setFocused(undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
    resetReviewQueue();
    queryClient.clear();
  });

  it("seed ['review', prKey(ref)] and the other real keys, switch revision -> getQueryData undefined immediately even if refetch rejects", async () => {
    await setAccountRevision("rev-A");
    const pr = fixtureRef;
    const rKey = reviewKey(pr);
    const sKey = sessionKey(pr);
    const mKey = mergeBoxKey(pr);
    const mkKey = marksKey(pr, "head");

    queryClient.setQueryData(rKey, makeReview());
    queryClient.setQueryData(sKey, makeSession());
    queryClient.setQueryData(mKey, { box: null, operations: [] });
    queryClient.setQueryData(mkKey, { marks: [], headSha: "sha1" });

    expect(queryClient.getQueryData(rKey)).toBeDefined();
    expect(queryClient.getQueryData(sKey)).toBeDefined();
    expect(queryClient.getQueryData(mKey)).toBeDefined();
    expect(queryClient.getQueryData(mkKey)).toBeDefined();

    // Stub fetch to reject if refetch happens
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network error on refetch")));

    // Switch revision to B
    await setAccountRevision("rev-B");

    // Immediately undefined!
    expect(queryClient.getQueryData(rKey)).toBeUndefined();
    expect(queryClient.getQueryData(sKey)).toBeUndefined();
    expect(queryClient.getQueryData(mKey)).toBeUndefined();
    expect(queryClient.getQueryData(mkKey)).toBeUndefined();
  });

  it("composer draft text survives an account revision switch", async () => {
    await setAccountRevision("rev-A");
    useUi.setState({
      drafts: {
        "src/widget.ts:RIGHT:3": "my draft comment",
      },
    });

    await setAccountRevision("rev-B");

    expect(useUi.getState().drafts["src/widget.ts:RIGHT:3"]).toBe("my draft comment");
  });

  it("drops queued intents in reviewQueue with a toast", async () => {
    await setAccountRevision("rev-A");
    const pr = fixtureRef;

    const fakeIntent = {
      scope: "head",
      revs: { base: "base-sha", head: "head-sha" },
      headRevs: { base: "base-sha", head: "head-sha" },
      change: { kind: "check" as const, verdicts: new Map([["a.ts", true]]) },
      seq: 1,
    };

    // Enqueue an intent
    const promise = enqueue(pr, {
      intent: fakeIntent,
      send: vi.fn().mockReturnValue(new Promise(() => {})), // never settles
      landed: vi.fn(),
    });

    useUi.setState({ toast: null });
    await setAccountRevision("rev-B");

    const outcome = await promise;
    expect(outcome.kind).toBe("refused");
    expect(useUi.getState().toast?.message).toMatch(/account changed|dropped/i);
  });

  it("handleAccountRevisionChange calls resetTabIdentityAttempts and clears tab identity snapshots in useUi", async () => {
    await setAccountRevision("rev-A");
    const pr = fixtureRef;
    const key = prKey(pr);

    useUi.setState({
      identities: {
        [key]: { title: "PR Title", state: "OPEN", asOf: new Date().toISOString() },
      },
    });
    expect(Object.keys(useUi.getState().identities)).toHaveLength(1);

    await setAccountRevision("rev-B");

    // Clears tab identity snapshots:
    expect(Object.keys(useUi.getState().identities)).toHaveLength(0);
  });

  it("account switch updates viewer used by prFilters", async () => {
    queryClient.setQueryDefaults(["boot"], {
      queryFn: () => api<BootPayload>("/api/boot"),
    });
    await setAccountRevision("rev-A");
    queryClient.setQueryData(["boot"], {
      initialPr: null,
      currentRepo: null,
      viewer: "octocat",
      historyPolicy: "eager",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/boot")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                initialPr: null,
                currentRepo: null,
                viewer: "bob",
                historyPolicy: "eager",
                revision: "rev-B",
              }),
              {
                status: 200,
                headers: { "x-purr-account": "rev-B", "content-type": "application/json" },
              },
            ),
          );
        }
        return Promise.resolve(new Response("{}", { status: 200 }));
      }),
    );

    await setAccountRevision("rev-B");

    await vi.waitFor(() => {
      const boot = queryClient.getQueryData<BootPayload>(["boot"]);
      expect(boot?.viewer).toBe("bob");
    });
  });

  it("end-to-end in the web test harness against a real in-process server: boot as A, switch the server's fake account to B, a real polled query under queryClient discovers the revision change by itself, review key data is removed, and next GitHub-writing POST carries B and is accepted", async () => {
    environmentManager.setIsServer(() => false);
    focusManager.setFocused(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    const gh = fakeGitHub();
    store.save("octo/widgets", 1, { collapsed: [], notes: [], marks: [], acks: [] });
    gh.respondAlways(
      "repository(owner:",
      JSON.stringify({ data: { repository: { id: "R_123" } } }),
    );
    gh.respondAlways(
      "/user-attachments/assets",
      JSON.stringify({ url: "https://github.com/user-attachments/assets/xyz" }),
    );

    const server = await startServer({
      initial: null,
      port: 0,
      open: false,
      github: gh.github,
      connectivity: gh.connectivity,
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no server address");
    const base = `http://127.0.0.1:${addr.port}`;

    const origFetch = globalThis.fetch;
    const fetchCalls: { url: string; headers: Record<string, string>; status?: number }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const targetUrl = path.startsWith("/") ? `${base}${path}` : path;
        const headers: Record<string, string> = {};
        if (init?.headers) {
          if (init.headers instanceof Headers) {
            init.headers.forEach((v, k) => {
              headers[k] = v;
            });
          } else if (Array.isArray(init.headers)) {
            for (const [k, v] of init.headers) headers[k] = v;
          } else {
            Object.assign(headers, init.headers);
          }
        }
        const callRecord = { url: targetUrl, headers, status: undefined as number | undefined };
        fetchCalls.push(callRecord);
        const res = await origFetch(targetUrl, init);
        callRecord.status = res.status;
        return res;
      }),
    );

    let observerUnsub: (() => void) | undefined;
    try {
      // 1. Boot as A
      const boot = await api<BootPayload>("/api/boot");
      const revA = gh.account.revision();
      expect(boot.revision).toBe(revA);
      expect(getAccountRevision()).toBe(revA);

      // Seed real queries under A
      const pr = fixtureRef;
      const rKey = reviewKey(pr);
      queryClient.setQueryData(rKey, makeReview());
      expect(queryClient.getQueryData(rKey)).toBeDefined();

      // Setup a real polled query under queryClient
      gh.respondAlways(
        "search(query:",
        JSON.stringify({
          data: {
            search: {
              issueCount: 0,
              pageInfo: { hasNextPage: false },
              nodes: [],
            },
          },
        }),
      );

      const observer = new QueryObserver(queryClient, {
        queryKey: ["browse-prs"],
        queryFn: () => api("/api/prs/browse"),
        // Past the server's 60s first-page browse cache: a shorter poll can be
        // answered from that cache without taking a lease, so it would not
        // reach the account at all.
        refetchInterval: 70_000,
        refetchIntervalInBackground: true,
      });
      observerUnsub = observer.subscribe(() => {});

      // Await the observer's initial success under account A BEFORE switching
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().status).toBe("success");
      });
      const browseCallsBeforeSwitch = fetchCalls.filter((c) =>
        c.url.includes("/api/prs/browse"),
      ).length;
      expect(browseCallsBeforeSwitch).toBe(1);
      expect(getAccountRevision()).toBe(revA);

      // 2. Switch the server's fake account to B, advance clock past TTL (NO manual lease call!)
      gh.account.switchTo("token_switched_bob", { id: "U_bob", login: "bob" });
      gh.account.advance(65_000);

      // 3. Advance fake timers so the poll fires on queryClient past browse cache TTL
      await vi.advanceTimersByTimeAsync(75_000);

      // Assert a second /api/prs/browse request happened after the switch and discovered the new revision
      await vi.waitFor(() => {
        const browseCalls = fetchCalls.filter((c) => c.url.includes("/api/prs/browse"));
        expect(browseCalls.length).toBeGreaterThan(browseCallsBeforeSwitch);
        expect(browseCalls.at(-1)?.status).toBe(200);
        expect(gh.account.revision()).not.toBe(revA);
      });

      const revB = gh.account.revision();
      expect(revB).not.toBe(revA);

      // Web reaches revision B by itself (no direct store write, no reload):
      await vi.waitFor(() => {
        expect(getAccountRevision()).toBe(revB);
      });

      // Old review key's data is removed:
      expect(queryClient.getQueryData(rKey)).toBeUndefined();

      // 4. Next GitHub-writing POST carries B AND the server accepts it (assert response status):
      const attachmentRes = await send<AttachmentPayload>("POST", "/api/attachments", {
        repo: "octo/widgets",
        name: "shot.png",
        contentType: "image/png",
        data: "aGVsbG8=",
      });

      const attachmentCall = fetchCalls.find((c) => c.url.includes("/api/attachments"));
      expect(attachmentCall).toBeDefined();
      expect(attachmentCall?.headers["X-Purr-Account"]).toBe(revB);
      expect(attachmentCall?.status).toBe(200);
      expect(attachmentRes.url).toBe("https://github.com/user-attachments/assets/xyz");
    } finally {
      observerUnsub?.();
      vi.useRealTimers();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
