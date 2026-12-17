import { ARTIFACT_VERSION_GONE_CODE, ARTIFACTS_UNAVAILABLE_CODE } from "@purr/api-types";

/** The provider cannot serve this PR's artifacts now (no such endpoint, feature, or access). */
export class ArtifactsUnavailableError extends Error {
  readonly code = ARTIFACTS_UNAVAILABLE_CODE;
  constructor(
    message = "This pull request's artifacts can't be read right now",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ArtifactsUnavailableError";
  }
}

/** The artifact version asked for no longer exists upstream. */
export class ArtifactVersionGoneError extends Error {
  readonly code = ARTIFACT_VERSION_GONE_CODE;
  constructor(message = "That artifact version is no longer available", options?: ErrorOptions) {
    super(message, options);
    this.name = "ArtifactVersionGoneError";
  }
}
