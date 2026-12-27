import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchGitHubTransport, AccountNotWritableError } from "../src/githubTransport.ts";
import { AccountChangedError, type Lease } from "../src/account/account.ts";
import type { HostProfile } from "../src/account/hostProfile.ts";
import {
  GitHubAbortError,
  GitHubNetworkError,
  GitHubTimeoutError,
  GitHubTooLongError,
} from "../src/githubErrors.ts";
import { createGitHub } from "../src/github.ts";
import { createDisposerScope } from "../src/cache.ts";
import { createConnectivity } from "../src/connectivity.ts";
import { createFakeGitHubEngine, fakeAccount } from "./helpers/fakeGitHubEngine.ts";

function makeMockLease(overrides?: Partial<Lease>): Lease {
  const profile: HostProfile = {
    host: "github.com",
    rest: "https://api.github.com",
    graphql: "https://api.github.com/graphql",
    uploads: "https://uploads.github.com",
    web: "https://github.com",
  };
  return {
    kind: "current",
    generation: 42,
    profile,
    principal: { host: "github.com", userId: "U_1", login: "octocat" },
    writable: true,
    accountKey: "account-under-test",
    authorize: (url: string) => {
      try {
        const parsed = new URL(url);
        if (parsed.hostname === "api.github.com" || parsed.hostname === "uploads.github.com") {
          return "T";
        }
      } catch {
        return null;
      }
      return null;
    },
    ...overrides,
  };
}

void test("REST URL building with query and path", async () => {
  let seenUrl = "";
  const mockFetch: typeof fetch = async (input) => {
    seenUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return new Response(JSON.stringify([{ id: 1 }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  const res = await transport(lease, {
    method: "GET",
    endpoint: "rest",
    path: "/repos/o/r/pulls",
    query: { state: "open" },
    write: false,
  });

  assert.equal(seenUrl, "https://api.github.com/repos/o/r/pulls?state=open");
  assert.equal(res.status, 200);
  assert.equal(res.generation, 42);
  assert.deepEqual(JSON.parse(res.body), [{ id: 1 }]);
});

void test("GraphQL endpoint URL is exactly profile.graphql with empty path", async () => {
  let seenUrl = "";
  let seenInit: RequestInit | undefined;
  const mockFetch: typeof fetch = async (input, init) => {
    seenUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seenInit = init;
    return new Response(JSON.stringify({ data: { viewer: { login: "octocat" } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  const res = await transport(lease, {
    method: "POST",
    endpoint: "graphql",
    path: "",
    write: false,
    body: JSON.stringify({ query: "{ viewer { login } }" }),
  });

  assert.equal(seenUrl, "https://api.github.com/graphql");
  assert.equal(seenInit?.method, "POST");
  assert.equal(res.status, 200);
});

void test("headers: Authorization Bearer T, User-Agent purr/<version>, Accept application/vnd.github+json, and redirect manual", async () => {
  let seenInit: RequestInit | undefined;
  const mockFetch: typeof fetch = async (_input, init) => {
    seenInit = init;
    return new Response("ok", { status: 200 });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "1.2.3",
  });

  const lease = makeMockLease();
  await transport(lease, {
    method: "GET",
    endpoint: "rest",
    path: "/user",
    write: false,
  });

  assert.ok(seenInit);
  assert.equal(seenInit.redirect, "manual");

  const headers = new Headers(seenInit.headers);
  assert.equal(headers.get("Authorization"), "Bearer T");
  assert.equal(headers.get("User-Agent"), "purr/1.2.3");
  assert.equal(headers.get("Accept"), "application/vnd.github+json");
});

void test("Accept header override and allowlisted headers kept, non-allowlisted dropped", async () => {
  let seenInit: RequestInit | undefined;
  const mockFetch: typeof fetch = async (_input, init) => {
    seenInit = init;
    return new Response("ok", { status: 200 });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  await transport(lease, {
    method: "POST",
    endpoint: "rest",
    path: "/repos/o/r/issues",
    write: true,
    headers: {
      Accept: "application/vnd.github.raw+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "X-Custom-Untrusted": "malicious",
      Authorization: "Bearer injected-token",
      "User-Agent": "injected-agent",
    },
    body: "{}",
  });

  assert.ok(seenInit);
  const headers = new Headers(seenInit.headers);
  assert.equal(headers.get("Accept"), "application/vnd.github.raw+json");
  assert.equal(headers.get("Content-Type"), "application/json");
  assert.equal(headers.get("X-GitHub-Api-Version"), "2022-11-28");
  assert.equal(headers.get("X-Custom-Untrusted"), null);
  // Authorization and User-Agent must come from purr, not request.headers
  assert.equal(headers.get("Authorization"), "Bearer T");
  assert.equal(headers.get("User-Agent"), "purr/0.2.0");
});

void test("If-None-Match is sent on GET and dropped on other methods", async () => {
  const seen: Record<string, string | null> = {};
  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: async (_input, init) => {
      seen[String(init?.method)] = new Headers(init?.headers).get("If-None-Match");
      return new Response(null, { status: 304, headers: { etag: '"abc"' } });
    },
    version: "0.2.0",
  });
  const lease = makeMockLease();
  const headers = { "If-None-Match": '"abc"' };
  await transport(lease, {
    method: "GET",
    endpoint: "rest",
    path: "/repos/o/r",
    write: false,
    headers,
  });
  await transport(lease, {
    method: "POST",
    endpoint: "rest",
    path: "/repos/o/r/issues",
    write: true,
    headers,
    body: "{}",
  });
  assert.equal(seen["GET"], '"abc"');
  assert.equal(seen["POST"], null);
});

void test("dangerous and invalid paths are rejected without fetch", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response("ok", { status: 200 });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  const dangerousPaths = [
    "https://x/y",
    "//evil/x",
    "/a/../b",
    "/a\\b",
    "javascript:x",
    "/a/%2e%2e/b",
    ".%2e",
    "%2E%2E",
    "/repos/o/r?state=open",
    "/repos/o/r#section",
  ];

  for (const path of dangerousPaths) {
    await assert.rejects(
      async () => {
        await transport(lease, {
          method: "GET",
          endpoint: "rest",
          path,
          write: false,
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^Invalid path:/);
        return true;
      },
      `path ${path} should be rejected`,
    );
  }

  assert.equal(fetchCount, 0, "No fetch should occur for dangerous paths");
});

void test("dispatch authorization: current lease must be current", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response("ok", { status: 200 });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => false, // lease is no longer current
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease({ kind: "current" });
  await assert.rejects(async () => {
    await transport(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
    });
  }, AccountChangedError);

  assert.equal(fetchCount, 0);
});

void test("dispatch authorization: candidate lease may only send viewerOnly requests and is exempt from currency check", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response(JSON.stringify({ data: { viewer: { login: "test" } } }), {
      status: 200,
    });
  };

  let currencyCheckCalled = false;
  const transport = fetchGitHubTransport({
    isCurrent: () => {
      currencyCheckCalled = true;
      return false; // even if false, candidate is exempt
    },
    fetch: mockFetch,
    version: "0.2.0",
  });

  const candidateLease = makeMockLease({ kind: "candidate", writable: false });

  // 1. Non-viewerOnly request must be rejected without fetch
  await assert.rejects(
    async () => {
      await transport(candidateLease, {
        method: "GET",
        endpoint: "rest",
        path: "/user",
        write: false,
        viewerOnly: false,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /candidate lease/i);
      return true;
    },
  );
  assert.equal(fetchCount, 0);
  assert.equal(currencyCheckCalled, false, "currency check must not be called for candidate lease");

  // 2. viewerOnly request succeeds
  const res = await transport(candidateLease, {
    method: "POST",
    endpoint: "graphql",
    path: "",
    write: false,
    viewerOnly: true,
  });
  assert.equal(res.status, 200);
  assert.equal(fetchCount, 1);
  assert.equal(currencyCheckCalled, false);
});

void test("dispatch authorization: write: true with non-writable lease rejects AccountNotWritableError", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response("ok", { status: 200 });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const nonWritableLease = makeMockLease({ writable: false });
  await assert.rejects(async () => {
    await transport(nonWritableLease, {
      method: "POST",
      endpoint: "rest",
      path: "/repos/o/r/issues",
      write: true,
    });
  }, AccountNotWritableError);

  assert.equal(fetchCount, 0);
});

void test("endpoint: graphql with non-empty path rejected", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response("ok", { status: 200 });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  await assert.rejects(
    async () => {
      await transport(lease, {
        method: "POST",
        endpoint: "graphql",
        path: "/graphql",
        write: false,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      return true;
    },
  );

  assert.equal(fetchCount, 0);
});

void test("uploads with null profile throws 'attachments are not supported on this host'", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response("ok", { status: 200 });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const ghesProfile: HostProfile = {
    host: "ghes.internal",
    rest: "https://ghes.internal/api/v3",
    graphql: "https://ghes.internal/api/graphql",
    uploads: null,
    web: "https://ghes.internal",
  };
  const ghesLease = makeMockLease({
    profile: ghesProfile,
    authorize: () => "T",
  });

  await assert.rejects(
    async () => {
      await transport(ghesLease, {
        method: "POST",
        endpoint: "uploads",
        path: "/assets",
        write: true,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /attachments are not supported on this host/);
      return true;
    },
  );

  assert.equal(fetchCount, 0);
});

void test("uploads endpoint builds URL with non-null profile and query", async () => {
  let seenUrl = "";
  const mockFetch: typeof fetch = async (input) => {
    seenUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return new Response(JSON.stringify({ id: 101, name: "asset.zip" }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease({
    profile: {
      host: "github.com",
      rest: "https://api.github.com",
      graphql: "https://api.github.com/graphql",
      uploads: "https://uploads.github.com",
      web: "https://github.com",
    },
  });

  const res = await transport(lease, {
    method: "POST",
    endpoint: "uploads",
    path: "/repos/o/r/releases/assets",
    query: { name: "asset.zip" },
    write: true,
    body: new Uint8Array([1, 2, 3]),
  });

  assert.equal(seenUrl, "https://uploads.github.com/repos/o/r/releases/assets?name=asset.zip");
  assert.equal(res.status, 201);
});

void test("301 and 500 HTTP responses resolve without throwing", async () => {
  const responses = [
    { status: 301, body: "Moved Permanently" },
    { status: 500, body: "Internal Server Error" },
  ];

  for (const { status, body } of responses) {
    const mockFetch: typeof fetch = async () => {
      return new Response(body, { status });
    };

    const transport = fetchGitHubTransport({
      isCurrent: () => true,
      fetch: mockFetch,
      version: "0.2.0",
    });

    const lease = makeMockLease();
    const res = await transport(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/repos/o/r",
      write: false,
    });

    assert.equal(res.status, status);
    assert.equal(res.body, body);
  }
});

void test("TypeError during fetch becomes GitHubNetworkError", async () => {
  let callCount = 0;
  const mockFetch: typeof fetch = async () => {
    callCount++;
    throw new TypeError("fetch failed: connection refused");
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  await assert.rejects(async () => {
    await transport(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
    });
  }, GitHubNetworkError);
  assert.equal(callCount, 1);
});

void test("caller abort becomes GitHubAbortError", async () => {
  // 1. Pre-aborted signal
  const preAborted = AbortSignal.abort("cancelled by user");
  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: async () => new Response("ok"),
    version: "0.2.0",
  });

  const lease = makeMockLease();
  await assert.rejects(async () => {
    await transport(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
      signal: preAborted,
    });
  }, GitHubAbortError);

  // 2. Aborted mid-flight
  const controller = new AbortController();
  const mockFetch: typeof fetch = async (_input, init) => {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
      setTimeout(() => controller.abort(), 10);
    });
  };

  const transport2 = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  await assert.rejects(async () => {
    await transport2(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
      signal: controller.signal,
    });
  }, GitHubAbortError);
});

void test("timeoutMs triggers GitHubTimeoutError", async () => {
  let timedOut = false;
  const mockFetch: typeof fetch = async (_input, init) => {
    timedOut = true;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    });
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  await assert.rejects(async () => {
    await transport(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/user",
      write: false,
      timeoutMs: 25,
    });
  }, GitHubTimeoutError);
  assert.equal(timedOut, true);
});

void test("timeoutMs <= 0 is rejected as TypeError without fetching", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response("ok");
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease();
  for (const timeoutMs of [0, -1, -500]) {
    await assert.rejects(async () => {
      await transport(lease, {
        method: "GET",
        endpoint: "rest",
        path: "/user",
        write: false,
        timeoutMs,
      });
    }, TypeError);
  }

  assert.equal(fetchCount, 0, "No fetch should occur for non-positive timeoutMs");
});

void test("lease.authorize returning null refuses request without fetch", async () => {
  let fetchCount = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCount++;
    return new Response("ok");
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const lease = makeMockLease({
    authorize: () => null,
  });

  await assert.rejects(
    async () => {
      await transport(lease, {
        method: "GET",
        endpoint: "rest",
        path: "/user",
        write: false,
      });
    },
    (err: unknown) => {
      assert.ok(err instanceof Error);
      return true;
    },
  );

  assert.equal(fetchCount, 0);
});

void test("fake httpTransport rejects invalid path with ? just like real transport", async () => {
  const engine = createFakeGitHubEngine();
  const account = fakeAccount();
  const transport = engine.httpTransport({ account });
  const lease = await account.lease();

  await assert.rejects(
    transport(lease, {
      method: "GET",
      endpoint: "rest",
      path: "/repos/o/r/compare/a...b?per_page=1",
      write: false,
    }),
    /Invalid path/,
  );
});

void test("fake httpTransport returns immutable response headers that throw TypeError on mutation", async () => {
  const engine = createFakeGitHubEngine();
  const account = fakeAccount();
  const transport = engine.httpTransport({ account });
  const lease = await account.lease();

  const res = await transport(lease, {
    method: "POST",
    endpoint: "graphql",
    path: "",
    write: false,
  });

  assert.throws(() => {
    res.headers.set("x-ratelimit-resource", "graphql");
  }, TypeError);
  assert.throws(() => {
    res.headers.append("x-test", "val");
  }, TypeError);
  assert.throws(() => {
    res.headers.delete("content-type");
  }, TypeError);
});

void test("mergeBaseFor drives real fetchGitHubTransport with query params and compare path", async () => {
  let seenUrl = "";
  const mockFetch: typeof fetch = async (input) => {
    seenUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return new Response(
      JSON.stringify({ merge_base_commit: { sha: "0123456789abcdef0123456789abcdef01234567" } }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  };

  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    fetch: mockFetch,
    version: "0.2.0",
  });

  const account = fakeAccount();
  const client = createGitHub({
    http: transport,
    account,
    connectivity: createConnectivity(),
    scope: createDisposerScope(),
  });

  const sha = await client.mergeBaseFor(
    "owner/repo",
    "main",
    "abcd1234abcd1234abcd1234abcd1234abcd1234",
  );
  assert.equal(sha, "0123456789abcdef0123456789abcdef01234567");
  assert.ok(
    seenUrl.includes("/repos/owner/repo/compare/main...abcd1234abcd1234abcd1234abcd1234abcd1234"),
  );
  const parsedUrl = new URL(seenUrl);
  assert.equal(parsedUrl.searchParams.get("per_page"), "1");
  assert.equal(parsedUrl.searchParams.get("page"), "2");
});

void test("an answer longer than its caller takes is given up as it comes", async () => {
  let sent = 0;
  let isCancelled = false;
  const transport = fetchGitHubTransport({
    isCurrent: () => true,
    version: "0.2.0",
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (stream) => {
            sent += 1;
            if (sent > 50) stream.close();
            else stream.enqueue(new TextEncoder().encode("é".repeat(500)));
          },
          cancel: () => {
            isCancelled = true;
          },
        }),
      ),
  });
  const read = async (maxBytes: number) =>
    await transport(makeMockLease(), {
      method: "GET",
      endpoint: "rest",
      path: "/repos/o/r/pulls/1/files",
      write: false,
      maxBytes,
    });
  await assert.rejects(read(5000), GitHubTooLongError);
  assert.ok(sent < 20, String(sent));
  assert.equal(isCancelled, true);
  sent = 0;
  assert.equal((await read(50_000)).body, "é".repeat(25_000));
});
