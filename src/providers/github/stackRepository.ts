// A disposable Git repository for a single stack write. The checkout,
// config, refs, and any interrupted rebase belong entirely to this directory.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitRepoName } from "@purr/github-refs";
import { AccountChangedError, type Lease } from "../../account/account.ts";
import { gitRaw, localGitEnv } from "../../git.ts";
import { canonicalHttpsUrl, gitAuth, purrGitConfig, verifyUrlUnchanged } from "../../gitAuth.ts";
import type { GitHub } from "../../github.ts";
import { isManagedCloneDir } from "../../hostStorage.ts";
import {
  MergeWriteRefusedError,
  type StackRebaseInput,
  type MergeStackLayer,
} from "../operations.ts";

export type StackWriter = Pick<GitHub, "account" | "scope" | "graphql"> & {
  lease: Lease;
};
export const oidPattern = /^[a-f0-9]{40}$/;
const branch = (name: string) => `refs/heads/${name}`;

export interface StackGit {
  signal: AbortSignal;
  completeHistory: (oids: readonly string[]) => Promise<void>;
  run: (...args: string[]) => Promise<string>;
  raw: (...args: string[]) => ReturnType<typeof gitRaw>;
  contains: (head: string, base: string) => Promise<boolean>;
}

export interface StackUpdate {
  layer: MergeStackLayer;
  oid: string;
}

// The account's opaque node id is not the numeric id in a GitHub noreply address.
async function committer(writer: StackWriter, signal: AbortSignal) {
  const {
    data: { viewer },
  } = await writer.graphql<{ viewer: { id: string; login: string; databaseId: number | null } }>(
    writer.lease,
    "query StackCommitter { viewer { id login databaseId } }",
    {},
    { signal },
  );
  if (viewer.id !== writer.lease.principal?.userId) throw new AccountChangedError();
  const prefix = viewer.databaseId === null ? "" : `${viewer.databaseId}+`;
  return {
    GIT_COMMITTER_NAME: viewer.login,
    GIT_COMMITTER_EMAIL: `${prefix}${viewer.login}@users.noreply.${writer.lease.profile.host}`,
  };
}

function pushRefusal(push: Awaited<ReturnType<typeof gitRaw>>): MergeWriteRefusedError {
  // Only classify Git's diagnostics. Remote text can contain arbitrary
  // repository content and must never be forwarded to the browser.
  if (/Authentication failed|requested URL returned error: (401|403)\b/.test(push.stderr))
    return new MergeWriteRefusedError("forbidden", "GitHub denied permission to push this stack");
  if (
    push.stdout.toString().includes("stale info") ||
    /cannot lock ref .* is at .* but expected /.test(push.stderr)
  )
    return new MergeWriteRefusedError("head_moved", "A branch changed — refresh the stack");
  // Git also uses ! for [remote failure] when no acknowledgement
  // arrived. Only an explicit rejection proves the push did not land.
  if (/^!\t[^\t]+\t\[(?:remote )?rejected\]/m.test(push.stdout.toString()))
    return new MergeWriteRefusedError(
      "blocked",
      "GitHub refused the atomic stack push — check branch rules and write access",
    );
  return new MergeWriteRefusedError(
    "outcome_unknown",
    "Could not confirm the atomic push — check the stack on GitHub",
  );
}

export async function withStackRepository(
  writer: StackWriter,
  repo: string,
  { layers, cacheDir, beforePush, requireLiveWriter }: StackRebaseInput,
  prepare: (git: StackGit, trunk: string) => Promise<StackUpdate[]>,
): Promise<number[]> {
  const { account, lease } = writer;
  const current = () => {
    requireLiveWriter();
    if (!lease.writable || !account.isCurrent(lease)) throw new AccountChangedError();
  };
  current();
  const first = layers[0];
  if (!first || !lease.principal || !splitRepoName(repo))
    throw new MergeWriteRefusedError("not_mergeable", "Invalid stack target");
  const url = canonicalHttpsUrl(lease.profile.host, repo);
  const config = await purrGitConfig(writer.scope);
  const signal = AbortSignal.timeout(120_000);
  const cwd = await mkdtemp(join(tmpdir(), "purr-stack-"));
  let pushing = false;
  try {
    // No inherited repository, filters, templates, hooks, signing or credential settings.
    current();
    const env: Record<string, string> = {
      ...localGitEnv(),
      GIT_NO_LAZY_FETCH: "1",
      ...(await committer(writer, signal)),
    };
    const options = [
      "-c",
      "core.hooksPath=" + join(cwd, ".git", "disabled-hooks"),
      "-c",
      "gc.auto=0",
    ];
    const raw = (...args: string[]) =>
      gitRaw([...options, ...args], { cwd, env: { ...env, GIT_ALLOW_PROTOCOL: "" }, signal });
    const git = async (...args: string[]) => {
      const result = await raw(...args);
      if (result.status !== 0)
        throw new MergeWriteRefusedError(
          "not_mergeable",
          `Git could not prepare the stack (${args[0]})`,
        );
      return result.stdout.toString().trim();
    };
    const remote = async (...args: string[]) => {
      const auth = gitAuth(lease, url, config, env);
      current();
      return gitRaw([...options, ...auth.args, "-c", "http.followRedirects=false", ...args], {
        cwd,
        env: auth.env,
        signal,
      });
    };
    await git("init", "-q", "--template=");
    // Check the effective URL while the repository is still empty. Only
    // Purr's allowlisted HTTP configuration is visible to network commands.
    const anonymous = gitAuth(null, url, config, env);
    if (!(await verifyUrlUnchanged(url, { cwd, ...anonymous }))) {
      throw new MergeWriteRefusedError("forbidden", "Git would redirect the stack push");
    }
    const names = [first.baseName, ...layers.map((l) => l.headName)];
    if (
      new Set(names).size !== names.length ||
      layers.some((l, i) => l.baseName !== names[i] || !oidPattern.test(l.headOid))
    )
      throw new MergeWriteRefusedError(
        "confirm_changed",
        "The stack no longer forms a single chain",
      );
    for (const name of names) await git("check-ref-format", branch(name));
    // Borrow only objects, never config, refs, an index or a user's checkout.
    const cached = cacheDir && isManagedCloneDir(cacheDir);
    if (cached) env.GIT_ALTERNATE_OBJECT_DIRECTORIES = join(cacheDir, "objects");
    // Each tip is fetched explicitly. The longest side of any comparison
    // plus its common base bounds the necessary depth for the entire stack.
    const depth = Math.max(...layers.map((layer) => layer.historyDepth));
    if (!Number.isSafeInteger(depth) || depth < 1)
      throw new MergeWriteRefusedError("not_mergeable", "Missing stack history");
    const fetch = await remote(
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      ...(cached ? [] : [`--depth=${depth}`]),
      url,
      ...names.map((name, i) => `${branch(name)}:refs/purr/${i}`),
    );
    if (fetch.status !== 0)
      throw new MergeWriteRefusedError(
        "not_mergeable",
        "Could not fetch the stack branches from GitHub",
      );
    const trunk = await git("rev-parse", "refs/purr/0");
    for (const [i, layer] of layers.entries()) {
      if ((await git("rev-parse", `refs/purr/${i + 1}`)) !== layer.headOid)
        throw new MergeWriteRefusedError(
          "head_moved",
          `#${layer.number} changed — refresh the stack`,
        );
    }

    const contains = async (head: string, base: string) => {
      const result = await raw("merge-base", "--is-ancestor", base, head);
      if (result.status !== 0 && result.status !== 1)
        throw new MergeWriteRefusedError(
          "not_mergeable",
          "Insufficient history to verify the stack",
        );
      return result.status === 0;
    };
    // Comparison depth supplies the current changes and their trees. A
    // merge can reach older history through a side parent, and rewritten
    // tips can be outside the current refs entirely. In either case fetch
    // the missing ancestry in one authenticated, commit-only request.
    const completeHistory = async (oids: readonly string[]) => {
      const shallow = async () => (await git("rev-parse", "--is-shallow-repository")) === "true";
      const deepen = await shallow();
      const tips = [trunk, ...layers.map((layer) => layer.headOid)];
      if (!oids.length && (!deepen || !(await git("rev-list", "--merges", "-1", ...tips)))) return;
      const missing: string[] = [];
      for (const oid of oids) {
        if (!oidPattern.test(oid))
          throw new MergeWriteRefusedError("not_mergeable", "Invalid historical tip");
        if ((await raw("cat-file", "-e", oid + "^{commit}")).status !== 0) missing.push(oid);
      }
      if (!deepen && !missing.length) return;
      const result = await remote(
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--filter=tree:0",
        ...(deepen ? ["--unshallow"] : []),
        url,
        ...missing,
        ...(deepen ? tips : []),
      );
      if (result.status !== 0 || (await shallow()))
        throw new MergeWriteRefusedError(
          "not_mergeable",
          "Could not verify the stack's previous history — no branches were pushed",
        );
    };
    const updates = await prepare({ run: git, raw, contains, signal, completeHistory }, trunk);
    if (!updates.length) return [];
    await beforePush();
    // Advertise the entire snapshot in the same negotiation as the
    // update. Unchanged refs are no-ops with an explicit expected value:
    // if one has moved, its lease rejects the whole atomic push.
    const targets = new Map(updates.map(({ layer, oid }) => [layer.headName, oid]));
    const refs = names.map((name, i) => {
      const old = i === 0 ? trunk : layers[i - 1]!.headOid;
      return { ref: branch(name), old, next: targets.get(name) ?? old };
    });
    pushing = true;
    const push = await remote(
      "push",
      "--atomic",
      "--porcelain",
      "--no-recurse-submodules",
      ...refs.map(({ ref, old }) => `--force-with-lease=${ref}:${old}`),
      url,
      ...refs.map(({ ref, next }) => `${next}:${ref}`),
    );
    if (push.status !== 0) throw pushRefusal(push);
    return updates.map(({ layer }) => layer.number);
  } catch (error) {
    if (error instanceof AccountChangedError || error instanceof MergeWriteRefusedError)
      throw error;
    throw new MergeWriteRefusedError(
      pushing ? "outcome_unknown" : "not_mergeable",
      pushing
        ? "Could not confirm the atomic push — check the stack on GitHub"
        : "Could not prepare the stack — no branches were pushed",
    );
  } finally {
    // Cleanup failure must never convert a successful push into a failed
    // operation a reviewer might retry, or hide the original refusal.
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
      console.warn("purr: could not remove a temporary stack checkout");
    });
  }
}
