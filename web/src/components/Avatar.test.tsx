import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render as rtlRender, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { Avatar } from "./Avatar.tsx";
import { WebOriginContext } from "../queries/auth.ts";
import { AccountsContext } from "../queries/hosts.ts";
import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { userProfileKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import {
  capabilitiesWithout,
  fixtureRef,
  makeAuth,
  makeSession,
  resetUi,
  seedSession,
} from "../test/fixtures.tsx";
import { accountsWith, seedAuth } from "../test/hosts.ts";

/** Renders inside the app's query client and root web origin context, as every in-app avatar is. */
const renderOnHost = (ui: ReactNode, origin: string | undefined) =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <WebOriginContext.Provider value={origin}>{children}</WebOriginContext.Provider>
      </QueryClientProvider>
    ),
  });

const render = (ui: ReactNode) => renderOnHost(ui, "https://github.com");

/** Renders with a query client holding the given bots' profiles (login → avatarUrl). */
const renderBot = (ui: ReactNode, profiles: Record<string, string> = {}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  for (const [login, avatarUrl] of Object.entries(profiles)) {
    client.setQueryData(userProfileKey(GLOBAL_READ_SCOPE, login), { login, avatarUrl });
  }
  const accounts = accountsWith(makeAuth());
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <AccountsContext.Provider value={accounts}>{children}</AccountsContext.Provider>
      </QueryClientProvider>
    ),
  });
};

const DEPENDABOT = "https://avatars.githubusercontent.com/in/29110?v=4";

describe("Avatar", () => {
  beforeEach(() => resetUi({ pr: null }));
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  describe("a user's avatar, from the account's own GitHub server", () => {
    it("in a change whose provider serves people, asks the host's own picture URL", () => {
      resetUi({ pr: fixtureRef, routeSettled: true });
      seedSession(queryClient, fixtureRef, makeSession());
      const { container } = render(<Avatar login="octocat" size={20} />);
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://github.com/octocat.png?size=40",
      );
    });

    it("in a change whose provider serves no people, asks nothing and shows the initial", () => {
      const fetchSpy = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetchSpy);
      resetUi({ pr: fixtureRef, routeSettled: true });
      seedSession(
        queryClient,
        fixtureRef,
        makeSession({ capabilities: capabilitiesWithout("people") }),
      );
      const { container } = render(<Avatar login="maya" size={20} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("[data-avatar-fallback]")?.textContent).toBe("M");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("requests github.com/<login>.png at 2x the rendered size, for HiDPI screens", () => {
      const { container } = render(<Avatar login="octocat" size={20} />);
      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://github.com/octocat.png?size=40");
      expect(img?.getAttribute("width")).toBe("20");
      expect(img?.getAttribute("height")).toBe("20");
    });

    it("asks the account's own server, never github.com", () => {
      const { container } = renderOnHost(
        <Avatar login="octocat" size={20} />,
        "https://ghe.example",
      );
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://ghe.example/octocat.png?size=40",
      );
    });

    it("shows an Enterprise Managed User's avatar from their tenant", () => {
      const { container } = renderOnHost(
        <Avatar login="mona-cat_octo" size={20} />,
        "https://acme.ghe.com",
      );
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://acme.ghe.com/mona-cat_octo.png?size=40",
      );
    });

    it("keeps the server's port", () => {
      const { container } = renderOnHost(
        <Avatar login="octocat" size={20} />,
        "https://ghe.example:8443",
      );
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://ghe.example:8443/octocat.png?size=40",
      );
    });

    it("accepts a hyphenated login that still matches GitHub's charset", () => {
      const { container } = render(<Avatar login="some-user" size={20} />);
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://github.com/some-user.png?size=40",
      );
    });

    it("never leaks the purr origin to the GitHub server via a Referer header", () => {
      const { container } = render(<Avatar login="octocat" size={20} />);
      expect(container.querySelector("img")?.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("asks no server while the account's host is not known yet", () => {
      const { container } = renderOnHost(<Avatar login="octocat" size={20} />, undefined);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("[data-avatar-fallback]")?.textContent).toBe("O");
    });

    it("outside the app root, reads only the cached auth answer: no fetch, then the cached host", async () => {
      const fetchSpy = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetchSpy);
      try {
        const client = new QueryClient();
        const { container } = rtlRender(
          <QueryClientProvider client={client}>
            <Avatar login="octocat" size={20} />
          </QueryClientProvider>,
        );
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector("[data-avatar-fallback]")?.textContent).toBe("O");

        // The origin, not the host as spelled: `ghe.example:443` is `https://ghe.example`.
        seedAuth(makeAuth({ host: "ghe.example:443", webOrigin: "https://ghe.example" }));
        await waitFor(() =>
          expect(container.querySelector("img")?.getAttribute("src")).toBe(
            "https://ghe.example/octocat.png?size=40",
          ),
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("a GitHub App's avatar, looked up by its [bot] login", () => {
    it("shows the bot's own avatar, sized for HiDPI, for a [bot] login", () => {
      const { container } = renderBot(<Avatar login="dependabot[bot]" size={20} />, {
        "dependabot[bot]": DEPENDABOT,
      });
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://avatars.githubusercontent.com/in/29110?v=4&s=40",
      );
    });

    it("looks a bot flagged by GraphQL up by its [bot] login, never the bare one", () => {
      const { container } = renderBot(<Avatar login="dependabot" bot size={20} />, {
        "dependabot[bot]": DEPENDABOT,
        dependabot: "https://avatars.githubusercontent.com/u/27347476?v=4",
      });
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://avatars.githubusercontent.com/in/29110?v=4&s=40",
      );
    });

    it("asks purr's profile route, never <host>/<login>.png, and shows the initial meanwhile", () => {
      const fetchSpy = vi.fn((_url: string) => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetchSpy);
      try {
        const { container } = renderBot(<Avatar login="github-actions[bot]" size={20} />);
        expect(container.querySelector("img")).toBeNull();
        expect(container.querySelector("[data-avatar-fallback]")?.textContent).toBe("G");
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0]?.[0]).toContain(
          "/api/hosts/github.com/user/github-actions%5Bbot%5D",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("an avatar URL the data already carries", () => {
    it("uses an avatar URL the data already carries, with no lookup", () => {
      const fetchSpy = vi.fn((_url: string) => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetchSpy);
      try {
        const { container } = renderBot(
          <Avatar login="dependabot[bot]" avatarUrl={DEPENDABOT} size={20} />,
        );
        expect(container.querySelector("img")?.getAttribute("src")).toBe(
          "https://avatars.githubusercontent.com/in/29110?v=4&s=40",
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("refuses an avatar URL that is not https", () => {
      const { container } = renderBot(<Avatar login="dependabot[bot]" size={20} />, {
        "dependabot[bot]": "http://avatars.example/in/1",
      });
      expect(container.querySelector("img")).toBeNull();
    });

    it("gives a new avatar URL for the same login a fresh attempt after a failed one", () => {
      const { container, rerender } = renderBot(
        <Avatar login="dependabot[bot]" avatarUrl="https://avatars.example/old.png" size={20} />,
      );
      fireEvent.error(container.querySelector("img")!);
      expect(container.querySelector("img")).toBeNull();
      rerender(
        <Avatar login="dependabot[bot]" avatarUrl="https://avatars.example/new.png" size={20} />,
      );
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "https://avatars.example/new.png?s=40",
      );
    });
  });

  describe("the initial", () => {
    it("falls back to an initial when the login fails GitHub's own username charset", () => {
      // A login with characters outside `[A-Za-z0-9-]` (or leading/trailing/
      // consecutive hyphens) never came from GitHub — building an <img src>
      // out of it anyway would hand an unvalidated string to the network
      // layer for no reason; the initials fallback is the safe direction.
      const { container } = render(<Avatar login="../etc/passwd" size={20} />);
      expect(container.querySelector("img")).toBeNull();
      const fallback = container.querySelector("[data-avatar-fallback]");
      expect(fallback).toBeTruthy();
      expect(fallback?.textContent).toBe(".");
    });

    it("shows the initial, rather than throwing, for a login no URL can encode", () => {
      const { container } = render(<Avatar login={"a\uD800"} size={20} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("[data-avatar-fallback]")).toBeTruthy();
    });

    it("still falls back to an initial once the image itself fails to load", () => {
      const { container } = render(<Avatar login="octocat" size={20} />);
      const img = container.querySelector("img");
      expect(img).toBeTruthy();
      fireEvent.error(img!);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("[data-avatar-fallback]")?.textContent).toBe("O");
    });

    it("resets a stale image-load failure when the login changes underneath the same instance", () => {
      // `UserHoverTrigger`/`Hovercard` render this component at the SAME JSX
      // position for every login (Header's PR author, a comment's byline, …),
      // so React reuses this exact instance across a login change instead of
      // remounting it. Without resetting `broken` on that change, switching
      // from a login whose avatar failed to load to a different login kept
      // showing the FIRST login's stale initials fallback forever, even
      // though the new login's avatar was never given a chance to load.
      const { container, rerender } = render(<Avatar login="octocat" size={20} />);
      const img = container.querySelector("img");
      fireEvent.error(img!);
      expect(container.querySelector("[data-avatar-fallback]")?.textContent).toBe("O");

      rerender(<Avatar login="alice" size={20} />);
      const nextImg = container.querySelector("img");
      expect(nextImg).toBeTruthy();
      expect(nextImg?.getAttribute("src")).toBe("https://github.com/alice.png?size=40");
      expect(container.querySelector("[data-avatar-fallback]")).toBeNull();
    });
  });
});
