// The routes that say which server they are of. `/api/hosts/<host>/…` reaches the one server its
// path names; `GET /api/launch` and `GET /api/hosts` say how every server is now. Those two wait
// for no server and for nothing of GitHub's, so a page has them while a server is still loading.

import type {
  HistoryPolicy,
  HostEntry,
  HostsPayload,
  LaunchOutcomePayload,
  LaunchPayload,
  LocalChangeOfferPayload,
} from "@purr/api-types";

import { isValidHost, normalizeHost } from "./account/hostProfile.ts";
import type { Engine, EngineRequest } from "./engine.ts";
import { BOOT_ID, type EventBroker } from "./events.ts";
import { hostRouteKey, isHostPattern } from "./hostRouteTable.ts";
import type { HostSlots } from "./hostSlots.ts";
import { sendJson, type RouteHandler } from "./http.ts";
import { namedRepoScope } from "./scopes.ts";

/** What a path under `/api/hosts/` names. */
export type HostPath =
  /** A server purr serves, by its own name, and what follows it: null when nothing does. */
  | { readonly host: string; readonly tail: string | null }
  /** One it does not, as the path spells it: only ever said back, in the refusal. */
  | { readonly unserved: string };

const HOST_PATH = /^\/api\/hosts\/([^/]+)(?:\/(.*))?$/;

/** `segment` decoded, or as it is when it isn't well encoded: then it names no server either. */
const decoded = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * The server `pathname` names, or null when it is under none. What the browser sends only picks
 * one of the names purr is configured with, and goes no further: that name is used from there on.
 */
export const parseHostPath = (
  pathname: string,
  slots: Pick<HostSlots, "serves">,
): HostPath | null => {
  const [, segment, tail] = HOST_PATH.exec(pathname) ?? [];
  if (segment === undefined) return null;
  const named = decoded(segment);
  return isValidHost(named) && slots.serves(named)
    ? { host: normalizeHost(named), tail: tail ?? null }
    : { unserved: named };
};

/** What the snapshots are made of beside the servers. */
export interface HostRoutesDeps {
  readonly slots: HostSlots<Engine>;
  readonly events: Pick<EventBroker, "publishHostsChanged">;
  /** What came of the launch, as far as it is known now. */
  readonly launch: () => LaunchOutcomePayload;
  readonly historyPolicy: () => HistoryPolicy;
  /** The local changes offered, which a provider may take its time to list. */
  readonly offers: () => Promise<LocalChangeOfferPayload[]>;
}

export interface HostRoutes {
  /** The two snapshots of every server, by method and path. */
  readonly snapshots: Readonly<Record<string, RouteHandler>>;
  /**
   * Whether `method` on what follows a server's name is a snapshot: its answer is no one
   * account's, for it says each account's revision itself.
   */
  isSnapshot(method: string | undefined, tail: string | null): boolean;
  /**
   * Answers a request on `host`, a server purr serves. False, with nothing sent, when no route
   * has that path. A route of the server's own waits for it, and rejects as `whenReady` does.
   */
  serve(request: EngineRequest, host: string, tail: string | null, body: unknown): Promise<boolean>;
  /**
   * Tells the pages when a server's phase, what came of the launch or the repository purr was
   * started in is another than was last told. Safe to call when nothing changed.
   */
  changed(): void;
}

export const createHostRoutes = ({
  slots,
  events,
  launch,
  historyPolicy,
  offers,
}: HostRoutesDeps): HostRoutes => {
  const entryOf = (host: string): HostEntry => {
    const { webOrigin, capabilities } = slots.descriptor(host);
    const phase = slots.phaseOf(host);
    if (phase.phase !== "ready") return { host, webOrigin, capabilities, state: phase };
    const { auth, connectivity } = phase.engine.snapshot();
    return { host, webOrigin, capabilities, state: { phase: "ready", auth, connectivity } };
  };

  /** The one server ready whose repository purr was started in; null when two say it is theirs. */
  const currentRepo = (): LaunchPayload["currentRepo"] => {
    const found = slots.ready().flatMap((engine) => {
      const nameWithOwner = engine.startedIn();
      if (nameWithOwner === null) return [];
      const { host } = engine;
      const scope = namedRepoScope(host, nameWithOwner, { several: slots.only() === undefined });
      return [{ host, nameWithOwner, scope }];
    });
    return found.length === 1 ? (found[0] ?? null) : null;
  };

  // A snapshot's number is raised by comparing what it shows with what the last one showed, not
  // by whoever changes something: the queued comments counted on disk, the settings another purr
  // writes and a sign-in code tell nobody when they change. So no change can be missed, and since
  // both are taken in one go, a number is never newer than what it is sent with.
  let seq = 0;
  let shown = "";
  const taken = (): Omit<LaunchPayload, "localChanges"> => {
    const now = {
      hosts: slots.names().map(entryOf),
      launch: launch(),
      currentRepo: currentRepo(),
      historyPolicy: historyPolicy(),
    };
    const text = JSON.stringify(now);
    if (text !== shown) {
      shown = text;
      seq += 1;
    }
    return { bootId: BOOT_ID, seq, ...now };
  };
  /** How one server is, numbered as the snapshot of them all is. */
  const only = (host: string): HostsPayload => {
    const { bootId, seq: number, hosts } = taken();
    return { bootId, seq: number, hosts: hosts.filter((entry) => entry.host === host) };
  };

  let told = "";
  const changed = (): void => {
    const phases = slots.names().map((host) => slots.phaseOf(host).phase);
    const now = JSON.stringify([phases, launch(), currentRepo()]);
    if (now === told) return;
    told = now;
    events.publishHostsChanged();
  };

  const isSnapshot = (method: string | undefined, tail: string | null): boolean =>
    (method === "GET" && tail === null) || (method === "POST" && tail === "retry");

  return {
    snapshots: {
      "GET /api/launch": async (): Promise<LaunchPayload> => {
        // Only for a page: a server nobody looks at asks GitHub nothing.
        for (const engine of slots.ready()) engine.lookUpForPage();
        const now = taken();
        return { ...now, localChanges: await offers() };
      },

      "GET /api/hosts": (): HostsPayload => {
        const { bootId, seq: number, hosts } = taken();
        return { bootId, seq: number, hosts };
      },
    },
    isSnapshot,
    serve: async (request, host, tail, body) => {
      const { req, res, url, abandoned } = request;
      if (isSnapshot(req.method, tail)) {
        if (tail === "retry") {
          const { phase } = slots.phaseOf(host);
          if (phase !== "failed") {
            sendJson(res, 409, {
              error: `${host} is ${phase}: only a server that failed is tried again`,
              code: "not-failed",
            });
            return true;
          }
          slots.retry(host);
        }
        sendJson(res, 200, only(host));
        return true;
      }
      if (tail === null) return false;
      const key = hostRouteKey(req.method, tail);
      if (key === null && !isHostPattern(req.method, tail)) return false;
      const engine = await slots.whenReady(host, abandoned);
      if (key === null) return await engine.servePattern(request, tail, body);
      await engine.hostRoute(key)(url, body, abandoned, req, res);
      return true;
    },
    changed,
  };
};
