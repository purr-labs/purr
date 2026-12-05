// Where the server's answers gain their wire keys: a PR ref its `locator`, an identity id its
// `identityKey`. Each payload that carries a ref or an identity id goes out through one of
// these, next to the field it already had, so the keys are added in one place per payload and
// built only by their owners (`prKeys.ts`, `identityKeys.ts`). A builder answers undefined for
// what no key can name; the field is then left out, and the payload goes out as it did before.

import { locator, type PrKeyRef } from "./prKeys.ts";

/** `{ locator }`, or nothing when there is none. */
const locatorField = (value: string | undefined): { locator?: string } =>
  value === undefined ? {} : { locator: value };

/** `ref` with its locator on `host` added when it has one, every other field kept. */
export const locatedRef = <T extends PrKeyRef>(host: string, ref: T): T & { locator?: string } => ({
  ...ref,
  ...locatorField(locator(host, ref)),
});
