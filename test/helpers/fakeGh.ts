// A fake `gh` for the release scripts: `gh api <path>` (and `--paginate
// --slurp`) answer from `routes`, and `gh release upload/download` change or
// read the draft release's assets the way GitHub would.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { Gh } from "../../scripts/releaseGitHub.ts";

export type Routes = Record<string, unknown>;

export const REPO = "purr-labs/purr";
export const SHA = "a".repeat(40);
export const OTHER = "b".repeat(40);
export const b64json = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64");

export const digestOf = (bytes: string | Uint8Array): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export const fakeGh = (
  routes: Routes,
  options: {
    /** List routes split into pages, to check every page is read. */
    pages?: Record<string, unknown[][]>;
    /** Bytes of attached assets, by name, for `gh release download`. */
    assetBytes?: Map<string, string | Uint8Array>;
    /** Asset names whose upload is lost, as if the job died mid-upload. */
    loseUploads?: ReadonlySet<string>;
    /** Runs after each command, to change GitHub between steps. */
    after?: (args: readonly string[]) => void;
  } = {},
): { gh: Gh; calls: string[][] } => {
  const calls: string[][] = [];
  const assetBytes = options.assetBytes ?? new Map<string, string | Uint8Array>();
  let nextAssetId = 1000;
  /** The asset list of the release route whose `key` is `value`. */
  const assetsOf = (key: "tag_name" | "id", value: unknown): unknown[] => {
    for (const [path, release] of Object.entries(routes)) {
      if (!/\/releases\/\d+$/.test(path) || typeof release !== "object" || release === null) {
        continue;
      }
      const assets: unknown = Reflect.get(release, "assets");
      if (Reflect.get(release, key) === value && Array.isArray(assets)) return assets;
    }
    throw new Error(`gh: Not Found (HTTP 404) release ${String(value)}`);
  };
  const UPLOAD =
    /^https:\/\/uploads\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/(\d+)\/assets\?name=(.+)$/;
  const DELETE_ASSET = /^repos\/[^/]+\/[^/]+\/releases\/assets\/(\d+)$/;
  const run = (args: readonly string[]): string => {
    if (args[0] === "api" && args[1] === "--paginate") {
      const path = args[3] ?? "";
      const paged = options.pages?.[path];
      if (paged) return JSON.stringify(paged);
      if (!(path in routes)) throw new Error(`gh: Not Found (HTTP 404) ${path}`);
      return JSON.stringify([routes[path]]);
    }
    if (args[0] === "api" && args.length === 2) {
      const path = args[1] ?? "";
      if (!(path in routes)) throw new Error(`gh: Not Found (HTTP 404) ${path}`);
      return JSON.stringify(routes[path]);
    }
    const upload = args[0] === "api" ? UPLOAD.exec(args.at(-1) ?? "") : null;
    if (upload && args.includes("POST")) {
      const file = args[args.indexOf("--input") + 1] ?? "";
      const name = decodeURIComponent(upload[2] ?? "");
      if (name !== basename(file)) throw new Error(`gh: upload name ${name} is not ${file}`);
      const assets = assetsOf("id", Number(upload[1]));
      if (assets.some((a) => Reflect.get(Object(a), "name") === name))
        throw new Error("gh: HTTP 422 already_exists");
      if (!options.loseUploads?.has(name)) {
        const bytes = readFileSync(file);
        assetBytes.set(name, bytes);
        assets.push({
          id: nextAssetId++,
          name,
          size: bytes.byteLength,
          digest: digestOf(bytes),
          state: "uploaded",
        });
      }
      return "{}";
    }
    const removal = args[0] === "api" ? DELETE_ASSET.exec(args.at(-1) ?? "") : null;
    if (removal && args.includes("DELETE")) {
      const id = Number(removal[1]);
      for (const release of Object.values(routes)) {
        const assets: unknown =
          typeof release === "object" && release !== null ? Reflect.get(release, "assets") : null;
        if (!Array.isArray(assets)) continue;
        const at = assets.findIndex((a: unknown) => Reflect.get(Object(a), "id") === id);
        if (at >= 0) {
          assetBytes.delete(String(Reflect.get(Object(assets[at]), "name")));
          assets.splice(at, 1);
          return "";
        }
      }
      throw new Error(`gh: Not Found (HTTP 404) asset ${id}`);
    }
    if (args[0] === "release" && args[1] === "download") {
      const name = args[4] ?? "";
      const bytes = assetBytes.get(name);
      if (bytes === undefined) throw new Error(`gh: no asset ${name}`);
      writeFileSync(join(args[6] ?? "", name), bytes);
      return "";
    }
    return "";
  };
  const gh: Gh = (args) => {
    calls.push([...args]);
    try {
      return Promise.resolve(run(args));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    } finally {
      options.after?.(args);
    }
  };
  return { gh, calls };
};

export const RELEASES_PATH = `repos/${REPO}/releases?per_page=100`;
export const PULLS_PATH = `repos/${REPO}/pulls?state=closed&base=main&head=purr-labs:release-please--branches--main--components--purr&per_page=100`;

/** The v0.3.0 draft as `GET releases/9` returns it. */
export const DRAFT = {
  id: 9,
  tag_name: "v0.3.0",
  draft: true,
  target_commitish: SHA,
  assets: [] as unknown[],
};

export const RELEASE_LIST = [
  { id: 7, tag_name: "v0.2.9", draft: false, target_commitish: OTHER, assets: [] },
  { id: 9, tag_name: "v0.3.0", draft: true, target_commitish: SHA, assets: [] },
];

export const PULL_LIST = [
  {
    number: 41,
    title: "chore(main): release 0.2.9",
    merged_at: "x",
    merge_commit_sha: OTHER,
    user: { login: "github-actions[bot]" },
  },
  {
    number: 52,
    title: "chore(main): release 0.3.0",
    merged_at: "x",
    merge_commit_sha: SHA,
    user: { login: "github-actions[bot]" },
  },
];

/** A healthy unfinished v0.3.0 release (id 9, merge commit SHA); override single routes. */
export const releaseRoutes = (over: Routes = {}): Routes => ({
  [RELEASES_PATH]: RELEASE_LIST,
  [PULLS_PATH]: PULL_LIST,
  [`repos/${REPO}/git/ref/tags/v0.3.0`]: { object: { type: "commit", sha: SHA } },
  [`repos/${REPO}/compare/${SHA}...main`]: { status: "ahead" },
  [`repos/${REPO}/contents/package.json?ref=${SHA}`]: { content: b64json({ version: "0.3.0" }) },
  [`repos/${REPO}/releases/9`]: { ...DRAFT, assets: [] },
  ...over,
});

export const RELEASE = { releaseId: 9, tag: "v0.3.0", version: "0.3.0", sha: SHA } as const;
