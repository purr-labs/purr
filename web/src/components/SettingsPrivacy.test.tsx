import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { UsagePayload } from "@purr/api-types";
import { PRIVACY_URL } from "@purr/constants";

import { queryClient } from "../queryClient.ts";
import { SettingsPrivacy } from "./SettingsPrivacy.tsx";

type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

const payload = (over: Partial<UsagePayload> = {}): UsagePayload => ({
  optOut: false,
  effective: { off: false, reason: null },
  installId: "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d",
  endpoint: "https://usage.example/ping",
  lastAttemptAt: null,
  noticeVersion: 1,
  noticeDue: false,
  disclosureVersion: 1,
  payload: {
    installId: "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d",
    version: "0.2.0",
    os: "darwin",
    arch: "arm64",
    identities: [{ provider: "github", host: "github.com", handle: "octocat", company: null }],
  },
  notice: "purr is free to use, including at work. … your GitHub username …",
  privacyUrl: PRIVACY_URL,
  ...over,
});

/** RequestInit["body"] is a union; only the string branch is ever sent here. */
const parseBody = (body: BodyInit | null | undefined): unknown =>
  typeof body === "string" ? JSON.parse(body) : undefined;

let fetchMock: ReturnType<typeof vi.fn<FakeFetch>>;

const mount = (body: UsagePayload): void => {
  fetchMock = vi.fn<FakeFetch>(async () => ({ ok: true, json: async () => body }));
  vi.stubGlobal("fetch", fetchMock);
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsPrivacy />
    </QueryClientProvider>,
  );
};

beforeEach(() => queryClient.clear());
afterEach(() => vi.unstubAllGlobals());

describe("SettingsPrivacy", () => {
  it("renders every field of the payload, so the promise is checkable", async () => {
    mount(payload());
    const block = await screen.findByText(/installId/);
    for (const field of ["installId", "identities", "handle", "host", "version", "os", "arch"]) {
      expect(block.textContent).toContain(field);
    }
  });

  it("names which switch turned it off, not just that it is off", async () => {
    // A GUI launch inherits no shell environment, so without the reason a
    // user fights a toggle that cannot win against DO_NOT_TRACK.
    mount(payload({ effective: { off: true, reason: "off because DO_NOT_TRACK is set" } }));
    expect(await screen.findByText(/off because DO_NOT_TRACK is set/)).toBeTruthy();
  });

  it("labels the timestamp an attempt, never a send", async () => {
    mount(payload({ lastAttemptAt: new Date().toISOString() }));
    expect(await screen.findByText(/last attempted/)).toBeTruthy();
    expect(screen.queryByText(/last sent/)).toBeNull();
  });

  it("says nothing is sent when no endpoint is configured", async () => {
    mount(payload({ endpoint: "" }));
    expect(await screen.findByText(/nothing is being sent/)).toBeTruthy();
  });

  it("describes when reports are sent and what is never sent", async () => {
    mount(payload());
    expect(
      await screen.findByText(
        /Sent once a day, and when you add an account or switch servers\. Never repo names, PR contents, diffs or file paths\./,
      ),
    ).toBeTruthy();
  });

  it("opting out PUTs optOut true and does not touch the notice route", async () => {
    mount(payload());
    fireEvent.click(await screen.findByRole("button", { name: "Don't send" }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
      expect(put).toBeTruthy();
      expect(parseBody(put?.[1]?.body)).toEqual({ optOut: true });
    });
    // Settings must never acknowledge a disclosure: it is reachable without
    // the notice ever having been displayed.
    expect(fetchMock.mock.calls.find(([url]) => url === "/api/usage/notice")).toBeUndefined();
  });

  it("links What this means to the local /legal/PRIVACY.md route", async () => {
    mount(payload());
    const link = await screen.findByRole("link", { name: "What this means" });
    expect(link.getAttribute("href")).toBe("/legal/PRIVACY.md");
    expect(link.getAttribute("target")).toBe("_blank");
  });
});
