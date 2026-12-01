import { z } from "zod";

export const IP_ADDRESS = "IP_ADDRESS";
export const INTERNAL_HOST = "INTERNAL_HOST";

export type SentinelHost = typeof IP_ADDRESS | typeof INTERNAL_HOST;

const LABEL_PATTERN = /^[a-z0-9-]+$/;

export const isWireHost = (value: unknown): boolean => {
  if (value === IP_ADDRESS || value === INTERNAL_HOST) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  if (value.length === 0 || value.length > 253) {
    return false;
  }
  const labels = value.split(".");
  if (labels.length < 2) {
    return false;
  }
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) {
      return false;
    }
    if (label.startsWith("-") || label.endsWith("-")) {
      return false;
    }
    if (!LABEL_PATTERN.test(label)) {
      return false;
    }
  }
  return true;
};

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
// A version is at most this long, so the largest report stays under the endpoint's body cap.
const MAX_VERSION_LENGTH = 64;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// "other" so a platform outside the list is reported as such, never as a wrong one.
export const OS_ALLOWLIST = ["darwin", "linux", "win32", "freebsd", "openbsd", "other"] as const;
export const ARCH_ALLOWLIST = ["arm64", "x64", "ia32", "arm", "ppc64", "s390x", "other"] as const;

// Report grammar (identity list). The client builds it, the endpoint validates
// it, and both import this one definition (AGENTS.md section 5).

export const PROVIDERS = ["github"] as const;

/** The most identities one report names; the endpoint keeps the same number per install. */
export const MAX_REPORT_IDENTITIES = 8;

export const isGitHubLogin = (v: unknown): boolean => typeof v === "string" && GITHUB_LOGIN.test(v);

// GitHub's Enterprise Managed User names are `<IdP name>_<shortcode>`, the
// shortcode being 3 to 8 alphanumerics. Lower case only: the client lowercases.
const ENTERPRISE_SHORTCODE = /^[a-z0-9]{3,8}$/;

export const isEnterpriseShortcode = (v: unknown): boolean =>
  typeof v === "string" && ENTERPRISE_SHORTCODE.test(v);

/** The one host that carries a public handle or an EMU shortcode. */
export const GITHUB_HOST = "github.com";

export const usageIdentitySchema = z
  .object({
    provider: z.enum(PROVIDERS),
    host: z.string().refine(isWireHost),
    handle: z.string().regex(GITHUB_LOGIN).nullable(),
    company: z.string().regex(ENTERPRISE_SHORTCODE).nullable(),
  })
  .strict()
  // A public handle or an EMU shortcode exists only on github.com, and a
  // handle never travels with a company: an EMU user's name is never sent.
  .refine((e) => e.handle === null || (e.host === GITHUB_HOST && e.company === null))
  .refine((e) => e.company === null || e.host === GITHUB_HOST);

export const usageReportSchema = z
  .object({
    installId: z.uuid({ version: "v4" }),
    version: z.string().max(MAX_VERSION_LENGTH).regex(SEMVER),
    os: z.enum(OS_ALLOWLIST),
    arch: z.enum(ARCH_ALLOWLIST),
    identities: z.array(usageIdentitySchema).min(1).max(MAX_REPORT_IDENTITIES),
  })
  .strict();

export type UsageIdentity = z.infer<typeof usageIdentitySchema>;
export type UsageReport = z.infer<typeof usageReportSchema>;
