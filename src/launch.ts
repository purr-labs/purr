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
import { ask } from "./ai/features/ask.ts";
import { createAiSettings } from "./ai/settings.ts";
import { createDeepener, type Deepener } from "./deepen.ts";
import { engineAccount, engineHost } from "./engine.ts";
import { askGuarded } from "./hostAnswers.ts";
import { demoRegistration } from "./providers/demo/provider.ts";
import { HighlightService } from "./highlightService.ts";
import { startServerWith } from "./server.ts";
import type { PrRef } from "./sessions.ts";
import { createStorageJanitor, effectiveHistoryPolicy } from "./storage.ts";
import { accountsIdentities, reportOnAccountChange, scheduleHeartbeat } from "./usage.ts";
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
   * Synchronously SIGTERMs every background `git fetch` the deepeners own —
   * `deepen.stopAll`. `startServerWith` already wires the same call to the
   * server's `close` event; this is for a caller whose runtime may exit
   * before that asynchronous close completes (the desktop window closing).
   */
  stopBackground: () => void;
}

/** Ends every host's downloads: one that fails to is logged, and keeps no other's going. */
export const stopDownloads = (
  hosts: readonly { readonly host: string; readonly deepen: Pick<Deepener, "stopAll"> }[],
): void => {
  for (const { host, deepen } of hosts) {
    askGuarded(host, "stop its history downloads", () => deepen.stopAll());
  }
};

/**
 * Builds the storage janitor and each host's deepener, wires the one to the others, starts
 * the server, and schedules the deferred at-start sweep.
 *
 * The janitor is built first: a deepen job fires its cap-only sweep when a
 * clone completes (that is when the bytes land). What the job tells the janitor
 * (its in-flight dirs, which must not be deleted, and each clone's history for
 * the inventory rows) goes through the engine it downloads for, the janitor's
 * one user for that host.
 *
 * The sweep is deferred, UNREF'd, and scheduled from HERE — never inside
 * `startServer` — so it never delays `listen` or the initial open, never
 * blocks process exit, and never becomes a second timer for tests to leak
 * (storage design §3). `PURR_GC=0` is belt-and-braces for CI and for anything
 * that starts many servers in one process. The saved AI conversations are tidied then too, and once
 * a day: a purr can stay open for longer than they are kept.
 */
export const launchWeb = async (options: LaunchWebOptions): Promise<LaunchedWeb> => {
  const serverScope = createDisposerScope();
  const storage = createStorageJanitor({ scope: serverScope });
  const deepenerFor = (github: GitHub): Deepener =>
    createDeepener({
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
  // One engine per host, each with a deepener of its own: it downloads through that host's
  // client, and an engine that closes stops the one it was given. One host is served today.
  const engines = [options].map(({ github, connectivity, account, identities }) => ({
    github,
    connectivity,
    account,
    identities,
    deepen: deepenerFor(github),
  }));
  const accounts = engines.map(engineAccount);
  const downloads = engines.map((engine) => ({ host: engineHost(engine), deepen: engine.deepen }));
  const highlightService = new HighlightService({ scope: serverScope });
  highlightService.warm();
  const server = await startServerWith({
    initial: options.initial,
    launchTarget: options.launchTarget,
    port: options.port,
    open: options.open,
    showLink: options.showLink,
    shell: options.shell,
    onThemeChange: options.onThemeChange,
    storage,
    highlightService,
    engines,
    providers: options.providers ?? builtInProviders(),
    ai: {
      features: [ask],
      settings: createAiSettings({ desktop: options.shell === "desktop" }),
    },
  });
  server.on("close", () => {
    serverScope.dispose();
  });
  if (process.env.PURR_GC !== "0") {
    setTimeout(() => void storage.sweep(), 30_000).unref();
    const tidy = (): void => void server.tidyConversations();
    const first = setTimeout(tidy, 30_000).unref();
    const daily = setInterval(tidy, 24 * 60 * 60_000).unref();
    serverScope.add(() => {
      clearTimeout(first);
      clearInterval(daily);
    });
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
  scheduleHeartbeat({ identities: () => accountsIdentities(accounts) });
  // And on every sign-in or switch, so a new identity is reported at once.
  const stopReportingChanges = reportOnAccountChange(accounts);
  return {
    server,
    stopBackground: () => {
      stopReportingChanges();
      stopDownloads(downloads);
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
