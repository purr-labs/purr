// One request on a change, from its route's admission to its answer: the steps every provider's
// path takes the same way, before any identity is chosen and before anything is opened.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  SNAPSHOT_BINDING_ROUTES,
  SNAPSHOT_BOUND_ROUTES,
  type ProviderCapabilities,
  type ProviderCapability,
} from "@purr/api-types";
import type { ChangeRouted, RouteSnapshot } from "./changeRoutes.ts";
import { readBody, sendJson } from "./http.ts";
import { UnsupportedCapabilityError } from "./providers/capabilities.ts";
import type { ChangeId } from "./providers/dispatch.ts";

/** One change request as the HTTP entry hands it on, its path's tail after the change's name. */
export interface ChangeRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  tail: string;
}

/** A request body read before its route is admitted, or why it could not be read. */
export type EarlyBody = { body: unknown } | { error: unknown };

/** The first of `needs` that `column` does not offer, if any. */
const missingCapability = (
  column: ProviderCapabilities,
  needs: readonly ProviderCapability[],
): ProviderCapability | undefined => needs.find((name) => !column[name]);

/**
 * Admits a request on `routed`, a route of change `id`, served `capabilities`: refused when the
 * change is not served what the route needs, or the request does not fit the change it names. It
 * answers the snapshot the request was made against.
 */
export const admitRoute = (
  url: URL,
  id: ChangeId,
  routed: ChangeRouted | null,
  capabilities: ProviderCapabilities,
): RouteSnapshot => {
  const missing = routed && missingCapability(capabilities, routed.meta.needs ?? []);
  if (missing) throw new UnsupportedCapabilityError(missing);
  routed?.meta.validate?.(id, routed.params);
  const asked =
    routed && SNAPSHOT_BINDING_ROUTES.has(routed.key) ? url.searchParams.get("snapshot") : null;
  return {
    asked,
    bound: routed && SNAPSHOT_BOUND_ROUTES.has(routed.key) ? asked : null,
  };
};

/**
 * What the body asks for is refused from the body alone, read first only where the change
 * lacks what it may ask for: null, with nothing read or awaited, everywhere else.
 */
export const readEarly = (
  req: IncomingMessage,
  routed: ChangeRouted | null,
  capabilities: ProviderCapabilities,
): Promise<EarlyBody> | null => {
  const bodyNeeds = routed?.meta.bodyNeeds;
  if (bodyNeeds === undefined || capabilities[bodyNeeds.capability]) return null;
  return (async () => {
    let early: EarlyBody;
    try {
      early = { body: await readBody(req) };
    } catch (error) {
      early = { error };
    }
    if ("body" in early && bodyNeeds.asked(early.body)) {
      throw new UnsupportedCapabilityError(bodyNeeds.capability);
    }
    return early;
  })();
};

/** A route's answer, unless it answered itself (a stream, bytes). */
export const answerRoute = (res: ServerResponse, answer: unknown): void => {
  if (res.headersSent || res.writableEnded) return;
  sendJson(res, 200, answer ?? { ok: true });
};
