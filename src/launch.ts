// The web-mode launch wiring, shared by the CLI (`bin/purr.ts`) and the desktop
// entrypoint (`desktop/main.ts`). CLI flag parsing and the CLI's signal-based
// shutdown stay in `bin/purr.ts`; the desktop has its own lifecycle (the window's
// `close` event). Everything BOTH need to start a real server is here, once.

import type { Server } from "node:http";

import type { GitHub, GitHubContext } from "./github.ts";
import type { Connectivity } from "./connectivity.ts";
import { createDeepener } from "./deepen.ts";
import { HighlightService } from "./highlightService.ts";
import { startServer } from "./server.ts";
import type { PrRef } from "./sessions.ts";
import { createStorageJanitor, effectiveHistoryPolicy } from "./storage.ts";

export interface LaunchWebOptions {
  /** The PR to pre-open; `null` lands on the sessionless landing page. */
  initial: PrRef | null;
  /** `0` lets the OS pick; the desktop passes the port `deno desktop` chose. */
  port: number;
  /** Whether to `open` the address in the default browser. */
  open: boolean;
  /** Shell kind to stamp onto served HTML; "desktop" stamps data-shell="desktop". */
  shell?: "desktop";
  github?: GitHub;
  connectivity?: Connectivity;
  context?: GitHubContext;
}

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
  const storage = createStorageJanitor();
  const github = options.github ?? options.context?.github;
  const connectivity = options.connectivity ?? options.context?.connectivity;
  const deepen = createDeepener({
    github,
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
  const highlightService = new HighlightService();
  highlightService.warm();
  const server = await startServer({
    initial: options.initial,
    port: options.port,
    open: options.open,
    shell: options.shell,
    storage,
    deepen,
    highlightService,
    github,
    connectivity,
  });
  if (process.env.PURR_GC !== "0") {
    setTimeout(() => void storage.sweep(), 30_000).unref();
  }
  return { server, stopBackground: () => deepen.stopAll() };
};
