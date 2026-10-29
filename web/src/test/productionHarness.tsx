import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from "@tanstack/react-query";
import { act } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";
import { queryClient } from "../queryClient.ts";
import { closeTab, prKey } from "../queries.ts";
import { onTabClose } from "../store.ts";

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
  client.clear();
  const offTabClose = onTabClose((closedPr) => closeTab(prKey(closedPr)));

  const handlers: { route: string | RegExp; handler: NetworkHandler }[] = [];
  const pendingRequests: DeferredRequest[] = [];

  const mockFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    // Check respond handlers first
    for (const { route, handler } of handlers) {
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

  vi.stubGlobal("fetch", mockFetch);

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
    client.clear();
    pendingRequests.length = 0;
    handlers.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  };

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  return {
    client,
    wrapper,
    network,
    advance: advanceTimersAndPromises,
    setFocused: setHarnessFocus,
    setOnline: setHarnessOnline,
    cleanup,
  };
};
