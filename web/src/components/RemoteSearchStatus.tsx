import { useEffect, useState, type ReactNode } from "react";
import type { RemoteSearchState } from "@purr/api-types";
import { secondsUntil } from "../lib/time.ts";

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
  const [nowMs, setNowMs] = useState(() => Date.now());
  const limited = remote.status === "rate-limited" || remote.status === "budget";
  useEffect(() => {
    if (!limited || remote.resetAt === undefined) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [limited, remote.resetAt]);

  if (variant === "browse") {
    const seconds = limited ? secondsUntil(remote.resetAt, nowMs) : null;
    if (limited || remote.status === "offline" || remote.status === "error") {
      return (
        <p className="pr-selector-status pr-selector-warn pr-browser-search-status" role="status">
          GitHub search paused — filtering loaded PRs only
          {seconds === null ? "." : ` (retry in ${seconds}s).`}
        </p>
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
      <p className="pr-selector-status pr-selector-warn" role="status">
        {who}
        {seconds === null ? "" : ` — retry in ${seconds}s`}. Searching locally.
      </p>
    );
  }
  if (remote.status === "offline") {
    return (
      <p className="pr-selector-status pr-selector-warn" role="status">
        Offline — showing PRs purr knows locally.
      </p>
    );
  }
  if (remote.status === "error") {
    return (
      <p className="pr-selector-status pr-selector-error" role="alert">
        Search failed ({remote.message}) — showing what purr knows locally.
      </p>
    );
  }
  return null;
};
