import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { AuthPayload } from "@purr/api-types";

import { ApiError, DiscardedResponseError, post } from "../api.ts";
import {
  hostsAnswer,
  isHostsUrl,
  readyHost,
  resetAccountRevisionForTests,
  seedAuth,
  setAccountRevision,
  accountRevision,
} from "../test/hosts.ts";
import { heldHostsKey } from "../queries/keys.ts";
import { installPrScope } from "../queries/acting.ts";
import { queryClient } from "../queryClient.ts";
import { settleIdentityConfirmation, useUi } from "../store.ts";
import { IdentityConfirmBanner, IdentityConfirmDialog } from "./IdentityConfirmNotice.tsx";
import { GITHUB_CAPABILITIES, testRef } from "../test/fixtures.tsx";

const COPY = "purr is using @octocat for github.com, signed in via GitHub CLI.";

const authPayload = (over: Partial<AuthPayload> = {}): AuthPayload => ({
  revision: "rev.1",
  capabilities: GITHUB_CAPABILITIES,
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  webOrigin: "https://github.com",
  login: "octocat",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [
    { identityKey: "1", login: "octocat", source: "gh", status: "active", confirmed: false },
  ],
  confirmed: false,
  ...over,
});

const json = (status: number, body: unknown, rev: string | null = "rev.1"): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...(rev === null ? {} : { "x-purr-account": rev }),
    },
  });

const unconfirmed = (rev: string | null = "rev.1"): Response =>
  json(409, { message: "account is not confirmed", code: "account-unconfirmed" }, rev);

interface Call {
  url: string;
  method: string;
  body: unknown;
  revision: string | undefined;
}

type Route = (call: Call) => Response | Promise<Response>;

const headerOf = (init: RequestInit | undefined, name: string): string | undefined => {
  const headers = init?.headers;
  if (headers === undefined || headers instanceof Headers || Array.isArray(headers)) {
    return undefined;
  }
  return headers[name];
};

let calls: Call[];
let auth: AuthPayload;

/** Routes every request through `route`; a read of the servers answers the current `auth`. */
const stubFetch = (route: Route): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call: Call = {
        url,
        method: (init?.method ?? "GET").toUpperCase(),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        revision: headerOf(init, "X-Purr-Account"),
      };
      calls.push(call);
      if (call.method === "GET" && isHostsUrl(url)) {
        return json(200, hostsAnswer(readyHost(auth)), null);
      }
      return route(call);
    }),
  );
};

const callsTo = (url: string): Call[] => calls.filter((call) => call.url === url);

let client: QueryClient;

const mount = (data: AuthPayload = auth): void => {
  seedAuth(data);
  render(
    <QueryClientProvider client={client}>
      <IdentityConfirmBanner />
      <IdentityConfirmDialog />
    </QueryClientProvider>,
  );
};

const dialog = (): HTMLElement => screen.getByRole("dialog");

beforeEach(async () => {
  calls = [];
  auth = authPayload();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  useUi.setState({ activeModal: null, pendingConfirmation: null });
  await setAccountRevision("rev.1");
});

afterEach(() => {
  settleIdentityConfirmation(false);
  client.clear();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

describe("IdentityConfirmBanner", () => {
  it("shows only while the signed-in identity is unconfirmed", async () => {
    stubFetch(() => json(404, {}));
    mount();
    expect(screen.getByRole("status").textContent).toContain(COPY);

    // Another window confirmed: the live auth query is all this one sees.
    auth = authPayload({ confirmed: true });
    await queryClient.invalidateQueries({ queryKey: heldHostsKey });
    await waitFor(() => expect(screen.queryByText(COPY)).toBeNull());
  });

  it("names the active identity's own source", () => {
    stubFetch(() => json(404, {}));
    mount(
      authPayload({
        source: "token",
        identities: [
          {
            identityKey: "1",
            login: "octocat",
            source: "token",
            status: "active",
            confirmed: false,
          },
        ],
      }),
    );
    expect(screen.getByRole("status").textContent).toContain(
      "purr is using @octocat for github.com, signed in via personal access token.",
    );
  });

  it("is absent over a change that needs no account, and stays while a tab opens", async () => {
    const local = { ...testRef(1), locator: "testlocal:local:sandbox#1", needsAccount: false };
    stubFetch(() => json(404, {}));
    useUi.setState({ pr: { ...testRef(1), needsAccount: true }, activeCommit: null });
    mount();
    expect(screen.getByRole("status").textContent).toContain(COPY);
    act(() => useUi.setState({ pr: local }));
    await waitFor(() => expect(screen.queryByText(COPY)).toBeNull());
    // A tab known by its locator alone keeps the banner, with no read of its own: its load
    // brings the ref that says.
    act(() => useUi.setState({ pr: { ...testRef(2), needsAccount: true } }));
    const banner = screen.getByRole("status");
    act(() => useUi.setState({ pr: { locator: "testlocal:local:sandbox#2" } }));
    expect(screen.getByRole("status")).toBe(banner);
    expect(calls.some((call) => call.url.endsWith("/api/prs/resolve"))).toBe(false);
    act(() => useUi.setState({ pr: { ...local, locator: "testlocal:local:sandbox#2" } }));
    await waitFor(() => expect(screen.queryByText(COPY)).toBeNull());
    act(() => useUi.setState({ pr: local }));
    await waitFor(() => expect(screen.queryByText(COPY)).toBeNull());
    // Back on Browse: no change on screen, and the account's source is asked about again.
    act(() => useUi.setState({ pr: null }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain(COPY));
  });

  it("is absent when the payload has no confirmed field", () => {
    stubFetch(() => json(404, {}));
    const payload = authPayload();
    Reflect.deleteProperty(payload, "confirmed");
    mount(payload);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("is absent while signed out, whatever confirmed says", () => {
    stubFetch(() => json(404, {}));
    mount(authPayload({ state: "signed-out", login: null, identities: [], confirmed: false }));
    expect(screen.queryByText(COPY)).toBeNull();
  });

  it("Keep posts confirm with the active identity's identityKey, then hides", async () => {
    stubFetch((call) => {
      if (call.url !== "/api/hosts/github.com/auth/confirm") return json(404, {});
      auth = authPayload({ confirmed: true });
      return json(200, auth);
    });
    mount();
    fireEvent.click(within(screen.getByRole("status")).getByRole("button", { name: "Keep" }));

    await waitFor(() => expect(screen.queryByText(COPY)).toBeNull());
    const confirms = callsTo("/api/hosts/github.com/auth/confirm");
    expect(confirms).toHaveLength(1);
    expect(confirms[0]).toMatchObject({ method: "POST", body: { identityKey: "1" } });
  });

  it("a re-render above it leaves its Keep write's observer alone", () => {
    stubFetch(() => json(404, {}));
    seedAuth(auth);
    const tree = (): ReactNode => (
      <QueryClientProvider client={client}>
        <IdentityConfirmBanner />
      </QueryClientProvider>
    );
    const { rerender } = render(tree());
    expect(screen.getByRole("status").textContent).toContain(COPY);
    const announced: string[] = [];
    const off = client.getMutationCache().subscribe((event) => announced.push(event.type));
    try {
      // The app root re-renders on every PR navigation; the banner renders from its own queries.
      rerender(tree());
      rerender(tree());
      expect(announced).toEqual([]);
    } finally {
      off();
    }
  });

  it("Choose another opens Settings", () => {
    stubFetch(() => json(404, {}));
    mount();
    fireEvent.click(
      within(screen.getByRole("status")).getByRole("button", { name: "Choose another" }),
    );
    expect(useUi.getState().activeModal).toBe("settings");
  });
});

describe("the first write while unconfirmed", () => {
  it("opens the dialog; Keep confirms and retries exactly once with the original revision", async () => {
    let writes = 0;
    stubFetch((call) => {
      if (call.url === "/api/hosts/github.com/auth/confirm")
        return json(200, authPayload({ confirmed: true }));
      writes += 1;
      return writes === 1 ? unconfirmed() : json(200, { done: true });
    });
    mount();
    const write = post("/api/hosts/github.com/thing", { a: 1 });

    expect(await within(await screen.findByRole("dialog")).findByText(COPY)).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));

    await expect(write).resolves.toEqual({ done: true });
    expect(callsTo("/api/hosts/github.com/auth/confirm")).toHaveLength(1);
    expect(callsTo("/api/hosts/github.com/auth/confirm")[0]!.body).toEqual({ identityKey: "1" });
    const sent = callsTo("/api/hosts/github.com/thing");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ method: "POST", body: { a: 1 }, revision: "rev.1" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a second refusal after Keep fails the write instead of asking again", async () => {
    stubFetch((call) =>
      call.url === "/api/hosts/github.com/auth/confirm"
        ? json(200, authPayload({ confirmed: true }))
        : unconfirmed(),
    );
    mount();
    const write = post("/api/hosts/github.com/thing", { a: 1 });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }),
    );

    await expect(write).rejects.toBeInstanceOf(ApiError);
    expect(callsTo("/api/hosts/github.com/thing")).toHaveLength(2);
    expect(useUi.getState().pendingConfirmation).toBeNull();
  });

  it("an account change while the dialog is open closes it and discards the write", async () => {
    stubFetch(() => unconfirmed());
    mount();
    const write = post("/api/hosts/github.com/thing", { a: 1 });
    await screen.findByRole("dialog");

    auth = authPayload({ revision: "rev.2" });
    await setAccountRevision("rev.2");

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(callsTo("/api/hosts/github.com/thing")).toHaveLength(1);
  });

  it("a write whose account changed by the time Keep is done is discarded, never sent as the new one", async () => {
    // The read of the accounts that follows Keep brings rev.2, and Keep is done only then.
    stubFetch(async (call) => {
      if (call.url === "/api/hosts/github.com/auth/confirm") {
        auth = authPayload({ revision: "rev.2" });
        return json(200, authPayload({ confirmed: true }));
      }
      if (callsTo("/api/hosts/github.com/thing").length === 1) return unconfirmed();
      return json(409, { message: "account changed", code: "account-changed" }, "rev.2");
    });
    mount();
    const write = post("/api/hosts/github.com/thing", { a: 1 });
    write.catch(() => {});
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }),
    );
    await waitFor(() => expect(useUi.getState().pendingConfirmation).toBeNull());
    expect(accountRevision()).toBe("rev.2");

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(callsTo("/api/hosts/github.com/thing").map(({ revision }) => revision)).toEqual([
      "rev.1",
    ]);
  });

  it("Choose another discards the write and opens Settings", async () => {
    stubFetch(() => unconfirmed());
    mount();
    const write = post("/api/hosts/github.com/thing", { a: 1 });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Choose another" }),
    );

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(useUi.getState().activeModal).toBe("settings");
    expect(callsTo("/api/hosts/github.com/auth/confirm")).toHaveLength(0);
    expect(callsTo("/api/hosts/github.com/thing")).toHaveLength(1);
  });

  it("a failed confirm shows its error and keeps the write pending; closing discards it", async () => {
    stubFetch((call) =>
      call.url === "/api/hosts/github.com/auth/confirm"
        ? json(500, { error: "keychain locked" })
        : unconfirmed(),
    );
    mount();
    let settled = false;
    const write = post("/api/hosts/github.com/thing", { a: 1 }).finally(() => {
      settled = true;
    });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }),
    );

    expect((await within(dialog()).findByRole("alert")).textContent).toContain("keychain locked");
    expect(settled).toBe(false);

    fireEvent.click(within(dialog()).getByRole("button", { name: "Close" }));
    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(callsTo("/api/hosts/github.com/thing")).toHaveLength(1);
  });

  it("two concurrent writes share one dialog and one confirm", async () => {
    const refused = new Set<string>();
    stubFetch((call) => {
      if (call.url === "/api/hosts/github.com/auth/confirm")
        return json(200, authPayload({ confirmed: true }));
      if (refused.has(call.url)) return json(200, { url: call.url });
      refused.add(call.url);
      return unconfirmed();
    });
    mount();
    const first = post("/api/hosts/github.com/one", {});
    const second = post("/api/hosts/github.com/two", {});
    await waitFor(() => expect(refused.size).toBe(2));
    expect(await screen.findAllByRole("dialog")).toHaveLength(1);

    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));

    await expect(first).resolves.toEqual({ url: "/api/hosts/github.com/one" });
    await expect(second).resolves.toEqual({ url: "/api/hosts/github.com/two" });
    expect(callsTo("/api/hosts/github.com/auth/confirm")).toHaveLength(1);
  });
});

describe("a PR write whose tab identity is unconfirmed", () => {
  const PR = "/api/pr/L1";
  let uninstall: (() => void) | undefined;
  beforeEach(() => {
    // The tab is open, so its ref says it is opened as an account.
    useUi.setState({ tabs: [testRef(1)] });
  });
  afterEach(() => {
    useUi.setState({ tabs: [] });
    uninstall?.();
    queryClient.clear();
  });

  it("an unconfirmed PR identity is asked about by name and the write retried under its revision", async () => {
    uninstall = installPrScope();
    auth = authPayload({
      confirmed: true,
      identities: [
        { identityKey: "1", login: "octocat", source: "gh", status: "active", confirmed: true },
        { identityKey: "2", login: "mona", source: "app", status: "available", confirmed: false },
      ],
    });
    let writes = 0;
    stubFetch((call) => {
      if (call.url === `${PR}/acting`)
        return json(
          200,
          { identityKey: "2", login: "mona", revision: "rev.m", notice: null, choices: [] },
          "rev.m",
        );
      if (call.url === "/api/hosts/github.com/auth/confirm") return json(200, auth);
      writes += 1;
      return writes === 1 ? unconfirmed("rev.m") : json(200, { done: true }, "rev.m");
    });
    mount();
    const write = post(`${PR}/review/comments`, { body: "hi" });

    const sheet = await screen.findByRole("dialog");
    expect(
      await within(sheet).findByText(
        "purr is using @mona for github.com, signed in via purr's sign-in.",
      ),
    ).toBeTruthy();
    // The banner stays about the active identity, which is confirmed.
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));

    await expect(write).resolves.toEqual({ done: true });
    const confirm = callsTo("/api/hosts/github.com/auth/confirm");
    expect(confirm).toHaveLength(1);
    // A global write: it carries the global revision, never the PR's.
    expect(confirm[0]).toMatchObject({ body: { identityKey: "2" }, revision: "rev.1" });
    const sent = callsTo(`${PR}/review/comments`);
    expect(sent).toHaveLength(2);
    expect(sent.map((call) => call.revision)).toEqual(["rev.m", "rev.m"]);
  });

  it("a question about another identity waits for the open one, then asks about its own", async () => {
    uninstall = installPrScope();
    auth = authPayload({
      identities: [
        { identityKey: "1", login: "octocat", source: "gh", status: "active", confirmed: false },
        { identityKey: "2", login: "mona", source: "app", status: "available", confirmed: false },
      ],
    });
    const refused = new Set<string>();
    stubFetch((call) => {
      if (call.url === `${PR}/acting`)
        return json(
          200,
          { identityKey: "2", login: "mona", revision: "rev.m", notice: null, choices: [] },
          "rev.m",
        );
      if (call.url === "/api/hosts/github.com/auth/confirm") return json(200, auth);
      const rev = call.url.startsWith(PR) ? "rev.m" : "rev.1";
      if (refused.has(call.url)) return json(200, { url: call.url }, rev);
      refused.add(call.url);
      return unconfirmed(rev);
    });
    mount();
    const global = post("/api/hosts/github.com/thing", {});
    await screen.findByRole("dialog");
    const prWrite = post(`${PR}/review/comments`, { body: "hi" });
    await waitFor(() => expect(refused.size).toBe(2));
    expect(within(dialog()).getByText(COPY)).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));
    await expect(global).resolves.toEqual({ url: "/api/hosts/github.com/thing" });

    expect(
      await within(await screen.findByRole("dialog")).findByText(
        "purr is using @mona for github.com, signed in via purr's sign-in.",
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));
    await expect(prWrite).resolves.toEqual({ url: `${PR}/review/comments` });
    expect(callsTo("/api/hosts/github.com/auth/confirm").map((call) => call.body)).toEqual([
      { identityKey: "1" },
      { identityKey: "2" },
    ]);
  });

  it("a late Keep resolution after closing does not settle a second queued identity's question", async () => {
    uninstall = installPrScope();
    auth = authPayload({
      identities: [
        { identityKey: "1", login: "octocat", source: "gh", status: "active", confirmed: false },
        { identityKey: "2", login: "mona", source: "app", status: "available", confirmed: false },
      ],
    });
    let resolveFirstConfirm!: () => void;
    const firstConfirm = new Promise<void>((resolve) => {
      resolveFirstConfirm = resolve;
    });
    let confirmCount = 0;
    const refused = new Set<string>();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const call: Call = {
          url,
          method: (init?.method ?? "GET").toUpperCase(),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          revision: headerOf(init, "X-Purr-Account"),
        };
        calls.push(call);
        if (isHostsUrl(url)) return Promise.resolve(json(200, hostsAnswer(readyHost(auth)), null));
        if (url === `${PR}/acting`) {
          return Promise.resolve(
            json(
              200,
              { identityKey: "2", login: "mona", revision: "rev.m", notice: null, choices: [] },
              "rev.m",
            ),
          );
        }
        if (url === "/api/hosts/github.com/auth/confirm") {
          confirmCount += 1;
          if (confirmCount === 1) return firstConfirm.then(() => json(200, auth));
          return Promise.resolve(json(200, auth));
        }
        const rev = url.startsWith(PR) ? "rev.m" : "rev.1";
        if (refused.has(url)) return Promise.resolve(json(200, { url }, rev));
        refused.add(url);
        return Promise.resolve(unconfirmed(rev));
      }),
    );
    mount();

    const globalWrite = post("/api/hosts/github.com/thing", {});
    await screen.findByRole("dialog");
    const prWrite = post(`${PR}/review/comments`, { body: "hi" });
    await waitFor(() => expect(refused.size).toBe(2));

    // Start Keep on octocat (in flight), then close before it resolves.
    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Close" }));
    await expect(globalWrite).rejects.toBeInstanceOf(DiscardedResponseError);

    // Mona's queued question opens next.
    await waitFor(() =>
      expect(useUi.getState().pendingConfirmation?.identity?.identityKey).toBe("2"),
    );
    expect(
      await within(dialog()).findByText(
        "purr is using @mona for github.com, signed in via purr's sign-in.",
      ),
    ).toBeTruthy();

    // Octocat's late Keep resolves: it must NOT settle mona's open question.
    resolveFirstConfirm();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useUi.getState().pendingConfirmation?.identity?.identityKey).toBe("2");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(callsTo(`${PR}/review/comments`)).toHaveLength(1);

    fireEvent.click(within(dialog()).getByRole("button", { name: "Close" }));
    await expect(prWrite).rejects.toBeInstanceOf(DiscardedResponseError);
  });
});
