// The one release that may be published, and the GitHub calls around it.
//
// A release is authorized only as a whole: a release pull request that
// release-please opened (github-actions[bot], from its branch) and that was
// merged into main, its merge commit, the DRAFT GitHub Release for its version
// targeting that commit, and the vX.Y.Z tag on that commit. `resolveRelease`
// reads each part from the GitHub API and requires them to agree; the
// workflow then carries that release's id, and `checkDraft` re-reads exactly
// that release before every step that changes something: it must still be a
// draft, with the same tag, version and target, and the tag must still be on
// the commit. A published release is finished: nothing here changes one.
//
// Every call goes through the `gh` CLI (`Gh`), injected so the tests feed it
// canned responses. Paths are fixed here; values from responses only ever
// fill in numeric ids, versions or commit SHAs that are checked first.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { sha256Hex } from "./releasePublish.ts";

export type Gh = (args: readonly string[]) => Promise<string>;

export const RELEASE_BRANCH = "release-please--branches--main--components--purr";
const RELEASE_BOT = "github-actions[bot]";
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * The release before the first GitHub Release: v0.2.1, published to R2 from
 * this commit (`chore: bump version to 0.2.1`) and what the live manifest
 * served when this pipeline was set up. Its updater key is the one installed
 * apps trust until a GitHub Release exists.
 */
export const BOOTSTRAP_RELEASE = {
  version: "0.2.1",
  sha: "711503975b8687091f73d8d8176ba7d06ed82b97",
} as const;

export interface ReleaseIdentity {
  releaseId: number;
  tag: string;
  version: string;
  /** The release pull request's merge commit; the only commit built and published. */
  sha: string;
}

export interface DraftAsset {
  id: number;
  name: string;
  size: number;
  /** "sha256:<hex>", as GitHub reports it, or null if it has none. */
  digest: string | null;
  /** "uploaded" once complete; an interrupted upload leaves another state. */
  state: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw new Error(`GitHub response has no ${what}`);
  return v;
};

const getJson = async (gh: Gh, path: string): Promise<unknown> =>
  JSON.parse(await gh(["api", path])) as unknown;

/** Every page of a list endpoint. */
const getAll = async (gh: Gh, path: string): Promise<Record<string, unknown>[]> => {
  const pages: unknown = JSON.parse(await gh(["api", "--paginate", "--slurp", path]));
  if (!Array.isArray(pages) || !pages.every((page) => Array.isArray(page))) {
    throw new Error(`GitHub list ${path} is not a list of pages`);
  }
  return pages.flat().filter(isRecord);
};

const isNotFound = (err: unknown): boolean =>
  err instanceof Error && /\bHTTP 404\b|Not Found/.test(err.message);

const assetsOf = (release: Record<string, unknown>): DraftAsset[] =>
  (Array.isArray(release.assets) ? release.assets : []).filter(isRecord).map((a) => ({
    id: typeof a.id === "number" ? a.id : -1,
    name: str(a.name, "asset name"),
    size: typeof a.size === "number" ? a.size : -1,
    digest: typeof a.digest === "string" ? a.digest : null,
    state: typeof a.state === "string" ? a.state : "uploaded",
  }));

const mergedReleasePrSha = async (gh: Gh, repo: string, version: string): Promise<string> => {
  const owner = repo.split("/")[0] ?? "";
  const title = `chore(main): release ${version}`;
  const merged = (
    await getAll(
      gh,
      `repos/${repo}/pulls?state=closed&base=main&head=${owner}:${RELEASE_BRANCH}&per_page=100`,
    )
  ).filter((p) => typeof p.merged_at === "string" && p.title === title);
  const [pr] = merged;
  if (pr === undefined || merged.length !== 1) {
    throw new Error(
      `expected one merged release pull request titled "${title}", found ${merged.length}`,
    );
  }
  const author = isRecord(pr.user) ? pr.user.login : undefined;
  if (author !== RELEASE_BOT) {
    throw new Error(`release pull request #${String(pr.number)} was opened by ${String(author)}`);
  }
  const sha = str(pr.merge_commit_sha, "merge commit");
  if (!SHA_RE.test(sha)) throw new Error(`release pull request merge commit is not a SHA: ${sha}`);
  return sha;
};

const tagCommit = async (gh: Gh, repo: string, tag: string): Promise<string> => {
  const ref = await getJson(gh, `repos/${repo}/git/ref/tags/${tag}`);
  const object = isRecord(ref) && isRecord(ref.object) ? ref.object : {};
  const sha = str(object.sha, `object for tag ${tag}`);
  if (object.type !== "tag") return sha;
  if (!SHA_RE.test(sha)) throw new Error(`tag object is not a SHA: ${sha}`);
  const annotated = await getJson(gh, `repos/${repo}/git/tags/${sha}`);
  return str(
    isRecord(annotated) && isRecord(annotated.object) ? annotated.object.sha : undefined,
    `commit of tag ${tag}`,
  );
};

const jsonFileAt = async (gh: Gh, repo: string, path: string, sha: string): Promise<unknown> => {
  const file = await getJson(gh, `repos/${repo}/contents/${path}?ref=${sha}`);
  const content = isRecord(file) ? str(file.content, `${path} content`) : "";
  return JSON.parse(Buffer.from(content, "base64").toString("utf8")) as unknown;
};

/**
 * Re-reads release `release.releaseId` and returns its assets, or throws
 * unless it is still the same unfinished release: a draft, tagged
 * `v<version>`, targeting `release.sha`, with the tag still on that commit.
 */
export const checkDraft = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
): Promise<DraftAsset[]> => {
  const what = `release ${release.releaseId} (${release.tag})`;
  let current: unknown;
  try {
    current = await getJson(gh, `repos/${repo}/releases/${release.releaseId}`);
  } catch (err) {
    if (isNotFound(err)) throw new Error(`${what} no longer exists`, { cause: err });
    throw err;
  }
  if (!isRecord(current) || current.draft !== true) {
    throw new Error(`${what} is no longer a draft; a published release is final`);
  }
  if (current.tag_name !== release.tag || release.tag !== `v${release.version}`) {
    throw new Error(`${what} is now tagged ${String(current.tag_name)}`);
  }
  if (current.target_commitish !== release.sha) {
    throw new Error(`${what} now targets ${String(current.target_commitish)}, not ${release.sha}`);
  }
  const tagged = await tagCommit(gh, repo, release.tag);
  if (tagged !== release.sha) {
    throw new Error(`tag ${release.tag} is on ${tagged}, not on release commit ${release.sha}`);
  }
  return assetsOf(current);
};

/**
 * The unfinished release and its assets, or null when there is no draft.
 * Throws when there are several drafts or the parts disagree.
 */
export const resolveRelease = async (
  gh: Gh,
  repo: string,
): Promise<{ release: ReleaseIdentity; assets: DraftAsset[] } | null> => {
  const drafts = (await getAll(gh, `repos/${repo}/releases?per_page=100`)).filter(
    (r) => r.draft === true && typeof r.tag_name === "string" && TAG_RE.test(r.tag_name),
  );
  const [draft] = drafts;
  if (draft === undefined) return null;
  if (drafts.length > 1) {
    throw new Error(
      `several draft releases (${drafts.map((d) => String(d.tag_name)).join(", ")}); finish or delete all but one`,
    );
  }
  if (typeof draft.id !== "number") throw new Error("draft release has no id");
  const tag = str(draft.tag_name, "draft tag");
  const version = tag.slice(1);

  const sha = await mergedReleasePrSha(gh, repo, version);
  const compare = await getJson(gh, `repos/${repo}/compare/${sha}...main`);
  const status = isRecord(compare) ? compare.status : undefined;
  if (status !== "ahead" && status !== "identical") {
    throw new Error(`release commit ${sha} is not on main (${String(status)})`);
  }
  const pkg = await jsonFileAt(gh, repo, "package.json", sha);
  const pkgVersion = isRecord(pkg) ? pkg.version : undefined;
  if (pkgVersion !== version) {
    throw new Error(`package.json at ${sha} says ${String(pkgVersion)}, not ${version}`);
  }
  const release = { releaseId: draft.id, tag, version, sha };
  return { release, assets: await checkDraft(gh, repo, release) };
};

/**
 * The updater public key installed apps trust, pinned to a commit: the one in
 * tauri.conf.json at the merge commit of the latest published release's
 * release pull request (never at its movable tag), or at BOOTSTRAP_RELEASE
 * before any GitHub Release exists. A key rotation ships the new key in a
 * release still signed with this one (docs/releasing.md).
 */
export const trustedUpdaterPubkey = async (
  gh: Gh,
  repo: string,
): Promise<{ pubkey: string; from: string }> => {
  let version: string = BOOTSTRAP_RELEASE.version;
  try {
    const latest = await getJson(gh, `repos/${repo}/releases/latest`);
    const tag = str(isRecord(latest) ? latest.tag_name : undefined, "latest release tag");
    const match = TAG_RE.exec(tag);
    if (!match?.[1]) throw new Error(`latest release tag is not vX.Y.Z: ${tag}`);
    version = match[1];
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  const sha =
    version === BOOTSTRAP_RELEASE.version
      ? BOOTSTRAP_RELEASE.sha
      : await mergedReleasePrSha(gh, repo, version);
  const conf = await jsonFileAt(gh, repo, "desktop/tauri.conf.json", sha);
  const updater =
    isRecord(conf) && isRecord(conf.plugins) && isRecord(conf.plugins.updater)
      ? conf.plugins.updater
      : {};
  return {
    pubkey: str(updater.pubkey, `updater pubkey in tauri.conf.json at ${sha}`),
    from: `v${version} (${sha})`,
  };
};

/**
 * Makes the draft's attached files consistent before a run builds on them.
 * Each platform archive and its `.sig` are one unit: a run that stopped
 * between the two leaves half a pair, which this run would complete with a
 * `.sig` of its own build, one that never verifies. So it removes from the
 * draft every half pair, every interrupted upload (state not "uploaded"),
 * and, when any pair is not whole, the files derived from the pairs
 * (`derived`, uploaded after them), so the run rebuilds and re-attaches them.
 * That is allowed only while R2 has nothing of the version (`inR2()` is
 * empty), as the bytes may then still change; otherwise it throws.
 * Returns the names removed.
 */
export const settleDraftPairs = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
  input: {
    pairs: ReadonlyArray<readonly [string, string]>;
    derived: readonly string[];
    inR2: () => Promise<string[]>;
  },
): Promise<string[]> => {
  const assets = await checkDraft(gh, repo, release);
  const done = new Set(assets.filter((a) => a.state === "uploaded").map((a) => a.name));
  const broken = input.pairs.filter(([a, b]) => !(done.has(a) && done.has(b)));
  const drop = new Set([
    ...assets.filter((a) => a.state !== "uploaded").map((a) => a.name),
    ...broken.flat().filter((name) => done.has(name)),
    ...(broken.length > 0 ? input.derived.filter((name) => done.has(name)) : []),
  ]);
  if (drop.size === 0) return [];
  const names = [...drop].toSorted((x, y) => x.localeCompare(y));
  const inR2 = await input.inR2();
  if (inR2.length > 0) {
    throw new Error(
      `${release.tag} has half-attached files (${names.join(", ")}), but R2 already has ${inR2.join(", ")}; see "A half-attached draft" in docs/releasing.md`,
    );
  }
  const current = await checkDraft(gh, repo, release);
  for (const asset of current.filter((a) => drop.has(a.name))) {
    if (!Number.isSafeInteger(asset.id) || asset.id <= 0) {
      throw new Error(`asset ${asset.name} of ${release.tag} has no id`);
    }
    await gh(["api", "--method", "DELETE", `repos/${repo}/releases/assets/${asset.id}`]);
  }
  return names;
};

/** Downloads the draft's copies of those of `names` it has into `dir`. */
export const downloadFromDraft = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
  dir: string,
  names: readonly string[],
): Promise<string[]> => {
  const attached = new Set((await checkDraft(gh, repo, release)).map((a) => a.name));
  const present = names.filter((name) => attached.has(name));
  for (const name of present) {
    await gh([
      "release",
      "download",
      release.tag,
      "--pattern",
      name,
      "--dir",
      dir,
      "--clobber",
      "--repo",
      repo,
    ]);
  }
  return present;
};

/**
 * Attaches the files the draft lacks, never replacing one: an attached file
 * whose digest or size differs from the local file is an error. Then requires
 * every file to be attached with the local file's digest.
 */
export const attachToDraft = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
  dir: string,
  names: readonly string[],
): Promise<void> => {
  const local = new Map<string, { digest: string; size: number }>();
  for (const name of names) {
    const bytes = await readFile(join(dir, name));
    local.set(name, { digest: `sha256:${sha256Hex(bytes)}`, size: bytes.byteLength });
  }
  const differs = (asset: DraftAsset): boolean => {
    const want = local.get(asset.name);
    return want !== undefined && (asset.digest !== want.digest || asset.size !== want.size);
  };

  const before = await checkDraft(gh, repo, release);
  const clash = before.find(differs);
  if (clash) {
    throw new Error(
      `${release.tag} already has ${clash.name} with other bytes (${clash.digest ?? "no digest"}); attached files are never replaced`,
    );
  }
  for (const name of names) {
    if (before.some((a) => a.name === name)) continue;
    // To this release by id: a tag could name another release by then.
    await gh([
      "api",
      "--method",
      "POST",
      "-H",
      "Content-Type: application/octet-stream",
      "--input",
      join(dir, name),
      `https://uploads.github.com/repos/${repo}/releases/${release.releaseId}/assets?name=${encodeURIComponent(name)}`,
    ]);
  }

  const after = await checkDraft(gh, repo, release);
  const incomplete = names.filter((name) => {
    const asset = after.find((a) => a.name === name);
    return asset === undefined || differs(asset);
  });
  if (incomplete.length > 0) {
    throw new Error(`${release.tag} is missing or has other bytes for ${incomplete.join(", ")}`);
  }
};

/** Turns the draft into the latest published release. */
export const publishDraft = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
): Promise<void> => {
  await checkDraft(gh, repo, release);
  await gh([
    "api",
    "--method",
    "PATCH",
    `repos/${repo}/releases/${release.releaseId}`,
    "-F",
    "draft=false",
    "-f",
    "make_latest=true",
  ]);
};
