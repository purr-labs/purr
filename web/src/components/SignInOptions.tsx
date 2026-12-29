import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { DeviceCodeResponsePayload, SignInPayload } from "@purr/api-types";
import { useQuery } from "@tanstack/react-query";
import { css } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";
import { Button, HStack, Stack, Wrap } from "@/ui";
import { post, send, ApiError } from "../api.ts";
import { useAuth } from "../queries.ts";
import { ghAccountsQuery, useAuthMutation, useKeychainRetry } from "../queries/auth.ts";
import { toastIfReplaced } from "../lib/identitySource.ts";
import {
  authDeviceCancelKey,
  authDeviceStartKey,
  authGhKey,
  authTokenKey,
  runExclusive,
  useInflight,
} from "../lib/inflight.ts";
import { ButtonProgress } from "./Spinner.tsx";
import { openInBrowser } from "../lib/openInBrowser.ts";

const sectionClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  paddingTop: "4",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
  "&:first-of-type": {
    paddingTop: "0",
    borderTopWidth: "0",
  },
});

const optionTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const optionTitleSettingsClass = css({
  fontSize: "body",
  fontWeight: "semibold",
  color: "text",
});

const hintClass = css({
  fontSize: "caption",
  color: "text.muted",
  lineHeight: "[1.4]",
});

const errorClass = css({
  fontSize: "caption",
  color: "red",
  lineHeight: "[1.4]",
});

const formStackClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
});

const codeBoxClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  paddingBlock: "3",
  paddingInline: "4",
  background: "bg.sunken",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "md",
});

const codeTextClass = css({
  fontFamily: "mono",
  fontSize: "body",
  fontWeight: "semibold",
  letterSpacing: "[0.1em]",
  color: "text",
  "&:focus-visible": {
    outline: "[none]",
    boxShadow: "[0 0 0 1px {colors.accent}]",
    borderRadius: "sm",
  },
});

const tokenInputClass = css({
  width: "full",
  paddingBlock: "3",
  paddingInline: "4",
  background: "bg.sunken",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "md",
  color: "text",
  fontSize: "body",
  fontFamily: "mono",
  boxSizing: "border-box",
  "&:focus": {
    outline: "[none]",
    borderColor: "accent",
    boxShadow: "[0 0 0 1px {colors.accent}]",
  },
});

const linkClass = css({
  color: "accent",
  textDecoration: "none",
  fontSize: "caption",
  "&:hover": {
    textDecoration: "underline",
  },
});

/**
 * Why the named token variables, set where purr runs, are not used. The server names either
 * Enterprise variables or github.com's, never both.
 */
const ignoredVariablesNote = (names: readonly string[]): string => {
  if (!names.some((name) => name.includes("ENTERPRISE"))) {
    return `purr uses ${names.join(" and ")} for github.com only.`;
  }
  return names.length === 1
    ? `purr doesn't use ${names[0]}, because it doesn't say which server it is for.`
    : `purr doesn't use ${names.join(" or ")}, because they don't say which server they are for.`;
};

export interface SignInOptionsProps {
  onSuccess?: () => void;
  variant?: "card" | "settings";
}

export const SignInOptions = ({ onSuccess, variant = "card" }: SignInOptionsProps): ReactNode => {
  const tokenRef = useRef("");
  const startDevice = useAuthMutation(
    () => post<DeviceCodeResponsePayload>("/api/auth/device"),
    (previous, data) => ({ ...previous, device: { flowId: data.flowId, state: "pending" } }),
  );
  const cancelDevice = useAuthMutation(
    () => send("DELETE", "/api/auth/device"),
    (previous) => ({ ...previous, device: null }),
  );
  const ghAccountRef = useRef<string | undefined>(undefined);
  const signInGh = useAuthMutation(
    () => post<SignInPayload>("/api/auth/gh", { ghAccount: ghAccountRef.current }),
    (_previous, data) => data,
  );
  const signInToken = useAuthMutation(
    () => post<SignInPayload>("/api/auth/token", { token: tokenRef.current }),
    (_previous, data) => data,
  );
  const {
    retry: handleRetryKeychain,
    busy: keychainBusy,
    error: keychainError,
  } = useKeychainRetry({ onSuccess });
  const authQueryResult = useAuth();
  const auth = authQueryResult.data;
  // The sign-in screen names another identity's keychain refusal (the server's `warning`
  // beside `keychainRetry`) whatever the default's own state, so Try again is there too.
  // Settings shows the same warning and Try again above its identity list.
  const recoveryWarning =
    variant === "card" && auth?.keychainRetry && auth.warning ? auth.warning : null;
  const ghAccounts = useQuery(ghAccountsQuery());

  const [deviceCodeData, setDeviceCodeData] = useState<DeviceCodeResponsePayload | null>(null);
  const [copied, setCopied] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [patToken, setPatToken] = useState("");
  const [patError, setPatError] = useState<string | null>(null);
  const [cliError, setCliError] = useState<string | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");

  const deviceStartBusy = useInflight(authDeviceStartKey);
  const deviceCancelBusy = useInflight(authDeviceCancelKey);
  const cliBusy = useInflight(authGhKey);
  const patBusy = useInflight(authTokenKey);

  const startBtnRef = useRef<HTMLButtonElement | null>(null);
  const codeRef = useRef<HTMLElement | null>(null);
  const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timeoutsRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  const startedFlowIdRef = useRef<string | null>(null);
  const prevDeviceStateRef = useRef<string | null>(auth?.device?.state ?? null);

  const device = auth?.device;
  // A "done" flow does not count as active (I3)
  const isDeviceActive = Boolean(deviceCodeData || (device && device.state !== "done"));
  // Remote pending flow with no local code data (reload / other window) (I3)
  const isRemotePending = !deviceCodeData && device?.state === "pending";

  const scheduleFocus = (fn: () => void): void => {
    const id = setTimeout(() => {
      timeoutsRef.current = timeoutsRef.current.filter((t) => t !== id);
      fn();
    }, 0);
    timeoutsRef.current.push(id);
  };

  useEffect(() => {
    return () => {
      timeoutsRef.current.forEach(clearTimeout);
      timeoutsRef.current = [];
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    const prevState = prevDeviceStateRef.current;
    prevDeviceStateRef.current = device?.state ?? null;
    // Announce transitions seen by this mount, not a state the server still reports from before.
    if (prevState === (device?.state ?? null)) return;

    if (device?.state === "done") {
      if (startedFlowIdRef.current && device.flowId === startedFlowIdRef.current) {
        setStatusAnnouncement("Signed in successfully.");
        toastIfReplaced({
          login: auth?.login ?? null,
          source: auth?.source ?? null,
          replaced: device.replaced,
        });
        onSuccess?.();
      }
    } else if (device?.state === "denied") {
      setStatusAnnouncement("Access was denied in your browser.");
    } else if (device?.state === "expired") {
      setStatusAnnouncement("The device code expired.");
    } else if (device?.state === "failed") {
      setStatusAnnouncement("Device authorization failed.");
    }
  }, [device?.state, device?.flowId, device?.replaced, auth?.login, auth?.source, onSuccess]);

  const handleStartDevice = async (): Promise<void> => {
    setDeviceError(null);
    try {
      await runExclusive(authDeviceStartKey, async () => {
        const data = await startDevice.mutateAsync();
        startedFlowIdRef.current = data.flowId;
        setDeviceCodeData(data);
        setStatusAnnouncement(`Code ready: ${data.userCode}. Open verification page to approve.`);
        if (typeof window !== "undefined" && data.verificationUri) {
          try {
            openInBrowser(data.verificationUri);
          } catch {
            // Popup blocked or not implemented
          }
        }
      });
      scheduleFocus(() => codeRef.current?.focus());
    } catch (err) {
      setDeviceError(err instanceof Error ? err.message : "Failed to start device authorization");
    }
  };

  const handleCancelDevice = async (): Promise<void> => {
    startedFlowIdRef.current = null;
    setDeviceError(null);
    setDeviceCodeData(null);
    try {
      await runExclusive(authDeviceCancelKey, async () => {
        await cancelDevice.mutateAsync();
      });
    } catch (err) {
      setDeviceError(err instanceof Error ? err.message : "Failed to cancel authorization");
    }
    scheduleFocus(() => startBtnRef.current?.focus());
  };

  const handleRestartDevice = async (): Promise<void> => {
    await handleCancelDevice();
    await handleStartDevice();
  };

  const handleCopyCode = async (code: string): Promise<void> => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setStatusAnnouncement("Code copied to clipboard.");
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleUseGh = async (ghAccount?: string): Promise<void> => {
    setCliError(null);
    try {
      await runExclusive(authGhKey, async () => {
        ghAccountRef.current = ghAccount;
        toastIfReplaced(await signInGh.mutateAsync());
        onSuccess?.();
      });
    } catch (err) {
      setCliError(err instanceof Error ? err.message : "Failed to sign in with GitHub CLI");
    }
  };

  const handleTokenSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const token = patToken.trim();
    if (!token) return;

    // Field clears immediately after submit; token is never stored in store/cache
    setPatToken("");
    setPatError(null);

    try {
      await runExclusive(authTokenKey, async () => {
        tokenRef.current = token;
        try {
          toastIfReplaced(await signInToken.mutateAsync());
        } finally {
          tokenRef.current = "";
        }
        onSuccess?.();
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setPatError(err.message);
      } else {
        setPatError(err instanceof Error ? err.message : "Failed to activate token");
      }
    }
  };

  return (
    <Stack gap="4" data-signin-options="">
      {/* Polite live region for accessibility announcements */}
      <div className={visuallyHidden()} role="status" aria-live="polite">
        {statusAnnouncement}
      </div>

      {((auth?.state === "signed-out" && auth.error) || recoveryWarning) && (
        <>
          {auth?.state === "signed-out" && auth.error && (
            <div className={errorClass} role="alert">
              {auth.error}
            </div>
          )}
          {recoveryWarning && (
            <div className={hintClass} role="status">
              {recoveryWarning}
            </div>
          )}
          {auth?.keychainRetry && (
            <HStack gap="4">
              <Button
                variant="default"
                aria-busy={keychainBusy || undefined}
                onClick={() => void handleRetryKeychain()}
              >
                <ButtonProgress
                  busy={keychainBusy}
                  idleLabel="Try again"
                  busyLabel="Waiting for the keychain…"
                />
              </Button>
            </HStack>
          )}
          {keychainError && (
            <div className={errorClass} role="alert">
              {keychainError}
            </div>
          )}
        </>
      )}

      {/* 1. Sign in with GitHub (hidden when appAvailable is false) */}
      {auth?.appAvailable !== false && (
        <section className={sectionClass}>
          <OptionTitle variant={variant}>Sign in with GitHub</OptionTitle>
          <div className={hintClass}>
            No extra tools. Approve purr once in your browser, and it keeps its own login, separate
            from your terminal.
          </div>

          {isDeviceActive ? (
            <Stack gap="2">
              {isRemotePending ? (
                <>
                  <div className={hintClass}>
                    A sign-in is waiting for approval in another window.
                  </div>
                  <HStack gap="4">
                    <Button
                      variant="ghost"
                      aria-busy={deviceCancelBusy || undefined}
                      onClick={() => void handleCancelDevice()}
                    >
                      <ButtonProgress
                        busy={deviceCancelBusy}
                        idleLabel="Cancel"
                        busyLabel="Cancelling…"
                      />
                    </Button>
                    <Button
                      variant="default"
                      aria-busy={deviceStartBusy || undefined}
                      onClick={() => void handleRestartDevice()}
                    >
                      <ButtonProgress
                        busy={deviceStartBusy}
                        idleLabel="Start again"
                        busyLabel="Starting…"
                      />
                    </Button>
                  </HStack>
                </>
              ) : device?.state === "denied" ? (
                <>
                  <div className={errorClass} role="alert">
                    Access was denied in your browser. Try signing in again or choose another
                    method.
                  </div>
                  <HStack gap="4">
                    <Button
                      variant="default"
                      aria-busy={deviceCancelBusy || undefined}
                      onClick={() => void handleCancelDevice()}
                    >
                      <ButtonProgress
                        busy={deviceCancelBusy}
                        idleLabel="Try again"
                        busyLabel="Clearing…"
                      />
                    </Button>
                  </HStack>
                </>
              ) : device?.state === "expired" ? (
                <>
                  <div className={errorClass} role="alert">
                    The device code expired. Try signing in again.
                  </div>
                  <HStack gap="4">
                    <Button
                      variant="default"
                      aria-busy={deviceCancelBusy || undefined}
                      onClick={() => void handleCancelDevice()}
                    >
                      <ButtonProgress
                        busy={deviceCancelBusy}
                        idleLabel="Try again"
                        busyLabel="Clearing…"
                      />
                    </Button>
                  </HStack>
                </>
              ) : device?.state === "failed" ? (
                <>
                  <div className={errorClass} role="alert">
                    Device authorization failed. Try signing in again or choose another method.
                  </div>
                  <HStack gap="4">
                    <Button
                      variant="default"
                      aria-busy={deviceCancelBusy || undefined}
                      onClick={() => void handleCancelDevice()}
                    >
                      <ButtonProgress
                        busy={deviceCancelBusy}
                        idleLabel="Try again"
                        busyLabel="Clearing…"
                      />
                    </Button>
                  </HStack>
                </>
              ) : (
                <>
                  <div className={hintClass}>Enter this code on GitHub to approve purr:</div>
                  {deviceCodeData?.userCode && (
                    <div className={codeBoxClass}>
                      <span ref={codeRef} tabIndex={-1} className={codeTextClass}>
                        {deviceCodeData.userCode}
                      </span>
                      <Button
                        variant="ghost"
                        onClick={() => void handleCopyCode(deviceCodeData.userCode)}
                      >
                        {copied ? "Copied!" : "Copy code"}
                      </Button>
                    </div>
                  )}
                  {deviceCodeData?.verificationUri && (
                    <a
                      href={deviceCodeData.verificationUri}
                      target="_blank"
                      rel="noreferrer"
                      className={linkClass}
                    >
                      Open GitHub verification page
                    </a>
                  )}
                  <HStack gap="4">
                    <Button
                      variant="ghost"
                      aria-busy={deviceCancelBusy || undefined}
                      onClick={() => void handleCancelDevice()}
                    >
                      <ButtonProgress
                        busy={deviceCancelBusy}
                        idleLabel="Cancel"
                        busyLabel="Cancelling…"
                      />
                    </Button>
                  </HStack>
                </>
              )}
              {deviceError && (
                <div className={errorClass} role="alert">
                  {deviceError}
                </div>
              )}
            </Stack>
          ) : (
            <Stack gap="2">
              <HStack gap="4">
                <Button
                  ref={startBtnRef}
                  variant="primary"
                  aria-busy={deviceStartBusy || undefined}
                  onClick={() => void handleStartDevice()}
                >
                  <ButtonProgress
                    busy={deviceStartBusy}
                    idleLabel="Sign in with GitHub"
                    busyLabel="Starting…"
                  />
                </Button>
              </HStack>
              {deviceError && (
                <div className={errorClass} role="alert">
                  {deviceError}
                </div>
              )}
            </Stack>
          )}
        </section>
      )}

      {/* 2. Use GitHub CLI */}
      <section className={sectionClass}>
        <OptionTitle variant={variant}>Use GitHub CLI</OptionTitle>
        <div className={hintClass}>
          Reuse the login you already have. Nothing new to approve, and it works with GitHub
          Enterprise Server and with orgs that already allow the CLI.
        </div>

        {ghAccounts.data === undefined ? (
          ghAccounts.isError && (
            <div className={hintClass}>Could not list GitHub CLI's accounts.</div>
          )
        ) : !ghAccounts.data.installed ? (
          <div className={hintClass}>
            GitHub CLI is not installed.{" "}
            <a href="https://cli.github.com" target="_blank" rel="noreferrer" className={linkClass}>
              Install GitHub CLI
            </a>
          </div>
        ) : ghAccounts.data.supported ? (
          ghAccounts.data.accounts.length === 0 ? (
            <div className={hintClass}>GitHub CLI isn't signed in for {auth?.host}.</div>
          ) : (
            <Wrap gap="4">
              {ghAccounts.data.accounts.map((account) => (
                <Button
                  key={account.name}
                  variant="default"
                  aria-busy={cliBusy || undefined}
                  onClick={() => void handleUseGh(account.name)}
                >
                  <ButtonProgress
                    busy={cliBusy}
                    idleLabel={`Use GitHub CLI as @${account.name}`}
                    busyLabel="Connecting…"
                  />
                </Button>
              ))}
            </Wrap>
          )
        ) : (
          <HStack gap="4">
            <Button
              variant="default"
              aria-busy={cliBusy || undefined}
              onClick={() => void handleUseGh()}
            >
              <ButtonProgress busy={cliBusy} idleLabel="Use GitHub CLI" busyLabel="Connecting…" />
            </Button>
          </HStack>
        )}

        {cliError && (
          <div className={errorClass} role="alert">
            {cliError}
          </div>
        )}
      </section>

      {/* 3. Use a personal access token */}
      <section className={sectionClass}>
        <OptionTitle variant={variant}>Use a personal access token</OptionTitle>
        <div className={hintClass}>
          Paste a personal access token (classic or fine-grained) generated on GitHub.
        </div>

        <form className={formStackClass} onSubmit={(e) => void handleTokenSubmit(e)}>
          <input
            type="password"
            className={tokenInputClass}
            placeholder="ghp_… or github_pat_…"
            value={patToken}
            onChange={(e) => setPatToken(e.target.value)}
            aria-label="Personal access token"
            autoComplete="off"
          />
          {patError && (
            <div className={errorClass} role="alert">
              {patError}
            </div>
          )}
          <HStack gap="4">
            <Button
              type="submit"
              variant="default"
              disabled={!patToken.trim()}
              aria-busy={patBusy || undefined}
            >
              <ButtonProgress
                busy={patBusy}
                idleLabel="Sign in with token"
                busyLabel="Activating…"
              />
            </Button>
          </HStack>
        </form>
      </section>

      {auth?.ignoredTokenVariables && (
        <div className={hintClass}>{ignoredVariablesNote(auth.ignoredTokenVariables)}</div>
      )}
    </Stack>
  );
};

const OptionTitle = ({
  variant,
  children,
}: {
  variant: "card" | "settings";
  children: ReactNode;
}): ReactNode =>
  variant === "settings" ? (
    <div role="heading" aria-level={4} className={optionTitleSettingsClass}>
      {children}
    </div>
  ) : (
    <div role="heading" aria-level={3} className={optionTitleClass}>
      {children}
    </div>
  );
