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
