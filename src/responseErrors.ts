/**
 * Owns how an error is worded in a response, JSON body or NDJSON end record; the
 * raw text goes to the server log through terminalSafeLines.
 */

import { basename } from "node:path";
import type { WriteRefusalCode } from "@purr/api-types";

import { AiRefusedError } from "./ai/refusal.ts";
import { describeGitFailure, GitError, RepoMissingError } from "./git.ts";
import { LocalCopyGoneError } from "./sessions.ts";
import {
  AccountChangedError,
  AuthAccountChangedError,
  IdentityMismatchError,
  SignedOutError,
} from "./account/account.ts";
import { SettingsUnreadableError } from "./account/appCredential.ts";
import { CredentialLockBusyError } from "./account/credentialLock.ts";
import { DisposedError } from "./cache.ts";
import { BindingGoneError } from "./scopedReadGuard.ts";
import {
  IdentityChangedError,
  IdentityLoadingError,
  IdentityNotSignedInError,
  IdentitySignedOutError,
  IdentityUnansweredError,
  ReboundError,
  RememberedChangedError,
  UnknownIdentityError,
} from "./identityContexts.ts";
import { AccountNotWritableError, AccountUnconfirmedError } from "./githubTransport.ts";
import {
  describeGitHubFailure,
  GitHubAbortError,
  GitHubApiError,
  GitHubNetworkError,
  GitHubTimeoutError,
  isNotFoundOrInaccessible,
  isSamlForbidden,
  orgRestriction,
  RepositoryMovedError,
  ssoUrl,
  SubjectNotFoundError,
} from "./githubErrors.ts";
import { terminalSafeLines } from "./terminalText.ts";

export const commandNameOf = (err: Record<string, unknown>): string | undefined => {
  const raw =
    (typeof err.cmd === "string" ? err.cmd : "") ||
    (typeof err.command === "string" ? err.command : "") ||
    (typeof err.spawnfile === "string" ? err.spawnfile : "") ||
    (typeof err.file === "string" ? err.file : "");
  if (!raw.trim()) return undefined;
  const first = raw.trim().split(/\s+/)[0];
  if (!first) return undefined;
  const base = first.split(/[/\\]/).pop();
  return base || undefined;
};

const exitStatusOf = (err: Record<string, unknown>): number | undefined => {
  if (typeof err.status === "number") return err.status;
  if (typeof err.code === "number") return err.code;
  return undefined;
};

export const commandExitMessage = (
  cmdName: string | undefined,
  err: Record<string, unknown>,
): string => {
  const code =
    typeof err.code === "string" ? err.code : typeof err.status === "string" ? err.status : "";
  if (code.toUpperCase() === "ENOENT") {
    return cmdName ? `${cmdName} not found` : "command not found";
  }
  if (code) {
    return cmdName ? `${cmdName} exited ${code}` : "command failed";
  }
  const status = exitStatusOf(err);
  if (cmdName && status !== undefined) {
    return `${cmdName} exited ${String(status)}`;
  }
  return "command failed";
};

export const REPO_MISSING_MESSAGE =
  "This PR's local clone is gone — evicted from the cache, or removed by `purr gc` from elsewhere. Reopening it will re-clone automatically.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const isSystemError = (
  error: unknown,
): error is Record<string, unknown> & { syscall: string } =>
  isRecord(error) && typeof error.syscall === "string";

export const stringifyStderr = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof Buffer) return value.toString();
  return undefined;
};

export interface ResponseError {
  error?: string;
  message: string;
  detail?: string;
  hint?: string;
  code?: string;
  status?: number;
  login?: string;
  url?: string;
  org?: string;
}

export type RouteScope = "read:prs" | "read:contents" | "write:prs" | "write:contents";

const HINT_BY_SCOPE: Record<RouteScope, string> = {
  "write:contents": "contents write",
  "write:prs": "pull requests write",
  "read:prs": "pull requests read",
  "read:contents": "contents read",
};

export interface ResponseErrorOptions {
  /**
   * The host of the account the request ran as; null when it ran as none, or worked on this
   * machine alone. Without a host no single sign-on link is trusted.
   */
  accountHost: string | null;
  accountSource?: string;
  scope?: RouteScope;
  login?: string;
  isPr?: boolean;
  oauthClientId?: string;
  /**
   * The PR's owner and its validated `/orgs/<owner>/sso` link (`ssoAuthoriseUrl`), passed only
   * when two or more identities can act: a SAML refusal with no `X-GitHub-SSO` challenge URL
   * (GraphQL's 200 `FORBIDDEN`) then answers `sso-required` naming that org. Absent (one
   * identity) such a refusal answers as it always has.
   */
  samlOwner?: { org: string; url: string | null };
}

export const bodyOf = (resp: ResponseError): Record<string, unknown> => {
  return {
    error: resp.error ?? resp.message,
    message: resp.message,
    ...(resp.code !== undefined && { code: resp.code }),
    ...(resp.detail !== undefined && { detail: resp.detail }),
    ...(resp.hint !== undefined && { hint: resp.hint }),
    ...(resp.url !== undefined && { url: resp.url }),
    ...(resp.org !== undefined && { org: resp.org }),
    ...(resp.login !== undefined && { login: resp.login }),
  };
};

export const responseError = (error: unknown, options?: ResponseErrorOptions): ResponseError => {
  if (error instanceof SignedOutError) {
    return { message: "signed out", code: "signed-out", status: 401 };
  }
  // A PR bound to a stored, non-active identity whose account is signed out: that tab's
  // identity needs signing in, not the whole app (the default's sign-out stays 401).
  if (error instanceof IdentitySignedOutError) {
    return { message: error.message, code: "identity-signed-out", status: 409 };
  }
  // The request named another identity than its PR's tab acts as: the tab reads it again.
  if (error instanceof IdentityChangedError) {
    return { message: error.message, code: "identity-changed", status: 409 };
  }
  // A scoped read whose PR has no live binding, or whose binding ended before it answered.
  if (error instanceof BindingGoneError) {
    return { message: error.message, code: "binding-gone", status: 409 };
  }
  // Its account is still following another purr's change: the same request may be sent again.
  if (error instanceof IdentityLoadingError) {
    return { message: error.message, code: "identity-loading", status: 503 };
  }
  // A switch to an identity that cannot serve now: nothing moved.
  if (error instanceof IdentityNotSignedInError) {
    return { message: error.message, code: "identity-not-signed-in", status: 400 };
  }
  // A content write on a tab with an unanswered notice: the client asks who posts (spec §8.2).
  if (error instanceof IdentityUnansweredError) {
    return { message: error.message, code: "identity-unanswered", status: 409 };
  }
  // A write sent under a binding incarnation its PR no longer has: nothing of it ran.
  if (error instanceof ReboundError) {
    return { message: error.message, code: "rebound" satisfies WriteRefusalCode, status: 409 };
  }
  // A forget from a tab showing another remembered choice than the one stored now.
  if (error instanceof RememberedChangedError) {
    return { message: error.message, code: "remembered-changed", status: 409 };
  }
  if (error instanceof AuthAccountChangedError) {
    return { message: error.message, error: error.message, code: "account-changed", status: 409 };
  }
  // A ref bound to a removed user, or a request that met a retired identity context's
  // disposed caches: the identity it ran as is gone, like a changed account.
  if (
    error instanceof AccountChangedError ||
    error instanceof UnknownIdentityError ||
    (error instanceof DisposedError && options?.isPr === true)
  ) {
    return { message: "account changed", code: "account-changed", status: 409 };
  }
  if (error instanceof IdentityMismatchError) {
    // A source answered for another user than the identity asked for (spec §6); the copy names both.
    return { message: error.message, error: error.message, code: "identity-mismatch", status: 400 };
  }
  if (error instanceof AccountUnconfirmedError) {
    return { message: "account is not confirmed", code: "account-unconfirmed", status: 409 };
  }
  if (error instanceof AccountNotWritableError) {
    return { message: "account is unverified", code: "account-unverified", status: 409 };
  }
  if (error instanceof RepositoryMovedError) {
    return { message: "repository moved", code: "repository-moved", status: 409 };
  }
  if (error instanceof AiRefusedError) {
    return { message: error.message, code: error.code, status: error.status };
  }
  if (error instanceof LocalCopyGoneError) {
    return {
      status: 503,
      code: "local-copy-gone",
      message: error.message || "purr's local copy of this PR is gone",
    };
  }
  if (error instanceof RepoMissingError) {
    const raw = error.message;
    if (raw) console.error("purr: command failed:", terminalSafeLines(raw));
    return { message: REPO_MISSING_MESSAGE, status: 503 };
  }
  if (error instanceof GitError) {
    // git can report an error and still exit 0: its status says nothing then.
    const message = error.status ? `git exited ${String(error.status)}` : "command failed";
    const raw = stringifyStderr(error.stderr);
    if (raw) console.error("purr: command failed:", terminalSafeLines(raw));
    const detail = describeGitFailure(error.stderr);
    return { message, detail, status: 500 };
  }
  if (error instanceof GitHubApiError) {
    const accountHost = options?.accountHost ?? null;
    const sso = accountHost === null ? null : ssoUrl(error, accountHost);
    if (sso) {
      let org: string | undefined;
      try {
        const parsed = new URL(sso);
        const orgMatch = /\/orgs\/([^/?#]+)/i.exec(parsed.pathname);
        if (orgMatch?.[1]) org = orgMatch[1];
      } catch {
        // ignore
      }
      const message = org
        ? `Authorize purr for ${org}'s single sign-on.`
        : "Authorize purr for single sign-on.";
      return {
        status: 403,
        code: "sso-required",
        url: sso,
        ...(org ? { org } : {}),
        message,
      };
    }

    const samlOwner = options?.samlOwner;
    if (samlOwner && isSamlForbidden(error)) {
      return {
        status: 403,
        code: "sso-required",
        ...(samlOwner.url !== null ? { url: samlOwner.url } : {}),
        org: samlOwner.org,
        message: `Authorize purr for ${samlOwner.org}'s single sign-on.`,
      };
    }

    const orgRestr = orgRestriction(error);
    if (orgRestr) {
      const org = orgRestr.org;
      const message = `${org} only allows apps its owners have approved. Ask an owner to approve purr, or use the GitHub CLI or a token instead.`;
      const clientId = options?.oauthClientId?.trim();
      const url = clientId
        ? `https://github.com/settings/connections/applications/${clientId}`
        : undefined;
      return {
        status: 403,
        code: "org-restricted",
        org,
        message,
        ...(url ? { url } : {}),
      };
    }

    if (isNotFoundOrInaccessible(error)) {
      if (options?.isPr) {
        const login = options?.login?.trim();
        const cleanLogin = login ? (login.startsWith("@") ? login.slice(1) : login) : "";
        const message = cleanLogin
          ? `doesn't exist, or @${cleanLogin} can't see it`
          : "doesn't exist, or you can't see it";
        const isPat = options?.accountSource === "token";
        return {
          status: 404,
          code: "not-found-or-inaccessible",
          ...(cleanLogin ? { login: cleanLogin } : {}),
          message,
          ...(isPat ? { hint: "repository access" } : {}),
        };
      }
      return {
        status: 404,
        message: describeGitHubFailure(error),
      };
    }

    if (error.status === 403) {
      const detail = describeGitHubFailure(error);
      const isPat = options?.accountSource === "token";
      const hint =
        isPat && options?.scope
          ? HINT_BY_SCOPE[options.scope]
          : isPat
            ? "contents read"
            : undefined;
      return {
        status: 403,
        code: "forbidden",
        message: "GitHub refused this request",
        ...(detail ? { detail } : {}),
        ...(hint ? { hint } : {}),
      };
    }

    if (error.status === 422) {
      return {
        status: 422,
        message: describeGitHubFailure(error),
      };
    }

    if (error.status >= 500 && error.status < 600) {
      return {
        status: error.status,
        message: "GitHub is having trouble — try again",
      };
    }

    // Only the statuses classified above pass through; any other GitHub
    // status (a 401 before the account flips to signed out, a 409, a 410)
    // stays a retryable 500 so the web client keeps the tab.
    return {
      status: 500,
      message: describeGitHubFailure(error),
    };
  }

  if (error instanceof SubjectNotFoundError) {
    return {
      status: 404,
      message: error.message || "subject not found",
    };
  }
  if (error instanceof CredentialLockBusyError) {
    return {
      status: 503,
      message: "Another purr is updating your sign-in. Try again.",
    };
  }
  if (error instanceof SettingsUnreadableError) {
    return { status: 503, message: error.message };
  }
  if (error instanceof GitHubNetworkError) {
    return { status: 503, message: error.message || "GitHub network error" };
  }
  if (error instanceof GitHubTimeoutError) {
    return { status: 504, message: error.message || "GitHub request timed out" };
  }
  if (error instanceof GitHubAbortError) {
    return { status: 500, message: error.message || "GitHub request aborted" };
  }
  if (isRecord(error) && "stderr" in error) {
    const cmdName = commandNameOf(error);
    const message = commandExitMessage(cmdName, error);
    const raw =
      stringifyStderr(error.stderr) ||
      (error instanceof Error ? error.message : typeof error === "string" ? error : "");
    if (raw) console.error("purr: command failed:", terminalSafeLines(raw));
    const detail = describeGitFailure(stringifyStderr(error.stderr) ?? "");
    return { status: 500, message, detail };
  }
  if (isRecord(error) && typeof error.syscall === "string" && error.syscall.startsWith("spawn ")) {
    const name =
      commandNameOf(error) ??
      (typeof error.path === "string" ? basename(error.path) : undefined) ??
      error.syscall.slice(6).trim();
    return { status: 500, message: commandExitMessage(name, error) };
  }
  if (isSystemError(error)) {
    const raw =
      error instanceof Error
        ? error.message
        : typeof error.message === "string"
          ? error.message
          : "";
    if (raw) console.error("purr: internal error:", terminalSafeLines(raw));
    return { status: 500, message: "internal error" };
  }
  return {
    status: 500,
    message:
      error instanceof Error ? error.message : typeof error === "string" ? error : "internal error",
  };
};

/** `error` as one line of text; `accountHost` as in `ResponseErrorOptions`, for one GitHub answered. */
export const responseErrorText = (error: unknown, accountHost: string | null): string => {
  const { message, detail } = responseError(error, { accountHost });
  if (detail && detail !== "command failed") return detail;
  return message;
};
