// An actor's avatar, shown wherever a login is (comment headers, timeline
// rows, the PR header, reviewer and assignee rows, dashboard rows). purr
// never builds an avatar request for another server than the account's: an
// Enterprise login sent to github.com would tell github.com who works on the
// server's (often private) pull requests, and show whoever holds the same
// name there. An avatar URL GitHub itself supplies is loaded as given. Until
// a picture is known, or if it fails, the initial shows.
//
// Where the picture comes from, in order:
// 1. An avatar URL the data already carries (a dashboard row's
//    `authorAvatarUrl`): used as is, no lookup.
// 2. A GitHub App's actor: GitHub serves none by login (`<login>.png` is a
//    404, and the bare login is often an unrelated account), so it is looked
//    up through purr's profile route by its `[bot]` login, sharing the
//    hovercard's per-login cache.
// 3. Anyone else: `<origin>/<login>.png`, the server's redirect to the avatar,
//    with no lookup. On github.com it is public. On an Enterprise server in
//    private mode it answers only a signed-in browser session, which purr's
//    webview lacks, so the initial shows there.
//
// The routed change, when its session's `people` capability is refused (its
// actors are its provider's own, not the host's), has no pictures: the
// initial shows and nothing is asked of any server.

import { useContext, useState, type ReactNode } from "react";
import { css, cx } from "styled-system/css";

import { formatGitHubAuthor, isBotLogin, isValidLogin, webUrl } from "@purr/github-refs";
import { ReadScopeContext, ReadScopeProvider, useReadScope } from "../lib/readScope.tsx";
import { originOn } from "../lib/accounts.ts";
import { namedHostOf } from "../lib/prRef.ts";
import { WebOriginContext } from "../queries/auth.ts";
import { useAccounts } from "../queries/hosts.ts";
import {
  PeopleRefusedContext,
  peopleRefusedIn,
  usePeopleRefusedLocator,
} from "../queries/session.ts";
import { useUserProfile } from "../queries/userProfile.ts";

const avatarClass = css({
  flex: "none",
  borderRadius: "full",
  objectFit: "cover",
  verticalAlign: "middle",
});

const avatarFallbackClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  background: "bg.sunken",
  color: "text.muted",
  fontFamily: "mono",
  fontWeight: "semibold",
});

const DEFAULT_SIZE = 20;

type AvatarProps = {
  login: string;
  size?: number;
  className?: string;
  /**
   * The actor is a GitHub App (GraphQL's `__typename === "Bot"`), whose login
   * may come without GitHub's `[bot]` suffix. A suffixed login is a bot anyway.
   */
  bot?: boolean;
  /** The avatar URL GitHub returned with the data, used as is. */
  avatarUrl?: string;
};

type ViewProps = { login: string; size: number; className?: string };

/**
 * `<origin>/<login>.png` at 2x for HiDPI, as GitHub's own UI asks, on the host's web origin
 * (`webUrl`). The login is percent-encoded: a bot's `[bot]` suffix is not valid in a URL.
 * `undefined` while the origin is not known, so nothing is asked of any server.
 */
const hostAvatarUrl = (origin: string | undefined, login: string, size: number) =>
  origin === undefined
    ? undefined
    : webUrl(origin, `/${encodeURIComponent(login)}.png?size=${size * 2}`);

/** An avatar URL GitHub gave, at 2x for HiDPI. Only https is used. */
const givenAvatarUrl = (avatarUrl: string, size: number): string | undefined => {
  try {
    const url = new URL(avatarUrl);
    if (url.protocol !== "https:") return undefined;
    url.searchParams.set("s", String(size * 2));
    return url.toString();
  } catch {
    return undefined;
  }
};

export const Avatar = (props: AvatarProps): ReactNode => {
  // What a row needs of the routed change and the host, observed once at the app's root (a row
  // adds no observer): whether the routed change has people, the read scope, and the host's web
  // origin (`null` outside the root's provider). Outside the root's providers the first is
  // `undefined`, and a standalone avatar observes the routed session itself.
  const refusedLocator = useContext(PeopleRefusedContext);
  const scope = useContext(ReadScopeContext);
  const shared = useContext(WebOriginContext);
  if (refusedLocator === undefined) return <StandalonePeopleAvatar {...props} />;
  const noPeople = scope !== null && peopleRefusedIn(scope, refusedLocator);
  const view: ViewProps = {
    login: props.login,
    size: props.size ?? DEFAULT_SIZE,
    className: props.className,
  };
  // A login that did not come from GitHub, or an actor of a change with no people, never
  // reaches a URL.
  if (noPeople || !isValidLogin(view.login)) return <AvatarImage {...view} src={undefined} />;
  if (props.avatarUrl !== undefined) {
    return <AvatarImage {...view} src={givenAvatarUrl(props.avatarUrl, view.size)} />;
  }
  if (props.bot === true || isBotLogin(view.login)) return <BotAvatar {...view} />;
  if (shared === null) return <StandaloneAvatar {...view} />;
  return <AvatarImage {...view} src={hostAvatarUrl(shared, view.login, view.size)} />;
};

/**
 * Outside the app root's providers: the routed session and read scope observed by this avatar
 * itself, then shown as inside them.
 */
const StandalonePeopleAvatar = (props: AvatarProps): ReactNode => (
  <ReadScopeProvider scope={useReadScope()}>
    <PeopleRefusedContext.Provider value={usePeopleRefusedLocator()}>
      <Avatar {...props} />
    </PeopleRefusedContext.Provider>
  </ReadScopeProvider>
);

/** Outside the app root's provider: a cache-only read of the accounts, never a fetch. */
const StandaloneAvatar = (view: ViewProps): ReactNode => (
  <AvatarImage
    {...view}
    src={hostAvatarUrl(originOn(useAccounts(), namedHostOf(useReadScope())), view.login, view.size)}
  />
);

const BotAvatar = (view: ViewProps): ReactNode => {
  const avatarUrl = useUserProfile(formatGitHubAuthor(view.login, true)).data?.avatarUrl;
  return (
    <AvatarImage
      {...view}
      src={avatarUrl === undefined ? undefined : givenAvatarUrl(avatarUrl, view.size)}
    />
  );
};

/**
 * `alt=""`: every call site already shows the login as text beside it, so a
 * screen reader would announce it twice. `referrerPolicy="no-referrer"` keeps
 * the purr origin out of every avatar request.
 */
const AvatarImage = ({ login, size, className, src }: ViewProps & { src: string | undefined }) => {
  const [broken, setBroken] = useState(false);
  // The same instance is reused across logins (a trigger at a fixed position)
  // and across a refreshed row's new URL, so a failure belongs to one URL:
  // reset during render, React's pattern for "reset on prop change", so no
  // frame shows a stale fallback.
  const [failedFor, setFailedFor] = useState(src);
  if (src !== failedFor) {
    setFailedFor(src);
    setBroken(false);
  }
  if (broken || src === undefined) {
    return (
      <span
        data-avatar-fallback=""
        className={cx(avatarClass, avatarFallbackClass, className)}
        style={{ width: size, height: size, fontSize: Math.round(size * 0.55) }}
        aria-hidden="true"
      >
        {login.slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <img
      className={cx(avatarClass, className)}
      src={src}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
    />
  );
};
