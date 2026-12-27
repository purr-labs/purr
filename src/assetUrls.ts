// What an image URL in a change's text is, judged before anything loads it: the parts of that
// judgement that need no account, and the body of the routes that ask for it.

import {
  MAX_ASSET_URLS,
  type AssetUrlDisposition,
  type AssetUrlsBody,
  type ContentSource,
} from "@purr/api-types";
import { assetEntry } from "@purr/github-refs";
import { isRecord } from "./routeReads.ts";
import { BadRequest } from "./scope.ts";

/**
 * Whether `hostname` is one of the addresses that actually mean "this
 * machine, over loopback" — `localhost`, `127.0.0.0/8`, or `::1`.
 */
export const isLoopbackHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(lower);
};

const effectivePort = (u: URL): string => u.port || (u.protocol === "https:" ? "443" : "80");

const isRequestOrigin = (target: URL, hostHeader: string | undefined): boolean => {
  if (!hostHeader) return true;
  let serverUrl: URL;
  try {
    serverUrl = new URL(`http://${hostHeader}`);
  } catch {
    return true;
  }
  const sameHost =
    target.hostname.toLowerCase() === serverUrl.hostname.toLowerCase() ||
    (isLoopbackHostname(target.hostname) && isLoopbackHostname(serverUrl.hostname));
  return sameHost && effectivePort(target) === effectivePort(serverUrl);
};

export const classifyAssetUrl = (
  text: string,
  hostHeader: string | undefined,
  mint?: (target: URL) => string | null,
): AssetUrlDisposition => {
  let target: URL;
  try {
    target = new URL(text);
  } catch {
    return { kind: "blocked" };
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return { kind: "blocked" };
  }
  // A user name or password in an image URL is a credential sent to whoever serves it.
  if (target.username !== "" || target.password !== "" || isRequestOrigin(target, hostHeader)) {
    return { kind: "blocked" };
  }
  const minted = mint?.(target) ?? null;
  if (minted !== null) return { kind: "minted", url: minted };
  return { kind: "held", host: target.hostname };
};

/**
 * An image URL judged with no account (a local change, or a surface that reads for no change):
 * `direct` for GitHub's public user content, which any change loads as written with no token
 * (`assetEntry` sends it none). An asset read with an account's token (an attachment, judged for
 * its own host as a change on that host would) is `blocked`: there is no identity to read it as,
 * and none is chosen. Any other image is `held` for the reader's own Load.
 */
export const accountFreeAssetUrl = (
  text: string,
  hostHeader: string | undefined,
): AssetUrlDisposition => {
  const judged = classifyAssetUrl(text, hostHeader);
  if (judged.kind !== "held") return judged;
  const target = new URL(text);
  const entry = assetEntry(target, target.hostname);
  if (entry === null) return judged;
  return entry.sendToken ? { kind: "blocked" } : { kind: "direct" };
};

/** `POST …/asset-urls`' body: the binding incarnation and at most `MAX_ASSET_URLS` URLs. */
export const asAssetUrlsBody = (body: unknown): AssetUrlsBody => {
  if (
    !isRecord(body) ||
    typeof body.incarnation !== "string" ||
    !Array.isArray(body.urls) ||
    !body.urls.every((url): url is string => typeof url === "string")
  ) {
    throw new BadRequest("expected { incarnation: string, urls: string[] }", "invalid-body");
  }
  if (body.urls.length > MAX_ASSET_URLS) {
    throw new BadRequest(`at most ${MAX_ASSET_URLS} urls`, "invalid-body");
  }
  // Anything but exactly "published" is unpublished: never sent to GitHub to render.
  const source: ContentSource = body.source === "published" ? "published" : "unpublished";
  return { incarnation: body.incarnation, urls: body.urls, source };
};
