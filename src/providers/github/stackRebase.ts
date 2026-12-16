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
  currentRefName?: string;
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
          nodes{
            ... on BaseRefForcePushedEvent {ref{name} beforeCommit{oid} afterCommit{oid}}
            ... on BaseRefChangedEvent {currentRefName}
          }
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

interface Rewrite {
  before: string;
  after: string;
}

const rewriteTips = ({ before, after }: Rewrite) => [before, after];

/** Only events for the current parent are evidence. Never cross a retarget
 * to recover a missing link from a different branch. */
async function rewritesFor(writer: StackWriter, layer: MergeStackLayer, signal: AbortSignal) {
  const rewrites: Rewrite[] = [];
  for await (const event of baseEvents(writer, layer, signal)) {
    if (event?.currentRefName !== undefined) {
      if (!rewrites.length || event.currentRefName !== layer.baseName) throw unknownBase(layer);
      break;
    }
    const before = event?.beforeCommit?.oid;
    const after = event?.afterCommit?.oid;
    if (
      event?.ref?.name !== layer.baseName ||
      !before ||
      !oidPattern.test(before) ||
      !after ||
      !oidPattern.test(after)
    )
      throw unknownBase(layer);
    rewrites.push({ before, after });
  }
  return rewrites;
}

/** Select a boundary by following exact rewrite links from newest to oldest.
 * A normal advance or a child already on the latest rewrite uses the
 * unique common base, which must lie within the preceding layer. */
async function selectCutoff(
  git: StackGit,
  layer: MergeStackLayer,
  base: string,
  parentCutoff: string | undefined,
  rewrites: readonly Rewrite[],
  common: string,
) {
  const head = layer.headOid;
  const latest = rewrites[0];
  if (latest) {
    if (!(await git.contains(base, latest.after))) throw unknownBase(layer);
    if (!(await git.contains(head, latest.after))) {
      let expected = latest.after;
      for (const { before, after } of rewrites) {
        if (after !== expected) throw unknownBase(layer);
        if (await git.contains(head, before)) return before;
        expected = before;
      }
      throw unknownBase(layer);
    }
  }
  if (parentCutoff && (common === parentCutoff || !(await git.contains(common, parentCutoff))))
    throw unknownBase(layer);
  return common;
}

/** The replay range must exclude every commit shared with any known base.
 * Check all historical intersections independently of cutoff selection.
 * A single merge base from REST cannot prove this for a criss-cross. */
async function layerBase(
  git: StackGit,
  layer: MergeStackLayer,
  base: string,
  parentCutoff: string | undefined,
  rewrites: readonly Rewrite[],
) {
  const head = layer.headOid;
  const common = await git.run("merge-base", "--all", base, head);
  if (!oidPattern.test(common)) throw unknownBase(layer);
  const cutoff = await selectCutoff(git, layer, base, parentCutoff, rewrites, common);
  // With head first, git merge-base compares it with the union of the
  // remaining histories. --all keeps incomparable forks. A dominated
  // fork is already covered by checking its descendant.
  const tips = new Set([base, ...rewrites.flatMap(rewriteTips)]);
  const forks = tips.size === 1 ? common : await git.run("merge-base", "--all", head, ...tips);
  for (const fork of forks.split("\n")) {
    if (!oidPattern.test(fork) || (fork !== cutoff && !(await git.contains(cutoff, fork))))
      throw unknownBase(layer);
  }
  return cutoff;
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
    const histories: Rewrite[][] = [];
    for (const layer of layers) {
      histories.push(await rewritesFor(writer, layer, git.signal));
    }
    await git.completeHistory([...new Set(histories.flat().flatMap(rewriteTips))]);
    const plan: { layer: MergeStackLayer; cutoff: string }[] = [];
    for (const [i, layer] of layers.entries()) {
      const cutoff = await layerBase(git, layer, tips[i]!, plan.at(-1)?.cutoff, histories[i]!);
      plan.push({ layer, cutoff });
    }
    // Verify even a currently linear prefix. A rewind can make the
    // apparent base an ancestor while leaving displaced work in the stack.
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
