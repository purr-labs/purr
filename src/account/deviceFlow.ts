import { randomUUID } from "node:crypto";
import type { DeviceCodeResponsePayload, DeviceFlowState } from "@purr/api-types";
import {
  AccountChangedError,
  isSamePrincipal,
  type Account,
  type AppCredential,
  type Source,
} from "./account.ts";
import { isAppAvailable, PURR_OAUTH_SCOPES, TOKEN_ENDPOINT_TIMEOUT_MS } from "./oauthApp.ts";
import {
  GITHUB_ACCESS_TOKEN_URL,
  GITHUB_DEVICE_CODE_URL,
  GITHUB_DEVICE_VERIFICATION_URL,
  PURR_OAUTH_CLIENT_ID,
} from "@purr/constants";
import { BadRequest } from "../scope.ts";

export interface DeviceAuthSnapshot {
  flowId: string;
  state: DeviceFlowState;
  /** Set once done, when the sign-in took the place of the same user's identity from another source. */
  replaced?: { source: Source };
}

export interface DeviceFlowManager {
  start(): Promise<DeviceCodeResponsePayload>;
  cancel(): void;
  snapshot(): DeviceAuthSnapshot | null;
  appAvailable(): boolean;
  dispose(): void;
}

export interface DeviceFlowDeps {
  account: Account;
  clientId?: string;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  timeoutMs?: number;
}

const USER_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

// oxlint-disable-next-line purr/no-adhoc-state -- constant: permanent OAuth errors
const PERMANENT_ERRORS = new Set([
  "incorrect_client_credentials",
  "incorrect_device_code",
  "unsupported_grant_type",
  "device_flow_disabled",
]);

const clampIntervalSec = (val: unknown, fallbackSec = 5): number => {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    return fallbackSec;
  }
  // GitHub answers 5–10 s; the 60 s ceiling stops slow_down backing off further, by choice.
  return Math.min(Math.max(val, 5), 60);
};

function isDeviceCodeJson(val: unknown): val is {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval?: number;
} {
  return (
    typeof val === "object" &&
    val !== null &&
    "device_code" in val &&
    typeof val.device_code === "string" &&
    "user_code" in val &&
    typeof val.user_code === "string" &&
    "verification_uri" in val &&
    typeof val.verification_uri === "string" &&
    "expires_in" in val &&
    typeof val.expires_in === "number"
  );
}

export const createDeviceFlow = (deps: DeviceFlowDeps): DeviceFlowManager => {
  const account = deps.account;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("aborted"));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          if (timer) clearTimeout(timer);
          reject(new Error("aborted"));
        };
        timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
      }));
  const customFetch = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? TOKEN_ENDPOINT_TIMEOUT_MS;

  let activeFlow: {
    flowId: string;
    state: DeviceFlowState;
    startGen: number;
    abortController: AbortController;
    replaced: Source | null;
  } | null = null;
  let activatingFlowId: string | null = null;

  function getEffectiveClientId(): string {
    return deps.clientId ?? PURR_OAUTH_CLIENT_ID;
  }

  function appAvailable(): boolean {
    return isAppAvailable(account.host().host, getEffectiveClientId());
  }

  const unsubscribe = account.onChange(({ previous, next }) => {
    // Only a change of principal ends a pending sign-in; a rotation keeps it.
    if (isSamePrincipal(previous, next)) return;
    if (activatingFlowId !== null && activatingFlowId === activeFlow?.flowId) return;
    if (activeFlow) {
      if (activeFlow.state !== "done") {
        activeFlow.abortController.abort();
      }
      activeFlow = null;
    }
  });

  async function runPoller(opts: {
    flowId: string;
    clientId: string;
    deviceCode: string;
    startGen: number;
    initialIntervalSec: number;
    expiresAt: number;
    signal: AbortSignal;
    flowRef: {
      flowId: string;
      state: DeviceFlowState;
      startGen: number;
      replaced: Source | null;
    };
  }): Promise<void> {
    let intervalMs = opts.initialIntervalSec * 1000;

    while (!opts.signal.aborted) {
      // 1. Wait interval before poll
      try {
        await sleep(intervalMs, opts.signal);
      } catch {
        // Aborted
        break;
      }
      if (opts.signal.aborted) break;

      // 2. Check expiry
      if (now() >= opts.expiresAt) {
        opts.flowRef.state = "expired";
        break;
      }

      // 3. Poll access token endpoint
      const pollBody = new URLSearchParams({
        client_id: opts.clientId,
        device_code: opts.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString();

      let res: Response;
      try {
        res = await customFetch(GITHUB_ACCESS_TOKEN_URL, {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: pollBody,
          redirect: "manual",
          signal: AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)]),
        });
      } catch {
        // Network errors retry at interval without ending the flow until expiry
        continue;
      }

      if (opts.signal.aborted) break;

      if (res.status >= 300 && res.status < 400) {
        // Redirect: treat as network/transient failure, retry
        continue;
      }

      let json: unknown;
      try {
        json = await res.json();
      } catch {
        continue;
      }

      if (typeof json !== "object" || json === null) continue;

      // Check success
      if ("access_token" in json && typeof json.access_token === "string") {
        const token = json.access_token;
        if (opts.signal.aborted) break;

        const refreshToken =
          "refresh_token" in json && typeof json.refresh_token === "string"
            ? json.refresh_token
            : undefined;
        const expiresIn =
          "expires_in" in json &&
          typeof json.expires_in === "number" &&
          Number.isFinite(json.expires_in)
            ? json.expires_in
            : undefined;
        const refreshTokenExpiresIn =
          "refresh_token_expires_in" in json &&
          typeof json.refresh_token_expires_in === "number" &&
          Number.isFinite(json.refresh_token_expires_in)
            ? json.refresh_token_expires_in
            : undefined;

        const currentTime = now();
        const credential: AppCredential = {
          accessToken: token,
          ...(refreshToken !== undefined ? { refreshToken } : {}),
          ...(expiresIn !== undefined ? { expiresAt: currentTime + expiresIn * 1000 } : {}),
          ...(refreshTokenExpiresIn !== undefined
            ? { refreshTokenExpiresAt: currentTime + refreshTokenExpiresIn * 1000 }
            : {}),
          clientId: opts.clientId,
        };

        try {
          activatingFlowId = opts.flowId;
          const { replaced } = await account.activate("app", credential, {
            expectedGeneration: opts.startGen,
            signal: opts.signal,
          });
          if (activeFlow?.flowId === opts.flowId) {
            opts.flowRef.replaced = replaced?.source ?? null;
            opts.flowRef.state = "done";
          }
        } catch (err: unknown) {
          if (activeFlow?.flowId === opts.flowId) {
            if (err instanceof AccountChangedError) {
              // Discarded per spec §4.3
              activeFlow = null;
            } else {
              opts.flowRef.state = "failed";
              const errName = err instanceof Error ? err.constructor.name : "Error";
              console.error(`purr: device flow activation failed (${errName})`);
            }
          }
        } finally {
          if (activatingFlowId === opts.flowId) {
            activatingFlowId = null;
          }
        }
        break;
      }

      // Check error
      if ("error" in json && typeof json.error === "string") {
        const errType = json.error;
        if (errType === "authorization_pending") {
          continue;
        }
        if (errType === "slow_down") {
          const returnedIntervalSec =
            "interval" in json &&
            typeof json.interval === "number" &&
            Number.isFinite(json.interval)
              ? json.interval
              : undefined;
          const baseSec = returnedIntervalSec ?? intervalMs / 1000;
          intervalMs = clampIntervalSec(baseSec + 5, 5) * 1000;
          continue;
        }
        if (PERMANENT_ERRORS.has(errType)) {
          if (activeFlow?.flowId === opts.flowId) {
            opts.flowRef.state = "failed";
          }
          break;
        }
        if (errType === "expired_token") {
          if (activeFlow?.flowId === opts.flowId) {
            opts.flowRef.state = "expired";
          }
          break;
        }
        if (errType === "access_denied") {
          if (activeFlow?.flowId === opts.flowId) {
            opts.flowRef.state = "denied";
          }
          break;
        }
        // Other unexpected error: retry until expiry
        continue;
      }
    }
  }

  return {
    appAvailable,
    async start(): Promise<DeviceCodeResponsePayload> {
      await account.ready;
      const host = account.host().host;
      if (host !== "github.com") {
        throw new BadRequest(
          "OAuth app sign-in is only supported on github.com",
          "app-unavailable",
        );
      }

      const clientId = getEffectiveClientId();
      if (!clientId || clientId.trim().length === 0) {
        throw new BadRequest("OAuth app sign-in is not configured", "app-unavailable");
      }

      // Cancel / supersede any existing flow
      if (activeFlow) {
        activeFlow.abortController.abort();
        activeFlow = null;
      }

      const abortController = new AbortController();
      const signal = abortController.signal;
      const startGen = account.generation();
      const flowId = randomUUID();

      const registered = {
        flowId,
        state: "pending" as DeviceFlowState,
        startGen,
        abortController,
        replaced: null as Source | null,
      };
      activeFlow = registered;

      const clearIfRegistered = () => {
        if (activeFlow?.flowId === flowId) {
          activeFlow = null;
        }
      };

      try {
        const body = new URLSearchParams({
          client_id: clientId,
          scope: PURR_OAUTH_SCOPES,
        }).toString();

        let res: Response;
        try {
          res = await customFetch(GITHUB_DEVICE_CODE_URL, {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body,
            redirect: "manual",
            signal,
          });
        } catch (err) {
          if (signal.aborted || activeFlow?.flowId !== flowId) {
            throw new BadRequest("Device flow cancelled or superseded", "device-flow-failed");
          }
          throw new BadRequest(
            `Failed to start device flow: ${err instanceof Error ? err.message : String(err)}`,
            "device-flow-failed",
          );
        }

        if (signal.aborted || activeFlow?.flowId !== flowId) {
          throw new BadRequest("Device flow cancelled or superseded", "device-flow-failed");
        }

        if (res.status >= 300 && res.status < 400) {
          throw new BadRequest("Unexpected redirect starting device flow", "device-flow-failed");
        }
        if (!res.ok) {
          throw new BadRequest(
            `Device code request failed with status ${res.status}`,
            "device-flow-failed",
          );
        }

        let data: unknown;
        try {
          data = await res.json();
        } catch {
          throw new BadRequest("Invalid response from device code endpoint", "device-flow-failed");
        }

        if (signal.aborted || activeFlow?.flowId !== flowId) {
          throw new BadRequest("Device flow cancelled or superseded", "device-flow-failed");
        }

        if (!isDeviceCodeJson(data)) {
          throw new BadRequest("Invalid response from device code endpoint", "device-flow-failed");
        }

        // Validate expires_in (finite, > 0, <= 3600 s)
        if (
          typeof data.expires_in !== "number" ||
          !Number.isFinite(data.expires_in) ||
          data.expires_in <= 0 ||
          data.expires_in > 3600
        ) {
          throw new BadRequest(
            "Invalid expires_in from device code endpoint",
            "device-flow-failed",
          );
        }

        // Validate verification_uri (parsed URL, https, github.com, no port, no userinfo, /login/device)
        let parsedUri: URL;
        try {
          parsedUri = new URL(data.verification_uri);
        } catch {
          throw new BadRequest(
            "Invalid verification_uri from device code endpoint",
            "device-flow-failed",
          );
        }

        if (
          parsedUri.protocol !== "https:" ||
          parsedUri.hostname !== "github.com" ||
          parsedUri.port !== "" ||
          parsedUri.username !== "" ||
          parsedUri.password !== "" ||
          parsedUri.pathname !== "/login/device" ||
          parsedUri.search !== "" ||
          parsedUri.hash !== ""
        ) {
          throw new BadRequest(
            "Invalid verification_uri destination from device code endpoint",
            "device-flow-failed",
          );
        }

        // Validate user_code format
        if (!USER_CODE_PATTERN.test(data.user_code)) {
          throw new BadRequest(
            "Invalid user_code format from device code endpoint",
            "device-flow-failed",
          );
        }

        if (signal.aborted || activeFlow?.flowId !== flowId) {
          throw new BadRequest("Device flow cancelled or superseded", "device-flow-failed");
        }

        const { device_code: deviceCode, user_code: userCode, expires_in: expiresIn } = data;
        const intervalSec = clampIntervalSec(data.interval, 5);

        const expiresAt = now() + expiresIn * 1000;
        void runPoller({
          flowId,
          clientId,
          deviceCode,
          startGen,
          initialIntervalSec: intervalSec,
          expiresAt,
          signal,
          flowRef: registered,
        });

        return {
          flowId,
          userCode,
          verificationUri: GITHUB_DEVICE_VERIFICATION_URL,
          expiresIn,
        };
      } catch (err) {
        clearIfRegistered();
        throw err;
      }
    },
    cancel(): void {
      if (activeFlow) {
        activeFlow.abortController.abort();
        activeFlow = null;
      }
    },
    snapshot(): DeviceAuthSnapshot | null {
      if (!activeFlow) return null;
      return {
        flowId: activeFlow.flowId,
        state: activeFlow.state,
        ...(activeFlow.replaced !== null ? { replaced: { source: activeFlow.replaced } } : {}),
      };
    },
    dispose(): void {
      unsubscribe();
      if (activeFlow) {
        activeFlow.abortController.abort();
        activeFlow = null;
      }
    },
  };
};
