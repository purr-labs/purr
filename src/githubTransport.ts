import { AsyncLocalStorage } from "node:async_hooks";
import { trimTrailingSlashes } from "@purr/github-refs";
import type { Lease } from "./account/account.ts";
import { AccountChangedError } from "./account/account.ts";
import { fingerprint } from "./account/fingerprints.ts";
import {
  GitHubAbortError,
  GitHubNetworkError,
  GitHubTimeoutError,
  GitHubTooLongError,
} from "./githubErrors.ts";

export class AccountNotWritableError extends Error {
  constructor(message = "account is not writable") {
    super(message);
    this.name = "AccountNotWritableError";
  }
}

/** A write refused because the signed-in identity's credential source is not confirmed yet. */
export class AccountUnconfirmedError extends AccountNotWritableError {
  constructor(message = "account is not confirmed") {
    super(message);
    this.name = "AccountUnconfirmedError";
  }
}

export type MutationPhase = "not-started" | "not-sent" | "maybe-sent" | "accepted" | "refused";

/**
 * The phase of a write's mutations, as the transport reports each one (`set`). A write can make
 * more than one: once one was accepted, its effect may stand whatever a later one does (a
 * compensating delete refused or never sent), so the write's phase stays `maybe-sent` until a
 * later mutation is accepted too, or the write declares its effect undone (`notApplied`).
 */
export interface MutationAttempt {
  readonly phase: MutationPhase;
  readonly set: (phase: MutationPhase) => void;
  /** Every effect of the write is proven undone (refused, or taken back): it is a refusal. */
  readonly notApplied: () => void;
}

export const createMutationAttempt = (): MutationAttempt => {
  let phase: MutationPhase = "not-started";
  let landed = false;
  return {
    get phase() {
      return landed && phase !== "accepted" ? "maybe-sent" : phase;
    },
    set: (next: MutationPhase) => {
      if (phase === "accepted") landed = true;
      phase = next;
    },
    notApplied: () => {
      landed = false;
      phase = "refused";
    },
  };
};

const mutationAttemptStorage = new AsyncLocalStorage<MutationAttempt>();

export const runWithMutationAttempt = <T>(attempt: MutationAttempt, fn: () => T): T =>
  mutationAttemptStorage.run(attempt, fn);

export const currentMutationAttempt = (): MutationAttempt | undefined =>
  mutationAttemptStorage.getStore();

/**
 * GitHub accepted the request but its answer says the mutation took no effect (a thread it
 * would not create, a comment taken back): the running attempt is a refusal, not an acceptance.
 */
export const mutationNotApplied = (): void => currentMutationAttempt()?.notApplied();

export type GitHubRequest = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  endpoint: "rest" | "graphql" | "uploads";
  path: string;
  write: boolean; // true for every non-GET REST call and every GraphQL mutation (set by the helpers, never inferred from the body)
  viewerOnly?: boolean; // the single viewer query used to validate a credential
  query?: Record<string, string | number>;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** A longer answer is given up as it comes, with `GitHubTooLongError`. */
  maxBytes?: number;
  /** Reports write dispatch phases as the transport executes this request. */
  onPhase?: (phase: MutationPhase) => void;
};

export type GitHubResponse = {
  status: number;
  headers: Headers;
  body: string;
  generation: number;
  authFingerprint: string | null;
};

/** The text of `response`, of which no more than `most` bytes are ever held. */
const textWithin = async ({ body }: Response, most: number): Promise<string> => {
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > most) throw new GitHubTooLongError();
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
};

export type GitHubTransport = (lease: Lease, request: GitHubRequest) => Promise<GitHubResponse>;

// oxlint-disable-next-line purr/no-adhoc-state -- constant: allowed request headers
const ALLOWED_HEADERS = new Set(["accept", "content-type", "x-github-api-version"]);

export const validateDispatch = (
  lease: Lease,
  request: GitHubRequest,
  isCurrent: (l: Lease) => boolean,
): void => {
  if (request.write && !lease.writable) {
    // A current lease with a principal is unwritable only while its identity is unconfirmed.
    if (lease.kind === "current" && lease.principal !== null) {
      throw new AccountUnconfirmedError("Account is not confirmed");
    }
    throw new AccountNotWritableError("Account is not writable");
  }

  if (lease.kind === "candidate") {
    if (!request.viewerOnly) {
      throw new Error("Candidate lease may only send viewerOnly requests");
    }
  } else {
    if (!isCurrent(lease)) {
      throw new AccountChangedError();
    }
  }
};

export const validatePathAndBuildUrl = (
  lease: Lease,
  request: GitHubRequest,
): { url: string; token: string } => {
  // 3. Path validation
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(request.path) ||
    request.path.includes("//") ||
    request.path.includes("\\") ||
    request.path.includes("?") ||
    request.path.includes("#")
  ) {
    throw new Error(`Invalid path: ${request.path}`);
  }

  for (const seg of request.path.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw new Error(`Invalid path: ${request.path}`);
    }
    if (decoded === "." || decoded === "..") {
      throw new Error(`Invalid path: ${request.path}`);
    }
  }

  // 4. Endpoint validation & URL building
  let baseStr: string;
  if (request.endpoint === "graphql") {
    if (request.path !== "") {
      throw new Error("GraphQL endpoint does not accept a path");
    }
    baseStr = lease.profile.graphql;
  } else if (request.endpoint === "uploads") {
    if (lease.profile.uploads === null) {
      throw new Error("attachments are not supported on this host");
    }
    baseStr = lease.profile.uploads;
  } else if (request.endpoint === "rest") {
    baseStr = lease.profile.rest;
  } else {
    throw new Error("Unsupported endpoint");
  }

  const base = new URL(baseStr);
  let finalUrl: string;

  if (request.endpoint === "graphql") {
    finalUrl = baseStr;
  } else {
    const normPath = request.path.startsWith("/")
      ? request.path
      : request.path
        ? `/${request.path}`
        : "";
    const basePathname = trimTrailingSlashes(base.pathname);
    const candidate = new URL(base.origin + basePathname + normPath);
    if (request.query && Object.keys(request.query).length > 0) {
      for (const [key, value] of Object.entries(request.query)) {
        candidate.searchParams.set(key, String(value));
      }
    }
    finalUrl = candidate.toString();
  }

  // Post-parsing URL containment check
  const final = new URL(finalUrl);
  if (final.origin !== base.origin) {
    throw new Error(`Invalid path: ${request.path}`);
  }
  if (request.endpoint === "graphql") {
    if (final.pathname !== base.pathname) {
      throw new Error(`Invalid path: ${request.path}`);
    }
  } else {
    const basePathname = trimTrailingSlashes(base.pathname);
    const expectedPrefix = basePathname === "" ? "/" : `${basePathname}/`;
    if (final.pathname !== basePathname && !final.pathname.startsWith(expectedPrefix)) {
      throw new Error(`Invalid path: ${request.path}`);
    }
  }

  // 5. Token authorization check
  const token = lease.authorize(finalUrl);
  if (token === null) {
    throw new Error(`Refusing request: lease does not authorize URL: ${finalUrl}`);
  }

  return { url: finalUrl, token };
};

export const fetchGitHubTransport = (deps: {
  isCurrent: (l: Lease) => boolean;
  fetch?: typeof fetch;
  version: string;
}): GitHubTransport => {
  const fetchImpl = deps.fetch ?? fetch;

  return async (lease: Lease, request: GitHubRequest): Promise<GitHubResponse> => {
    const notifyPhase = (phase: MutationPhase): void => {
      if (!request.write) return;
      (request.onPhase ?? currentMutationAttempt()?.set)?.(phase);
    };

    let finalUrl: string;
    let token: string;
    try {
      // 1 & 2. Dispatch authorization
      validateDispatch(lease, request, deps.isCurrent);

      // 3, 4, 5. Path validation, URL building & authorization
      ({ url: finalUrl, token } = validatePathAndBuildUrl(lease, request));

      // 6. Caller abort check before proceeding
      if (request.signal?.aborted) {
        throw new GitHubAbortError("GitHub request aborted", {
          cause: request.signal.reason,
        });
      }
    } catch (error) {
      notifyPhase("not-sent");
      throw error;
    }

    // 7. Headers construction with allowlist
    const headers = new Headers();
    headers.set("Accept", "application/vnd.github+json");

    if (request.headers) {
      for (const [key, value] of Object.entries(request.headers)) {
        const lower = key.toLowerCase();
        // A conditional read is a GET's: no other method may carry a validator.
        if (ALLOWED_HEADERS.has(lower) || (lower === "if-none-match" && request.method === "GET")) {
          headers.set(key, value);
        }
      }
    }

    // Auth and User-Agent are authoritative and cannot be overridden by request
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("User-Agent", `purr/${deps.version}`);

    // 8. Timeouts and abort signals
    const controller = new AbortController();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;

    const onAbort = () => {
      controller.abort(request.signal!.reason);
    };

    if (request.signal) {
      request.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (request.timeoutMs !== undefined) {
      if (
        typeof request.timeoutMs !== "number" ||
        request.timeoutMs <= 0 ||
        Number.isNaN(request.timeoutMs)
      ) {
        if (request.signal) {
          request.signal.removeEventListener("abort", onAbort);
        }
        notifyPhase("not-sent");
        throw new TypeError("timeoutMs must be a positive number");
      }
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error("Request timed out"));
      }, request.timeoutMs);
    }

    // 9. Fetch execution
    try {
      const init: RequestInit = {
        method: request.method,
        headers,
        redirect: "manual",
        signal: controller.signal,
      };
      if (request.method !== "GET" && request.body !== undefined) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Uint8Array is valid fetch BodyInit in runtime
        init.body = request.body as unknown as BodyInit;
      }

      notifyPhase("maybe-sent");
      const response = await fetchImpl(finalUrl, init);
      const body =
        request.maxBytes === undefined
          ? await response.text()
          : await textWithin(response, request.maxBytes);

      return {
        status: response.status,
        headers: response.headers,
        body,
        generation: lease.generation,
        authFingerprint: fingerprint(token),
      };
    } catch (err: unknown) {
      if (timedOut) {
        throw new GitHubTimeoutError("GitHub request timed out", { cause: err });
      }
      if (request.signal?.aborted) {
        throw new GitHubAbortError("GitHub request aborted", { cause: err });
      }
      if (err instanceof TypeError) {
        throw new GitHubNetworkError(err.message, { cause: err });
      }
      throw err;
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      if (request.signal) {
        request.signal.removeEventListener("abort", onAbort);
      }
    }
  };
};
