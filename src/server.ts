import {
  MIME,
  isLoopbackHostname,
  readBody,
  requestSignal,
  sendJson,
  type RouteHandler,
} from "./http.ts";
import { createChangeOperations } from "./changeOperations.ts";
import { accountFreeAssetUrl } from "./assetUrls.ts";
import { askGuarded, endEach } from "./hostAnswers.ts";
import { createHostRoutes, parseHostPath } from "./hostRoutes.ts";
import { HOST_ROUTES, isHostPattern } from "./hostRouteTable.ts";
import { createHostSlots, HostFailedError, HostsClosedError, type HostSlots } from "./hostSlots.ts";
import { slotOf, type HostSource } from "./hostSource.ts";
import {
  asUiStatePatch,
  CHANGE_INPUTS,
  createInstallRoutes,
  joinRoutes,
  rejectedKeys,
} from "./installRoutes.ts";
import { createAiConversations } from "./ai/conversations.ts";
import type { Feature } from "./ai/features/feature.ts";
import { createOpenChanges } from "./ai/openChanges.ts";
import { createSavedConversations } from "./ai/saved.ts";
import { traceOf } from "./ai/trace.ts";
import { createAiInstallRoutes } from "./ai/installRoutes.ts";
import type { AiSettings } from "./ai/settings.ts";
import { createAboutOf } from "./changeAbout.ts";
import { createChangeConversations } from "./changeConversations.ts";
import { AiRefusedError } from "./ai/refusal.ts";
import { createPageSecret, isSecret } from "./pageSecret.ts";
import { createLocalChanges } from "./localChanges.ts";
import { legacyKey } from "./providers/github/prKeys.ts";
import { createPrOwners, type PrOwners } from "./prOwners.ts";
import { createChangeServices } from "./changeServices.ts";
import {
  CHANGE_ROUTES,
  GITHUB_ROUTE_TABLE,
  changeRouteCensus,
  matchChangeRoute,
  type ChangeRouteCensus,
} from "./changeRoutes.ts";
import { isRecord } from "./routeReads.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createMermaidFrameDocument } from "./mermaidFrameRoute.ts";
import { BadRequest } from "./scope.ts";
import type { IdentityContexts } from "./identityContexts.ts";
import { createDisposerScope } from "./cache.ts";
import type { MergeService } from "./mergeService.ts";
import * as store from "./state.ts";
import * as uiStateStore from "./uiState.ts";
import type { MergeHold } from "./appDispatch.ts";
import { cacheDir } from "./hostStorage.ts";
import type { PrRef } from "@purr/github-refs";
import type { MergeOpReconciler } from "./mergeOpReconciler.ts";
import { effectiveHistoryPolicy, type StorageJanitor } from "./storage.ts";
import { MoveService } from "./moveService.ts";
import { createOutlinesForMoves } from "./outlinesForMoves.ts";
import { HighlightService, type HighlightPriority } from "./highlightService.ts";
import { OUTLINE_VERSION, type ServerBlobOutline } from "./symbols/extract.ts";
import { createHighlightSides } from "./highlightSides.ts";
import { EventBroker } from "./events.ts";
import {
  changeName,
  createChangeDispatch,
  LocalProviderError,
  type ChangeDispatch,
  type ChangeRef,
  type ChangeRefusal,
  type Resolution,
  providerLabel,
  servedWithoutAccount,
  wireRefOrNull,
  classifiedNeedsAccount,
  type ChangeId,
  type LocalChangeAddress,
  type LocalChangeId,
  type LocalProviders,
  locatorOf,
  locatorOfKey,
} from "./providers/dispatch.ts";
import { locatorProvider } from "./providers/localLocator.ts";
import { UnservedOperationError } from "./providers/capabilities.ts";
import { answeredError } from "./providers/operations.ts";
import { createInsightService, type InsightService } from "./dependencies/insight.ts";
import { createOutbound } from "./dependencies/fetch.ts";
import { createTtlCache } from "./dependencies/cache.ts";
import { launchTargetLabel, type LaunchOutcome, type LaunchRequest } from "./launchTarget.ts";
import { untilAborted } from "./untilAborted.ts";
import { loadWhitespaceMode } from "./whitespaceMode.ts";
import { createArtifactService } from "./artifacts/service.ts";
import {
  type BootPayload,
  type LaunchOutcomePayload,
  type UiStatePrResult,
  MAX_ASSET_URLS,
  type AssetUrlsPayload,
  type GlobalAssetUrlsBody,
  parsePrApiPath,
  PROVIDER_UNREACHABLE_CODE,
  CLIENT_OUTDATED,
  CLIENT_PROTOCOL,
  CLIENT_PROTOCOL_HEADER,
  GLOBAL_AI_ROUTES,
  PAGE_SECRET_HEADER,
  type ThemePref,
} from "@purr/api-types";
import type {
  Engine,
  EngineOptions,
  EngineRequest,
  EngineTestHooks,
  Launch,
  LaunchOpened,
  ServerControllersHook,
  SessionIdentitiesHook,
  SharedServices,
} from "./engine.ts";
import { answerFailure, routeScopeOf } from "./errorAnswers.ts";

const WEB_ROOT = fileURLToPath(new URL("../web/dist/", import.meta.url));

/** The web build's Mermaid frame script, or null when it isn't built. */
const readMermaidFrameScript = async (): Promise<string | null> => {
  try {
    return await readFile(join(WEB_ROOT, "mermaid-frame", "runtime.js"), "utf8");
  } catch {
    return null;
  }
};

const LEGAL_FILES: Record<string, [string, string]> = {
  "EULA.md": ["../legal/EULA.md", "../EULA.md"],
  "PRIVACY.md": ["../legal/PRIVACY.md", "../PRIVACY.md"],
  "THIRD_PARTY_NOTICES.md": [
    "../legal/THIRD_PARTY_NOTICES.md",
    "../dist/notices/THIRD_PARTY_NOTICES.md",
  ],
};

export const resolveLegalFile = async (
  name: string,
  base: string = import.meta.url,
): Promise<Buffer | null> => {
  // Own properties only: names like `constructor` or `__proto__` must miss,
  // not find an inherited property.
  const candidates = Object.hasOwn(LEGAL_FILES, name) ? LEGAL_FILES[name] : undefined;
  if (!candidates) return null;

  for (const rel of candidates) {
    try {
      return await readFile(fileURLToPath(new URL(rel, base)));
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
  }

  return null;
};

/** The retired global asset proxy's path: every request to it answers 410 `retired`. */
const RETIRED_ASSET_PROXY = "/api/asset-proxy";

/** The bare hostname out of a `Host`-header-shaped `host[:port]` (or `[ipv6]:port`) string, or `null` if it doesn't parse. */
const hostnameOf = (hostHeader: string): string | null => {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return null;
  }
};

/**
 * The server binds loopback on a random port, but any web page can still fire
 * no-preflight requests at it — including via DNS rebinding, where a page
 * served from a hostname the ATTACKER controls gets that hostname resolved to
 * 127.0.0.1, and the browser's own `Host`/`Origin` headers then legitimately
 * agree with each other on that attacker hostname. Comparing `Origin` against
 * `Host` alone (this guard's previous form) is blind to that exact attack: the
 * two headers agree with each other, just not with anything actually local. So
 * BOTH must independently resolve to a loopback address before the
 * Origin-equals-Host check even runs — that second check is still needed too,
 * since it's what stops one loopback app on a different port from posting to
 * this one. Requests with no `Origin` (same-origin navigations, curl, the
 * CLI) skip only that second check; `Host` itself is never exempt.
 */
const isSameOrigin = (
  originHeader: string | undefined,
  hostHeader: string | undefined,
): boolean => {
  const hostname = hostHeader ? hostnameOf(hostHeader) : null;
  if (!hostname || !isLoopbackHostname(hostname)) return false;
  if (!originHeader) return true;
  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return false;
  }
  return isLoopbackHostname(origin.hostname) && origin.host === hostHeader;
};

/**
 * Browsers send no Origin on cross-site <img> and other no-cors GETs, and
 * PR-scoped GETs clone, fetch and poll, so /api requests also need the fetch
 * metadata check: anything but same-origin or a user's own navigation ("none")
 * is refused. A missing header (curl, tests, old browsers) behaves as before.
 */
const isCrossSiteApiFetch = (secFetchSite: string | undefined, pathname: string): boolean => {
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return false;
  if (!secFetchSite) return false;
  const site = secFetchSite.trim().toLowerCase();
  return site !== "same-origin" && site !== "none";
};

/**
 * `'sha256-…'` sources for every inline `<script>` in a document.
 *
 * The HTML parser normalizes CRLF and lone CR to LF before the browser hashes
 * an inline script, and accepts trailing whitespace in `</script >`.
 * Normalizing newlines and accepting `<\/script\s*>` ensures the generated CSP
 * hashes match the browser's script-src evaluation.
 */
export const inlineScriptHashes = (html: string): string[] =>
  [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script\s*>/gi)].map((match) => {
    const text = (match[1] ?? "").replace(/\r\n?/g, "\n");
    return `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
  });

/**
 * The app's own policy. Scripts only from purr itself (plus the exact inline
 * pre-paint script), no plugins, no framing, no form posts, and network calls
 * only back to purr. Images may come from anywhere over http(s), as comment
 * images do on GitHub; inline styles stay allowed for React `style` props.
 */
export const appCsp = (html: string): string =>
  [
    "default-src 'self'",
    `script-src 'self' ${inlineScriptHashes(html).join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    "connect-src 'self'",
    // HTML artifacts' frame documents, served by purr itself (`artifact-frame/:token`). This is
    // also the wall against an artifact frame navigating itself to an external page (spec §5.6):
    // browsers check a child frame's every navigation against it, so a late or mid-parse
    // navigation the frame's second-`load` guard never sees is still refused. Never widen it.
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

const safeHtmlAttrToken = (value: unknown): string | null =>
  typeof value === "string" && /^[a-z0-9-]+$/i.test(value) ? value : null;

const storedPrepaintAttrs = (shell?: "desktop"): string => {
  const global = uiStateStore.load(uiStateStore.instanceKey(shell)).global;
  const pairs: readonly [string, unknown][] = [
    ["data-stored-theme", global.theme],
    ["data-stored-light-theme", global.lightTheme],
    ["data-stored-dark-theme", global.darkTheme],
    ["data-stored-color-vision", global.colorVision],
    ["data-stored-intraline", global.intralineStyle],
  ];
  let attrs = "";
  for (const [attr, raw] of pairs) {
    const token = safeHtmlAttrToken(raw);
    if (token) attrs += ` ${attr}="${token}"`;
  }
  return attrs;
};

const serveStatic = async (
  res: ServerResponse,
  pathname: string,
  shell?: "desktop",
  shellPlatform: NodeJS.Platform = process.platform,
): Promise<void> => {
  const relative = normalize(pathname === "/" ? "index.html" : pathname.slice(1));
  if (relative.startsWith("..")) return sendJson(res, 403, { error: "forbidden" });
  try {
    let body = await readFile(join(WEB_ROOT, relative));
    const headers: Record<string, string> = {
      "content-type": MIME[extname(relative)] ?? "application/octet-stream",
    };
    if (relative === "index.html") {
      let text = body.toString("utf-8");
      const shellAttrs =
        shell === "desktop"
          ? ` data-shell="desktop"${shellPlatform === "darwin" ? ' data-platform="macos"' : ""}`
          : "";
      const htmlAttrs = `${shellAttrs}${storedPrepaintAttrs(shell)}`;
      if (htmlAttrs) {
        text = text.replace("<html", `<html${htmlAttrs}`);
        body = Buffer.from(text);
      }
      headers["content-security-policy"] = appCsp(text);
      headers["referrer-policy"] = "no-referrer";
    }
    res.writeHead(200, headers);
    res.end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
};

/**
 * `PUT /api/ui-state/pr/<locator>` (one encoded segment): durable UI state for one PR, the bucket
 * keyed by its locator. Matched on its own rather than through `parsePrPath`, because every
 * PR-SCOPED route opens a session first (a cold auto-clone: gh + a git fetch, tens of seconds,
 * and impossible offline). Persisting where the user is must be instant and must work with
 * GitHub unreachable, so this route never touches a session; it only writes a JSON bucket. Any
 * valid locator is accepted, whatever its host: the store is shared by every instance.
 */
const UI_STATE_PR_PATH = /^\/api\/ui-state\/pr\/([^/]+)$/;

/**
 * The locator a `PUT /api/ui-state/pr/<locator>` names, decoded; null for any other request, and
 * a `BadRequest` for a segment that does not decode.
 */
const uiStatePrLocator = (method: string | undefined, pathname: string): string | null => {
  const match = method === "PUT" ? UI_STATE_PR_PATH.exec(pathname) : null;
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new BadRequest("invalid PR locator");
  }
};

/** The retired `PUT /api/ui-state/pr/:owner/:repo/:number` an outdated page still sends. */
const RETIRED_UI_STATE_PR_PATH = /^\/api\/ui-state\/pr\/[^/]+\/[^/]+\/[^/]+$/;

export interface PrPathMatch {
  /** The change the route names, as the dispatcher resolved it. */
  id: ChangeId;
  tail: string;
}

/** The refusal of a write, or of a retired route, from a page older than this server's protocol. */
const clientOutdatedRefusal = {
  status: 409,
  code: CLIENT_OUTDATED,
  error: "this page is older than purr: reload it",
} as const;

/** A PR route naming a registered local provider's change, still to be looked up. */
export interface PrPathLookup {
  lookup: () => Promise<PrPathMatch | PrPathRefusal>;
}

/**
 * Whether a request is a write the protocol gate covers: every ui-state write, a presence update,
 * and every PR-scoped write. A page that does not speak `CLIENT_PROTOCOL` would store the shapes
 * it knows (owner/repo keys, bare user ids), so its writes are refused before anything changes.
 */
export const isGatedWrite = (
  method: string | undefined,
  pathname: string,
  scoped: boolean,
): boolean =>
  method !== "GET" &&
  method !== "HEAD" &&
  (scoped || pathname === "/api/presence" || pathname.startsWith("/api/ui-state/"));

/** Whether the request carries this build's client protocol (`CLIENT_PROTOCOL_HEADER`). */
const speaksCurrentProtocol = (req: IncomingMessage): boolean => {
  const header = req.headers[CLIENT_PROTOCOL_HEADER.toLowerCase()];
  return (Array.isArray(header) ? header[0] : header)?.trim() === CLIENT_PROTOCOL;
};

/**
 * A PR route this server will not serve, and why: a locator it does not serve
 * (`ChangeRefusal`), or the retired `/api/pr/:owner/:repo/:number/…` shape an outdated page
 * still sends.
 */
export interface PrPathRefusal {
  refused: ChangeRefusal | typeof clientOutdatedRefusal;
  /** A registered local provider's change it does not serve: its address and the route's tail. */
  unserved?: { readonly address: LocalChangeAddress; readonly tail: string };
}

// The route shape pages before locators used; recognised only to refuse it.
const RETIRED_PR_API_PATH = /^\/api\/pr\/[\w.-]+\/[\w.-]+\/\d+(?:\/.*)?$/;

/**
 * The change a PR-scoped route names, and its tail: `/api/pr/<locator>/…` (one encoded segment)
 * names whatever change the locator does (`ChangeDispatch.resolveLocator`), or is refused, with
 * nothing read from, or sent to, any host it names, decided without awaiting: a registered local
 * provider's change is answered as a `lookup` the caller awaits. The retired owner/repo/number
 * shape is refused as an outdated client. Null for any other path.
 */
export const parsePrPath = (
  pathname: string,
  changes: ChangeDispatch,
): PrPathMatch | PrPathRefusal | PrPathLookup | null => {
  // A locator always holds a `:` (plain or encoded as `%3A`), which the retired shape's
  // segments cannot, so the retired shape is told apart first.
  if (RETIRED_PR_API_PATH.test(pathname)) return { refused: clientOutdatedRefusal };
  const named = parsePrApiPath(pathname);
  if (!named) return null;
  const answer = (resolution: Resolution): PrPathMatch | PrPathRefusal => {
    if ("id" in resolution) return { id: resolution.id, tail: named.tail };
    const { refused, unserved } = resolution;
    return unserved === undefined
      ? { refused }
      : { refused, unserved: { address: unserved, tail: named.tail } };
  };
  const classified = changes.classifyLocator(named.locator);
  return "lookup" in classified
    ? { lookup: async () => answer(await classified.lookup()) }
    : answer(classified);
};

/** What a server is started with whatever hosts it serves; each host's own is its `EngineOptions`. */
export interface TopLayerOptions {
  /**
   * The PR to pre-open at launch, on the only host; omit to start sessionless. A server of several
   * opens none: it names no host.
   */
  initial?: PrRef | null;
  /**
   * Pending launch target to resolve once signed in, on the only host. A server of several opens
   * the change a locator names, and nothing for any other text.
   */
  launchTarget?: string | null;
  /**
   * What the command line asks to open, in place of `initial` and `launchTarget`: a target that
   * names no PR, or whose PR can't be opened, then fails the launch (`StartedServer.opened`). Only
   * the only host is asked for one that is no locator; a locator is opened as `launchTarget` is.
   */
  asked?: LaunchRequest | null;
  port?: number;
  /** Shell kind to stamp onto served HTML; "desktop" stamps data-shell="desktop". */
  shell?: "desktop";
  /** Override `process.platform` when stamping `data-platform` on desktop HTML (for tests). */
  shellPlatform?: NodeJS.Platform;
  /** Base file URL for resolving `/legal/*` documents (defaults to `import.meta.url`; for tests). */
  legalBase?: string;
  /**
   * Reads the Mermaid render frame's script (`GET /api/mermaid-frame`), null when it isn't built.
   * Defaults to the web build's `mermaid-frame/runtime.js`; for tests.
   */
  mermaidFrameScript?: () => Promise<string | null>;
  /**
   * Notified whenever `PUT /api/ui-state/global` stores a valid `ThemePref`
   * (`"light"`, `"dark"`, or `"system"`). Used by the desktop entry (`src/desktopMain.ts`)
   * to keep the native shell's window appearance in sync.
   */
  onThemeChange?: (theme: ThemePref) => void;
  /**
   * Wires up `GET /api/storage`, `PUT /api/storage/policy`, `POST /api/storage/cleanup` and
   * `POST /api/storage/gc`, a row's downloads, and the post-clone cap-only sweep hook
   * (`sessions.ts#createOpenFn`). `undefined` — the default, and what every
   * test that doesn't ask for one gets — means those routes 503 with
   * `storage disabled` and NOTHING here ever calls `scanCache`: the route-
   * test fleet must never reach the real `~/.cache/purr`, which it would
   * otherwise (tests set `PURR_STATE_DIR` but not always `PURR_CACHE_DIR`).
   * `src/launch.ts#launchWeb` builds the real one with
   * `storage.ts#createStorageJanitor` and also owns the deferred at-start
   * `sweep()` timer — never scheduled from in here (design §3).
   */
  storage?: StorageJanitor;
  /** `SharedServices.deepenerFor`: omitted, only an engine given `deepen` downloads history. */
  deepenerFor?: SharedServices["deepenerFor"];
  /**
   * Move service managing background worker threads and move caching.
   * Defaults to a fresh per-server MoveService instance, cleanly terminated on server close.
   */
  moveService?: MoveService;
  /**
   * Highlight service managing background worker threads and syntax highlighting cache.
   * Defaults to a fresh per-server HighlightService instance, cleanly terminated on server close.
   */
  highlightService?: HighlightService;
  /**
   * Event broker managing Server-Sent Events (SSE) connections for GET /api/events.
   * Cleanly closed on server close.
   */
  eventBroker?: EventBroker;
  /**
   * Which PRs this server owns (review-revision spec §2.5). Defaults to a
   * registry with the 32-lock budget, closed with the server; tests inject
   * smaller budgets and clocks.
   */
  owners?: PrOwners;
  /**
   * The local providers, by name: each serves the changes its locators name
   * (`<provider>:local:<name>#<number>`), and only those: the retired owner/repo/number route
   * shape is refused as an outdated client.
   */
  providers?: LocalProviders;
  /** Dependency insight service; defaults to production service with disk caching. */
  dependencyInsight?: InsightService;
  /** The AI features offered, and the settings that say who answers them. Defaults to no AI. */
  ai?: {
    features: readonly Feature[];
    settings: AiSettings;
    /** The time saved conversations go by. */
    now?: () => number;
  };
  /** Test hook: overrides the outline resolver for GET definition (defaults to createHighlightSides.outline). */
  outlineFor?: (
    commit: string,
    path: string,
    priority?: HighlightPriority,
  ) => Promise<ServerBlobOutline | null>;
  /** The clock of the server's own answers and of the local changes; an engine's is its own. */
  now?: () => number;
}

/** What a server of one host is started with. */
export type StartServerOptions = TopLayerOptions & EngineOptions;

/** `POST /api/asset-urls`: content images judged for no change, with no account. */
const GLOBAL_ASSET_URLS_PATH = /^\/api\/asset-urls$/;

/** `POST /api/asset-urls`' body: at most `MAX_ASSET_URLS` URLs. */
const asGlobalAssetUrlsBody = (body: unknown): GlobalAssetUrlsBody => {
  if (
    !isRecord(body) ||
    !Array.isArray(body.urls) ||
    !body.urls.every((url): url is string => typeof url === "string")
  ) {
    throw new BadRequest("expected { urls: string[] }", "invalid-body");
  }
  if (body.urls.length > MAX_ASSET_URLS) {
    throw new BadRequest(`at most ${MAX_ASSET_URLS} urls`, "invalid-body");
  }
  return { urls: body.urls };
};

/** The slots of each running server, whose engines' hooks tests read and drive it by. */
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server slots test inspection registry
const serverSlots = new WeakMap<Server, HostSlots<Engine>>();
// oxlint-disable-next-line purr/no-adhoc-state -- registry: server change routes test inspection registry
const serverChangeRoutes = new WeakMap<Server, readonly ChangeRouteCensus[]>();

/** Returns the slots of a running server's hosts (for test use only). */
export const slotsOf = (server: Server): HostSlots<Engine> | undefined => serverSlots.get(server);

/**
 * The hooks of `server`'s engine for `host`, which may be left out only while it has one host.
 * Undefined for a server that is not running (for test use only).
 */
const testHooksOf = (server: Server, host: string | undefined): EngineTestHooks | undefined => {
  const slots = serverSlots.get(server);
  if (slots === undefined) return undefined;
  const name = host ?? slots.only();
  if (name === undefined) throw new Error("this server has several hosts: name the one meant");
  const state = slots.phaseOf(name);
  if (state.phase !== "ready") throw new Error(`${name} is ${state.phase}`);
  const { engine } = state;
  return engine.test;
};

/** Returns the SessionManager instance for a running server's host (for test use only). */
export const sessionsOf = (
  server: Server,
  host?: string,
): import("./sessions.ts").SessionManager | undefined => testHooksOf(server, host)?.sessions;

// oxlint-disable-next-line purr/no-adhoc-state -- registry: each server's page secret, gone with the server
const serverPageSecrets = new WeakMap<Server, string>();

/** The secret the page of a running server is opened with (`pageSecret.ts`). */
export const pageSecretOf = (server: Server): string => {
  const secret = serverPageSecrets.get(server);
  if (secret === undefined) throw new Error("not a running purr server");
  return secret;
};

/**
 * A purr server: the HTTP server plus its only engine's merge-operation reconciler, service and
 * in-flight set (tests drive them). Reading one throws while it has several engines.
 */
export type PurrServer = Server & {
  mergeOps: MergeOpReconciler;
  mergeService: MergeService;
  mergesInFlight: Map<string, MergeHold>;
  /** Deletes the saved AI conversations of changes that were closed for a week. */
  tidyConversations: () => Promise<void>;
};

/** Returns the Poller instance for a running server's host (for test use only). */
export const pollerOf = (server: Server, host?: string): import("./poller.ts").Poller | undefined =>
  testHooksOf(server, host)?.poller;

/**
 * Every route a running server names a change on, and which paths its handler tables serve each
 * on (for test use only).
 */
export const changeRoutesOf = (server: Server): readonly ChangeRouteCensus[] | undefined =>
  serverChangeRoutes.get(server);

/** Returns the identity contexts a running server serves on a host (for test use only). */
export const identitiesOf = (server: Server, host?: string): IdentityContexts | undefined =>
  testHooksOf(server, host)?.identities;

/** Returns a running server's session bindings on a host (for test use only). */
export const sessionIdentitiesOf = (
  server: Server,
  host?: string,
): SessionIdentitiesHook | undefined => testHooksOf(server, host)?.sessionIdentities;

/** Returns a running server's per-PR controller state on a host (for test use only). */
export const serverControllersOf = (
  server: Server,
  host?: string,
): ServerControllersHook | undefined => testHooksOf(server, host)?.controllers;

/**
 * Wraps `res.writeHead` so that the `X-Purr-Account` header is always stamped with the
 * account's revision at the moment headers are committed, rather than only at request entry.
 *
 * Write-time stamping is safe because account revisions are monotonic (they only advance).
 * The web client enforces the two-part invariant that an adopted response's revision must
 * match the request revision and must still match the browser's current revision.
 * Streaming responses (SSE events, NDJSON line history) commit their headers upfront,
 * so they are stamped once at initial writeHead. An answer that is no one account's has no revision.
 */
const stampAccountRevision = (res: ServerResponse, revision: () => string | undefined): void => {
  const origWriteHead = res.writeHead.bind(res);
  // oxlint-disable-next-line typescript/no-explicit-any
  res.writeHead = function (this: ServerResponse, ...args: any[]) {
    const stamped = ACCOUNT_FREE.has(res) ? undefined : revision();
    if (stamped !== undefined) res.setHeader("X-Purr-Account", stamped);
    return Reflect.apply(origWriteHead, this, args);
  } as typeof res.writeHead;
};

// oxlint-disable-next-line purr/no-adhoc-state -- registry: the answers that are no one account's, by response
const ACCOUNT_FREE = new WeakSet<ServerResponse>();

/**
 * Marks `res` as an answer that is no one account's, such as one about local changes only or this
 * computer's own settings: it goes out without an account revision, and reads none to say
 * (`stampAccountRevision`).
 */
const answerWithoutAccount = (res: ServerResponse): void => {
  ACCOUNT_FREE.add(res);
};

/** A request only one host can answer, and which says none of the several served. */
const severalHostsRefusal = {
  error: "purr serves several servers, and this request names none of them",
  code: "several-hosts",
} as const;

/** Starts a server of one host, `options` being its own and its engine's, and has it launched. */
export const startServer = async (options: StartServerOptions): Promise<PurrServer> => {
  const { server, opened } = await startServerWith({ ...options, servers: [slotOf(options)] });
  await opened;
  return server;
};

/** A server that listens, its hosts still loading. */
export interface StartedServer {
  readonly server: PurrServer;
  /** `http://127.0.0.1:<port>`. */
  readonly address: string;
  readonly slots: HostSlots<Engine>;
  /**
   * What came of the launch, once the host it is on is ready and has opened it: the only one, or
   * the one its locator names. A launch on none waits for the first of several that is ready.
   *
   * Rejects when the only host can't be started, or the PR asked for can't be opened: all is ended
   * by then, but for what the caller gave. With `HostsClosedError` when the server closes first.
   */
  readonly opened: Promise<LaunchOutcome>;
}

/**
 * Starts a server of the hosts of `servers`, one engine each. What names a change or a host is
 * its engine's; what names none is the install's, or refused where only one host could answer it.
 * No engine is ever chosen by its place among them.
 *
 * It listens first, and is answered as it does. Then each host's engine is made, beside the
 * others', and a request that needs one waits for that one alone; one of several that can't be
 * started is answered 503 (`host-failed`).
 */
export const startServerWith = async ({
  servers,
  initial,
  launchTarget,
  asked,
  port = 0,
  shell,
  shellPlatform,
  legalBase,
  mermaidFrameScript = readMermaidFrameScript,
  onThemeChange,
  storage,
  deepenerFor,
  moveService: explicitMoveService,
  highlightService: explicitHighlightService,
  eventBroker: explicitEventBroker,
  owners: explicitOwners,
  dependencyInsight: explicitDependencyInsight,
  outlineFor: explicitOutlineFor,
  now = () => Date.now(),
  providers = new Map(),
  ai,
}: TopLayerOptions & { servers: readonly HostSource[] }): Promise<StartedServer> => {
  // Refused before anything is made: two engines on one host would each take the other's PRs
  // (`createHostSlots`), and an engine that closes ends the downloads it was given.
  const slots = createHostSlots(
    servers.map((source) => ({
      descriptor: source.descriptor,
      // Called only once the server listens (`load`), when `shared` is there.
      make: (signal: AbortSignal) => source.make(signal, shared),
    })),
  );
  const downloaders = servers.flatMap(({ deepen }) => deepen ?? []);
  if (new Set(downloaders).size !== downloaders.length) {
    throw new Error("two hosts share their history downloads: each engine needs its own");
  }
  /** `SharedServices.logPrefix`. */
  const logPrefix = (host: string): string => (slots.names().length > 1 ? `${host}/` : "");
  /** `SharedServices.prLabel`. */
  const prLabel = (host: string, ref: PrRef): string => `${logPrefix(host)}${legacyKey(ref)}`;

  /** What the server has once lives in this scope; what is one host's, in its engine's own. */
  const serverScope = createDisposerScope();
  // A start that fails gives the caller no server to close: what is in here ends with it, and
  // what the caller gave does not.
  using unlessStarted = new DisposableStack();
  unlessStarted.defer(() => serverScope.dispose());
  mkdirSync(store.stateDir(), { recursive: true });
  loadWhitespaceMode();

  const dependencyInsight =
    explicitDependencyInsight ??
    createInsightService({
      outbound: createOutbound({
        fetch: globalThis.fetch,
        now: () => Date.now(),
        scope: serverScope,
      }),
      cache: createTtlCache({
        now: () => Date.now(),
        dir: join(cacheDir(), "dependencies"),
        scope: serverScope,
      }),
      now: () => Date.now(),
    });
  /** The package facts of the local providers that answer their own (`dependencyInsight`). */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: each provider's own insight service, made once
  const providerDependencyInsight = new Map<string, InsightService>();
  for (const [provider, registration] of providers) {
    const own = registration.dependencyInsight?.(serverScope);
    if (own) providerDependencyInsight.set(provider, own);
  }
  /** Where `change`'s package facts come from: its provider's own, else the public sources. */
  const dependencyInsightFor = (change: ChangeRef): InsightService =>
    (change.kind === "local" ? providerDependencyInsight.get(change.provider) : undefined) ??
    dependencyInsight;
  const eventBroker = explicitEventBroker ?? new EventBroker();
  if (!explicitEventBroker) unlessStarted.defer(() => eventBroker.close());
  // Publish through THIS server's broker rather than the module-level fan-out, so an
  // event never reaches a different server's clients. Several servers share one process
  // in the test suite, and cross-server bleed there is a debugging tax we have already paid.
  const highlightService = explicitHighlightService ?? new HighlightService({ scope: serverScope });
  const highlightSides = createHighlightSides(highlightService, undefined, {
    scope: serverScope,
  });
  // Move detection's symbol pre-pass reads outlines through the same
  // highlight service, at background priority, with bounded concurrency.
  const outlinesForMoves = createOutlinesForMoves({
    outline: highlightSides.outline,
  });
  const moveService =
    explicitMoveService ??
    new MoveService({
      publish: (event, change) => eventBroker.publishMoveIndexUpdated(change, event),
      outlinesFor: outlinesForMoves,
      outlineVersion: OUTLINE_VERSION,
      scope: serverScope,
    });
  const owners =
    explicitOwners ??
    createPrOwners({
      logName: (change) =>
        change.kind === "github" ? prLabel(change.host, change.ref) : changeName(change),
    });

  /**
   * The server's one provider decision (`createChangeDispatch`): every entry naming a change (a
   * route's path, a batch key, `?pr=`, a presence key, the launch target, an open) resolves it
   * here, before any identity is chosen, a lease taken or a session opened.
   */
  const changeDispatch = createChangeDispatch({ providers, hosts: slots });
  /** The operation ids this server's writes are sent under, for GitHub's PRs and local changes. */
  const operations = createChangeOperations({
    owners,
    scope: serverScope,
    unresolved: (ledger) => localChanges.needsRecovery(ledger),
  });
  // PR artifacts (spec §5.3): shared caches of successful provider data, loaded as the serving
  // account; the page store is byte-bounded across PRs.
  const artifacts = createArtifactService({ scope: serverScope });
  /** The handlers any provider's change is served through, one set for every change. */
  const services = createChangeServices({
    moves: moveService,
    highlight: highlightService,
    highlightSides,
    artifacts,
    insightFor: dependencyInsightFor,
    outlineFor: explicitOutlineFor,
    scope: serverScope,
  });
  const pageSecret = createPageSecret();
  const savedConversations = createSavedConversations({
    ...(ai?.now === undefined ? {} : { now: ai.now }),
    exclusively: async (change, use) => await owners.exclusively(change, use),
    setDown: (change) => aiConversations.setDown(change),
  });
  /** The changes this purr's windows have a tab of, by their locators. */
  const leasedChanges = (): string[] =>
    [...owners.leasedKeys()].flatMap((key) => {
      const locator = locatorOfKey(key);
      return locator === null ? [] : [locator];
    });
  const aiConversations = createAiConversations({
    features: ai?.features ?? [],
    answerer: (feature) => ai?.settings.answerer(feature) ?? null,
    provider: async (answerer) => (await ai?.settings.provider(answerer)) ?? null,
    whyNot: (provider) => (ai ? ai.settings.whyNot(provider) : "AI is not set up."),
    saved: savedConversations,
    changed: (change) => eventBroker.publishAiChanged({ locator: change }),
    isShown: (change) => leasedChanges().includes(change),
    ...(ai?.now === undefined ? {} : { now: ai.now }),
  });
  /** `change` is open here, or was until now: the week until its questions go has not begun. */
  const markOpen = async (change: string): Promise<boolean> => {
    try {
      await savedConversations.opened(change);
      return true;
    } catch (error) {
      console.error("purr: marking AI conversations as open failed:", traceOf(error));
      return false;
    }
  };
  const openChanges = createOpenChanges({
    saved: () => {
      const instance = uiStateStore.instanceKey(shell);
      return new Set(
        uiStateStore.tabLocators(uiStateStore.load(instance).sessions[instance] ?? {}),
      );
    },
    leased: leasedChanges,
    mark: markOpen,
    onClosed: (change) => aiConversations.closed(change),
  });
  /** Those open in any purr, or null: a list lost from the file is still known to its own purr. */
  const openAnywhere = (): ReadonlySet<string> | null => {
    const listed = uiStateStore.readOpenLocators();
    return listed === null ? null : new Set([...listed, ...openChanges.here()]);
  };
  const tidyConversations = async (): Promise<void> => {
    try {
      await openChanges.settle();
      await savedConversations.tidy(openAnywhere);
    } catch (error) {
      console.error("purr: tidying the saved AI conversations failed:", traceOf(error));
    }
  };
  const conversations = createChangeConversations(
    aiConversations,
    savedConversations,
    createAboutOf(artifacts),
  );
  const stopSweeping = owners.onRelease(() => conversations.sweep());
  unlessStarted.defer(stopSweeping);
  // What is still said about a change is saved before another purr may have it.
  const stopAiReleases = [
    owners.onReleasing((change) => aiConversations.releasing(locatorOf(change))),
    owners.beforeUnlock(async (change) => await aiConversations.release(locatorOf(change))),
    owners.onLeases(() => void openChanges.look()),
  ];
  for (const stop of stopAiReleases) unlessStarted.defer(stop);
  /** The changes local providers serve, which no account, identity or host takes part in. */
  const localChanges = createLocalChanges({
    providers,
    dispatch: changeDispatch,
    services,
    conversations,
    owners,
    operations,
    events: eventBroker,
    scope: serverScope,
    now,
  });

  const shared: SharedServices = {
    owners,
    events: eventBroker,
    services,
    conversations,
    moves: moveService,
    operations,
    storage,
    deepenerFor,
    localSubjects: Object.fromEntries(
      [...providers].map(([name, { viewer }]) => [name, viewer === undefined ? [] : [viewer]]),
    ),
    prLabel,
    logPrefix,
    launchChanged: () => launchChanged(),
  };
  // What a conversation reads is protected as what an open session does.
  const stopProtectingClones = storage?.addUser({
    host: "AI",
    protectedDirs: () => aiConversations.dirs(),
  });
  if (stopProtectingClones) unlessStarted.defer(stopProtectingClones);

  // Which paths serve each route, read by tests (`changeRoutesOf`). A
  // route with a neutral handler and a provider's own, or with none, is refused here, before the
  // server listens.
  const routeCensus = changeRouteCensus({
    neutral: services.handlers,
    github: GITHUB_ROUTE_TABLE,
    local: localChanges.handlers,
  });

  // A declared operation's route (`…/<provider>/<name>`) is told apart from every other change
  // route by its first segment, so no provider may be named as a change route's tail begins:
  // refused at startup, before the server listens. Read from the route table itself (and the
  // UI-state write, served before it).
  const routeHeads = new Set(
    [...Object.keys(CHANGE_ROUTES), "PUT ui-state"]
      .map((key) => key.slice(key.indexOf(" ") + 1).split("/")[0])
      .filter((head) => head !== undefined && !head.startsWith(":")),
  );
  for (const name of providers.keys()) {
    if (routeHeads.has(name)) {
      throw new Error(`a local provider cannot be named ${name}: PR routes begin with it`);
    }
  }

  /**
   * Serves a request on a change's path, the one entry for every change route of every provider,
   * once the change is classified and, for a local provider's, looked up (`parsePrPath`; one it
   * does not serve is answered by `serveRefused`). The route is found (`matchChangeRoute`), then
   * the change's provider serves it: the local changes, or the engine of the PR's host, once that
   * is ready. Each refuses a route the change is not served what it needs, admits the request and
   * dispatches it to its handler, the route's neutral one or its own. A route a provider's path
   * does not serve is answered as one that does not exist.
   */
  const serveChange = async (request: EngineRequest, id: ChangeId, tail: string): Promise<void> => {
    const { req, res, url } = request;
    const routed = matchChangeRoute(req.method, tail, providers);
    if (id.kind === "local") {
      // Not served on a local change: its session tells the client not to offer it.
      if (!routed) throw new UnservedOperationError(`${req.method} ${tail}`);
      return await localChanges.serve({ req, res, url, tail }, routed, id);
    }
    const engine = await slots.whenReady(id.host, request.abandoned);
    if (await engine.serve(request, id.ref, routed)) return;
    return await serveStatic(res, url.pathname, shell, shellPlatform);
  };

  /**
   * A request on a change no provider serves as named: answered as its refusal, unless it names a
   * registered local provider's change that provider no longer serves and its route reads only
   * the change's records (`ChangeRouteEntry.unserved`), which serves it.
   */
  const serveRefused = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    refusal: PrPathRefusal,
  ): Promise<void> => {
    const { unserved } = refusal;
    const routed =
      unserved === undefined ? null : matchChangeRoute(req.method, unserved.tail, providers);
    if (unserved !== undefined && routed && localChanges.handlers[routed.key]?.unserved) {
      return await localChanges.serveUnserved(
        { req, res, url, tail: unserved.tail },
        routed,
        unserved.address,
      );
    }
    const { status, code, error } = refusal.refused;
    return sendJson(res, status, { error, code });
  };

  // A launch target naming a locator is the dispatcher's, with no account: a local change opens
  // through its provider before listening; a GitHub locator is its host's, resolved as its
  // `owner/repo#number`; a refused one is the boot's launch error. Nothing is opened before
  // every provider's name is known to be servable (above): a refused registration fails startup
  // before any change is acquired, recovered or built.
  const nothing: Launch = { initial: null, target: null, error: null };
  let launch: Launch = {
    initial: initial ?? null,
    target: launchTarget ?? null,
    error: null,
    asked: asked ?? undefined,
  };
  if (launch.asked?.target !== undefined && locatorProvider(launch.asked.target.trim()) !== null) {
    launch = { ...launch, target: launch.asked.target, asked: undefined };
  }
  const only = slots.only();
  /** The host whose engine opens it: the one its locator names, else the only one. */
  let launchOn = only;
  let localInitial: LocalChangeId | null = null;
  const launchLocator =
    launch.target !== null && locatorProvider(launch.target.trim()) !== null
      ? await changeDispatch.resolveLocator(launch.target.trim())
      : null;
  if (launchLocator !== null && launch.target !== null) {
    if ("refused" in launchLocator) {
      const error = { target: launch.target, message: launchLocator.refused.error };
      launch = { ...launch, target: null, error };
    } else if (launchLocator.id.kind === "github") {
      launch = { ...launch, target: legacyKey(launchLocator.id.ref) };
      launchOn = launchLocator.id.host;
    } else {
      localInitial = launchLocator.id;
      launch = nothing;
    }
  }
  // A local change's failed pre-open is the tab's to report, as a deferred launch's is.
  const localSession = localInitial && (await localChanges.open(localInitial).catch(() => null));
  // Several hosts open no PR that names none of them, and say so: `initial` never does, and a
  // target that does has its engine.
  const unnamed =
    only === undefined &&
    (launch.initial !== null ||
      (launchOn === undefined &&
        (launch.target ?? launch.error ?? launch.asked?.target ?? null) !== null));
  /** What the page is told of a launch that is `unnamed`. */
  const unplaced = launch.error ?? {
    target: launchTargetLabel(
      launch.target ?? launch.asked?.target ?? (launch.initial ? legacyKey(launch.initial) : ""),
    ),
    message: "purr serves several servers, and this names none of them",
  };
  if (only === undefined) launch = { ...launch, initial: null, asked: undefined };
  localChanges.start();
  /** Whether nothing was asked for, so no server is waited for to say what came of it. */
  const nothingAsked =
    (launch.initial ?? launch.target ?? launch.error ?? launch.asked ?? null) === null;
  /** What came of the launch as a page is told it, as far as it is known now. */
  const launchOutcome = (): LaunchOutcomePayload => {
    if (localInitial !== null) {
      const ref = wireRefOrNull(localInitial, localChanges.describe(localInitial));
      return ref === null ? { kind: "none" } : { kind: "open", ref };
    }
    if (unnamed) return { kind: "failed", ...unplaced };
    if (nothingAsked || launchOn === undefined) return { kind: "none" };
    const state = slots.phaseOf(launchOn);
    if (state.phase === "loading") return { kind: "pending" };
    if (state.phase === "failed")
      return { kind: "host-failed", host: launchOn, error: state.error };
    return state.engine.launchOutcome();
  };
  /** The routes that say which server they are of. */
  const namedRoutes = createHostRoutes({
    slots,
    events: eventBroker,
    launch: launchOutcome,
    // As `Engine.boot`: with no background downloads, every clone really is eager.
    historyPolicy: () =>
      deepenerFor !== undefined || downloaders.length > 0 ? effectiveHistoryPolicy() : "eager",
    offers: () => localChanges.offers(),
  });
  /** `SharedServices.launchChanged`: whoever changed something has done so, told or not. */
  const launchChanged = (): void => {
    try {
      namedRoutes.changed();
    } catch (error) {
      console.error("purr: could not tell what came of the launch", error);
    }
  };
  /** What the app opens with: `engine`'s part, with the local changes and the one launched. */
  const boot = async (engine: Engine): Promise<BootPayload> => {
    const { initialPr, ...host } = await engine.boot();
    return {
      initialPr: localInitial
        ? wireRefOrNull(localInitial, localChanges.describe(localInitial))
        : initialPr,
      localChanges: await localChanges.offers(),
      ...host,
    };
  };
  /** Answers a request one host must, on a server of several, as naming none (`several-hosts`). */
  const refuseSeveral = (res: ServerResponse): void => sendJson(res, 501, severalHostsRefusal);
  /** A route only the only host answers, once it is ready: refused by name when there are several. */
  const ofOnlyHost =
    (routeOf: (engine: Engine) => RouteHandler): RouteHandler =>
    async (url, body, signal, req, res) => {
      const host = slots.only();
      if (host === undefined) return refuseSeveral(res);
      return await routeOf(await slots.whenReady(host, signal))(url, body, signal, req, res);
    };
  /** The routes one host answers. */
  const hostRoutes: Readonly<Record<string, RouteHandler>> = {
    "GET /api/boot": ofOnlyHost((engine) => () => boot(engine)),
    ...Object.fromEntries(
      HOST_ROUTES.map((key) => [key, ofOnlyHost((engine) => engine.hostRoute(key))]),
    ),
  };
  /** Every route that names no change in its path, by who answers it: the install, or one host. */
  const routes = joinRoutes(
    {
      ...createInstallRoutes({
        hosts: slots,
        dispatch: changeDispatch,
        localChanges,
        owners,
        events: eventBroker,
        storage,
        openChanges,
        mermaidFrame: createMermaidFrameDocument(mermaidFrameScript),
        shell,
        onThemeChange,
        now,
      }),
      ...createAiInstallRoutes({
        settings: ai?.settings,
        sweep: () => conversations.sweep(),
        conversations: aiConversations,
        saved: savedConversations,
        openChanges,
        events: eventBroker,
      }),
      ...namedRoutes.snapshots,
    },
    hostRoutes,
  );

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    /** The host the answer is of: its change's, else the only one. None speaks for several. */
    let answeringHost = slots.only();
    /** That host's engine, unless it is not ready. */
    const answering = (): Engine | undefined => {
      if (answeringHost === undefined) return undefined;
      const state = slots.phaseOf(answeringHost);
      return state.phase === "ready" ? state.engine : undefined;
    };
    // A PR route answers as its bound identity (spec §8.3); everything else as the default.
    let revision = (): string | undefined => answering()?.revision();
    // Stamped when the headers go out, unless the answer is no one account's.
    stampAccountRevision(res, () => revision());
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return sendJson(res, 400, { error: "bad request url" });
    }
    const secFetchSite =
      typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"] : undefined;
    if (
      !isSameOrigin(req.headers.origin, req.headers.host) ||
      isCrossSiteApiFetch(secFetchSite, url.pathname)
    ) {
      // Refused before anything is read: it names no account either.
      answerWithoutAccount(res);
      return sendJson(res, 403, { error: "cross-origin request rejected" });
    }
    // The global asset proxy is retired. Every form of it (no `pr`, a legacy or a locator
    // `pr`, an identity header alone) is refused here, before any account, context or lease is
    // read: images are minted per change (`…/asset-urls`) and redeemed under it (`…/asset/…`).
    if (url.pathname === RETIRED_ASSET_PROXY) {
      answerWithoutAccount(res);
      return sendJson(res, 410, {
        error: "the asset proxy is retired: images are read through their change",
        code: "retired",
      });
    }
    // The response's close, not the request's: that one closes once its body is read, while the
    // client still waits for its answer.
    const abandoned = requestSignal(res);
    const request: EngineRequest = {
      req,
      res,
      url,
      abandoned,
      stamp: (bound) => {
        revision = bound;
      },
    };
    // A server not served is refused before a body is read or anything is asked.
    const hostPath = parseHostPath(url.pathname, slots);
    if (hostPath !== null && "unserved" in hostPath) {
      answerWithoutAccount(res);
      const { unserved: host } = hostPath;
      return sendJson(res, 404, {
        error: `purr serves no server ${host}`,
        code: "unserved-host",
        host,
      });
    }
    if (hostPath !== null) answeringHost = hostPath.host;
    // A snapshot is of every account: it says each one's revision itself.
    if (
      Object.hasOwn(namedRoutes.snapshots, `${req.method} ${url.pathname}`) ||
      (hostPath !== null && namedRoutes.isSnapshot(req.method, hostPath.tail))
    ) {
      answerWithoutAccount(res);
    }
    // The body, read first for a route whose body names changes, so they are classified with
    // the rest.
    let earlyBody: { body: unknown } | { error: unknown } | null = null;
    const inputs = CHANGE_INPUTS[`${req.method} ${url.pathname}`];
    if (inputs?.body) {
      try {
        earlyBody = { body: await readBody(req) };
      } catch (error) {
        earlyBody = { error };
      }
    }
    // Every change the request names is classified first, with nothing awaited: its path, or the
    // inputs its route reads, validated by the route's own parsers (an input they refuse is left
    // to the route, which answers it). A request naming only local changes is answered without
    // the account: no revision stamp, no account read.
    const pathNamed = parsePrPath(url.pathname, changeDispatch);
    let localOnly: boolean[] = [];
    if (pathNamed !== null) localOnly = [!classifiedNeedsAccount(pathNamed)];
    else if (inputs && !(earlyBody && "error" in earlyBody)) {
      try {
        localOnly = inputs
          .texts(url, earlyBody?.body)
          .map((text) => servedWithoutAccount(changeDispatch, text));
      } catch {
        localOnly = [];
      }
    } else {
      // A UI-state bucket write names its change in the path, though no session serves it.
      try {
        const named = uiStatePrLocator(req.method, url.pathname);
        if (named !== null) localOnly = [servedWithoutAccount(changeDispatch, named)];
      } catch {
        localOnly = [];
      }
    }
    if (localOnly.length > 0 && localOnly.every(Boolean)) answerWithoutAccount(res);
    // Only a registered local provider's lookup is awaited. A lookup's or a local serve's failure
    // is answered as every route's error is, below.
    let earlyError: { error: unknown } | null = null;
    let prPath: PrPathMatch | PrPathRefusal | null = null;
    if (pathNamed && "lookup" in pathNamed) {
      try {
        prPath = await pathNamed.lookup();
      } catch (error) {
        earlyError = { error };
      }
    } else {
      prPath = pathNamed;
    }
    if (prPath && "refused" in prPath) return await serveRefused(req, res, url, prPath);
    if (prPath?.id.kind === "github") answeringHost = prPath.id.host;
    if (isGatedWrite(req.method, url.pathname, pathNamed !== null) && !speaksCurrentProtocol(req)) {
      const { status, code, error } = clientOutdatedRefusal;
      return sendJson(res, status, { error, code });
    }
    // Who answers is this computer's setting: signing in or out meanwhile costs no page its answer.
    const aiSettingsAsked = url.pathname.startsWith(GLOBAL_AI_ROUTES);
    if (aiSettingsAsked) answerWithoutAccount(res);
    // Every AI route, a change's or purr's own, answers only the pages purr opened.
    const asksAi =
      aiSettingsAsked || (prPath !== null && "tail" in prPath && prPath.tail.startsWith("ai/"));
    if (asksAi && !isSecret(req.headers[PAGE_SECRET_HEADER.toLowerCase()], pageSecret)) {
      const { status, code, message } = new AiRefusedError("ai-unknown-page");
      return sendJson(res, status, { error: message, code });
    }
    // Images on a surface that reads for no change are judged here, with no account read and
    // nothing minted (`accountFreeAssetUrl`).
    if (req.method === "POST" && GLOBAL_ASSET_URLS_PATH.test(url.pathname)) {
      answerWithoutAccount(res);
      let body: GlobalAssetUrlsBody;
      try {
        body = asGlobalAssetUrlsBody(await readBody(req));
      } catch (error) {
        return sendJson(res, 400, {
          error: error instanceof Error ? error.message : "invalid body",
          code: "invalid-body",
        });
      }
      const urls = body.urls.map((text) => accountFreeAssetUrl(text, req.headers.host));
      return sendJson<AssetUrlsPayload>(res, 200, { urls });
    }
    try {
      if (earlyError !== null) throw earlyError.error;
      // Every change route, whichever provider serves the change, enters here: the change was
      // classified (and a local one looked up) first, before anything chooses an identity, takes
      // a lease or registers an operation.
      if (prPath && "id" in prPath) {
        return await serveChange(request, prPath.id, prPath.tail);
      }
      const hasBody = ["POST", "PATCH", "PUT", "DELETE"].includes(req.method ?? "");
      let body: unknown = null;
      if (earlyBody && "error" in earlyBody) throw earlyBody.error;
      if (earlyBody) body = earlyBody.body;
      else if (hasBody) body = await readBody(req);
      if (
        hostPath !== null &&
        (await namedRoutes.serve(request, hostPath.host, hostPath.tail, body))
      ) {
        return;
      }
      const route = routes.get(`${req.method} ${url.pathname}`);
      if (route) {
        const result = await route(url, body, abandoned, req, res);
        if (res.headersSent || res.writableEnded) return;
        return sendJson(res, 200, result ?? { ok: true });
      }
      if (url.pathname.startsWith("/legal/")) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res
            .writeHead(405, {
              allow: "GET, HEAD",
              "content-type": "text/plain; charset=utf-8",
              "x-content-type-options": "nosniff",
            })
            .end("method not allowed");
          return;
        }
        const content = await resolveLegalFile(url.pathname.slice("/legal/".length), legalBase);
        if (content) {
          res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": String(content.byteLength),
            // Legal documents are shown as plain text, never sniffed into
            // anything else, and a newer app version's copies win.
            "x-content-type-options": "nosniff",
            "cache-control": "no-cache",
          });
          res.end(req.method === "HEAD" ? undefined : content);
          return;
        }
        if (url.pathname === "/legal/THIRD_PARTY_NOTICES.md") {
          const hint =
            "The third-party notices are generated by the desktop build: " +
            "bun run build:web && bun run build:desktop:server\n";
          res.writeHead(404, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": String(Buffer.byteLength(hint)),
            "x-content-type-options": "nosniff",
          });
          res.end(req.method === "HEAD" ? undefined : hint);
          return;
        }
        res.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(Buffer.byteLength("not found")),
          "x-content-type-options": "nosniff",
        });
        res.end(req.method === "HEAD" ? undefined : "not found");
        return;
      }
      if (isHostPattern(req.method, url.pathname)) {
        const host = slots.only();
        if (host === undefined) return refuseSeveral(res);
        const engine = await slots.whenReady(host, abandoned);
        if (await engine.servePattern(request, body)) return;
      }
      if (req.method === "PUT" && RETIRED_UI_STATE_PR_PATH.test(url.pathname)) {
        return sendJson(res, clientOutdatedRefusal.status, {
          error: clientOutdatedRefusal.error,
          code: clientOutdatedRefusal.code,
        });
      }
      const uiStateNamed = uiStatePrLocator(req.method, url.pathname);
      if (uiStateNamed !== null) {
        // Only a locator purr builds becomes a bucket key: the key is the client's handle on
        // the bucket, and a stray spelling would split one PR's state in two.
        const key = uiStateStore.prBucketKey(uiStateNamed);
        if (key === null) throw new BadRequest("invalid PR locator");
        const state = uiStateStore.load(uiStateStore.instanceKey(shell));
        const checked = asUiStatePatch(body);
        const result = uiStateStore.patchPr(state, key, checked.patch);
        uiStateStore.save(state);
        const payload: UiStatePrResult = {
          pr: result.bucket,
          ...rejectedKeys(checked.rejected, result.rejected),
        };
        return sendJson(res, 200, payload);
      }
      return await serveStatic(res, url.pathname, shell, shellPlatform);
    } catch (thrown) {
      // Its client hung up while it waited for a host: nobody reads an answer.
      if (abandoned.aborted && thrown === abandoned.reason) return;
      if (thrown instanceof HostFailedError) {
        const { code, host, message: error } = thrown;
        return sendJson(res, 503, { error, code, host });
      }
      if (thrown instanceof HostsClosedError) return sendJson(res, 503, { error: thrown.message });
      const answerer = answering();
      // A local provider's failure is answered as the error it raised, and is never GitHub's.
      const providerFailed = thrown instanceof LocalProviderError ? thrown : null;
      answerFailure(res, answeredError(providerFailed ? providerFailed.cause : thrown), {
        scope: routeScopeOf(req, url),
        isPr: false,
        // A request naming only local changes is answered with nothing of the account.
        account: ACCOUNT_FREE.has(res) ? null : (answerer?.errorAccount() ?? null),
        forgetClone: () => moveService.clearCache(),
        // A local provider's own failure names that provider, and takes nothing offline:
        // GitHub's connection, the outbox and its wording are not that provider's. Nor does one
        // that several hosts could have had: which connection failed is not known here.
        unreachable: (error) => {
          if (!providerFailed && answerer) return answerer.unreachable(error);
          const failed = providerFailed
            ? providerLabel(providers, providerFailed.provider)
            : "a server purr reads";
          return { error: `${failed} is unreachable`, code: PROVIDER_UNREACHABLE_CODE };
        },
        now,
      });
    }
  };
  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  // Intercept server.close to terminate any open SSE streams, poller timers, and in-flight
  // refreshes immediately. In Node.js, server.close() will not fire its callback or "close"
  // event while HTTP responses remain open, so closing active SSE streams allows server
  // shutdown to proceed immediately.
  const rawClose = server.close.bind(server);
  /** Aborts as the server closes: its launch is waited for no more. */
  const closing = new AbortController();
  /** Whether the launch failed, which ends the server. */
  let launchFailed = false;
  /** Ends everything, the event streams too where `endsEvents`. */
  const endServing = (endsEvents: boolean, callback?: (err?: Error) => void): Server => {
    closing.abort(new HostsClosedError());
    const conversationsClosed = aiConversations.close();
    // What is open now stays so until purr runs again, for all another one knows.
    // Those closed a moment ago, whose mark is not made yet, too.
    const marked = openChanges.settle();
    if (endsEvents) eventBroker.close();
    slots.close();
    endEach(slots, "stop", (engine) => engine.stop());
    void localChanges.close();
    // The PR locks go with the server, released before `callback` runs, so a
    // server started after it (a test's restart, another worktree) owns them.
    return rawClose((err) => {
      void Promise.all([conversationsClosed, marked, owners.closeAll()]).finally(() => {
        stopSweeping();
        if (stopProtectingClones) askGuarded("AI", "let go of its clones", stopProtectingClones);
        endEach(slots, "let go of its clones", (engine) => engine.detach());
        for (const stop of stopAiReleases) stop();
        callback?.(err);
      });
    });
  };
  server.close = (callback?: (err?: Error) => void): Server => {
    return endServing(true, callback);
  };

  // Never leak debounced viewed-sync timers or stale cache maps past the server
  // they were started for (tests close and discard many servers over a run).
  server.on("close", () => {
    endEach(slots, "close", (engine) => engine.close());
    serverScope.dispose();
    // What the caller gave outlives a launch that failed.
    if (!launchFailed) storage?.dispose();
    if (!launchFailed || explicitMoveService === undefined) void moveService.terminate();
    if (!launchFailed || explicitHighlightService === undefined) void highlightService.stop();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  unlessStarted.move();
  const serverAddress = server.address();
  if (serverAddress === null || typeof serverAddress === "string") {
    throw new Error("server.address() did not return an AddressInfo");
  }
  // Known before any PR is owned: a lock's file says where its owner listens.
  owners.setPort(serverAddress.port);

  const noLaunch: LaunchOpened = { session: null, refused: undefined, kept: false };
  /**
   * Begins an engine's work, once for each that is made: the launch's PR is opened first, then
   * what was left queued is sent, and the merges left unsettled are followed. The only host's
   * failure is the launch's; one of several has its own logged, and the rest of its work begun.
   */
  const beginWork = async (engine: Engine): Promise<LaunchOpened> => {
    const { host } = engine;
    const launched = engine.prepareLaunch(host === launchOn ? launch : nothing);
    if (only !== undefined) {
      const opened = await launched;
      engine.start();
      engine.listening();
      return opened;
    }
    const opened = await launched.catch((error: unknown): LaunchOpened => {
      console.error("purr: %s could not open the pull request asked for", host, error);
      const why = error instanceof Error ? error.message : String(error);
      return { ...noLaunch, refused: why };
    });
    askGuarded(host, "start its background work", () => engine.start());
    askGuarded(host, "follow its unsettled merges", () => engine.listening());
    return opened;
  };
  /** What came of the launch on the host it is for, whose work has begun. */
  let launchBegun: Promise<LaunchOpened> | undefined;
  slots.onChange((host) => {
    const state = slots.phaseOf(host);
    if (state.phase !== "ready") return;
    const begun = beginWork(state.engine);
    if (host === launchOn) launchBegun ??= begun;
    // The launch's is awaited below; no other of several rejects.
    begun.catch(() => {});
  });
  // After the work above has begun: the pages are told of a server that has taken the launch in.
  slots.onChange(() => namedRoutes.changed());

  /** Waits for the server the launch is on, or for any when it is on none, and tells its outcome. */
  const launchSettled = async (): Promise<LaunchOutcome> => {
    try {
      if (launchOn === undefined) {
        await Promise.any(slots.names().map((host) => slots.whenReady(host)));
      } else {
        await slots.whenReady(launchOn);
      }
    } catch (thrown) {
      // Where none of several could be started, the first one's failure stands for them all.
      const error: unknown = thrown instanceof AggregateError ? thrown.errors[0] : thrown;
      if (!(error instanceof HostFailedError)) throw error;
      // Nothing is served without the only host.
      if (only !== undefined) throw error.cause;
      if (localSession === null) {
        const { host, cause } = error;
        const why = cause instanceof Error ? cause.message : String(cause);
        return { kind: "host-failed", host, error: why };
      }
    }
    const { session, refused, kept } = (await launchBegun) ?? noLaunch;
    if (localSession) {
      const { repo, pr } = localSession;
      return { kind: "local", name: `${repo}#${pr.number}`, title: pr.title };
    }
    if (session && launchOn !== undefined) {
      const [owner = "", repo = ""] = session.repo.split("/");
      const { number, title } = session.pr;
      return { kind: "opened", ref: { owner, repo, number }, host: launchOn, title };
    }
    if (refused !== undefined) return { kind: "refused", error: refused };
    if (unnamed) {
      const several = "it serves several servers: open the pull request in the UI";
      return { kind: "refused", error: launch.error?.message ?? several };
    }
    return kept && launchOn !== undefined ? { kind: "sign-in", host: launchOn } : { kind: "none" };
  };
  const opened = (async (): Promise<LaunchOutcome> => {
    try {
      return await untilAborted(launchSettled(), closing.signal);
    } catch (error) {
      if (!closing.signal.aborted) {
        // The launch failed: everything is ended before that is told, but what the caller gave.
        launchFailed = true;
        await new Promise<void>((resolve) => {
          endServing(!explicitEventBroker, () => resolve());
          server.closeAllConnections();
        });
      }
      throw error;
    }
  })();
  // Told to whoever waits for it, who may not yet.
  opened.catch(() => {});
  serverPageSecrets.set(server, pageSecret);
  serverSlots.set(server, slots);
  serverChangeRoutes.set(server, routeCensus);
  // The merge-operation reconciler, service, and in-flight set ride along so tests can drive them.
  const riding = (name: "mergeOps" | "mergeService" | "mergesInFlight"): PropertyDescriptor => ({
    get: () => testHooksOf(server, undefined)?.[name],
  });
  // oxlint-disable-next-line no-unsafe-type-assertion -- the four properties just defined
  const purrServer = Object.defineProperties(server, {
    mergeOps: riding("mergeOps"),
    mergeService: riding("mergeService"),
    mergesInFlight: riding("mergesInFlight"),
    tidyConversations: { value: tidyConversations },
  }) as PurrServer;
  slots.load();
  return {
    server: purrServer,
    address: `http://127.0.0.1:${serverAddress.port}`,
    slots,
    opened,
  };
};
