import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthPayload, PrActingPayload } from "@purr/api-types";

import { resetAccountRevisionForTests, seedAuth } from "../test/hosts.ts";
import { heldHostsKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { actingKey, installPrScope } from "../queries/acting.ts";
import { useActingLogin } from "../queries/auth.ts";
import { useUi } from "../store.ts";
import { fixtureRef, GITHUB_CAPABILITIES, testRef } from "../test/fixtures.tsx";
import { ActingAs } from "./ActingAs.tsx";
import { IdentityTags } from "./multiIdentityUi.tsx";
import { PrRevisionProvider } from "./PrRevisionProvider.tsx";

const twoIdentities: AuthPayload["identities"] = [
  { identityKey: "u-jane", login: "jane", source: "gh", status: "active", confirmed: true },
  { identityKey: "u-work", login: "work", source: "app", status: "available", confirmed: true },
];

const auth = (over: Partial<AuthPayload>): AuthPayload => ({
  revision: "rev.1",
  capabilities: GITHUB_CAPABILITIES,
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  webOrigin: "https://github.com",
  login: "jane",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: twoIdentities,
  confirmed: true,
  ...over,
});

const clientWith = (payload: AuthPayload): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  seedAuth(payload);
  return client;
};

const wrapperFor =
  (client: QueryClient) =>
  ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <PrRevisionProvider>{children}</PrRevisionProvider>
    </QueryClientProvider>
  );

describe("useActingLogin", () => {
  it("is null when only one identity is configured", () => {
    for (const identities of [[], [twoIdentities[0]!]]) {
      const { result } = renderHook(() => useActingLogin(), {
        wrapper: wrapperFor(clientWith(auth({ identities }))),
      });
      expect(result.current).toBeNull();
    }
  });

  it("is the active login while signed in with multiple identities", () => {
    const { result } = renderHook(() => useActingLogin(), {
      wrapper: wrapperFor(clientWith(auth({}))),
    });
    expect(result.current).toBe("jane");
  });

  it("is null when signed out or unverified", () => {
    for (const state of ["signed-out", "unverified"] as const) {
      const { result } = renderHook(() => useActingLogin(), {
        wrapper: wrapperFor(
          clientWith(auth({ state, login: state === "unverified" ? "jane" : null })),
        ),
      });
      expect(result.current).toBeNull();
    }
  });
});

describe("ActingAs", () => {
  it("renders nothing with a single identity so no real estate is consumed", () => {
    const { container } = render(<ActingAs pr={null} />, {
      wrapper: wrapperFor(clientWith(auth({ identities: [twoIdentities[0]!] }))),
    });
    expect(container.textContent).toBe("");
  });

  it("names the identity with a caption when multiple identities exist", () => {
    render(<ActingAs pr={null} />, { wrapper: wrapperFor(clientWith(auth({}))) });
    expect(screen.getByText("as @jane")).toBeTruthy();
  });

  it("renders nothing while signed out", () => {
    const { container } = render(<ActingAs pr={null} />, {
      wrapper: wrapperFor(clientWith(auth({ state: "signed-out", login: null }))),
    });
    expect(container.textContent).toBe("");
  });

  it("carries the full login in a tooltip so a long one can truncate", () => {
    const login = "a".repeat(39);
    render(<ActingAs pr={null} />, { wrapper: wrapperFor(clientWith(auth({ login }))) });
    expect(
      screen.getByText(`as @${login}`).closest("[data-acting-as]")?.getAttribute("title"),
    ).toBe(`@${login}`);
  });
});

const actingAnswer = (over: Partial<PrActingPayload>) => ({
  identityKey: "u-work",
  login: "work",
  revision: "rev-work",
  notice: null,
  choices: [],
  previousRevision: null,
  ...over,
});

describe("ActingAs follows the PR's tab identity", () => {
  let uninstall: (() => void) | undefined;
  beforeEach(() => useUi.setState({ pr: fixtureRef }));
  afterEach(() => {
    uninstall?.();
    useUi.setState({ pr: null });
    resetAccountRevisionForTests();
  });

  it("ActingAs names the PR's identity", () => {
    uninstall = installPrScope();
    const client = clientWith(auth({}));
    client.setQueryData(actingKey(fixtureRef), actingAnswer({}));
    client.setQueryData(actingKey(testRef(8)), actingAnswer({ login: "home" }));
    render(<ActingAs pr={fixtureRef} />, { wrapper: wrapperFor(client) });
    expect(screen.getByText("as @work")).toBeTruthy();
    expect(screen.queryByText("as @jane")).toBeNull();
  });

  it("names the active identity for an unbound PR, and nothing while signed out", async () => {
    uninstall = installPrScope();
    const client = clientWith(auth({}));
    client.setQueryData(actingKey(fixtureRef), actingAnswer({ identityKey: null, login: null }));
    const { unmount } = render(<ActingAs pr={fixtureRef} />, { wrapper: wrapperFor(client) });
    expect(screen.getByText("as @jane")).toBeTruthy();
    unmount();
    // Signed out, a PR the default account serves (its revision is the global one) names nothing.
    const signedOut = clientWith(auth({ revision: "rev-work", state: "signed-out", login: null }));
    signedOut.setQueryData(actingKey(fixtureRef), actingAnswer({}));
    const { container } = render(<ActingAs pr={fixtureRef} />, {
      wrapper: wrapperFor(signedOut),
    });
    expect(container.textContent).toBe("");
  });

  it("names the identity serving the PR while the default account is signed out", async () => {
    uninstall = installPrScope();
    const signedOut = clientWith(
      auth({ revision: "rev-default", state: "signed-out", login: null }),
    );
    signedOut.setQueryData(actingKey(fixtureRef), actingAnswer({}));
    render(<ActingAs pr={fixtureRef} />, { wrapper: wrapperFor(signedOut) });
    expect(screen.getByText("as @work")).toBeTruthy();
  });
});

const observers = (client: QueryClient, key: readonly unknown[]): number =>
  client.getQueryCache().find({ queryKey: key, exact: true })?.getObserversCount() ?? 0;

describe("ActingAs rows add no observers", () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    uninstall?.();
    useUi.setState({ pr: null });
  });

  it("keeps one acting and one auth observer however many rows mount", () => {
    uninstall = installPrScope();
    useUi.setState({ pr: fixtureRef });
    const mount = (rows: number, identities: AuthPayload["identities"]) => {
      const client = clientWith(auth({ identities }));
      client.setQueryData(actingKey(fixtureRef), actingAnswer({}));
      const { unmount } = render(
        <>
          {Array.from({ length: rows }, (_, index) => (
            <ActingAs key={index} pr={fixtureRef} />
          ))}
        </>,
        { wrapper: wrapperFor(client) },
      );
      const count = {
        acting: observers(client, actingKey(fixtureRef)),
        auth: observers(queryClient, heldHostsKey),
        labels: screen.queryAllByText("as @work").length,
      };
      unmount();
      return count;
    };
    expect(mount(50, [twoIdentities[0]!])).toEqual({ acting: 1, auth: 1, labels: 0 });
    expect(mount(1, twoIdentities)).toEqual({ acting: 1, auth: 1, labels: 1 });
    expect(mount(50, twoIdentities)).toEqual({ acting: 1, auth: 1, labels: 50 });
  });

  it("identity tag rows read the stored identities without an auth observer each", () => {
    const client = clientWith(auth({}));
    const { unmount } = render(
      <>
        {Array.from({ length: 50 }, (_, index) => (
          <IdentityTags key={index} identityKeys={["u-work"]} max={1} plain />
        ))}
      </>,
      { wrapper: wrapperFor(client) },
    );
    expect(observers(queryClient, heldHostsKey)).toBe(1);
    expect(screen.getAllByText("work").length).toBe(50);
    unmount();
  });
});
