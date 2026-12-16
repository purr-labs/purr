// GitHub's single-PR update mutation has no old-base parameter. Keep all
// rewritten commits private until the whole chain can be published together.
import {
  MergeWriteRefusedError,
  type StackRebaseInput,
  type MergeStackLayer,
} from "../operations.ts";

import {
  withStackRepository,
  oidPattern,
  type StackGit,
  type StackWriter,
  type StackUpdate,
} from "./stackRepository.ts";

interface BaseEvent {
  ref?: { name: string } | null;
  beforeCommit?: { oid: string } | null;
  afterCommit?: { oid: string } | null;
}

interface BaseEventPage {
  nodes: (BaseEvent | null)[];
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
}

/** Newest first. A retarget or a missing event is a boundary, never a reason
 * to skip ahead to an older force push on a branch with the same name. */
async function* baseEvents(writer: StackWriter, layer: MergeStackLayer, signal: AbortSignal) {
  let before: string | null = null;
  do {
    const answer: { data: { node: { timelineItems: BaseEventPage } | null } } =
      await writer.graphql(
        writer.lease,
        `query StackPreviousBases($id:ID!,$before:String){
      node(id:$id){ ... on PullRequest {
        timelineItems(last:20,before:$before,itemTypes:[BASE_REF_FORCE_PUSHED_EVENT,BASE_REF_CHANGED_EVENT]){
          pageInfo{hasPreviousPage startCursor}
          nodes{ ... on BaseRefForcePushedEvent {ref{name} beforeCommit{oid} afterCommit{oid}} }
        }
      }}
    }`,
        { id: layer.changeId, before },
        { signal },
      );
    const page = answer.data.node?.timelineItems;
    if (!page) throw unknownBase(layer);
    yield* page.nodes.toReversed();
    if (!page.pageInfo.hasPreviousPage) return;
    if (!page.pageInfo.startCursor || page.pageInfo.startCursor === before || !page.nodes.length)
      throw unknownBase(layer);
    before = page.pageInfo.startCursor;
  } while (before);
}

function unknownBase(layer: MergeStackLayer) {
  return new MergeWriteRefusedError(
    "not_mergeable",
    `Cannot verify the previous base of #${layer.number} — rebase it manually`,
    { failedAt: layer.number },
  );
}

/** Choose a cutoff from the original tips, before rewriting any branch.
 * A normal advance shares history. After a rewrite we need proof that
 * the child includes the new history, or the old tip to exclude. */
async function layerBase(
  git: StackGit,
  writer: StackWriter,
  repo: string,
  layer: MergeStackLayer,
  base: string,
  parentCutoff: string | undefined,
): Promise<string> {
  const head = layer.headOid;
  if (await git.contains(head, base)) return base;
  // If the layer includes the latest rewrite, we can use the common
  // ancestor only after ruling out older displaced work. Otherwise follow
  // the chain of exact tip ids to the first base present in the layer.
  let history: "unseen" | "shared" | { expected: string } = "unseen";
  for await (const event of baseEvents(writer, layer, git.signal)) {
    const after = event?.afterCommit?.oid;
    const before = event?.beforeCommit?.oid;
    if (
      event?.ref?.name !== layer.baseName ||
      !after ||
      !oidPattern.test(after) ||
      !before ||
      !oidPattern.test(before)
    )
      throw unknownBase(layer);

    if (history === "unseen") {
      if (after !== base && !(await git.contains(base, after))) throw unknownBase(layer);
      if (await git.contains(head, after)) history = "shared";
    } else if (history !== "shared" && history.expected !== after) {
      throw unknownBase(layer);
    }

    const present = (await git.raw("cat-file", "-e", before + "^{commit}")).status === 0;
    if (history === "shared") {
      // An old base can have advanced past the child's fork before
      // being rewound. Check *all* their shared work, not just its tip.
      const fork = present
        ? await git.run("merge-base", "--all", head, before)
        : await writer.mergeBaseFor(repo, before, head);
      if (!fork || !oidPattern.test(fork) || !(await git.contains(base, fork)))
        throw unknownBase(layer);
      continue;
    }
    // Only exact event links can bridge intermediate tips gone from Git.
    if (present && (await git.contains(head, before))) return before;
    history = { expected: before };
  }
  if (typeof history === "object") throw unknownBase(layer);
  const common = await git.run("merge-base", "--all", base, head);
  if (!oidPattern.test(common)) throw unknownBase(layer);
  // Compare against the parent's verified starting point, even when
  // the grandparent has itself moved since the child branched.
  if (parentCutoff && (common === parentCutoff || !(await git.contains(common, parentCutoff))))
    throw unknownBase(layer);
  return common;
}

async function replayLayer(
  repo: StackGit,
  layer: MergeStackLayer,
  parent: string,
  cutoff: string,
): Promise<string> {
  const { raw, run: git, contains } = repo;
  const { headOid: head, number } = layer;
  // Independently check the final tree against the layer's complete delta.
  // Flattening a merge must never silently discard its conflict resolutions.
  const expected = await raw("merge-tree", "--write-tree", "--merge-base=" + cutoff, parent, head);
  const conflict = () =>
    new MergeWriteRefusedError("update_conflict", `#${number} conflicts with ${layer.baseName}`, {
      failedAt: number,
    });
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
  if (next === parent)
    throw new MergeWriteRefusedError(
      "not_mergeable",
      `The changes in #${number} are already in ${layer.baseName} — check the empty layer before rebasing`,
      { failedAt: number },
    );
  if (
    !(await contains(next, parent)) ||
    (await git("rev-parse", "HEAD^{tree}")) !== expected.stdout.toString().split("\n", 1)[0]
  )
    throw new MergeWriteRefusedError(
      "not_mergeable",
      `Cannot preserve the changes in #${number} — rebase it manually`,
      { failedAt: number },
    );
  return next;
}

export function rebaseGitHubStack(
  writer: StackWriter,
  repo: string,
  input: StackRebaseInput,
): Promise<number[]> {
  const { layers } = input;
  return withStackRepository(writer, repo, input, async (git, trunk) => {
    // Each layer starts at the original tip of the branch below it.
    // Plan against a single snapshot, then replay against the new tips.
    const tips = [trunk, ...layers.map((layer) => layer.headOid)];
    const plan: { layer: MergeStackLayer; cutoff: string }[] = [];
    for (const [i, layer] of layers.entries()) {
      const cutoff = await layerBase(git, writer, repo, layer, tips[i]!, plan.at(-1)?.cutoff);
      plan.push({ layer, cutoff });
    }
    const updates: StackUpdate[] = [];
    let parent = trunk;
    for (const { layer, cutoff } of plan) {
      if (parent === cutoff) {
        parent = layer.headOid;
        continue;
      }
      parent = await replayLayer(git, layer, parent, cutoff);
      updates.push({ layer, oid: parent });
    }
    return updates;
  });
}
