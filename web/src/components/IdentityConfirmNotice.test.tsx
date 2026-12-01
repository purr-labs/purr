import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AuthPayload } from "@purr/api-types";

import {
  ApiError,
  DiscardedResponseError,
  post,
  resetAccountRevisionForTests,
  resyncAuth,
  setAccountRevision,
} from "../api.ts";
import { authKey } from "../queries.ts";
import { settleIdentityConfirmation, useUi } from "../store.ts";
import { IdentityConfirmBanner, IdentityConfirmDialog } from "./IdentityConfirmNotice.tsx";

const COPY = "purr is using @octocat for github.com, signed in via GitHub CLI.";

const authPayload = (over: Partial<AuthPayload> = {}): AuthPayload => ({
  revision: "rev.1",
  state: "signed-in",
  reason: null,
  source: "gh",
  host: "github.com",
  login: "octocat",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [{ userId: "1", login: "octocat", source: "gh", status: "active", confirmed: false }],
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

/** Routes every request through `route`; GET /api/auth answers the current `auth`. */
const stubFetch = (route: Route, beforeAuth: () => Promise<void> = async () => {}): void => {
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
      if (call.method === "GET" && url === "/api/auth") {
        await beforeAuth();
        return json(200, auth, auth.revision);
      }
      return route(call);
    }),
  );
};

const callsTo = (url: string): Call[] => calls.filter((call) => call.url === url);

let queryClient: QueryClient;

const mount = (data: AuthPayload = auth): void => {
  queryClient.setQueryData(authKey(), data);
  render(
    <QueryClientProvider client={queryClient}>
      <IdentityConfirmBanner />
      <IdentityConfirmDialog />
    </QueryClientProvider>,
  );
};

const dialog = (): HTMLElement => screen.getByRole("dialog");

beforeEach(async () => {
  calls = [];
  auth = authPayload();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  useUi.setState({ activeModal: null, pendingConfirmation: null });
  await setAccountRevision("rev.1");
});

afterEach(() => {
  settleIdentityConfirmation(false);
  queryClient.clear();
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
    await queryClient.invalidateQueries({ queryKey: authKey() });
    await waitFor(() => expect(screen.queryByText(COPY)).toBeNull());
  });

  it("names the active identity's own source", () => {
    stubFetch(() => json(404, {}));
    mount(
      authPayload({
        source: "token",
        identities: [
          { userId: "1", login: "octocat", source: "token", status: "active", confirmed: false },
        ],
      }),
    );
    expect(screen.getByRole("status").textContent).toContain(
      "purr is using @octocat for github.com, signed in via personal access token.",
    );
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

  it("Keep posts confirm with the active identity's userId, then hides", async () => {
    stubFetch((call) => {
      if (call.url !== "/api/auth/confirm") return json(404, {});
      auth = authPayload({ confirmed: true });
      return json(200, auth);
    });
    mount();
    fireEvent.click(within(screen.getByRole("status")).getByRole("button", { name: "Keep" }));

    await waitFor(() => expect(screen.queryByText(COPY)).toBeNull());
    const confirms = callsTo("/api/auth/confirm");
    expect(confirms).toHaveLength(1);
    expect(confirms[0]).toMatchObject({ method: "POST", body: { userId: "1" } });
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
      if (call.url === "/api/auth/confirm") return json(200, authPayload({ confirmed: true }));
      writes += 1;
      return writes === 1 ? unconfirmed() : json(200, { done: true });
    });
    mount();
    const write = post("/api/thing", { a: 1 });

    expect(await within(await screen.findByRole("dialog")).findByText(COPY)).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));

    await expect(write).resolves.toEqual({ done: true });
    expect(callsTo("/api/auth/confirm")).toHaveLength(1);
    expect(callsTo("/api/auth/confirm")[0]!.body).toEqual({ userId: "1" });
    const sent = callsTo("/api/thing");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ method: "POST", body: { a: 1 }, revision: "rev.1" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a second refusal after Keep fails the write instead of asking again", async () => {
    stubFetch((call) =>
      call.url === "/api/auth/confirm"
        ? json(200, authPayload({ confirmed: true }))
        : unconfirmed(),
    );
    mount();
    const write = post("/api/thing", { a: 1 });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }),
    );

    await expect(write).rejects.toBeInstanceOf(ApiError);
    expect(callsTo("/api/thing")).toHaveLength(2);
    expect(useUi.getState().pendingConfirmation).toBeNull();
  });

  it("an account change while the dialog is open closes it and discards the write", async () => {
    stubFetch(() => unconfirmed());
    mount();
    const write = post("/api/thing", { a: 1 });
    await screen.findByRole("dialog");

    auth = authPayload({ revision: "rev.2" });
    await setAccountRevision("rev.2");

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(callsTo("/api/thing")).toHaveLength(1);
  });

  it("the retry carries the write's original revision, even if the account changes first", async () => {
    // Keep lands while an auth read is in flight; that read brings rev.2,
    // and the retry waits for it. The retry must still say rev.1, so the
    // server refuses it rather than writing as the new account.
    let answerAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      answerAuth = resolve;
    });
    let gated = false;
    stubFetch(
      async (call) => {
        if (call.url === "/api/auth/confirm") {
          auth = authPayload({ revision: "rev.2" });
          gated = true;
          void resyncAuth();
          return json(200, authPayload({ confirmed: true }));
        }
        if (callsTo("/api/thing").length === 1) return unconfirmed();
        return json(409, { message: "account changed", code: "account-changed" }, "rev.2");
      },
      async () => {
        if (gated) await authGate;
      },
    );
    mount();
    const write = post("/api/thing", { a: 1 });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }),
    );
    await waitFor(() => expect(useUi.getState().pendingConfirmation).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 0));
    answerAuth();

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    const sent = callsTo("/api/thing");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.revision).toBe("rev.1");
  });

  it("Choose another discards the write and opens Settings", async () => {
    stubFetch(() => unconfirmed());
    mount();
    const write = post("/api/thing", { a: 1 });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Choose another" }),
    );

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(useUi.getState().activeModal).toBe("settings");
    expect(callsTo("/api/auth/confirm")).toHaveLength(0);
    expect(callsTo("/api/thing")).toHaveLength(1);
  });

  it("a failed confirm shows its error and keeps the write pending; closing discards it", async () => {
    stubFetch((call) =>
      call.url === "/api/auth/confirm" ? json(500, { error: "keychain locked" }) : unconfirmed(),
    );
    mount();
    let settled = false;
    const write = post("/api/thing", { a: 1 }).finally(() => {
      settled = true;
    });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }),
    );

    expect((await within(dialog()).findByRole("alert")).textContent).toContain("keychain locked");
    expect(settled).toBe(false);

    fireEvent.click(within(dialog()).getByRole("button", { name: "Close" }));
    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(callsTo("/api/thing")).toHaveLength(1);
  });

  it("two concurrent writes share one dialog and one confirm", async () => {
    const refused = new Set<string>();
    stubFetch((call) => {
      if (call.url === "/api/auth/confirm") return json(200, authPayload({ confirmed: true }));
      if (refused.has(call.url)) return json(200, { url: call.url });
      refused.add(call.url);
      return unconfirmed();
    });
    mount();
    const first = post("/api/one", {});
    const second = post("/api/two", {});
    await waitFor(() => expect(refused.size).toBe(2));
    expect(await screen.findAllByRole("dialog")).toHaveLength(1);

    fireEvent.click(within(dialog()).getByRole("button", { name: "Keep" }));

    await expect(first).resolves.toEqual({ url: "/api/one" });
    await expect(second).resolves.toEqual({ url: "/api/two" });
    expect(callsTo("/api/auth/confirm")).toHaveLength(1);
  });
});
