// GitHub's single-PR update mutation has no old-base parameter. Keep all
// rewritten commits private until the whole chain can be published together.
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

type Writer = Pick<GitHub, "account" | "scope" | "graphql"> & { lease: Lease };
const oidPattern = /^[a-f0-9]{40}$/;
const branch = (name: string) => `refs/heads/${name}`;

async function previousBases(writer: Writer, layer: MergeStackLayer, signal: AbortSignal) {
  const answer = await writer.graphql<{
    node: {
      timelineItems: {
        nodes: { ref?: { name: string } | null; beforeCommit?: { oid: string } | null }[];
      };
    } | null;
  }>(
    writer.lease,
    `query StackPreviousBases($id:ID!){
      node(id:$id){ ... on PullRequest {
        timelineItems(last:50,itemTypes:[BASE_REF_FORCE_PUSHED_EVENT]){
          nodes{ ... on BaseRefForcePushedEvent {ref{name} beforeCommit{oid}} }
        }
      }}
    }`,
    { id: layer.changeId },
    { signal },
  );
  const events = answer.data.node?.timelineItems.nodes;
  if (
    !events ||
    events.some(
      (event) =>
        event?.ref?.name !== layer.baseName || !oidPattern.test(event.beforeCommit?.oid ?? ""),
    )
  ) {
    throw new MergeWriteRefusedError(
      "not_mergeable",
      `Cannot verify the previous base of #${layer.number} — rebase it manually`,
      { failedAt: layer.number },
    );
  }
  return events.map((event) => event.beforeCommit!.oid);
}

export async function rebaseGitHubStack(
  writer: Writer,
  repo: string,
  { layers, cacheDir, beforePush, requireLiveWriter }: StackRebaseInput,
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
    const env = localGitEnv();
    env.GIT_COMMITTER_NAME = lease.principal.login;
    env.GIT_COMMITTER_EMAIL = `${lease.principal.login}@users.noreply.github.com`;
    const options = [
      "-c",
      "core.hooksPath=" + join(cwd, ".git", "disabled-hooks"),
      "-c",
      "gc.auto=0",
    ];
    const raw = (...args: string[]) => gitRaw([...options, ...args], { cwd, env, signal });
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
    // Without a complete cache bound the download. A missing cutoff must
    // stop the replay instead of deepening a user's shallow clone.
    const fetch = await remote(
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      ...(cached ? [] : ["--depth=512"]),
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
    const oldBase = async (layer: MergeStackLayer, i: number): Promise<string> => {
      const { headOid: head, number } = layer;
      let cutoff = layers[i - 1]?.headOid;
      if (!cutoff) {
        cutoff = await git("merge-base", "--all", trunk, head);
        if (!oidPattern.test(cutoff))
          throw new MergeWriteRefusedError("not_mergeable", "Cannot identify a unique trunk base");
      } else if (!(await contains(head, cutoff))) {
        // A parent already rewritten before this run is no longer an ancestor.
        // Its ordinary merge-base may include the parent's old work in the child.
        const candidates = await previousBases(writer, layer, signal);
        // With no base rewrites in the PR's timeline, the parent may simply
        // have advanced. Require a unique common commit within this layer,
        // strictly above the grandparent's history.
        if (candidates.length === 0) {
          const common = await git("merge-base", "--all", cutoff, head);
          if (
            oidPattern.test(common) &&
            !(await contains(layers[i - 2]?.headOid ?? trunk, common))
          ) {
            candidates.push(common);
          }
        }
        cutoff = undefined;
        for (const candidate of candidates) {
          if ((await raw("cat-file", "-e", candidate)).status !== 0) continue;
          if (!(await contains(head, candidate))) continue;
          if (!cutoff || (await contains(candidate, cutoff))) cutoff = candidate;
          else if (!(await contains(cutoff, candidate))) {
            cutoff = undefined;
            break;
          }
        }
        if (!cutoff)
          throw new MergeWriteRefusedError(
            "not_mergeable",
            `Cannot verify the previous base of #${number} — rebase it manually`,
            { failedAt: number },
          );
      }
      return cutoff;
    };

    const replayLayer = async (
      layer: MergeStackLayer,
      parent: string,
      cutoff: string,
    ): Promise<string> => {
      const { headOid: head, number } = layer;
      // Independently check the final tree against the layer's complete delta.
      // Flattening a merge must never silently discard its conflict resolutions.
      const expected = await raw(
        "merge-tree",
        "--write-tree",
        "--merge-base=" + cutoff,
        parent,
        head,
      );
      const conflict = () =>
        new MergeWriteRefusedError(
          "update_conflict",
          `#${number} conflicts with ${layer.baseName}`,
          { failedAt: number },
        );
      if (expected.status === 1) throw conflict();
      if (expected.status !== 0)
        throw new MergeWriteRefusedError(
          "not_mergeable",
          "Git could not verify the stack with merge-tree --merge-base",
        );
      await git("checkout", "--detach", "-q", head);
      const replay = await raw("rebase", "--onto", parent, cutoff);
      if (replay.status !== 0) {
        if (await git("ls-files", "--unmerged")) throw conflict();
        throw new MergeWriteRefusedError("not_mergeable", `Git could not rebase #${number}`, {
          failedAt: number,
        });
      }
      const next = await git("rev-parse", "HEAD");
      if (
        next === parent ||
        !(await contains(next, parent)) ||
        (await git("rev-parse", "HEAD^{tree}")) !== expected.stdout.toString().split("\n", 1)[0]
      )
        throw new MergeWriteRefusedError(
          "not_mergeable",
          `Cannot preserve the changes in #${number} — rebase it manually`,
          { failedAt: number },
        );
      return next;
    };

    const updates: { layer: MergeStackLayer; oid: string }[] = [];
    let parent = trunk;
    for (const [i, layer] of layers.entries()) {
      if (await contains(layer.headOid, parent)) {
        parent = layer.headOid;
        continue;
      }
      parent = await replayLayer(layer, parent, await oldBase(layer, i));
      updates.push({ layer, oid: parent });
    }
    if (!updates.length) return [];
    await beforePush();
    const refs = await remote("ls-remote", "--refs", url, ...names.map(branch));
    const lines = new Set(refs.stdout.toString().split("\n"));
    if (
      refs.status !== 0 ||
      names.some(
        (name, i) => !lines.has(`${i === 0 ? trunk : layers[i - 1]!.headOid}\t${branch(name)}`),
      )
    )
      throw new MergeWriteRefusedError(
        "base_moved",
        "The stack or trunk changed — refresh and retry",
      );
    pushing = true;
    const push = await remote(
      "push",
      "--atomic",
      "--porcelain",
      "--no-recurse-submodules",
      ...updates.map(
        ({ layer }) => `--force-with-lease=${branch(layer.headName)}:${layer.headOid}`,
      ),
      url,
      ...updates.map(({ layer, oid }) => `${oid}:${branch(layer.headName)}`),
    );
    if (push.status !== 0) {
      if (push.stdout.toString().includes("stale info"))
        throw new MergeWriteRefusedError("head_moved", "A branch changed — refresh the stack");
      if (push.stdout.toString().includes("!\t"))
        throw new MergeWriteRefusedError(
          "blocked",
          "GitHub refused the atomic stack push — check branch rules and write access",
        );
      throw new MergeWriteRefusedError(
        "outcome_unknown",
        "Could not confirm the atomic push — check the stack on GitHub",
      );
    }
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
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
