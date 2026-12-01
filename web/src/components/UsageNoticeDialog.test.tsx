import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { UsagePayload } from "@purr/api-types";
import { PRIVACY_URL } from "@purr/constants";

import { queryClient } from "../queryClient.ts";
import { UsageNoticeDialog } from "./UsageNoticeDialog.tsx";

type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

// The wire shape a clean install really gets: nothing is sent until the
// notice is accepted, so `effective.off` is true while the notice is due.
const payload = (over: Partial<UsagePayload> = {}): UsagePayload => ({
  optOut: false,
  effective: {
    off: true,
    reason: "not sending yet — nobody has accepted the notice (`purr telemetry on`)",
  },
  installId: null,
  endpoint: "https://usage.example/ping",
  lastAttemptAt: null,
  noticeVersion: 0,
  disclosureVersion: 1,
  noticeDue: true,
  payload: {
    installId: "(assigned on first send)",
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
      <UsageNoticeDialog />
    </QueryClientProvider>,
  );
};

beforeEach(() => queryClient.clear());
afterEach(() => vi.unstubAllGlobals());

describe("UsageNoticeDialog", () => {
  it("appears when the server says the notice is due", async () => {
    mount(payload({ noticeVersion: 0 }));
    expect(await screen.findByText(/your GitHub username/)).toBeTruthy();
  });

  it("opens with focus on Don't send, so a reflexive Enter never opts in", async () => {
    mount(payload());
    await screen.findByText(/your GitHub username/);
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Don't send"));
  });

  it("stays away once the current disclosure has been recorded", async () => {
    mount(payload({ noticeVersion: 1, noticeDue: false, effective: { off: false, reason: null } }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText(/your GitHub username/)).toBeNull();
  });

  it("stays away for someone already opted out", async () => {
    // Nothing to disclose when nothing will be sent.
    mount(
      payload({
        optOut: true,
        noticeDue: false,
        effective: { off: true, reason: "off because you turned it off" },
      }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText(/your GitHub username/)).toBeNull();
  });

  it("OK records the disclosure without opting out", async () => {
    mount(payload());
    fireEvent.click(await screen.findByRole("button", { name: "OK" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => url === "/api/usage/notice");
      expect(call).toBeTruthy();
      expect(parseBody(call?.[1]?.body)).toEqual({});
    });
  });

  it("Don't send records the disclosure and opts out in one call", async () => {
    mount(payload());
    fireEvent.click(await screen.findByRole("button", { name: "Don't send" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => url === "/api/usage/notice");
      expect(parseBody(call?.[1]?.body)).toEqual({ optOut: true });
    });
  });

  it("never reaches the Settings route, which must not record a disclosure", async () => {
    mount(payload());
    fireEvent.click(await screen.findByRole("button", { name: "Don't send" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1));
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(put).toBeUndefined();
  });

  it("renders the EULA agreement line linking to /legal/EULA.md and Details linking to /legal/PRIVACY.md", async () => {
    mount(payload());
    const link = await screen.findByRole("link", { name: "license agreement" });
    expect(link.getAttribute("href")).toBe("/legal/EULA.md");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.getByText(/By using purr you agree to its/)).toBeTruthy();

    const details = screen.getByRole("link", { name: "Details" });
    expect(details.getAttribute("href")).toBe("/legal/PRIVACY.md");
    expect(details.getAttribute("target")).toBe("_blank");
  });
});
