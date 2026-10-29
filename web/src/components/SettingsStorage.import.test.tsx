import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  type RenderResult,
} from "@testing-library/react";
import type { StoragePayload } from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { closeActiveModal, openExclusiveModal } from "../store.ts";
import { SettingsModal } from "./SettingsModal.tsx";

type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

const FIXTURE_STORAGE_GHES: StoragePayload = {
  cacheDir: "/home/user/.cache/purr",
  stateDir: "/home/user/.local/state/purr",
  repos: [],
  totalBytes: 0,
  state: { files: 3, bytes: 1024, outboxFiles: 1 },
  policy: { idleDays: 30, maxBytes: 2 * 1024 * 1024 * 1024, history: "after-open" },
  lastRun: null,
  lastSweepAt: null,
  host: "ghes.internal",
  hasLegacyData: true,
};

const jsonResponse = (payload: unknown): { ok: boolean; json: () => Promise<unknown> } => ({
  ok: true,
  json: () => Promise.resolve(payload),
});

const renderModal = (): RenderResult => {
  openExclusiveModal("settings");
  return rtlRender(<SettingsModal />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
};

describe("SettingsStorage legacy import", () => {
  let fakeFetch: ReturnType<typeof vi.fn<FakeFetch>>;

  beforeEach(() => {
    queryClient.clear();
    closeActiveModal();
    fakeFetch = vi.fn<FakeFetch>();
    vi.stubGlobal("fetch", fakeFetch);
  });

  afterEach(() => {
    closeActiveModal();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("shows 'Import review data from before the update into <host>' when host is not github.com and legacy data exists, runs the import and lists copied and kept items", async () => {
    fakeFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/storage") {
        return jsonResponse(FIXTURE_STORAGE_GHES);
      }
      if (url === "/api/storage/import" && init?.method === "POST") {
        return jsonResponse({
          copied: ["owner__repo__1.json", "owner__repo__1.outbox.json"],
          kept: ["owner__repo__2.json"],
        });
      }
      return jsonResponse({});
    });

    renderModal();

    const importButton = await screen.findByRole("button", {
      name: "Import review data from before the update into ghes.internal",
    });
    expect(importButton).toBeDefined();

    fireEvent.click(importButton);

    await waitFor(() => {
      expect(fakeFetch).toHaveBeenCalledWith(
        "/api/storage/import",
        expect.objectContaining({ method: "POST" }),
      );
    });

    await screen.findByText("owner__repo__1.json");
    expect(screen.getByText("owner__repo__1.outbox.json")).toBeDefined();
    expect(screen.getByText("owner__repo__2.json")).toBeDefined();
  });

  it("does not show the import action when host is github.com", async () => {
    fakeFetch.mockImplementation(async (url: string) => {
      if (url === "/api/storage") {
        return jsonResponse({
          ...FIXTURE_STORAGE_GHES,
          host: "github.com",
          hasLegacyData: true,
        });
      }
      return jsonResponse({});
    });

    renderModal();

    await screen.findByRole("heading", { name: "Storage" });
    expect(
      screen.queryByRole("button", {
        name: /Import review data from before the update into/,
      }),
    ).toBeNull();
  });

  it("does not show the import action when hasLegacyData is false", async () => {
    fakeFetch.mockImplementation(async (url: string) => {
      if (url === "/api/storage") {
        return jsonResponse({
          ...FIXTURE_STORAGE_GHES,
          host: "ghes.internal",
          hasLegacyData: false,
        });
      }
      return jsonResponse({});
    });

    renderModal();

    await screen.findByRole("heading", { name: "Storage" });
    expect(
      screen.queryByRole("button", {
        name: /Import review data from before the update into/,
      }),
    ).toBeNull();
  });
});
