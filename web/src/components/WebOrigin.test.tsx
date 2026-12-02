import { useContext, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { PrRevisionProvider } from "./PrRevisionProvider.tsx";
import { resetAccountRevisionForTests } from "../api.ts";
import { authQuery, useAuth, WebOriginContext } from "../queries/auth.ts";
import { useBoot } from "../queries/boot.ts";
import { makeAuth } from "../test/fixtures.tsx";

const ENTERPRISE = "https://ghe.example:8443";

/** What a consumer of the origin reads: the context's value, spelled out. */
const Origin = (): ReactNode => {
  const origin = useContext(WebOriginContext);
  return <output aria-label="origin">{origin === undefined ? "unknown" : String(origin)}</output>;
};

const respond = (body: unknown, revision: string): Response =>
  Object.assign(
    new Response(null, {
      status: 200,
      headers: { "content-type": "application/json", "x-purr-account": revision },
    }),
    { json: () => Promise.resolve(body) },
  );

const origin = () => screen.getByRole("status", { name: "origin" }).textContent;

describe("WebOriginContext", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
  });

  it("at the root, is the cached auth answer's origin, undefined while nothing is cached", async () => {
    const fetchSpy = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <Origin />
        </PrRevisionProvider>
      </QueryClientProvider>,
    );
    expect(origin()).toBe("unknown");

    client.setQueryData(authQuery().queryKey, makeAuth({ webOrigin: ENTERPRISE }));
    await waitFor(() => expect(origin()).toBe(ENTERPRISE));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is known from a successful auth answer while boot has not answered (timed out)", async () => {
    // Boot also carries the auth fields, but the origin must not wait for it: a boot that
    // never answers is what the app's time-box gives up on.
    const fetchSpy = vi.fn((url: string) =>
      url.endsWith("/api/auth")
        ? Promise.resolve(respond(makeAuth({ revision: "A", webOrigin: ENTERPRISE }), "A"))
        : new Promise<Response>(() => {}),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let booted = false;
    const App = (): ReactNode => {
      booted = useBoot(true).data !== undefined;
      void useAuth().data;
      return (
        <PrRevisionProvider>
          <Origin />
        </PrRevisionProvider>
      );
    };
    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(origin()).toBe(ENTERPRISE));
    expect(booted).toBe(false);
    expect(fetchSpy.mock.calls.some(([url]) => url.endsWith("/api/boot"))).toBe(true);
  });
});
