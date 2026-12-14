// Where the server's answers gain their wire keys: a PR ref its `locator`, an identity id its
// `identityKey`. Each payload that carries a ref or an identity id goes out through one of
// these, next to the field it already had, so the keys are added in one place per payload and
// built only by their owners (`prKeys.ts`, `identityKeys.ts`). A builder answers undefined for
// what no key can name; the field is then left out, and the payload goes out as it did before.

import type {
  AuthPayload,
  BrowsePayload,
  PrActingPayload,
  PrActivityPayload,
  PrIdentitiesPayload,
  PrStack,
} from "@purr/api-types";

import { identityKey } from "./identityKeys.ts";
import { locator, refFromLegacyKey, type PrKeyRef } from "./prKeys.ts";

/** `{ locator }`, or nothing when there is none. */
const locatorField = (value: string | undefined): { locator?: string } =>
  value === undefined ? {} : { locator: value };

/** `ref` with its locator on `host` added when it has one, every other field kept. */
export const locatedRef = <T extends PrKeyRef>(host: string, ref: T): T & { locator?: string } => ({
  ...ref,
  ...locatorField(locator(host, ref)),
});

/** A stack's layers, each with its locator: a layer is a PR in the repo of the PR `of`. */
const locatedLayers = (host: string, of: PrKeyRef, stack: PrStack): PrStack => ({
  ...stack,
  layers: stack.layers.map((layer) => ({
    ...layer,
    ...locatorField(locator(host, { owner: of.owner, repo: of.repo, number: layer.number })),
  })),
});

/** `GET /api/prs/identity`'s answer, each full stack's layers located. */
export const locatedIdentities = (
  host: string,
  payload: PrIdentitiesPayload,
): PrIdentitiesPayload => ({
  ...payload,
  identities: Object.fromEntries(
    Object.entries(payload.identities).map(([key, identity]) => {
      const of = refFromLegacyKey(key);
      return [
        key,
        of && identity.stack
          ? { ...identity, stack: locatedLayers(host, of, identity.stack) }
          : identity,
      ];
    }),
  ),
});

/** One `GET /api/activity` entry for `ref`, its full stack's layers located. */
export const locatedActivity = (
  host: string,
  ref: PrKeyRef,
  activity: PrActivityPayload,
): PrActivityPayload =>
  activity.stack && "layers" in activity.stack
    ? { ...activity, stack: locatedLayers(host, ref, activity.stack) }
    : activity;

/** `{ identityKey }`, or nothing when there is none. */
const identityKeyField = (value: string | undefined): { identityKey?: string } =>
  value === undefined ? {} : { identityKey: value };

/** `value` with the identity key of its `userId` on `host` added when it has one. */
export const keyedIdentity = <T extends { userId: string }>(
  host: string,
  value: T,
): T & { identityKey?: string } => ({
  ...value,
  ...identityKeyField(identityKey(host, value.userId)),
});

/**
 * `GET /api/prs/browse`'s answer: each row located, each source keyed. A row's `as` and `via`
 * stay bare: pages are merged by `as` on both sides (`mergeBrowsePages`), and a list of keys
 * beside it would fall out of step there.
 */
export const browseWithKeys = (host: string, payload: BrowsePayload): BrowsePayload => ({
  ...payload,
  rows: payload.rows.map((row) => locatedRef(host, row)),
  ...(payload.sources === undefined
    ? {}
    : { sources: payload.sources.map((source) => keyedIdentity(host, source)) }),
});

/** An auth answer (and so the boot's), each stored identity keyed. `you` holds logins: as given. */
export const authWithKeys = <T extends AuthPayload>(host: string, payload: T): T => ({
  ...payload,
  identities: payload.identities.map((identity) => keyedIdentity(host, identity)),
});

/**
 * `…/acting`'s answer: the bound identity, each choice, the remembered choice, each identity
 * needing authorising, and the identity a notice moved the tab off, each keyed.
 */
export const actingWithKeys = (host: string, payload: PrActingPayload): PrActingPayload => {
  const { notice, remembered, needsAuthorising } = payload;
  return {
    ...payload,
    ...(payload.userId === null
      ? { identityKey: null }
      : identityKeyField(identityKey(host, payload.userId))),
    notice: notice?.from == null ? notice : { ...notice, from: keyedIdentity(host, notice.from) },
    choices: payload.choices.map((choice) => keyedIdentity(host, choice)),
    ...(remembered == null ? {} : { remembered: keyedIdentity(host, remembered) }),
    ...(needsAuthorising === undefined
      ? {}
      : { needsAuthorising: needsAuthorising.map((entry) => keyedIdentity(host, entry)) }),
  };
};
