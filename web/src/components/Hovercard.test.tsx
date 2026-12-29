import { useMemo, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { UserProfilePayload } from "@purr/api-types";

import { GLOBAL_READ_SCOPE } from "../lib/prRef.ts";
import { userProfileKey } from "../queries.ts";

import { WebOriginContext } from "../queries/auth.ts";
import { makeAuth } from "../test/fixtures.tsx";
import {
  HOVER_OPEN_DELAY_MS,
  HoverSurface,
  UserHoverTrigger,
  useHoverIntent,
  useMentionHovercards,
} from "./Hovercard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { seedAuth } from "../test/hosts.ts";

const OCTOCAT: UserProfilePayload = {
  login: "octocat",
  name: "The Octocat",
  avatarUrl: "https://avatars.example/octocat.png",
  bio: "Building purr",
  company: "@github",
  location: "San Francisco",
};

/** A query client with `octocat`'s profile pre-seeded, so no real fetch ever fires. */
const clientWith = (profiles: UserProfilePayload[] = [OCTOCAT]): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  for (const profile of profiles)
    client.setQueryData(userProfileKey(GLOBAL_READ_SCOPE, profile.login), profile);
  // The signed-in account's host, which the avatar loads from.
  seedAuth(makeAuth());
  return client;
};

/** Renders inside the app root's web origin context; `undefined` is an origin not known yet. */
const renderOnOrigin = (ui: ReactElement, origin: string | undefined, client = clientWith()) =>
  render(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <WebOriginContext.Provider value={origin}>{children}</WebOriginContext.Provider>
      </QueryClientProvider>
    ),
  });

const renderWithClient = (ui: ReactElement, client = clientWith()) =>
  renderOnOrigin(ui, "https://github.com", client);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("UserHoverTrigger", () => {
  it("does not render the card until hovered or focused", () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("opens on hover only after the intent delay elapses", async () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    fireEvent.mouseEnter(screen.getByText("octocat"));
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });

  it("a quick hover that leaves before the delay never opens the card", async () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    const trigger = screen.getByText("octocat");
    fireEvent.mouseEnter(trigger);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.mouseLeave(trigger);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("opens immediately on keyboard focus, with no intent delay", () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    fireEvent.focus(screen.getByText("octocat"));
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });

  it("renders the profile's avatar, name, login, and bio-ish fields", async () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    fireEvent.focus(screen.getByText("octocat"));
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("The Octocat");
    expect(card.textContent).toContain("@octocat");
    expect(card.textContent).toContain("Building purr");
    expect(card.textContent).toContain("@github");
    expect(card.textContent).toContain("San Francisco");
    const avatar = card.querySelector("img");
    expect(avatar).toBeTruthy();
    expect(avatar?.getAttribute("loading")).toBe("lazy");
    // The avatar comes from `github.com/<login>.png` (no `gh` call, no
    // dependency on the profile fetch's own `avatarUrl` field) — see
    // `Avatar.tsx`. `size=80` for the 40px popup avatar: `Avatar.tsx`
    // requests 2x for HiDPI, same as GitHub's own UI.
    expect(avatar?.getAttribute("src")).toBe("https://github.com/octocat.png?size=80");
    expect(avatar?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("shows the trigger's own avatar immediately, before the profile fetch resolves", () => {
    // The trigger already knows `login` — `github.com/<login>.png` needs no
    // fetch to show (see `Avatar.tsx`) — so the card must not stay faceless
    // for however long the separate, `gh`-backed profile fetch takes.
    const client = clientWith([]); // no pre-seeded profile: the query stays pending
    const fetchStub = vi.fn((_url: string) => new Promise<Response>(() => {})); // never resolves
    vi.stubGlobal("fetch", fetchStub);
    render(
      <QueryClientProvider client={client}>
        <UserHoverTrigger login="octocat">octocat</UserHoverTrigger>
      </QueryClientProvider>,
    );
    fireEvent.focus(screen.getByText("octocat"));
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("Loading");
    const avatar = card.querySelector("img");
    expect(avatar).toBeTruthy();
    expect(avatar?.getAttribute("src")).toBe("https://github.com/octocat.png?size=80");
    vi.unstubAllGlobals();
  });

  it("falls back to an initial when the avatar image fails to load", () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    fireEvent.focus(screen.getByText("octocat"));
    const card = screen.getByRole("tooltip");
    const avatar = card.querySelector("img");
    expect(avatar).toBeTruthy();
    fireEvent.error(avatar!);
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("[data-avatar-fallback]")?.textContent).toBe("O");
  });

  it("dismisses on Escape without requiring the pointer to move away", () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    fireEvent.focus(screen.getByText("octocat"));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("closes on mouseleave after the grace gap, unless re-entered first", async () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    const trigger = screen.getByText("octocat");
    fireEvent.focus(trigger);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.blur(trigger);
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  // The mislabeling bug one layer over the @-mention popup's own fix: a
  // bot's byline (a comment/review author, or a bot-authored PR) must never
  // fall into `useUserProfile`'s `user(login:)` route — that GraphQL query
  // can only ever resolve a `User`, and `claude`/`dependabot`/`codecov`/
  // `copilot-pull-request-reviewer` are ALL real, distinct human/org
  // accounts today (verified live) that route would happily return instead.
  it('kind="bot" renders a GitHub App card and never asks for the bare login\'s profile', () => {
    const client = clientWith([]); // no pre-seeded profile — a fetch would be visible
    const fetchStub = vi.fn((_url: string) => new Promise<Response>(() => {})); // never resolves
    vi.stubGlobal("fetch", fetchStub);
    render(
      <QueryClientProvider client={client}>
        <UserHoverTrigger login="dependabot" kind="bot" url="https://github.com/apps/dependabot">
          dependabot
        </UserHoverTrigger>
      </QueryClientProvider>,
    );
    fireEvent.focus(screen.getByText("dependabot"));
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("GitHub App");
    expect(card.textContent).toContain("@dependabot");
    const link = card.querySelector<HTMLAnchorElement>("a[data-hovercard-login]");
    expect(link?.getAttribute("href")).toBe("https://github.com/apps/dependabot");
    // The bare login (often an unrelated account) is never even attempted;
    // only the avatar's lookup of the bot itself, by its [bot] login.
    expect(fetchStub.mock.calls.map((call) => call[0])).toEqual([
      "/api/hosts/github.com/user/dependabot%5Bbot%5D",
    ]);
    vi.unstubAllGlobals();
  });

  it("kind=\"bot\" shows the bot's own picture on the trigger and the card, never the bare login's", () => {
    const BOT_PIC = "https://avatars.githubusercontent.com/in/29110?v=4";
    const BARE_PIC = "https://avatars.githubusercontent.com/u/27347476?v=4";
    const client = clientWith([
      { login: "dependabot[bot]", avatarUrl: BOT_PIC },
      { ...OCTOCAT, login: "dependabot", avatarUrl: BARE_PIC },
    ]);
    render(
      <QueryClientProvider client={client}>
        <UserHoverTrigger login="dependabot" kind="bot" url="https://github.com/apps/dependabot">
          dependabot
        </UserHoverTrigger>
      </QueryClientProvider>,
    );
    const trigger = document.querySelector<HTMLElement>("[data-hover-user]")!;
    expect(trigger.querySelector(":scope > img")?.getAttribute("src")).toBe(`${BOT_PIC}&s=32`);
    fireEvent.focus(screen.getByText("dependabot"));
    const card = screen.getByRole("tooltip");
    expect(card.querySelector("img")?.getAttribute("src")).toBe(`${BOT_PIC}&s=80`);
    expect(document.body.innerHTML).not.toContain("u/27347476");
  });

  it('kind="bot" with no url of its own falls back to <origin>/apps/<login>', () => {
    renderOnOrigin(
      <UserHoverTrigger login="codecov" kind="bot">
        codecov
      </UserHoverTrigger>,
      "https://ghe.example:8443",
    );
    fireEvent.focus(screen.getByText("codecov"));
    const link = screen
      .getByRole("tooltip")
      .querySelector<HTMLAnchorElement>("a[data-hovercard-login]");
    expect(link?.getAttribute("href")).toBe("https://ghe.example:8443/apps/codecov");
  });

  it("links a user's profile on the origin, and links nothing while it is unknown", () => {
    for (const [origin, href] of [
      ["https://ghe.example:8443", "https://ghe.example:8443/octocat"],
      [undefined, null],
    ] as const) {
      const { unmount } = renderOnOrigin(
        <UserHoverTrigger login="octocat">octocat</UserHoverTrigger>,
        origin,
      );
      fireEvent.focus(screen.getByText("octocat"));
      const link = screen
        .getByRole("tooltip")
        .querySelector<HTMLAnchorElement>("a[data-hovercard-login]");
      expect(link?.textContent).toBe("@octocat");
      expect(link?.getAttribute("href")).toBe(href);
      unmount();
    }
    renderOnOrigin(
      <UserHoverTrigger login="codecov" kind="bot">
        codecov
      </UserHoverTrigger>,
      undefined,
    );
    fireEvent.focus(screen.getByText("codecov"));
    expect(
      screen
        .getByRole("tooltip")
        .querySelector<HTMLAnchorElement>("a[data-hovercard-login]")
        ?.hasAttribute("href"),
    ).toBe(false);
  });

  it("a plain (non-bot) trigger is unchanged — still fetches the profile as before", () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    fireEvent.focus(screen.getByText("octocat"));
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("The Octocat");
    expect(card.querySelector("[data-hovercard-app-label]")).toBeNull();
  });
});

const MENTION_HTML = 'hi <a class="mention-link" href="https://github.com/octocat">@octocat</a>!';

/**
 * A minimal harness standing in for `CommentBody`/`RenderedMarkdown`:
 * rendered markdown with a mention link, hover/focus delegated to the
 * container by the hook. The `dangerouslySetInnerHTML` object is memoized
 * for the same reason `RenderedMarkdown` memoizes it in the real component —
 * an inline object literal is a fresh reference every render, and React
 * resets (tears down and rebuilds) `innerHTML` whenever that reference
 * changes, which would destroy the mention anchor the moment this
 * component re-renders for its own hover state.
 */
const MentionHarness = ({ mentionHtml = MENTION_HTML }: { mentionHtml?: string }): ReactNode => {
  const { containerRef, hovercard } = useMentionHovercards();
  const html = useMemo(() => ({ __html: mentionHtml }), [mentionHtml]);
  return (
    <div>
      <div ref={containerRef} dangerouslySetInnerHTML={html} />
      {hovercard}
    </div>
  );
};

/** Exactly what `linkifyMentions` (markdown.ts) emits for a bot mention — see `Hovercard.tsx`'s `subjectOf`. */
const BOT_MENTION_HTML =
  'cc <a class="mention-link" href="https://github.com/apps/dependabot">@dependabot</a>';

describe("useMentionHovercards", () => {
  it("opens a hovercard for a mention link on hover, after the intent delay", async () => {
    renderWithClient(<MentionHarness />);
    const mention = screen.getByText("@octocat");
    fireEvent.mouseOver(mention);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("The Octocat");
  });

  it("opens immediately when the mention link receives focus", () => {
    renderWithClient(<MentionHarness />);
    fireEvent.focusIn(screen.getByText("@octocat"));
    expect(screen.getByRole("tooltip")).toBeTruthy();
  });

  it("ignores hover/focus on plain (non-mention) content in the same container", async () => {
    const client = clientWith();
    render(
      <QueryClientProvider client={client}>
        <MentionHarnessWithPlainText />
      </QueryClientProvider>,
    );
    fireEvent.mouseOver(screen.getByText("plain text"));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("closes on mouseout after the grace gap", async () => {
    renderWithClient(<MentionHarness />);
    const mention = screen.getByText("@octocat");
    fireEvent.mouseOver(mention);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.mouseOut(mention);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  // The SAME mislabeling bug, one more layer over: an @-mention of a bot
  // inside rendered markdown must render the bot card too, from the
  // anchor's OWN (already-correct) `href` — never a separate
  // profile lookup by login, which could hand back `dependabot`'s real-but-
  // unrelated human/org lookalike instead (verified live).
  it("a mention anchor linking to github.com/apps/<slug> opens a GitHub App card, never the bare login's profile", () => {
    const client = clientWith([]);
    const fetchStub = vi.fn((_url: string) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchStub);
    render(
      <QueryClientProvider client={client}>
        <MentionHarness mentionHtml={BOT_MENTION_HTML} />
      </QueryClientProvider>,
    );
    fireEvent.mouseOver(screen.getByText("@dependabot"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("GitHub App");
    const link = card.querySelector<HTMLAnchorElement>("a[data-hovercard-login]");
    expect(link?.getAttribute("href")).toBe("https://github.com/apps/dependabot");
    // Only the avatar's lookup of the bot itself, by its [bot] login.
    const urls = fetchStub.mock.calls.map((call) => call[0]);
    expect(urls.every((url) => url === "/api/hosts/github.com/user/dependabot%5Bbot%5D")).toBe(
      true,
    );
    vi.unstubAllGlobals();
  });

  it("a mention linking to an Enterprise server's /apps/<slug> opens a GitHub App card too", () => {
    const client = clientWith([]);
    const fetchStub = vi.fn((_url: string) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchStub);
    render(
      <QueryClientProvider client={client}>
        <MentionHarness
          mentionHtml={
            'cc <a class="mention-link" href="https://acme.ghe.com/apps/dependabot">@dependabot</a>'
          }
        />
      </QueryClientProvider>,
    );
    fireEvent.mouseOver(screen.getByText("@dependabot"));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("GitHub App");
    expect(card.querySelector("a[data-hovercard-login]")?.getAttribute("href")).toBe(
      "https://acme.ghe.com/apps/dependabot",
    );
    const urls = fetchStub.mock.calls.map((call) => call[0]);
    expect(urls.every((url) => url === "/api/hosts/github.com/user/dependabot%5Bbot%5D")).toBe(
      true,
    );
    vi.unstubAllGlobals();
  });

  it("a plain (non-bot) mention is unchanged — still fetches the profile as before", () => {
    renderWithClient(<MentionHarness />);
    fireEvent.focusIn(screen.getByText("@octocat"));
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("The Octocat");
    expect(card.querySelector("[data-hovercard-app-label]")).toBeNull();
  });
});

describe("Escape dismissal shares one stack with other popovers (lib/dismissStack.ts)", () => {
  it("a tooltip open over an open hovercard needs two Escapes, not one — topmost first", () => {
    const client = clientWith();
    render(
      <QueryClientProvider client={client}>
        <UserHoverTrigger login="octocat">octocat</UserHoverTrigger>
        <Tooltip content="A tooltip">
          <button>Trigger</button>
        </Tooltip>
      </QueryClientProvider>,
    );

    // Opens the hovercard first...
    fireEvent.mouseEnter(screen.getByText("octocat"));
    act(() => {
      vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    });
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);

    // ...then the tooltip, stacked on top of it.
    fireEvent.mouseEnter(screen.getByText("Trigger"));
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getAllByRole("tooltip")).toHaveLength(2);

    // One Escape closes only the topmost (the tooltip, opened last) — the
    // hovercard, opened first, is still there underneath.
    fireEvent.keyDown(document, { key: "Escape" });
    const remaining = screen.getAllByRole("tooltip");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.getAttribute("data-surface")).toBe("hovercard");

    // A second Escape closes the hovercard too.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

const MentionHarnessWithPlainText = (): ReactNode => {
  const { containerRef, hovercard } = useMentionHovercards();
  return (
    <div>
      <div ref={containerRef}>
        <span>plain text</span>
      </div>
      {hovercard}
    </div>
  );
};

const Probe = () => {
  const hover = useHoverIntent<string>();
  return (
    <>
      <button
        onPointerEnter={(e) => hover.scheduleOpen("hello", e.currentTarget)}
        onPointerLeave={hover.scheduleClose}
      >
        trigger
      </button>
      {hover.open && (
        <HoverSurface
          trigger={hover.open.trigger}
          onPointerEnter={hover.cancelClose}
          onPointerLeave={hover.scheduleClose}
        >
          <p>{hover.open.subject}</p>
        </HoverSurface>
      )}
    </>
  );
};

it("HoverSurface renders arbitrary content through the shared hover intent", async () => {
  vi.useFakeTimers();
  render(<Probe />);
  fireEvent.pointerEnter(screen.getByText("trigger"));
  act(() => {
    vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
  });
  expect(screen.getByText("hello")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByText("hello")).toBeNull();
  vi.useRealTimers();
});

it("mention hovercards keep their DOM listeners across renders", () => {
  let addListenerSpy: any;
  const Host = ({ count }: { count: number }) => {
    const { containerRef, hovercard } = useMentionHovercards();
    return (
      <div
        ref={(el) => {
          if (el && !addListenerSpy) {
            addListenerSpy = vi.spyOn(el, "addEventListener");
          }
          containerRef(el);
        }}
        data-count={count}
      >
        <span>content</span>
        {hovercard}
      </div>
    );
  };

  const { rerender } = renderWithClient(<Host count={1} />);
  expect(addListenerSpy).toHaveBeenCalledWith("mouseover", expect.any(Function));
  const callsBefore = addListenerSpy.mock.calls.filter((c: any) => c[0] === "mouseover").length;
  expect(callsBefore).toBe(1);

  rerender(<Host count={2} />);
  rerender(<Host count={3} />);

  const callsAfter = addListenerSpy.mock.calls.filter((c: any) => c[0] === "mouseover").length;
  expect(callsAfter).toBe(1);
});

const NOOP = () => {};

describe("HoverSurface viewport positioning", () => {
  it("HoverSurface clamps right/bottom overflow on mount and re-places when ResizeObserver fires", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });

    let cardSize = { width: 360, height: 120 };
    let resizeCallback: (() => void) | null = null;
    class FakeResizeObserver {
      constructor(cb: () => void) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("data-surface") === "hovercard") {
          return {
            top: 0,
            left: 0,
            right: cardSize.width,
            bottom: cardSize.height,
            width: cardSize.width,
            height: cardSize.height,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        // Trigger near right edge (left: 820) and lower half (top: 420, bottom: 440)
        return {
          top: 420,
          left: 820,
          right: 960,
          bottom: 440,
          width: 140,
          height: 20,
          x: 820,
          y: 420,
          toJSON: () => ({}),
        };
      });

    render(<Probe />);
    fireEvent.pointerEnter(screen.getByText("trigger"));
    act(() => {
      vi.advanceTimersByTime(HOVER_OPEN_DELAY_MS);
    });

    const card = screen.getByRole("tooltip");
    // Initial height 120 fits below (444 + 120 + 8 = 572 <= 600), right is clamped (1000 - 360 - 8 = 632)
    expect(card.style.left).toBe("632px");
    expect(card.style.top).toBe("444px");

    // Card content grows (e.g. async insight arrives: height 280 no longer fits below 440 -> flips above to 420 - 280 - 4 = 136)
    cardSize = { width: 380, height: 280 };
    act(() => {
      resizeCallback?.();
    });
    expect(card.style.left).toBe("612px");
    expect(card.style.top).toBe("136px");

    rectSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("renders each HoverSurface variant with non-clobbered atomic sizing and spacing classes", () => {
    const { rerender } = render(
      <HoverSurface onPointerEnter={NOOP} onPointerLeave={NOOP}>
        <span>user</span>
      </HoverSurface>,
    );
    let surface = screen.getByRole("tooltip");
    expect(surface.getAttribute("data-variant")).toBe("user");
    expect(surface.classList.contains("max-w_[min(300px,_calc(100vw_-_16px))]")).toBe(true);
    expect(surface.classList.contains("gap_4")).toBe(true);

    rerender(
      <HoverSurface
        variant="peek"
        role="dialog"
        aria-label="Peek"
        onPointerEnter={NOOP}
        onPointerLeave={NOOP}
      >
        <span>peek</span>
      </HoverSurface>,
    );
    surface = screen.getByRole("dialog", { name: "Peek" });
    expect(surface.getAttribute("data-variant")).toBe("peek");
    expect(surface.classList.contains("max-w_[min(680px,_calc(100vw_-_24px))]")).toBe(true);
    expect(surface.classList.contains("max-w_[min(300px,_calc(100vw_-_16px))]")).toBe(false);
    expect(surface.classList.contains("gap_3")).toBe(true);
    expect(surface.classList.contains("gap_4")).toBe(false);

    rerender(
      <HoverSurface
        variant="selectionToolbar"
        role="toolbar"
        aria-label="Selection"
        onPointerEnter={NOOP}
        onPointerLeave={NOOP}
      >
        <span>toolbar</span>
      </HoverSurface>,
    );
    surface = screen.getByRole("toolbar", { name: "Selection" });
    expect(surface.getAttribute("data-variant")).toBe("selectionToolbar");
    expect(surface.classList.contains("max-w_none")).toBe(true);
    expect(surface.classList.contains("px_1")).toBe(true);
    expect(surface.classList.contains("px_5")).toBe(false);
    expect(surface.classList.contains("gap_0")).toBe(true);
    expect(surface.classList.contains("gap_4")).toBe(false);

    rerender(
      <HoverSurface variant="symbol" onPointerEnter={NOOP} onPointerLeave={NOOP}>
        <span>symbol</span>
      </HoverSurface>,
    );
    surface = screen.getByRole("tooltip");
    expect(surface.getAttribute("data-variant")).toBe("symbol");
    expect(surface.classList.contains("max-w_[min(560px,_calc(100vw_-_16px))]")).toBe(true);
    expect(surface.classList.contains("gap_2")).toBe(true);
    expect(surface.classList.contains("gap_4")).toBe(false);

    rerender(
      <HoverSurface variant="dependency" onPointerEnter={NOOP} onPointerLeave={NOOP}>
        <span>dependency</span>
      </HoverSurface>,
    );
    surface = screen.getByRole("tooltip");
    expect(surface.getAttribute("data-variant")).toBe("dependency");
    expect(surface.classList.contains("min-w_[min(320px,_calc(100vw_-_16px))]")).toBe(true);
    expect(surface.classList.contains("max-w_[min(400px,_calc(100vw_-_16px))]")).toBe(true);
    expect(surface.classList.contains("max-w_[min(300px,_calc(100vw_-_16px))]")).toBe(false);
  });
});
