import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from "@tanstack/react-query";
import { act } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";
import type { PrActingPayload, PrRefPayload } from "@purr/api-types";
import { heldHosts } from "../lib/hostRevisions.ts";
import { queryClient } from "../queryClient.ts";
import { closeTab, prKey } from "../queries.ts";
import { heldHostsKey } from "../queries/keys.ts";
import { OpenTabRevisionsProvider, PrRevisionProvider } from "../components/PrRevisionProvider.tsx";
import { ensureActing, installPrScope } from "../queries/acting.ts";
import { onTabClose } from "../store.ts";
import { accountRevision } from "./hosts.ts";
import { listsFetch } from "./lists.ts";

export interface DeferredRequest {
  url: string;
  init?: RequestInit;
  resolve: (body: unknown, status?: number, headers?: Record<string, string>) => void;
  reject: (error: unknown) => void;
}

export type NetworkHandler = (url: string, init?: RequestInit) => unknown;

export interface NetworkController {
  respond: (route: string | RegExp, handler: NetworkHandler) => void;
  pending: (route?: string | RegExp) => DeferredRequest[];
}

export interface ProductionHarness {
  client: QueryClient;
  wrapper: ({ children }: { children: ReactNode }) => ReactNode;
  network: NetworkController;
  advance: (ms: number) => Promise<void>;
  setFocused: (focused: boolean) => void;
  setOnline: (online: boolean) => void;
  /**
   * Reads the acting answers of `refs` (as a PR's first request would), so
   * keys built straight from definitions carry each PR's revision.
   */
  readActing: (...refs: PrRefPayload[]) => Promise<void>;
  cleanup: () => void;
}

const makeResponse = (body: unknown, status = 200, customHeaders: Record<string, string> = {}) => {
  const isOk = status >= 200 && status < 300;
  const is204 = status === 204;
  const headers = new Headers({
    "content-type": "application/json",
    ...customHeaders,
  });
  return {
    ok: isOk,
    status,
    headers,
    json: () => Promise.resolve(is204 ? undefined : body),
    text: () => Promise.resolve(typeof body === "string" ? body : JSON.stringify(body)),
  };
};

/** `GET` or `PUT /api/pr/:locator/acting`. */
export const ACTING_PATH = /^\/api\/pr\/[^/]+\/acting(?:\?|$)/;

/**
 * The acting answer one identity gets: the PR is served by the default
 * account, at the global revision, with nothing to switch to. With no global
 * revision yet (a test that never set one) the answer names none, so the
 * PR's keys are the very strings they were before tabs had identities.
 */
export const singleIdentityActing = (): Response => {
  const revision = accountRevision();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a test that never set a revision has none to name
  const body = {
    identityKey: null,
    login: null,
    revision,
    notice: null,
    choices: [],
    scopes: {
      repo: { key: "octo/purr", label: "octo/purr" },
      owner: { key: "octo", label: "octo" },
    },
  } as unknown as PrActingPayload;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(revision === null ? {} : { "x-purr-account": revision }),
    },
  });
};

export const advanceTimersAndPromises = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
  });
};

export const setHarnessFocus = (focused: boolean): void => {
  act(() => {
    focusManager.setFocused(focused);
  });
};

export const setHarnessOnline = (online: boolean): void => {
  act(() => {
    onlineManager.setOnline(online);
  });
};

export const createProductionHarness = (clientOverride?: QueryClient): ProductionHarness => {
  vi.useFakeTimers();

  const client = clientOverride ?? queryClient;
  // The accounts the test starts with are not an earlier test's leftovers.
  const held = heldHosts();
  client.clear();
  if (held !== undefined) queryClient.setQueryData(heldHostsKey, held);
  const offTabClose = onTabClose((closedPr) => closeTab(prKey(closedPr)));
  // The production path: every PR request and key is scoped to its PR's
  // acting answer, which one identity answers at the global revision unless
  // a test responds otherwise.
  const uninstallScope = installPrScope();

  const handlers: { route: string | RegExp; handler: NetworkHandler }[] = [];
  const defaultActing = { route: ACTING_PATH, handler: singleIdentityActing };
  const pendingRequests: DeferredRequest[] = [];

  const mockFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    // Check respond handlers first, then the default acting answer
    for (const { route, handler } of [...handlers, defaultActing]) {
      const matches = typeof route === "string" ? url.includes(route) : route.test(url);
      if (matches) {
        try {
          const res = handler(url, init);
          if (res instanceof Promise) {
            return res.then((val) => {
              if (typeof val === "object" && val !== null && "status" in val && "ok" in val) {
                return val;
              }
              return makeResponse(val, 200);
            });
          }
          if (typeof res === "object" && res !== null && "status" in res && "ok" in res) {
            return Promise.resolve(res);
          }
          return Promise.resolve(makeResponse(res, 200));
        } catch (err) {
          return Promise.reject(err);
        }
      }
    }

    // Deferred request
    const {
      promise,
      resolve: deferredResolve,
      reject: deferredReject,
    } = Promise.withResolvers<unknown>();
    let settled = false;

    const req: DeferredRequest = {
      url,
      init,
      resolve: (body: unknown, status = 200, headers = {}) => {
        if (settled) return;
        settled = true;
        const idx = pendingRequests.indexOf(req);
        if (idx !== -1) pendingRequests.splice(idx, 1);
        deferredResolve(makeResponse(body, status, headers));
      },
      reject: (error: unknown) => {
        if (settled) return;
        settled = true;
        const idx = pendingRequests.indexOf(req);
        if (idx !== -1) pendingRequests.splice(idx, 1);
        deferredReject(error);
      },
    };

    pendingRequests.push(req);
    return promise;
  });

  vi.stubGlobal("fetch", listsFetch(mockFetch));

  const network: NetworkController = {
    respond: (route, handler) => {
      handlers.unshift({ route, handler });
    },
    pending: (route) => {
      if (!route) return [...pendingRequests];
      return pendingRequests.filter((r) =>
        typeof route === "string" ? r.url.includes(route) : route.test(r.url),
      );
    },
  };

  const cleanup = (): void => {
    offTabClose();
    uninstallScope();
    client.clear();
    pendingRequests.length = 0;
    handlers.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  };

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <PrRevisionProvider>
        <OpenTabRevisionsProvider>{children}</OpenTabRevisionsProvider>
      </PrRevisionProvider>
    </QueryClientProvider>
  );

  const readActing = async (...refs: PrRefPayload[]): Promise<void> => {
    const reads = Promise.all(refs.map((ref) => ensureActing(ref)));
    await advanceTimersAndPromises(0);
    await reads;
  };

  return {
    client,
    wrapper,
    network,
    readActing,
    advance: advanceTimersAndPromises,
    setFocused: setHarnessFocus,
    setOnline: setHarnessOnline,
    cleanup,
  };
};
