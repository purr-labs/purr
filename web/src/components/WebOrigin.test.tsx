import { heldHostsKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { useContext, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { PrRevisionProvider } from "./PrRevisionProvider.tsx";
import {
  hostsAnswer,
  isHostsUrl,
  readyHost,
  resetAccountRevisionForTests,
  seedAuth,
} from "../test/hosts.ts";
import { useAuth, useWebUrl, WebOriginContext } from "../queries/auth.ts";
import { useLaunch } from "../queries/launch.ts";
import { makeAuth, resetUi } from "../test/fixtures.tsx";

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
    resetUi({ pr: null, tabs: [] });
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

    seedAuth(makeAuth({ webOrigin: ENTERPRISE }));
    await waitFor(() => expect(origin()).toBe(ENTERPRISE));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is known from a successful auth answer while the launch has not answered", async () => {
    // The launch also carries the servers, but the origin must not wait for it: one that
    // never answers is what the app's time-box gives up on.
    const fetchSpy = vi.fn((url: string) =>
      isHostsUrl(url)
        ? Promise.resolve(
            respond(
              hostsAnswer(readyHost(makeAuth({ revision: "A", webOrigin: ENTERPRISE }))),
              "A",
            ),
          )
        : new Promise<Response>(() => {}),
    );
    vi.stubGlobal("fetch", fetchSpy);
    queryClient.removeQueries({ queryKey: heldHostsKey });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let booted = false;
    const App = (): ReactNode => {
      booted = useLaunch((answer) => answer.launch).data !== undefined;
      void useAuth(undefined).data;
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
    expect(fetchSpy.mock.calls.some(([url]) => url.endsWith("/api/launch"))).toBe(true);
  });

  it("useWebUrl suppresses links when the active PR ref has webLinks: false", () => {
    const client = new QueryClient();
    seedAuth(makeAuth({ webOrigin: "https://github.com" }));
    const Builder = (): ReactNode => {
      const build = useWebUrl();
      return <output aria-label="built">{build ? build("/acme/api/pull/10") : "none"}</output>;
    };
    const built = () => screen.getByRole("status", { name: "built" }).textContent;
    const baseRef = {
      locator: "test:acme/api#10",
      repoPath: "acme/api",
      repoName: "api",
      repoOwner: "acme",
      number: 10,
    };

    resetUi({ pr: { ...baseRef, webLinks: false }, tabs: [{ ...baseRef, webLinks: false }] });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <Builder />
        </PrRevisionProvider>
      </QueryClientProvider>,
    );
    expect(built()).toBe("none");

    resetUi({ pr: { ...baseRef, webLinks: true }, tabs: [{ ...baseRef, webLinks: true }] });
    rerender(
      <QueryClientProvider client={client}>
        <PrRevisionProvider>
          <Builder />
        </PrRevisionProvider>
      </QueryClientProvider>,
    );
    expect(built()).toBe("https://github.com/acme/api/pull/10");
  });
});
