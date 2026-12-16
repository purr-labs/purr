// What each provider supports: one column per provider, looked up by host. The server is the
// only place this is decided; the client reads the answer from the session and auth payloads.

import {
  UNSUPPORTED_CODE,
  type ProviderCapabilities,
  type ProviderCapability,
} from "@purr/api-types";

/** GitHub's column. */
const GITHUB: ProviderCapabilities = {
  reviewedFiles: true,
  merge: true,
  batchedReview: true,
  mergeQueue: true,
  autoMerge: true,
  nativeStacks: true,
  ciAnnotations: true,
  reactions: true,
  updateFromBase: true,
  draftState: true,
  draftEdits: true,
  closeReopen: true,
  attachments: true,
  reviewRequests: true,
  assignees: true,
  reviewEdits: true,
  commitChecks: true,
  people: true,
  artifacts: true,
};

/**
 * One column per provider. Each declares every capability, true or false: the annotation makes
 * a missing or unknown name a type error, and a test checks the same at run time.
 */
export const PROVIDER_COLUMNS = { github: GITHUB } as const satisfies Record<
  string,
  ProviderCapabilities
>;

/** Every capability false: what a session built without a provider can act on. */
export const NO_CAPABILITIES: ProviderCapabilities = {
  reviewedFiles: false,
  merge: false,
  batchedReview: false,
  mergeQueue: false,
  autoMerge: false,
  nativeStacks: false,
  ciAnnotations: false,
  reactions: false,
  updateFromBase: false,
  draftState: false,
  draftEdits: false,
  closeReopen: false,
  attachments: false,
  reviewRequests: false,
  assignees: false,
  reviewEdits: false,
  commitChecks: false,
  people: false,
  artifacts: false,
};

/** Where a server looks capabilities up: by host, which names its provider and so its column. */
export type CapabilitySource = (host: string) => ProviderCapabilities;

/**
 * The providers' own columns. Every host is a GitHub host today, so every host gets GitHub's
 * column. Tests inject another source through the server's dependencies; there is no
 * production override.
 */
export const providerCapabilities: CapabilitySource = () => PROVIDER_COLUMNS.github;

/** A route for a feature its PR's provider does not offer: 404 `unsupported`, before any work. */
export class UnsupportedCapabilityError extends Error {
  readonly code = UNSUPPORTED_CODE;
  readonly capability: ProviderCapability;
  constructor(capability: ProviderCapability) {
    super(`this provider does not support ${capability}`);
    this.capability = capability;
  }
}

/**
 * A route its PR's provider does not serve: an operation that is not a capability of any column
 * (it is the provider's own, and this provider has none yet). 404 `unsupported`, before any work.
 */
export class UnservedOperationError extends Error {
  readonly code = UNSUPPORTED_CODE;
  constructor(operation: string) {
    super(`this provider does not serve ${operation}`);
  }
}

/** Refuses with `UnsupportedCapabilityError` unless `capability` is on. */
export const requireCapability = (
  capabilities: ProviderCapabilities,
  capability: ProviderCapability,
): void => {
  if (!capabilities[capability]) throw new UnsupportedCapabilityError(capability);
};
