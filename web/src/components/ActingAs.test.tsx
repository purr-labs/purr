import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import type { AuthPayload } from "@purr/api-types";

import { authKey } from "../queries.ts";
import { useActingLogin } from "../queries/auth.ts";
import { ActingAs } from "./ActingAs.tsx";

const auth = (over: Partial<AuthPayload>): AuthPayload => ({
  revision: "rev.1",
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  login: "jane",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [],
  confirmed: true,
  ...over,
});

const clientWith = (payload: AuthPayload): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(authKey(), payload);
  return client;
};

const wrapperFor =
  (client: QueryClient) =>
  ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

describe("useActingLogin", () => {
  it("is the active login while signed in", () => {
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
  it("names the identity with a caption", () => {
    render(<ActingAs />, { wrapper: wrapperFor(clientWith(auth({}))) });
    expect(screen.getByText("as @jane")).toBeTruthy();
  });

  it("renders nothing while signed out", () => {
    const { container } = render(<ActingAs />, {
      wrapper: wrapperFor(clientWith(auth({ state: "signed-out", login: null }))),
    });
    expect(container.textContent).toBe("");
  });

  it("carries the full login in a tooltip so a long one can truncate", () => {
    const login = "a".repeat(39);
    render(<ActingAs />, { wrapper: wrapperFor(clientWith(auth({ login }))) });
    expect(
      screen.getByText(`as @${login}`).closest("[data-acting-as]")?.getAttribute("title"),
    ).toBe(`@${login}`);
  });
});
