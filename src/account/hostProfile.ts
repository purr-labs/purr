import { canonicalWebOrigin, isTenantHost } from "@purr/github-refs";

export type HostProfile = {
  host: string;
  rest: string;
  graphql: string;
  uploads: string | null;
  web: string;
};

const VALID_HOST_PATTERN = /^[a-z0-9.-]+(:[0-9]+)?$/;

export const isValidHost = (raw: string): boolean => {
  const host = raw.trim().toLowerCase();
  if (!host || host === "." || host === ".." || host.includes("/") || host.includes("\\")) {
    return false;
  }
  return VALID_HOST_PATTERN.test(host);
};

export const validateHost = (raw: string): string => {
  const host = raw.trim().toLowerCase();
  if (!isValidHost(host)) {
    throw new Error(`invalid host: "${raw}"`);
  }
  return host.endsWith(".github.com") ? "github.com" : host;
};

/**
 * One spelling per GitHub host: lowercase, and `*.github.com` (www., api.,
 * gist.) is `github.com`, as in gh's `ghinstance.NormalizeHostname`
 * (cli/cli internal/ghinstance/host.go, v2.67.0). Unlike gh, `x.<t>.ghe.com`
 * is NOT folded into `<t>.ghe.com`: a multi-label `.ghe.com` host is treated
 * as GHES below, never as a tenant. A port is kept: it is part of the
 * destination a token is authorized for (spec §4.2).
 */
export const normalizeHost = (raw: string): string => validateHost(raw);

/**
 * Whether two host names, as `normalizeHost` spells them, are one server's: `corp.example` and
 * `corp.example:443` have one web origin, `corp.example:8443` another. The one rule for which
 * server a remote, a page or an engine is on. What is stored is keyed by the name as it is.
 */
export const isSameServer = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (!isValidHost(a) || !isValidHost(b)) return false;
  const origin = canonicalWebOrigin(`https://${a}`);
  return origin !== null && origin === canonicalWebOrigin(`https://${b}`);
};

// Based on GitHub CLI (cli/cli internal/ghinstance/host.go, v2.67.0).
// The one-label tenant rule (parts.length === 3) is purr's deliberate tightening of
// gh's suffix check to prevent multi-label subdomains (e.g. a.b.ghe.com) from matching
// the tenant profile.
export const hostProfile = (host: string): HostProfile => {
  const normalized = normalizeHost(host);

  if (normalized === "github.com") {
    return {
      host: normalized,
      rest: "https://api.github.com",
      graphql: "https://api.github.com/graphql",
      uploads: "https://uploads.github.com",
      web: "https://github.com",
    };
  }

  if (isTenantHost(normalized)) {
    return {
      host: normalized,
      rest: `https://api.${normalized}`,
      graphql: `https://api.${normalized}/graphql`,
      uploads: `https://uploads.${normalized}`,
      web: `https://${normalized}`,
    };
  }

  // GHES
  return {
    host: normalized,
    rest: `https://${normalized}/api/v3`,
    graphql: `https://${normalized}/api/graphql`,
    uploads: null,
    web: `https://${normalized}`,
  };
};
