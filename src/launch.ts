// The web-mode launch wiring, shared by the CLI (`bin/purr.ts`) and the desktop
// server entry (`src/desktopMain.ts`). CLI flag parsing and the CLI's signal-based
// shutdown stay in `bin/purr.ts`; the desktop has its own lifecycle (the native
// shell's stdin and signals). Everything BOTH need to start a real server is here, once.

import type { Server } from "node:http";
import { DEMO_PROVIDER, type ThemePref } from "@purr/api-types";

import type { GitHub } from "./github.ts";
import type { Account } from "./account/account.ts";
import type { Connectivity } from "./connectivity.ts";
import type { IdentityContexts } from "./identityContexts.ts";
import type { LocalProviders } from "./providers/dispatch.ts";
import { explain } from "./ai/features/explain.ts";
import { createAiSettings } from "./ai/settings.ts";
import { createDeepener } from "./deepen.ts";
import { demoRegistration } from "./providers/demo/provider.ts";
import { HighlightService } from "./highlightService.ts";
import { startServer } from "./server.ts";
import type { PrRef } from "./sessions.ts";
import { createStorageJanitor, effectiveHistoryPolicy } from "./storage.ts";
import { accountIdentities, reportOnAccountChange, scheduleHeartbeat } from "./usage.ts";
import { createDisposerScope } from "./cache.ts";

export interface LaunchWebOptions {
  /** The PR to pre-open; `null` lands on the sessionless landing page. */
  initial: PrRef | null;
  /** Pending launch target to resolve once signed in. */
  launchTarget?: string | null;
  /** `0` lets the OS pick, as the desktop app does. */
  port: number;
  /** Whether to `open` the address in the default browser. */
  open: boolean;
  /** As `StartServerOptions.showLink`: only for a terminal. */
  showLink?: ((link: string) => void) | undefined;
  /** Shell kind to stamp onto served HTML; "desktop" stamps data-shell="desktop". */
  shell?: "desktop";
  /** Notified whenever `PUT /api/ui-state/global` stores a valid `ThemePref`. */
  onThemeChange?: (theme: ThemePref) => void;
  github: GitHub;
  connectivity: Connectivity;
  account?: Account;
  identities?: IdentityContexts;
  /**
   * The local providers, registered with the server (`StartServerOptions.providers`): the ones
   * purr ships (`builtInProviders`) when not given.
   */
  providers?: LocalProviders;
}

/** The local providers purr ships: the demo, whose one change the landing page offers. */
export const builtInProviders = (): LocalProviders =>
  new Map([[DEMO_PROVIDER, demoRegistration()]]);

export interface LaunchedWeb {
  server: Server;
  /**
   * Synchronously SIGTERMs every background `git fetch` the deepener owns —
   * `deepen.stopAll`. `startServer` already wires the same call to the
   * server's `close` event; this is for a caller whose runtime may exit
   * before that asynchronous close completes (the desktop window closing).
   */
  stopBackground: () => void;
}

/**
 * Builds the storage janitor and the deepener, wires them to each other, starts
 * the server, and schedules the deferred at-start sweep.
 *
 * The janitor is built first and told about the deepener immediately after:
 * the deepen job fires the janitor's cap-only sweep when a clone completes
 * (that is when the bytes land), and the janitor needs the job's in-flight
 * dirs in its protected set and its per-repo state for the inventory rows.
 *
 * The sweep is deferred, UNREF'd, and scheduled from HERE — never inside
 * `startServer` — so it never delays `listen` or the initial open, never
 * blocks process exit, and never becomes a second timer for tests to leak
 * (storage design §3). `PURR_GC=0` is belt-and-braces for CI and for anything
 * that starts many servers in one process.
 */
export const launchWeb = async (options: LaunchWebOptions): Promise<LaunchedWeb> => {
  const serverScope = createDisposerScope();
  const storage = createStorageJanitor({ scope: serverScope });
  const github = options.github;
  const connectivity = options.connectivity;
  const deepen = createDeepener({
    github,
    scope: serverScope,
    onCloneComplete: (dir) => storage.onCloneComplete(dir),
    // Settings → Storage must never show a row that is a minute behind the
    // download it is describing: the inventory's own 60s cache is fine, the
    // history state is not (see `StorageJanitor.payload`).
    onTransition: () => storage.invalidatePayload(),
    // `eager` means "clone the whole repo up front", which IS consent for
    // the finishing fetch — so the size gate does not apply to it. Read per
    // call, like every other policy read, so `Settings → Full history` takes
    // effect on the next job with nothing to invalidate.
    eager: () => effectiveHistoryPolicy() === "eager",
  });
  storage.attachDeepen(() => deepen.activeDirs());
  storage.attachCloneState((dir, repo) => deepen.state(dir, repo));
  const highlightService = new HighlightService({ scope: serverScope });
  highlightService.warm();
  const server = await startServer({
    initial: options.initial,
    launchTarget: options.launchTarget,
    port: options.port,
    open: options.open,
    showLink: options.showLink,
    shell: options.shell,
    onThemeChange: options.onThemeChange,
    storage,
    deepen,
    highlightService,
    github,
    connectivity,
    account: options.account,
    identities: options.identities,
    providers: options.providers ?? builtInProviders(),
    ai: {
      features: [explain],
      settings: createAiSettings({ desktop: options.shell === "desktop" }),
    },
  });
  server.on("close", () => {
    serverScope.dispose();
  });
  if (process.env.PURR_GC !== "0") {
    setTimeout(() => void storage.sweep(), 30_000).unref();
  }
  // Both long-lived surfaces start here -- the desktop sidecar
  // (src/desktopMain.ts) and `purr` in a browser -- which is why the usage
  // timer is armed in the shared launcher rather than in each of them.
  //
  // A one-shot ping at startup is not enough for these: a desktop session
  // left open for three weeks would report one day of use out of
  // twenty-one. scheduleHeartbeat re-arms to the next due time and is inert
  // when the user has opted out, has not seen the notice, or no endpoint is
  // configured, so this costs nothing in those cases.
  const account = options.account ?? github.account;
  scheduleHeartbeat({ identities: () => accountIdentities(account) });
  // And on every sign-in or switch, so a new identity is reported at once.
  const stopReportingChanges = reportOnAccountChange(account);
  return {
    server,
    stopBackground: () => {
      stopReportingChanges();
      deepen.stopAll();
      storage.dispose();
      serverScope.dispose();
    },
  };
};

/** A keep-alive socket must not hold the process open past this. */
export const SHUTDOWN_GRACE_MS = 2_000;

export interface ShutdownEffects {
  /** Defaults to `process.exit(0)`. */
  exit?: () => void;
  /** Defaults to `setTimeout`; the returned handle is `unref`'d. */
  startTimer?: (fn: () => void, ms: number) => { unref(): unknown };
}

/**
 * The one shutdown sequence of a purr server, shared by the CLI (signals) and
 * the desktop entry (signals plus the shell's stdin EOF). Returns the function
 * to wire to those triggers; calling it again is a no-op.
 *
 * Without it, `Ctrl-C` or `kill <purr>` left the background `git fetch` (and
 * its `git-remote-https`/`curl` children) running, still writing a pack into a
 * cache directory the NEXT purr instance's at-start sweep may rename out from
 * under it: the cross-process race the storage design exists to avoid.
 *
 * `stopBackground` FIRST, synchronously, and again on the way out, not left to
 * `server.on("close")`. `server.close()` only stops accepting new connections
 * and fires `close` once the in-flight ones finish, so with ANY request still
 * open (a `GET …/session` parked on the clone's fetch lane is exactly that, and
 * a keep-alive socket does it too) `close` never fired inside the grace period
 * and the backstop timer called `process.exit` with `stopAll` never having run.
 * The children are `detached`, so the terminal's own SIGINT does not reach them
 * either: they were re-parented to pid 1 and kept writing.
 *
 * `closeAllConnections()` for the same reason from the other side: it destroys
 * those in-flight sockets so `close` fires promptly instead of at the timer.
 * Stopping the children is the point; waiting for a browser is not.
 */
export const createShutdown = (
  server: { close(onClosed: () => void): unknown; closeAllConnections(): void },
  stopBackground: () => void,
  effects: ShutdownEffects = {},
): (() => void) => {
  const exit = effects.exit ?? (() => process.exit(0));
  const startTimer = effects.startTimer ?? ((fn, ms) => setTimeout(fn, ms));
  let closing = false;
  const exitCleanly = (): void => {
    // Idempotent, and deliberately repeated: a job could have been started by a
    // request that was already in flight when the shutdown began.
    stopBackground();
    exit();
  };
  return () => {
    if (closing) return;
    closing = true;
    stopBackground();
    startTimer(exitCleanly, SHUTDOWN_GRACE_MS).unref();
    server.close(exitCleanly);
    server.closeAllConnections();
  };
};
