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
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// "other" so a platform outside the list is reported as such, never as a wrong one.
export const OS_ALLOWLIST = ["darwin", "linux", "win32", "freebsd", "openbsd", "other"] as const;
export const ARCH_ALLOWLIST = ["arm64", "x64", "ia32", "arm", "ppc64", "s390x", "other"] as const;

export const usagePingSchema = z
  .object({
    installId: z.uuid({ version: "v4" }),
    login: z.string().regex(GITHUB_LOGIN).nullable(),
    host: z.string().refine(isWireHost),
    version: z.string().regex(SEMVER),
    os: z.enum(OS_ALLOWLIST),
    arch: z.enum(ARCH_ALLOWLIST),
  })
  .strict();

export type UsagePing = z.infer<typeof usagePingSchema>;
