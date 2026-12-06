// Builds the updater manifest (`latest.json`) the in-app updater reads. Pure
// and `node:`-free, so test/latestJson.test.ts can feed it made-up inputs; the
// file reading and the CLI live in package-desktop-release.ts.
//
// Platform keys are the updater plugin's `<os>-<arch>-<installer>` targets, and
// each asset name is what scripts/package-desktop-release.ts produces.

import { RELEASES_BASE_URL } from "../packages/constants/src/index.ts";
import { trimTrailingSlashes } from "../packages/github-refs/src/index.ts";

/** Updater platform key → the release asset that holds that platform's update. */
export const UPDATER_PLATFORMS = {
  "darwin-aarch64-app": (v: string) => `purr-${v}-darwin-arm64.app.tar.gz`,
  "linux-x86_64-appimage": (v: string) => `purr-${v}-linux-x64.AppImage`,
  "windows-x86_64-nsis": (v: string) => `purr-${v}-windows-x64-setup.exe`,
} as const;

/**
 * latest.json's bytes, a format contract: `version` is the first key, so it is
 * written as the line `  "version": "X.Y.Z",` (two-space indent, top level).
 * install.sh reads the version from exactly that line, without a JSON parser.
 */
export const serializeLatestJson = (manifest: LatestJson): string =>
  `${JSON.stringify(manifest, null, 2)}\n`;

export interface LatestJson {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
}

/**
 * `assets` lists the filenames present in the release directory; `signatures`
 * maps each asset filename to the full contents of its `.sig` file. Each
 * platform URL points at `<baseUrl>/v<version>/<asset>` on the public release
 * bucket (`RELEASES_BASE_URL` by default). Throws on a missing asset, missing
 * signature, or non-https base URL: a manifest that omits a platform would
 * silently strand its users.
 */
export const buildLatestJson = (input: {
  version: string;
  baseUrl?: string;
  notes?: string;
  assets: readonly string[];
  signatures: Readonly<Record<string, string>>;
  now: Date;
}): LatestJson => {
  const { version, assets, signatures, now } = input;
  const rawBase = trimTrailingSlashes((input.baseUrl ?? RELEASES_BASE_URL).trim());
  if (!rawBase.startsWith("https://") || rawBase.includes("@") || /\s/.test(rawBase)) {
    throw new Error(`release base URL must be an https:// origin without credentials: ${rawBase}`);
  }
  const assetSet = new Set(assets);
  const platforms: LatestJson["platforms"] = {};
  for (const [key, assetName] of Object.entries(UPDATER_PLATFORMS)) {
    const name = assetName(version);
    if (!assetSet.has(name)) {
      throw new Error(`release has no asset ${name} (needed for ${key})`);
    }
    const signature = signatures[name];
    if (signature === undefined || signature.trim() === "") {
      throw new Error(`no signature for ${name} (${name}.sig)`);
    }
    platforms[key] = {
      // The .sig file's text as Tauri wrote it (a base64 blob), minus any
      // trailing newline.
      signature: signature.trim(),
      url: `${rawBase}/v${version}/${name}`,
    };
  }
  return {
    version,
    notes: input.notes ?? `purr v${version}`,
    pub_date: now.toISOString(),
    platforms,
  };
};
