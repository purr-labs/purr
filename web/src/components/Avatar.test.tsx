import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";

import { Avatar } from "./Avatar.tsx";

describe("Avatar", () => {
  it("requests github.com/<login>.png at 2x the rendered size, for HiDPI screens", () => {
    const { container } = render(<Avatar login="octocat" size={20} />);
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://github.com/octocat.png?size=40");
    expect(img?.getAttribute("width")).toBe("20");
    expect(img?.getAttribute("height")).toBe("20");
  });

  it("never leaks the purr origin to github.com via a Referer header", () => {
    const { container } = render(<Avatar login="octocat" size={20} />);
    expect(container.querySelector("img")?.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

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

  it("accepts a hyphenated login that still matches GitHub's charset", () => {
    const { container } = render(<Avatar login="some-user" size={20} />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "https://github.com/some-user.png?size=40",
    );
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

  // A real GitHub App/bot actor's login carries GitHub's own literal
  // `[bot]` suffix (`dependabot[bot]`, not `dependabot`) — rejecting it in
  // `isValidLogin` made every one of these render a bare initial everywhere
  // a login appears (Header, ConversationPane, review rows, Hovercard).
  // `[`/`]` are not valid URL characters, so the fix percent-encodes the
  // login when building the `<img src>` — verified live: GitHub's own
  // avatar redirect resolves `github.com/github-actions%5Bbot%5D.png`.
  describe("real bot logins carrying GitHub's own [bot] suffix", () => {
    for (const login of [
      "dependabot[bot]",
      "github-actions[bot]",
      "copilot[bot]",
      "renovate[bot]",
    ]) {
      it(`renders an <img> for ${login}, with the login percent-encoded in src`, () => {
        const { container } = render(<Avatar login={login} size={20} />);
        const img = container.querySelector("img");
        expect(img).not.toBeNull();
        expect(container.querySelector("[data-avatar-fallback]")).toBeNull();
        expect(img?.getAttribute("src")).toBe(
          `https://github.com/${encodeURIComponent(login)}.png?size=40`,
        );
        // Sanity: the brackets are actually gone from the URL string.
        expect(img?.getAttribute("src")).not.toContain("[");
        expect(img?.getAttribute("src")).not.toContain("]");
      });
    }
  });
});
