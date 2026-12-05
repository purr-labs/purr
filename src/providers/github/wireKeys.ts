// Where the server's answers gain their wire keys: a PR ref its `locator`, an identity id its
// `identityKey`. Each payload that carries a ref or an identity id goes out through one of
// these, next to the field it already had, so the keys are added in one place per payload and
// built only by their owners (`prKeys.ts`, `identityKeys.ts`). A builder answers undefined for
// what no key can name; the field is then left out, and the payload goes out as it did before.

import type {
  BrowsePayload,
  PrActivityPayload,
  PrIdentitiesPayload,
  PrStack,
} from "@purr/api-types";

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

/** `GET /api/prs/browse`'s answer: each row located. */
export const browseWithKeys = (host: string, payload: BrowsePayload): BrowsePayload => ({
  ...payload,
  rows: payload.rows.map((row) => locatedRef(host, row)),
});
