/** The GitHub repository slug for purr. */
export const PURR_REPO_SLUG = "purr-labs/purr";

/** The GitHub repository URL for purr. */
export const PURR_REPO_URL = `https://github.com/${PURR_REPO_SLUG}`;

/** The URL to the privacy policy document in the repository. */
export const PRIVACY_URL = `${PURR_REPO_URL}/blob/main/PRIVACY.md`;

/** The OAuth client ID for purr's GitHub OAuth application. */
export const PURR_OAUTH_CLIENT_ID = "Ov23liPZBJyhpjVaQzJd";

/** GitHub's OAuth device code authorization endpoint. */
export const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";

/** GitHub's OAuth access token endpoint. */
export const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";

/** Where the user enters the device verification code. */
export const GITHUB_DEVICE_VERIFICATION_URL = "https://github.com/login/device";

/**
 * The one path the usage endpoint answers. Distinct (the free plan's single
 * rate-limit rule matches by path across the whole zone) and versioned, so an
 * incompatible payload can get a v2 beside it while old clients keep v1.
 */
export const USAGE_PATH = "/usage/v1";

/** Where the daily usage report goes. Permanent: every shipped client keeps it. */
export const USAGE_ENDPOINT = `https://usage.purr-labs.com${USAGE_PATH}`;

/**
 * Public Cloudflare R2 custom domain hosting Purr desktop releases, installer
 * scripts (`install.sh`, `install.ps1`) and `latest.json`.
 */
export const RELEASES_BASE_URL = "https://releases.purr-labs.com";

/** Authoritative IANA top-level domain list URL. */
export const IANA_TLD_LIST_URL = "https://data.iana.org/TLD/tlds-alpha-by-domain.txt";

/**
 * Whether `version` is a version purr releases: stable `X.Y.Z`, numbers
 * without leading zeros and no larger than `Number.MAX_SAFE_INTEGER` (as
 * semver requires), no prerelease and no build metadata. A release's tag is
 * `v` plus this. Shared by the release scripts and the site worker.
 */
export const isReleaseVersion = (version: string): boolean =>
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
  version.split(".").every((part) => Number.isSafeInteger(Number(part)));
