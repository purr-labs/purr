import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { PrActivityPayload, PrIdentity, PrRefPayload } from "@purr/api-types";

import { makeSession, resetUi, testRef } from "../test/fixtures.tsx";
import {
  activityKey,
  identityQueryKey,
  identityRequestParam,
  MAX_IDENTITY_KEYS_PER_REQUEST,
  sessionKey,
} from "../queries.ts";
import { setUiStateTransport } from "../lib/uiState.ts";
import { closeTab, openTab, openTabBackground, useUi } from "../store.ts";
import { SessionTelemetry } from "./SessionTelemetry.tsx";
import { heldActivity, heldIdentities, listsFetch, type KnownPrs } from "../test/lists.ts";

const prA: PrRefPayload = testRef(7);
const prB: PrRefPayload = testRef(3, { repoPath: "octo/widgets" });

const emptyPayload = (overrides: Partial<PrActivityPayload> = {}): PrActivityPayload => ({
  updatedAt: "2026-09-01T00:00:00Z",
  headOid: "aaa",
  checksOverall: "none",
  events: [],
  ...overrides,
});

const identity = (title: string, overrides: Partial<PrIdentity> = {}): PrIdentity => ({
  title,
  author: "alice",
  state: "OPEN",
  isDraft: false,
  headRefName: "feat/something",
  asOf: new Date().toISOString(),
  ...overrides,
});

const identityRequests = (fetchMock: { mock: { calls: unknown[][] } }): string[] =>
  fetchMock.mock.calls
    .map((call) => (typeof call[0] === "string" ? call[0] : ""))
    .filter((url) => url.startsWith("/api/lists/identity"));

const renderTelemetry = (
  tabs: readonly PrRefPayload[],
  activity: Record<string, PrActivityPayload>,
  viewerLogin: string | null = null,
  seed?: (client: QueryClient) => void,
  { seedIdentityQuery = true } = {},
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(activityKey(tabs), heldActivity(activity));
  if (seedIdentityQuery) {
    const asked = identityRequestParam(tabs.map((ref) => ref.locator));
    client.setQueryData(identityQueryKey(asked), heldIdentities());
  }
  const active = useUi.getState().pr;
  if (active) client.setQueryData(sessionKey(active), makeSession({ viewerLogin }));
  seed?.(client);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { ...render(<SessionTelemetry />, { wrapper }), client };
};

describe("SessionTelemetry — the batched identity call", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setUiStateTransport(null);
  });

  it("asks ONCE for both tabs, upserts both answers, persists them in ONE patch, and never re-asks", async () => {
    const patches: Record<string, unknown>[] = [];
    setUiStateTransport((path, body) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the store's own JSON patch
      patches.push({ path, ...(JSON.parse(body) as Record<string, unknown>) });
      return Promise.resolve(new Response("{}"));
    });
    const answer: KnownPrs = {
      identities: {
        L7: identity("Add widgets to the settings modal", {
          asOf: new Date().toISOString(),
        }),
        L3: identity("Rework the gadget rail", {
          asOf: new Date().toISOString(),
        }),
      },
      remote: { status: "ok" },
    };
    const fetchMock = vi.fn((url: string) =>
      url.startsWith("/api/lists/identity")
        ? Promise.resolve(new Response(JSON.stringify(answer)))
        : Promise.reject(new Error(`unexpected fetch: ${url}`)),
    );
    vi.stubGlobal("fetch", listsFetch(fetchMock));

    const { rerender } = renderTelemetry(
      [prA, prB],
      { L7: emptyPayload(), L3: emptyPayload() },
      null,
      (client) =>
        client.setQueryData(sessionKey(prA), makeSession(), { updatedAt: Date.now() - 60_000 }),
      { seedIdentityQuery: false },
    );

    await waitFor(() => {
      expect(useUi.getState().identities["L3"]?.title).toBe("Rework the gadget rail");
    });
    expect(identityRequests(fetchMock)).toEqual([
      `/api/lists/identity?prs=${encodeURIComponent("L3,L7")}`,
    ]);
    expect(useUi.getState().identities["L7"]?.title).toBe("Add widgets to the settings modal");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const sessionPatches = patches.filter((patch) => patch.path === "/api/ui-state/session");
    expect(sessionPatches).toHaveLength(1);
    expect(sessionPatches[0]?.tabIdentities).toMatchObject({
      L7: { title: "Add widgets to the settings modal" },
      L3: { title: "Rework the gadget rail" },
    });

    rerender(<SessionTelemetry />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(identityRequests(fetchMock)).toHaveLength(1);
  });

  it("a tab that joins requests identity for the updated open tab set", async () => {
    const fetchMock = vi.fn((url: string) =>
      url.startsWith("/api/lists/identity")
        ? Promise.resolve(
            new Response(JSON.stringify({ identities: {}, remote: { status: "ok" } })),
          )
        : Promise.reject(new Error(`unexpected fetch: ${url}`)),
    );
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    renderTelemetry([prA, prB], { L7: emptyPayload() }, null, undefined, {
      seedIdentityQuery: false,
    });
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(1));

    const prC: PrRefPayload = testRef(9, { repoPath: "octo/gadgets" });
    await act(async () => {
      openTabBackground(prC);
      await Promise.resolve();
    });
    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(2));
    expect(identityRequests(fetchMock)[1]).toBe(
      `/api/lists/identity?prs=${encodeURIComponent("L3,L7,L9")}`,
    );
  });

  it("closeTab drops the snapshot, and the next persisted patch no longer carries it", async () => {
    const patches: Record<string, unknown>[] = [];
    setUiStateTransport((path, body) => {
      // oxlint-disable-next-line no-unsafe-type-assertion -- the store's own JSON patch
      patches.push({ path, ...(JSON.parse(body) as Record<string, unknown>) });
      return Promise.resolve(new Response("{}"));
    });
    resetUi({
      pr: prA,
      tabs: [prA, prB],
      identities: {
        L7: identity("Add widgets"),
        L3: identity("Rework the gadget rail"),
      },
    });
    renderTelemetry([prA, prB], { L7: emptyPayload() });

    await act(async () => {
      closeTab(prB);
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(Object.keys(useUi.getState().identities)).toEqual(["L7"]);
    const last = patches.filter((patch) => patch.path === "/api/ui-state/session").at(-1);
    expect(Object.keys(last?.tabIdentities ?? {})).toEqual(["L7"]);
    // A tab is saved without its scopes: the server adds them to every read.
    const { scopes: _added, ...saved } = prA;
    expect(last?.tabs).toEqual([saved]);
  });
});

describe("SessionTelemetry — the identity call's bounds", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: prA, tabs: [prA, prB] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setUiStateTransport(null);
  });

  const answeringFetch = (remote: { status: string } = { status: "ok" }) =>
    vi.fn((url: string) => {
      if (!url.startsWith("/api/lists/identity")) {
        return Promise.reject(new Error(`unexpected fetch: ${url}`));
      }
      const asked = decodeURIComponent(url.split("prs=")[1] ?? "")
        .split(",")
        .filter(Boolean);
      const identities = Object.fromEntries(
        asked.map((key) => [key, identity(`Title for ${key}`, { asOf: new Date().toISOString() })]),
      );
      return Promise.resolve(new Response(JSON.stringify({ identities, remote })));
    });

  it("chunks a strip larger than the route's cap, so no tab is silently skipped", async () => {
    const many = Array.from({ length: 70 }, (_, index) => testRef(index + 1));
    resetUi({ pr: many[0], tabs: many });
    const fetchMock = answeringFetch();
    vi.stubGlobal("fetch", listsFetch(fetchMock));
    renderTelemetry(many, {}, null, undefined, { seedIdentityQuery: false });

    await waitFor(() => expect(identityRequests(fetchMock)).toHaveLength(2));
    const asked = identityRequests(fetchMock).map(
      (url) => decodeURIComponent(url.split("prs=")[1] ?? "").split(",").length,
    );
    expect(asked).toEqual([MAX_IDENTITY_KEYS_PER_REQUEST, 70 - MAX_IDENTITY_KEYS_PER_REQUEST]);
    await waitFor(() => expect(Object.keys(useUi.getState().identities)).toHaveLength(70));
    expect(useUi.getState().identities["L70"]?.title).toBe("Title for L70");
  });
});

describe("SessionTelemetry — Browse mode lifecycle and activity watermark", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ pr: null, tabs: [prA, prB], lastReviewRef: null });
  });

  it("in Browse mode, polls activity for open tabs without advancing markSeen or firing active-PR toasts", async () => {
    const freshPayload: PrActivityPayload = {
      updatedAt: "2026-09-02T12:00:00Z",
      headOid: "bbb222",
      checksOverall: "success",
      events: [
        {
          at: "2026-09-02T12:00:00Z",
          type: "review",
          login: "reviewer",
          state: "APPROVED",
        },
      ],
    };
    renderTelemetry([prA, prB], {
      L7: freshPayload,
    });

    // In Browse, active PR is null
    expect(useUi.getState().pr).toBeNull();
    // Watermark was NOT advanced
    expect(useUi.getState().lastSeen["L7"]).toBeUndefined();
    // No toast was dispatched
    expect(useUi.getState().toast).toBeNull();

    // Activating prA advances its watermark from the already-fetched payload
    act(() => {
      openTab(prA);
    });
    await waitFor(() => expect(useUi.getState().lastSeen["L7"]).toBeDefined());
    expect(useUi.getState().lastSeen["L7"]?.updatedAt).toBe("2026-09-02T12:00:00Z");
  });

  it("toasts new typed events on the active PR when fresh events arrive", async () => {
    const t0 = "2026-09-02T10:00:00Z";
    const t1 = "2026-09-02T11:00:00Z";
    resetUi({ pr: prA, tabs: [prA, prB] });

    const initialPayload: PrActivityPayload = {
      updatedAt: t0,
      headOid: "aaa",
      checksOverall: "none",
      events: [{ type: "commits", at: t0, from: "000", to: "aaa" }],
    };

    const { client } = renderTelemetry([prA, prB], {
      L7: initialPayload,
    });

    // Initial render seeds the toastCursor without toasting
    expect(useUi.getState().toast).toBeNull();

    // New event arrives
    const updatedPayload: PrActivityPayload = {
      updatedAt: t1,
      headOid: "aaa",
      checksOverall: "none",
      events: [
        { type: "review", at: t1, login: "hubot", state: "APPROVED" },
        { type: "commits", at: t0, from: "000", to: "aaa" },
      ],
    };

    act(() => {
      client.setQueryData(
        activityKey([prA, prB]),
        heldActivity({
          L7: updatedPayload,
        }),
      );
    });

    await waitFor(() => expect(useUi.getState().toast).not.toBeNull());
    expect(useUi.getState().toast?.message).toContain("hubot approved");
  });

  it("leaves new commits and retargets to the Refresh button's drift toast, which says to refresh", async () => {
    const t0 = "2026-09-02T10:00:00Z";
    const t1 = "2026-09-02T11:00:00Z";
    resetUi({ pr: prA, tabs: [prA, prB] });

    const { client } = renderTelemetry([prA, prB], {
      L7: {
        updatedAt: t0,
        headOid: "aaa",
        checksOverall: "none",
        events: [{ type: "commits", at: t0, from: "000", to: "aaa" }],
      },
    });
    act(() => {
      useUi.setState({ toast: { message: "New commits on this PR — refresh" } });
    });

    act(() => {
      client.setQueryData(
        activityKey([prA, prB]),
        heldActivity({
          L7: {
            updatedAt: t1,
            headOid: "bbb",
            checksOverall: "none",
            events: [
              { type: "retarget", at: t1, from: "main", to: "next" },
              { type: "commits", at: t1, from: "aaa", to: "bbb" },
              { type: "commits", at: t0, from: "000", to: "aaa" },
            ],
          },
        }),
      );
    });

    // Let the effect run, then check the drift toast is still the one showing.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useUi.getState().toast?.message).toBe("New commits on this PR — refresh");
  });

  it("acts as the single observer of the activity query", () => {
    const { client } = renderTelemetry([prA, prB], { L7: emptyPayload() });
    const query = client.getQueryCache().find({ queryKey: activityKey([prA, prB]) });
    expect(query?.getObserversCount()).toBe(1);
  });
});
