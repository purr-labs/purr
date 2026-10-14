// Builds the updater manifest (`latest.json`) the in-app updater reads. Pure
// and `node:`-free, so test/latestJson.test.ts can feed it made-up inputs; the
// file reading and the CLI live in package-desktop-release.ts.
//
// Platform keys are the updater plugin's `<os>-<arch>-<installer>` targets, and
// each asset name is what scripts/package-desktop-release.ts produces.

/** Updater platform key → the release asset that holds that platform's update. */
export const UPDATER_PLATFORMS = {
  "darwin-aarch64-app": (v: string) => `purr-${v}-darwin-arm64.app.tar.gz`,
  "linux-x86_64-appimage": (v: string) => `purr-${v}-linux-x64.AppImage`,
  "windows-x86_64-nsis": (v: string) => `purr-${v}-windows-x64-setup.exe`,
} as const;

export interface ReleaseAsset {
  name: string;
  id: number;
}

export interface LatestJson {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
}

/**
 * `assets` is the release's asset list (name and numeric id, as `gh api
 * repos/<repo>/releases/<id>/assets` returns it); `signatures` maps an asset
 * name to the full contents of its `.sig` file. Each url is the release-asset
 * API URL (`/releases/assets/<id>`), which the app requests with
 * `Accept: application/octet-stream` (and a token while the repo is private);
 * a browser_download_url would not work for a private repo. Throws on a
 * missing asset or signature: a manifest that omits a platform would silently
 * strand its users.
 */
export const buildLatestJson = (input: {
  version: string;
  repo: string;
  assets: readonly ReleaseAsset[];
  signatures: Readonly<Record<string, string>>;
  now: Date;
}): LatestJson => {
  const { version, repo, assets, signatures, now } = input;
  const platforms: LatestJson["platforms"] = {};
  for (const [key, assetName] of Object.entries(UPDATER_PLATFORMS)) {
    const name = assetName(version);
    const asset = assets.find((a) => a.name === name);
    if (asset === undefined) throw new Error(`release has no asset ${name} (needed for ${key})`);
    const signature = signatures[name];
    if (signature === undefined || signature.trim() === "")
      throw new Error(`no signature for ${name} (${name}.sig)`);
    platforms[key] = {
      // The .sig file's text as Tauri wrote it (a base64 blob), minus any
      // trailing newline.
      signature: signature.trim(),
      url: `https://api.github.com/repos/${repo}/releases/assets/${asset.id}`,
    };
  }
  return {
    version,
    notes: `See https://github.com/${repo}/releases/tag/v${version}`,
    pub_date: now.toISOString(),
    platforms,
  };
};
