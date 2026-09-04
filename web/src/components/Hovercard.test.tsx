import { useMemo, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { UserProfilePayload } from "@purr/api-types";

import { userProfileKey } from "../queries.ts";
import { HOVER_OPEN_DELAY_MS, UserHoverTrigger, useMentionHovercards } from "./Hovercard.tsx";
import { Tooltip } from "./Tooltip.tsx";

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
  for (const profile of profiles) client.setQueryData(userProfileKey(profile.login), profile);
  return client;
};

const renderWithClient = (ui: ReactElement, client = clientWith()) =>
  render(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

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
    const avatar = card.querySelector("img.hovercard-avatar");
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
    const fetchStub = vi.fn(() => new Promise<Response>(() => {})); // never resolves
    vi.stubGlobal("fetch", fetchStub);
    render(
      <QueryClientProvider client={client}>
        <UserHoverTrigger login="octocat">octocat</UserHoverTrigger>
      </QueryClientProvider>,
    );
    fireEvent.focus(screen.getByText("octocat"));
    const card = screen.getByRole("tooltip");
    expect(card.textContent).toContain("Loading");
    const avatar = card.querySelector("img.hovercard-avatar");
    expect(avatar).toBeTruthy();
    expect(avatar?.getAttribute("src")).toBe("https://github.com/octocat.png?size=80");
    vi.unstubAllGlobals();
  });

  it("falls back to an initial when the avatar image fails to load", () => {
    renderWithClient(<UserHoverTrigger login="octocat">octocat</UserHoverTrigger>);
    fireEvent.focus(screen.getByText("octocat"));
    const card = screen.getByRole("tooltip");
    const avatar = card.querySelector("img.hovercard-avatar");
    expect(avatar).toBeTruthy();
    fireEvent.error(avatar!);
    expect(card.querySelector("img.hovercard-avatar")).toBeNull();
    expect(card.querySelector(".avatar-fallback")?.textContent).toBe("O");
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
const MentionHarness = (): ReactNode => {
  const { containerRef, hovercard } = useMentionHovercards();
  const html = useMemo(() => ({ __html: MENTION_HTML }), []);
  return (
    <div>
      <div ref={containerRef} dangerouslySetInnerHTML={html} />
      {hovercard}
    </div>
  );
};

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
    expect(remaining[0]?.className).toContain("hovercard");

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
