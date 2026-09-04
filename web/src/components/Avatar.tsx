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
  const cls = ["avatar", className].filter(Boolean).join(" ");
  if (broken) {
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
      src={`https://github.com/${login}.png?size=${size}`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setBroken(true)}
    />
  );
};
