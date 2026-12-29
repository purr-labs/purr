import { useEffect, useState, type ReactNode } from "react";
import type { RemoteSearchState } from "@purr/api-types";
import { cva } from "styled-system/css";
import { secondsUntil } from "../lib/time.ts";

const statusRecipe = cva({
  base: {
    color: "text.muted",
  },
  variants: {
    tone: {
      warn: { color: "yellow" },
      error: { color: "red" },
    },
    browse: {
      true: {
        fontSize: "caption",
        paddingInline: "4",
      },
      false: {
        paddingInline: "5",
      },
    },
  },
  defaultVariants: {
    browse: false,
  },
});

/** The time now, by the second while there is a `resetAt` to count down to. */
const useCountdownNow = (resetAt: string | undefined): number => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (resetAt === undefined) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [resetAt]);
  return nowMs;
};

const isLimited = ({ status }: RemoteSearchState): boolean =>
  status === "rate-limited" || status === "budget";

/**
 * What became of one server's part of the finder's lists, when purr has several. `hasOthers`:
 * only the other servers' pull requests are shown.
 */
export const HostSearchStatus = ({
  host,
  remote,
  hasOthers,
}: {
  host: string;
  remote: RemoteSearchState;
  hasOthers: boolean;
}): ReactNode => {
  const limited = isLimited(remote);
  const nowMs = useCountdownNow(limited ? remote.resetAt : undefined);
  const seconds = limited ? secondsUntil(remote.resetAt, nowMs) : null;
  const what = limited
    ? `: search ${remote.status === "budget" ? "paused to save rate budget" : "rate-limited"}`
    : remote.status === "offline"
      ? " could not be reached"
      : remote.code === "signed-out"
        ? " is signed out"
        : `: ${remote.message ?? "could not search its pull requests"}`;
  return (
    <div className={statusRecipe({ tone: "warn" })} role="status">
      {host}
      {what}
      {seconds === null ? "" : `, retry in ${seconds}s`} — showing{" "}
      {hasOthers ? "the other servers' pull requests." : "what purr knows locally."}
    </div>
  );
};

/**
 * Shared degraded-mode status line for remote text searches in the PR finder
 * (`variant="finder"`) and the PR dashboard's filter box (`variant="browse"`),
 * with a live 1s countdown when `resetAt` is present.
 */
export const RemoteSearchStatus = ({
  remote,
  variant = "finder",
}: {
  remote: RemoteSearchState;
  variant?: "finder" | "browse";
}): ReactNode => {
  const limited = isLimited(remote);
  const nowMs = useCountdownNow(limited ? remote.resetAt : undefined);

  if (variant === "browse") {
    const seconds = limited ? secondsUntil(remote.resetAt, nowMs) : null;
    if (limited || remote.status === "offline" || remote.status === "error") {
      return (
        <div className={statusRecipe({ tone: "warn", browse: true })} role="status">
          GitHub search paused — filtering loaded PRs only
          {seconds === null ? "." : ` (retry in ${seconds}s).`}
        </div>
      );
    }
    return null;
  }

  if (limited) {
    const seconds = secondsUntil(remote.resetAt, nowMs);
    const who =
      remote.status === "budget"
        ? "GitHub search paused to save rate budget"
        : "GitHub search rate-limited";
    return (
      <div className={statusRecipe({ tone: "warn" })} role="status">
        {who}
        {seconds === null ? "" : ` — retry in ${seconds}s`}. Searching locally.
      </div>
    );
  }
  if (remote.status === "offline") {
    return (
      <div className={statusRecipe({ tone: "warn" })} role="status">
        Offline — showing PRs purr knows locally.
      </div>
    );
  }
  if (remote.status === "error") {
    return (
      <div className={statusRecipe({ tone: "error" })} role="alert">
        Search failed ({remote.message}) — showing what purr knows locally.
      </div>
    );
  }
  return null;
};
