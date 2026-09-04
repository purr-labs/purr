// A GitHub author's avatar image, usable anywhere a login is shown as an
// author — comment headers, timeline rows, the PR header's author, reviewer
// and assignee rows, the description's byline. `github.com/<login>.png` is
// a public, unauthenticated redirect to that account's avatar: no `gh` call,
// no API round trip, just an <img> the browser fetches on its own — unlike
// the hovercard's own profile fetch (`useUserProfile`), which does hit `gh`
// for name/bio/company/location but is no longer what drives the avatar
// image itself (see `Hovercard.tsx`).
//
// Previously, no byline anywhere rendered a picture inline — `UserHoverTrigger`
// wrapped plain login text, and the only avatar in the whole app lived inside
// the hovercard popup, which needs a hover/focus to appear at all. That's
// why "avatars don't work" reached as far as the PR description: its byline
// didn't even exist (see `ConversationPane.tsx`'s `Overview`), let alone
// carry an avatar.

import { useState, type ReactNode } from "react";

import { isValidLogin } from "../lib/author.ts";

/**
 * `alt=""`: every call site already has the login as adjacent visible text
 * (a `<UserHoverTrigger>`'s children, a `reviewer-row-login-text` span, …),
 * so the image is purely decorative — a duplicate `alt="octocat"` would
 * just have a screen reader announce the login twice.
 */
export const Avatar = ({
  login,
  size = 20,
  className,
}: {
  login: string;
  size?: number;
  className?: string;
}): ReactNode => {
  const [broken, setBroken] = useState(false);
  // `UserHoverTrigger`/`Hovercard` render this at the SAME JSX position for
  // every login (Header's PR author, a comment's author, …), so React reuses
  // this exact component instance across a login change rather than
  // remounting it — without resetting `broken` here, a stale "image failed"
  // fallback from a PREVIOUS login stuck around after switching PRs, even
  // though the new login's avatar was never given a chance to load. Adjusting
  // state during render (React's documented pattern for "reset on prop
  // change") rather than a `useEffect` avoids an extra render showing the
  // stale fallback for one frame before the effect fires.
  const [lastLogin, setLastLogin] = useState(login);
  if (login !== lastLogin) {
    setLastLogin(login);
    setBroken(false);
  }
  const cls = ["avatar", className].filter(Boolean).join(" ");
  // A login that doesn't match GitHub's own charset never came from GitHub —
  // an anonymized comment, a malformed cache entry, or an adversarial value
  // some other layer failed to reject. Building a `github.com/<login>.png`
  // URL out of it anyway would hand that string straight to an `<img src>`;
  // refusing it and falling back to the initials placeholder is the safe
  // direction to fail, same as `broken` below.
  if (broken || !isValidLogin(login)) {
    return (
      <span
        className={`${cls} avatar-fallback`}
        style={{ width: size, height: size, fontSize: Math.round(size * 0.55) }}
        aria-hidden="true"
      >
        {login.slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <img
      className={cls}
      // `size * 2`: GitHub's own UI requests 2x for HiDPI screens the same
      // way — a 20px avatar rendered on a retina display shows a blurry
      // upscaled 20px bitmap otherwise. `referrerPolicy="no-referrer"` keeps
      // every avatar load from leaking the purr origin (a `Referer` header)
      // to github.com on every single render. `encodeURIComponent`: a bot
      // actor's real login carries a literal `[bot]` suffix (`isValidLogin`
      // above accepts it) — `[`/`]` are not valid URL characters, so this
      // percent-encodes them explicitly rather than relying on the browser's
      // own leniency for a malformed URL.
      src={`https://github.com/${encodeURIComponent(login)}.png?size=${size * 2}`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
    />
  );
};
