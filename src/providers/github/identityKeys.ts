// The wire name of a GitHub identity: `github:<host>:<encoded userId>`. A bare user id means one user
// only on one host; the identity key names the provider and the host too, so a client can hold
// identities from several hosts apart. On disk, per-host files keep bare user ids: the key is
// built and read only where the wire meets the server.

import { isHeaderSafeId } from "@purr/api-types";

import { isValidHost, normalizeHost } from "../../account/hostProfile.ts";
import { GITHUB_PROVIDER } from "./prKeys.ts";

/**
 * `github:<host>:<encoded userId>`, the host normalized (`normalizeHost`: lowercase, a port kept)
 * and the user id percent-encoded (`encodeURIComponent`), so it holds no `:`.
 *
 * Total or absent: undefined, never a throw, for an identity no key can name (an invalid host, a
 * user id that does not encode, such as one holding a lone surrogate, or that is not
 * header-safe, or a key too long to travel in `X-Purr-Identity`). What it returns is exactly what `identityFromKey` reads back to the same host and
 * user id; a payload whose identity has none goes out without the field.
 */
export const identityKey = (host: string, userId: string): string | undefined => {
  try {
    const value = `${GITHUB_PROVIDER}:${normalizeHost(host)}:${encodeURIComponent(userId)}`;
    const back = identityFromKey(value);
    return back !== null && back.host === normalizeHost(host) && back.userId === userId
      ? value
      : undefined;
  } catch {
    return undefined;
  }
};

// The host is everything between the provider and the last `:`: a host may carry a port, and the
// encoded user id never holds `:`. So `ghe.example` with user `8443:abc` and `ghe.example:8443`
// with user `abc` have different keys.
const IDENTITY_KEY = /^github:(.+):([^:]+)$/;

/** What an identity key names: the host and the user id there. */
export interface KeyedIdentity {
  host: string;
  userId: string;
}

/** `encoded` decoded, or null unless it is exactly what `encodeURIComponent` makes of it. */
const decodedUserId = (encoded: string): string | null => {
  try {
    const userId = decodeURIComponent(encoded);
    return encodeURIComponent(userId) === encoded ? userId : null;
  } catch {
    return null;
  }
};

/**
 * The host and user id an identity key names, or null for anything `identityKey` would not have
 * built: a key that could not travel in `X-Purr-Identity` whole (`isHeaderSafeId`: at most 256
 * characters), another provider, a host spelled other than its normalized form, a user id
 * encoded other than `encodeURIComponent` encodes it, or one that is not header-safe itself.
 * Never throws.
 */
export const identityFromKey = (value: string): KeyedIdentity | null => {
  if (!isHeaderSafeId(value)) return null;
  const match = IDENTITY_KEY.exec(value);
  if (!match) return null;
  const [, host = "", encoded = ""] = match;
  if (!isValidHost(host) || normalizeHost(host) !== host) return null;
  const userId = decodedUserId(encoded);
  if (userId === null || !isHeaderSafeId(userId)) return null;
  return { host, userId };
};

/**
 * The user id a request names, for the server serving `host`, given as a bare user id or as an
 * identity key: `{ userId }`, or `{ refused }` with why. The value is used whole: nothing is cut
 * to fit.
 *
 * A value that is a stored user id (`isStored`) is that user id, even when it looks like a key:
 * a bare id is what every client sent before keys, so no stored id is ever read another way.
 * Otherwise a value that starts like a key must be this host's key; any other value is a bare
 * id, which the caller refuses if it is not stored.
 */
export const userIdOfNamed = (
  value: string,
  host: string,
  isStored: (userId: string) => boolean,
): { userId: string } | { refused: string } => {
  // Only a value that starts like a key needs telling apart from a stored id, so only it asks.
  if (!value.startsWith(`${GITHUB_PROVIDER}:`) || isStored(value)) return { userId: value };
  const named = identityFromKey(value);
  if (!named) return { refused: "invalid identity key" };
  if (named.host !== normalizeHost(host)) {
    return { refused: `the identity is on ${named.host}, not on the host this purr serves` };
  }
  return { userId: named.userId };
};
