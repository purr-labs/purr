// The accounts of every server, as the views that show several of them read them. Pure: the held
// servers are read in `queries/hosts.ts`, and handed to repeated rows by `AccountsContext`.

import type { AuthPayload, IdentityPayload, ProviderCapabilities } from "@purr/api-types";
import { PROVIDER_CAPABILITY_NAMES } from "@purr/api-types";

import type { HeldHosts } from "./hostRevisions.ts";
import { youOf, type YouByHost } from "./you.ts";

/** One stored account, of whichever server. */
export interface StoredIdentity extends IdentityPayload {
  readonly host: string;
  /** Its login as it is shown: naming its server when another server has the same login. */
  readonly shownLogin: string;
}

/** One server's accounts, as it last said them; null until it first does. */
export interface HostAccounts {
  readonly host: string;
  /** Its web origin; undefined while it isn't known. */
  readonly webOrigin: string | undefined;
  readonly auth: AuthPayload | null;
}

export interface Accounts {
  /** Every server listed, in order. */
  readonly hosts: readonly HostAccounts[];
  /** Every server's stored accounts, in order. */
  readonly identities: readonly StoredIdentity[];
  /** Who counts as you on each server. */
  readonly you: YouByHost;
}

/** `login` with its server's name, where the login alone doesn't say whose it is. */
export const loginOn = (login: string, host: string): string => `${login} on ${host}`;

/**
 * Every server's accounts. Of several, one that isn't up still has its origin, so what is on it
 * keeps its links and what is on none is told apart; the only one says its own with its accounts,
 * and this is null until then.
 */
export const accountsOf = (held: Pick<HeldHosts, "hosts">): Accounts | null => {
  if (held.hosts.length < 2 && held.hosts.every(({ auth }) => auth === null)) return null;
  const hosts = held.hosts.map(({ entry, auth }) => ({
    host: entry.host,
    webOrigin: auth?.webOrigin ?? entry.webOrigin ?? undefined,
    auth,
  }));
  const all = hosts.flatMap(({ host, auth }) =>
    (auth?.identities ?? []).map((identity) => ({ ...identity, host })),
  );
  const elsewhere = ({ host, login }: { host: string; login: string }): boolean =>
    all.some((other) => other.host !== host && other.login.toLowerCase() === login.toLowerCase());
  const identities = all.map((identity) => ({
    ...identity,
    shownLogin: elsewhere(identity) ? loginOn(identity.login, identity.host) : identity.login,
  }));
  const you = hosts.map(({ host, auth }) => ({
    host,
    you: youOf(auth ?? undefined, auth?.login ?? null),
  }));
  return { hosts, identities, you };
};

/** `login` of a stored account as it is shown (`StoredIdentity.shownLogin`). */
export const shownLoginOf = (
  identities: readonly StoredIdentity[],
  identityKey: string,
  login: string,
): string => {
  const stored = identities.find((identity) => identity.identityKey === identityKey);
  return stored !== undefined && stored.shownLogin !== stored.login
    ? loginOn(login, stored.host)
    : login;
};

/** The server a stored account is on: the only one, or the one that lists it. */
export const hostOfIdentity = (
  accounts: Accounts | null | undefined,
  identityKey: string,
): string | undefined =>
  accounts?.hosts.length === 1
    ? accounts.hosts[0]?.host
    : accounts?.identities.find((identity) => identity.identityKey === identityKey)?.host;

/** The server something is on, by the rule of `hostNamed`. */
const hostOn = (
  accounts: Accounts | null | undefined,
  host: string | undefined,
): HostAccounts | undefined => {
  const hosts = accounts?.hosts ?? [];
  if (host === undefined) return hosts.length === 1 ? hosts[0] : undefined;
  return hosts.find((entry) => entry.host === host);
};

/** The accounts of the server something is on (`hostNamed`); undefined while they aren't known. */
export const accountsOn = (
  accounts: Accounts | null | undefined,
  host: string | undefined,
): AuthPayload | undefined => hostOn(accounts, host)?.auth ?? undefined;

/** The web origin of the server something is on (`hostNamed`); undefined while it isn't known. */
export const originOn = (
  accounts: Accounts | null | undefined,
  host: string | undefined,
): string | undefined => hostOn(accounts, host)?.webOrigin;

/**
 * The server the read scope of a PR that names `host` names: none while there is only that one. A
 * PR learns its server as it opens, and with one that is no change of scope, so what reads the
 * scope doesn't render for it.
 */
export const scopeHostOf = (
  accounts: Accounts | null,
  host: string | undefined,
): string | undefined =>
  accounts === null || (accounts.hosts.length === 1 && accounts.hosts[0]?.host === host)
    ? undefined
    : host;

/** Every server's web origin, undefined while it isn't known. */
export const originsOf = (accounts: Accounts | null | undefined): readonly (string | undefined)[] =>
  accounts?.hosts.map(({ webOrigin }) => webOrigin) ?? [];

/**
 * Whether two or more accounts can act, over all servers: a server says so of its own (`you`),
 * and accounts of two servers never stand for each other.
 */
export const severalCanAct = (accounts: Accounts | null | undefined): boolean => {
  if (accounts == null) return false;
  if (accounts.hosts.some(({ auth }) => auth?.you !== undefined)) return true;
  const able = accounts.identities.filter(({ status }) => status !== "needs-sign-in");
  return new Set(able.map(({ host }) => host)).size > 1;
};

/** What a view of no change offers: what any server's provider has. */
export const offeredAnywhere = (
  accounts: Accounts | null | undefined,
): ProviderCapabilities | undefined => {
  const columns = (accounts?.hosts ?? []).flatMap(({ auth }) => (auth ? [auth.capabilities] : []));
  const [first, ...rest] = columns;
  if (first === undefined || rest.length === 0) return first;
  const offered = { ...first };
  for (const name of PROVIDER_CAPABILITY_NAMES) {
    offered[name] = columns.some((column) => column[name]);
  }
  return offered;
};
