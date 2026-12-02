// The one release that may be published, and the GitHub calls around it.
//
// A release is authorized only as a whole: a release pull request that
// release-please opened (github-actions[bot], from its branch) and that was
// merged into main, its merge commit, the DRAFT GitHub Release for its version
// targeting that commit, and the vX.Y.Z tag on that commit. Each part is read
// from the GitHub API on its own and must agree with the others, so a tag
// that already pointed elsewhere (release-please ignores a failed tag
// creation) or a hand-made draft never selects the code that gets signed and
// published. A published release is finished: nothing here touches one.
//
// Every call goes through the `gh` CLI (`Gh`), injected so the tests feed it
// canned responses. Paths are fixed here; values from responses only ever
// fill in numeric ids or commit SHAs that are checked first.

export type Gh = (args: readonly string[]) => Promise<string>;

export const RELEASE_BRANCH = "release-please--branches--main--components--purr";
const RELEASE_BOT = "github-actions[bot]";
const TAG_RE = /^v(\d+\.\d+\.\d+)$/;
const SHA_RE = /^[0-9a-f]{40}$/;

export interface ReleaseAsset {
  name: string;
  size: number;
}

export interface ReleaseIdentity {
  tag: string;
  version: string;
  /** The release pull request's merge commit; the only commit built and published. */
  sha: string;
  releaseId: number;
  assets: ReleaseAsset[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw new Error(`GitHub response has no ${what}`);
  return v;
};

const getJson = async (gh: Gh, path: string): Promise<unknown> =>
  JSON.parse(await gh(["api", path])) as unknown;

const isNotFound = (err: unknown): boolean =>
  err instanceof Error && /\bHTTP 404\b|Not Found/.test(err.message);

const draftReleases = async (
  gh: Gh,
  repo: string,
): Promise<Array<{ id: number; tag: string; target: string; assets: ReleaseAsset[] }>> => {
  const list = await getJson(gh, `repos/${repo}/releases?per_page=100`);
  if (!Array.isArray(list)) throw new Error("GitHub release list is not an array");
  return list.filter(isRecord).flatMap((r) =>
    r.draft === true && typeof r.id === "number" && typeof r.tag_name === "string"
      ? [
          {
            id: r.id,
            tag: r.tag_name,
            target: typeof r.target_commitish === "string" ? r.target_commitish : "",
            assets: (Array.isArray(r.assets) ? r.assets : []).filter(isRecord).map((a) => ({
              name: str(a.name, "asset name"),
              size: typeof a.size === "number" ? a.size : 0,
            })),
          },
        ]
      : [],
  );
};

const mergedReleasePr = async (
  gh: Gh,
  repo: string,
  version: string,
): Promise<{ number: number; sha: string }> => {
  const owner = repo.split("/")[0] ?? "";
  const list = await getJson(
    gh,
    `repos/${repo}/pulls?state=closed&base=main&head=${owner}:${RELEASE_BRANCH}&per_page=100`,
  );
  if (!Array.isArray(list)) throw new Error("GitHub pull request list is not an array");
  const title = `chore(main): release ${version}`;
  const merged = list
    .filter(isRecord)
    .filter((p) => typeof p.merged_at === "string" && p.title === title);
  if (merged.length !== 1) {
    throw new Error(
      `expected one merged release pull request titled "${title}", found ${merged.length}`,
    );
  }
  const [pr] = merged;
  if (pr === undefined) throw new Error("unreachable: one merged pull request");
  const author = isRecord(pr.user) ? pr.user.login : undefined;
  if (author !== RELEASE_BOT) {
    throw new Error(`release pull request #${String(pr.number)} was opened by ${String(author)}`);
  }
  const sha = str(pr.merge_commit_sha, "merge commit");
  if (!SHA_RE.test(sha)) throw new Error(`release pull request merge commit is not a SHA: ${sha}`);
  return { number: Number(pr.number), sha };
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

const packageVersionAt = async (gh: Gh, repo: string, sha: string): Promise<string> => {
  const file = await getJson(gh, `repos/${repo}/contents/package.json?ref=${sha}`);
  const content = isRecord(file) ? str(file.content, "package.json content") : "";
  const pkg: unknown = JSON.parse(Buffer.from(content, "base64").toString("utf8"));
  return isRecord(pkg) ? str(pkg.version, "package.json version") : "";
};

/**
 * The unfinished release, or null when no draft release exists. With
 * `version`, only that version's draft counts; with `head`, the release
 * commit must be `head` (the checkout about to be published). Throws when
 * the parts disagree.
 */
export const resolveRelease = async (
  gh: Gh,
  repo: string,
  expect: { version?: string; head?: string } = {},
): Promise<ReleaseIdentity | null> => {
  const drafts = (await draftReleases(gh, repo)).filter(
    (d) => TAG_RE.test(d.tag) && (expect.version === undefined || d.tag === `v${expect.version}`),
  );
  if (drafts.length === 0) return null;
  if (drafts.length > 1) {
    throw new Error(
      `several draft releases (${drafts.map((d) => d.tag).join(", ")}); finish or delete all but one`,
    );
  }
  const [draft] = drafts;
  if (draft === undefined) return null;
  const version = draft.tag.slice(1);

  const pr = await mergedReleasePr(gh, repo, version);
  const tagged = await tagCommit(gh, repo, draft.tag);
  if (tagged !== pr.sha) {
    throw new Error(
      `tag ${draft.tag} is on ${tagged}, but release pull request #${pr.number} merged as ${pr.sha}`,
    );
  }
  if (draft.target !== pr.sha) {
    throw new Error(`draft release ${draft.tag} targets ${draft.target}, not ${pr.sha}`);
  }
  const compare = await getJson(gh, `repos/${repo}/compare/${pr.sha}...main`);
  const status = isRecord(compare) ? compare.status : undefined;
  if (status !== "ahead" && status !== "identical") {
    throw new Error(`release commit ${pr.sha} is not on main (${String(status)})`);
  }
  const pkgVersion = await packageVersionAt(gh, repo, pr.sha);
  if (pkgVersion !== version) {
    throw new Error(`package.json at ${pr.sha} says ${pkgVersion}, not ${version}`);
  }
  if (expect.head !== undefined && expect.head !== pr.sha) {
    throw new Error(`the checkout is ${expect.head}, but release ${draft.tag} is ${pr.sha}`);
  }
  return { tag: draft.tag, version, sha: pr.sha, releaseId: draft.id, assets: draft.assets };
};

/**
 * The updater public key installed apps trust: the one in the latest published
 * release's tauri.conf.json (a key rotation ships the new key signed with the
 * old one), or, before any GitHub release exists, the one at `sha`.
 */
export const trustedUpdaterPubkey = async (
  gh: Gh,
  repo: string,
  sha: string,
): Promise<{ pubkey: string; from: string }> => {
  let ref = sha;
  try {
    const latest = await getJson(gh, `repos/${repo}/releases/latest`);
    ref = str(isRecord(latest) ? latest.tag_name : undefined, "latest release tag");
    if (!TAG_RE.test(ref)) throw new Error(`latest release tag is not vX.Y.Z: ${ref}`);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  const file = await getJson(gh, `repos/${repo}/contents/desktop/tauri.conf.json?ref=${ref}`);
  const conf: unknown = JSON.parse(
    Buffer.from(
      isRecord(file) ? str(file.content, "tauri.conf.json content") : "",
      "base64",
    ).toString("utf8"),
  );
  const updater =
    isRecord(conf) && isRecord(conf.plugins) && isRecord(conf.plugins.updater)
      ? conf.plugins.updater
      : {};
  return { pubkey: str(updater.pubkey, `updater pubkey in tauri.conf.json at ${ref}`), from: ref };
};

const requireDraft = async (gh: Gh, repo: string, release: ReleaseIdentity): Promise<void> => {
  const current = await getJson(gh, `repos/${repo}/releases/${release.releaseId}`);
  if (!isRecord(current) || current.draft !== true || current.tag_name !== release.tag) {
    throw new Error(`release ${release.tag} is no longer a draft; a published release is final`);
  }
};

/** Attaches `files` to the draft, replacing same-named assets. */
export const attachToDraft = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
  files: readonly string[],
): Promise<void> => {
  await requireDraft(gh, repo, release);
  await gh(["release", "upload", release.tag, ...files, "--clobber", "--repo", repo]);
};

/** Downloads the draft's attached `purr-*` platform files into `dir`. */
export const downloadDraftAssets = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
  dir: string,
): Promise<void> => {
  await requireDraft(gh, repo, release);
  await gh([
    "release",
    "download",
    release.tag,
    "--pattern",
    "purr-*",
    "--dir",
    dir,
    "--clobber",
    "--repo",
    repo,
  ]);
};

/** Turns the draft into the latest published release. */
export const publishDraft = async (
  gh: Gh,
  repo: string,
  release: ReleaseIdentity,
): Promise<void> => {
  await requireDraft(gh, repo, release);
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
