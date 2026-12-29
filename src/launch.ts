// The web-mode launch wiring, shared by the CLI (`bin/purr.ts`) and the desktop
// server entry (`src/desktopMain.ts`). CLI flag parsing and the CLI's signal-based
// shutdown stay in `bin/purr.ts`; the desktop has its own lifecycle (the native
// shell's stdin and signals). Everything BOTH need to start a real server is here, once.

import type { Server } from "node:http";
import { DEMO_PROVIDER, type ThemePref } from "@purr/api-types";

import type { LocalProviders } from "./providers/dispatch.ts";
import { ask } from "./ai/features/ask.ts";
import { walkthrough } from "./ai/features/walkthrough.ts";
import { createAiSettings } from "./ai/settings.ts";
import { createDeepener, type Deepener } from "./deepen.ts";
import type { Engine, SharedServices } from "./engine.ts";
import { askGuarded } from "./hostAnswers.ts";
import type { HostPhase, HostSlots } from "./hostSlots.ts";
import type { HostSource } from "./hostSource.ts";
import type { LaunchOutcome, LaunchRequest } from "./launchTarget.ts";
import { demoRegistration } from "./providers/demo/provider.ts";
import { HighlightService } from "./highlightService.ts";
import { startServerWith, type StartedServer } from "./server.ts";
import { createStorageJanitor, effectiveHistoryPolicy } from "./storage.ts";
import {
  accountsIdentities,
  heartbeat,
  reportOnAccountChange,
  scheduleHeartbeat,
} from "./usage.ts";
import { createDisposerScope } from "./cache.ts";

export interface LaunchWebOptions {
  /** The GitHub servers to serve. Nothing is made of one, or asked of it, before purr listens. */
  servers: readonly HostSource[];
  /** What the command line asks to open; `null` lands on the sessionless landing page. */
  asked: LaunchRequest | null;
  /** `0` lets the OS pick, as the desktop app does. */
  port: number;
  /** Shell kind to stamp onto served HTML; "desktop" stamps data-shell="desktop". */
  shell?: "desktop";
  /** Notified whenever `PUT /api/ui-state/global` stores a valid `ThemePref`. */
  onThemeChange?: (theme: ThemePref) => void;
  /**
   * The local providers, registered with the server (`StartServerOptions.providers`): the ones
   * purr ships (`builtInProviders`) when not given.
   */
  providers?: LocalProviders;
}

/** The local providers purr ships: the demo, whose one change the landing page offers. */
export const builtInProviders = (): LocalProviders =>
  new Map([[DEMO_PROVIDER, demoRegistration()]]);

/** A purr that listens. Whoever launched it installs its shutdown, then waits for `opened`. */
export interface LaunchedWeb {
  server: Server;
  /** `http://127.0.0.1:<port>`. */
  address: string;
  /**
   * What came of the launch, once its window can be opened: when the server it needs is ready,
   * whatever others do (`StartedServer.opened`). Rejects with why the launch failed, once nothing
   * of it runs any more, and with `HostsClosedError` when purr is closed first.
   */
  opened: Promise<LaunchOutcome>;
  /**
   * The usage report a command ends with (`heartbeat`), after this launch's own: on a terminal it
   * is what shows the notice. Waits for the launch and for every server's first try.
   */
  reportUsage: () => Promise<void>;
  /**
   * Synchronously SIGTERMs every background `git fetch` the deepeners own (`deepen.stopAll`),
   * and ends the launcher's own jobs. An engine that closes makes the same call; this is for a
   * caller whose runtime may exit before that asynchronous close completes (the desktop window
   * closing).
   */
  stopBackground: () => void;
}

/** Ends every host's downloads: one that fails to is logged, and keeps no other's going. */
export const stopDownloads = (
  hosts: Iterable<{ readonly host: string; readonly deepen: Pick<Deepener, "stopAll"> }>,
): void => {
  for (const { host, deepen } of hosts) {
    askGuarded(host, "stop its history downloads", () => deepen.stopAll());
  }
};

/**
 * Reports usage for the servers that are ready (`src/usage.ts`): from `begin` on, now and daily,
 * once every server's first try has ended, so one report names them all; then on every sign-in or
 * switch, and when a server that had failed is ready.
 *
 * Both long-lived surfaces need the daily timer: a desktop session left open for three weeks
 * would otherwise report one day of use out of twenty-one. `scheduleHeartbeat` re-arms to the next
 * due time and is inert when the user has opted out, has not seen the notice, or no endpoint is
 * configured, so this costs nothing in those cases.
 */
const followUsage = (slots: HostSlots<Engine>) => {
  const readyAccounts = () => slots.ready().map(({ reportedAccount }) => reportedAccount);
  const identities = () => accountsIdentities(readyAccounts());
  const tried = Promise.withResolvers<void>();
  let allTried = false;
  let scheduled = false;
  let stopReportingChanges = (): void => {};
  let stopFollowing = (): void => {};
  const follow = (): void => {
    const accounts = readyAccounts();
    if (accounts.length === 0) return;
    stopReportingChanges();
    stopReportingChanges = reportOnAccountChange(accounts);
    if (scheduled) {
      void heartbeat({ identities });
    } else {
      scheduled = true;
      scheduleHeartbeat({ identities });
    }
  };
  const isIn = (phase: HostPhase["phase"]) => (host: string) => slots.phaseOf(host).phase === phase;
  const changed = (hosts: readonly string[]): void => {
    if (allTried) {
      if (hosts.some(isIn("ready"))) follow();
      return;
    }
    if (slots.names().some(isIn("loading"))) return;
    allTried = true;
    follow();
    tried.resolve();
  };
  return {
    begin: (): void => {
      stopFollowing = slots.onChange((host) => changed([host]));
      changed(slots.names());
    },
    /** One report more, after the first (`LaunchedWeb.reportUsage`). */
    report: async (): Promise<void> => {
      await tried.promise;
      if (slots.ready().length > 0) await heartbeat({ identities });
    },
    stop: (): void => {
      stopFollowing();
      stopReportingChanges();
    },
  };
};

/**
 * Builds the storage janitor, starts the server, and once the launch has opened schedules the
 * deferred at-start sweep. Returns as soon as purr listens: what its servers read, and what the
 * launch opens, comes after (`LaunchedWeb.opened`).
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
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: the downloads of the engines that are open, which a shutdown ends at once
  const downloads = new Set<{ readonly host: string; readonly deepen: Deepener }>();
  // Each engine has a deepener of its own: it downloads through that host's client, and goes
  // with its engine, a retried server's with the next one.
  const deepenerFor: SharedServices["deepenerFor"] = (github, scope) => {
    const deepen = createDeepener({
      github,
      scope,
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
    const download = { host: github.account.host().host, deepen };
    downloads.add(download);
    scope.add(() => void downloads.delete(download));
    return deepen;
  };
  const highlightService = new HighlightService({ scope: serverScope });
  const endBackground = (): void => {
    stopDownloads(downloads);
    storage.dispose();
    serverScope.dispose();
  };
  /** Ends all this made, its workers too, for a launch that fails: its server ends none of it. */
  const endFailed = async (): Promise<void> => {
    endBackground();
    await highlightService.stop();
  };
  let started: StartedServer;
  try {
    highlightService.warm();
    started = await startServerWith({
      asked: options.asked,
      port: options.port,
      shell: options.shell,
      onThemeChange: options.onThemeChange,
      storage,
      deepenerFor,
      highlightService,
      servers: options.servers,
      providers: options.providers ?? builtInProviders(),
      ai: {
        features: [ask, walkthrough],
        settings: createAiSettings({ desktop: options.shell === "desktop" }),
      },
    });
  } catch (error) {
    await endFailed();
    throw error;
  }
  const { server, address, slots } = started;
  const usage = followUsage(slots);
  const stopBackground = (): void => {
    usage.stop();
    endBackground();
  };
  server.on("close", () => {
    serverScope.dispose();
  });
  const opened = (async (): Promise<LaunchOutcome> => {
    try {
      const outcome = await started.opened;
      usage.begin();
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
      return outcome;
    } catch (error) {
      await endFailed();
      throw error;
    }
  })();
  // Told to whoever waits for it, who may not yet.
  opened.catch(() => {});
  return { server, address, opened, reportUsage: usage.report, stopBackground };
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
