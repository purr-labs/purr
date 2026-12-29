import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AuthPayload } from "@purr/api-types";
import { SignInOptions } from "./SignInOptions.tsx";

import { getAccountRevision } from "../lib/hostRevisions.ts";
import { hostsAnswer, isHostsUrl, readyHost, seedAuth, setAccountRevision } from "../test/hosts.ts";
import { useUi } from "../store.ts";
import { GITHUB_CAPABILITIES } from "../test/fixtures.tsx";

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "x-purr-account": "rev.1" },
  });

const stubFetch = (accounts: unknown, posts: { url: string; body: unknown }[] = []) => {
  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (/\/api\/hosts\/[^/]+\/auth\/gh-accounts$/.test(url))
      return Promise.resolve(jsonResponse(accounts));
    if (url.endsWith("/api/hosts/github.com/auth/gh") && init?.method === "POST") {
      posts.push({
        url,
        body: JSON.parse(typeof init.body === "string" ? init.body : "{}"),
      });
      return Promise.resolve(
        jsonResponse({
          revision: "rev.1",
          state: "signed-in",
          reason: null,
          source: "gh",
          host: "github.com",
          webOrigin: "https://github.com",
          login: "octocat",
          credentialStorage: null,
          device: null,
          appAvailable: true,
          identities: [],
          confirmed: false,
        }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  });
};

describe("SignInOptions", () => {
  let queryClient: QueryClient;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    queryClient.clear();
  });

  const renderOptions = (authData: Partial<AuthPayload> = {}) => {
    const fullAuth: AuthPayload = {
      revision: "rev.1",
      capabilities: GITHUB_CAPABILITIES,
      state: "signed-out",
      reason: "none",
      source: null,
      host: "github.com",
      webOrigin: "https://github.com",
      login: null,
      credentialStorage: null,
      device: null,
      appAvailable: true,
      identities: [],
      confirmed: true,
      ...authData,
    };
    seedAuth(fullAuth);

    return render(
      <QueryClientProvider client={queryClient}>
        <SignInOptions host={fullAuth.host} />
      </QueryClientProvider>,
    );
  };

  it("says which token variables purr doesn't use, under the options", () => {
    renderOptions({ ignoredTokenVariables: ["GH_ENTERPRISE_TOKEN"] });
    const note = screen.getByText(
      "purr doesn't use GH_ENTERPRISE_TOKEN, because it doesn't say which server it is for.",
    );
    const options = screen.getByLabelText("Personal access token");
    expect(options.compareDocumentPosition(note)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it.each([
    [
      ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"],
      "purr doesn't use GH_ENTERPRISE_TOKEN or GITHUB_ENTERPRISE_TOKEN, because they don't say which server they are for.",
    ],
    [["GH_TOKEN"], "purr uses GH_TOKEN for github.com only."],
    [["GITHUB_TOKEN"], "purr uses GITHUB_TOKEN for github.com only."],
    [["GH_TOKEN", "GITHUB_TOKEN"], "purr uses GH_TOKEN and GITHUB_TOKEN for github.com only."],
  ])("says why %j are not used", (ignoredTokenVariables, sentence) => {
    renderOptions({ ignoredTokenVariables });
    expect(screen.getByText(sentence)).toBeDefined();
  });

  it("says nothing about token variables when the server names none", () => {
    renderOptions();
    expect(screen.queryByText(/purr doesn't use/)).toBeNull();
  });

  it("reason 'keychain' shows the copy and a Try again button that POSTs /api/hosts/github.com/auth/keychain-retry", async () => {
    await setAccountRevision("rev.1");
    const copy = "keychain refused (test copy)";
    let postUrl = "";
    let postMethod = "";
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const retried = urlStr.endsWith("/api/hosts/github.com/auth/keychain-retry");
      if (retried || isHostsUrl(urlStr)) {
        if (retried) {
          postUrl = urlStr;
          postMethod = init?.method ?? "GET";
        }
        const body: AuthPayload = {
          revision: "rev.2",
          capabilities: GITHUB_CAPABILITIES,
          state: "signed-in",
          reason: null,
          source: "app",
          host: "github.com",
          webOrigin: "https://github.com",
          login: "alice",
          credentialStorage: "keychain",
          device: null,
          appAvailable: true,
          identities: [],
          confirmed: true,
        };
        return Promise.resolve(
          new Response(JSON.stringify(retried ? body : hostsAnswer(readyHost(body))), {
            status: 200,
            headers: { "content-type": "application/json", "x-purr-account": "rev.2" },
          }),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });

    renderOptions({
      reason: "keychain",
      keychainRetry: true,
      error: copy,
    });

    expect(screen.getByRole("alert").textContent).toBe(copy);
    const tryAgainBtn = screen.getByRole("button", { name: "Try again" });
    expect(tryAgainBtn).toBeDefined();

    fireEvent.click(tryAgainBtn);

    await waitFor(() => {
      expect(postUrl).toContain("/api/hosts/github.com/auth/keychain-retry");
      expect(postMethod).toBe("POST");
    });
    // The retry is an auth mutation: its new revision is adopted, not discarded.
    await waitFor(() => {
      expect(getAccountRevision()).toBe("rev.2");
    });
    expect(screen.queryByText(/Response discarded/)).toBeNull();
  });

  it("another identity's keychain refusal offers Try again on the sign-in screen while the default has no error of its own", async () => {
    await setAccountRevision("rev.1");
    const posts: string[] = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      posts.push(urlStr);
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    const warning = "hubot: keychain refused (test copy)";
    renderOptions({ reason: "user", warning, keychainRetry: true });

    expect(screen.getByText(warning)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(posts.some((url) => url.endsWith("/api/hosts/github.com/auth/keychain-retry"))).toBe(
        true,
      );
    });
  });

  it("a Try again that is refused too shows the server's new copy in place", async () => {
    await setAccountRevision("rev.1");
    const refusedAgain = "refused again (test copy)";
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const retried = urlStr.endsWith("/api/hosts/github.com/auth/keychain-retry");
      if (retried || isHostsUrl(urlStr)) {
        const body: AuthPayload = {
          revision: "rev.1",
          capabilities: GITHUB_CAPABILITIES,
          state: "signed-out",
          reason: "keychain",
          error: refusedAgain,
          keychainRetry: true,
          source: null,
          host: "github.com",
          webOrigin: "https://github.com",
          login: null,
          credentialStorage: null,
          device: null,
          appAvailable: true,
          identities: [],
          confirmed: true,
        };
        return Promise.resolve(
          new Response(JSON.stringify(retried ? body : hostsAnswer(readyHost(body))), {
            status: 200,
            headers: { "content-type": "application/json", "x-purr-account": "rev.1" },
          }),
        );
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });

    renderOptions({ reason: "keychain", keychainRetry: true, error: "first refusal (test copy)" });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(refusedAgain);
    });
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
  });

  it("other signed-out errors render the error copy without a Try again button", () => {
    const errorMsg = "Your session expired. Please sign in again.";
    renderOptions({
      reason: "rejected",
      error: errorMsg,
    });

    expect(screen.getByRole("alert").textContent).toBe(errorMsg);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("a device sign-in that took another source's place shows the replaced toast", async () => {
    await setAccountRevision("rev.1");
    useUi.setState({ toast: null });
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/hosts/github.com/auth/device") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({
            flowId: "flow_1",
            userCode: "ABCD-1234",
            verificationUri: "https://github.com/login/device",
            expiresIn: 900,
          }),
        );
      }
      if (/\/api\/hosts\/[^/]+\/auth\/gh-accounts$/.test(url)) {
        return Promise.resolve(jsonResponse({ supported: true, installed: true, accounts: [] }));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    });
    vi.spyOn(window, "open").mockImplementation(() => null);
    renderOptions();

    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));
    await screen.findByText("ABCD-1234");

    seedAuth({
      revision: "rev.1",
      capabilities: GITHUB_CAPABILITIES,
      state: "signed-in",
      reason: null,
      source: "app",
      host: "github.com",
      webOrigin: "https://github.com",
      login: "octocat",
      credentialStorage: "keychain",
      device: { flowId: "flow_1", state: "done", replaced: { source: "gh" } },
      appAvailable: true,
      identities: [],
      confirmed: true,
    });

    await waitFor(() => {
      expect(useUi.getState().toast?.message).toBe(
        "@octocat was signed in via GitHub CLI; purr now uses purr's sign-in.",
      );
    });
  });

  describe("GitHub CLI accounts", () => {
    it("lists gh's accounts and posts the chosen name", async () => {
      await setAccountRevision("rev.1");
      const posts: { url: string; body: unknown }[] = [];
      stubFetch(
        {
          supported: true,
          installed: true,
          accounts: [
            { name: "octocat", active: true },
            { name: "work", active: false },
          ],
        },
        posts,
      );
      renderOptions();
      expect(
        await screen.findByRole("button", { name: "Use GitHub CLI as @octocat" }),
      ).toBeDefined();
      fireEvent.click(screen.getByRole("button", { name: "Use GitHub CLI as @work" }));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]?.body).toEqual({ ghAccount: "work" });
    });

    it("falls back to one Use GitHub CLI button with no ghAccount when listing is unsupported", async () => {
      await setAccountRevision("rev.1");
      const posts: { url: string; body: unknown }[] = [];
      stubFetch({ supported: false, installed: true, accounts: [] }, posts);
      renderOptions();
      fireEvent.click(await screen.findByRole("button", { name: "Use GitHub CLI" }));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]?.body).toEqual({});
    });

    it("offers to install GitHub CLI when gh isn't installed", async () => {
      await setAccountRevision("rev.1");
      stubFetch({ supported: true, installed: false, accounts: [] });
      renderOptions();
      const link = await screen.findByRole("link", { name: "Install GitHub CLI" });
      expect(link.getAttribute("href")).toBe("https://cli.github.com");
      expect(screen.queryByText(/isn't signed in/)).toBeNull();
      expect(screen.queryByRole("button", { name: /Use GitHub CLI/ })).toBeNull();
    });

    it("says gh isn't signed in when it has no accounts", async () => {
      await setAccountRevision("rev.1");
      stubFetch({ supported: true, installed: true, accounts: [] });
      renderOptions({ host: "ghe.example.com" });
      expect(
        await screen.findByText("GitHub CLI isn't signed in for ghe.example.com."),
      ).toBeDefined();
      expect(screen.queryByRole("button", { name: /Use GitHub CLI/ })).toBeNull();
    });
  });
});
