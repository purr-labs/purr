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

const available = async (git: StackGit, oid: string) =>
  (await git.raw("cat-file", "-e", oid + "^{commit}")).status === 0;

/** Use the same ancestry test outside the shallow checkout. Only an
 * explicit result for the pinned commit pair can prove containment. */
async function coversFork(
  git: StackGit,
  writer: StackWriter,
  repo: string,
  cutoff: string,
  fork: string,
) {
  if (cutoff === fork) return true;
  if (await available(git, fork)) return git.contains(cutoff, fork);
  return (await writer.mergeBaseFor(repo, fork, cutoff)) === fork;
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
  // The replay range must exclude every commit shared with a known base.
  // Collect all intersections independently of where the search ends.
  const common = await git.run("merge-base", "--all", base, head);
  if (!oidPattern.test(common)) throw unknownBase(layer);
  const forks = new Set([common]);
  let cutoff: string | undefined;
  let expected: string | undefined;
  for await (const event of baseEvents(writer, layer, git.signal)) {
    // Events before a retarget describe a different parent. A retarget
    // alone supplies no commit identity and cannot complete a broken chain.
    if (event?.currentRefName !== undefined) {
      if (!cutoff || event.currentRefName !== layer.baseName) throw unknownBase(layer);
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
    const present = await available(git, before);
    // Multiple historical merge bases are constraints, never competing
    // choices for the replay boundary. Each must pass the same check.
    const intersections = present
      ? (await git.run("merge-base", "--all", head, before)).split("\n")
      : [await writer.mergeBaseFor(repo, before, head)];
    for (const fork of intersections) {
      if (!fork || !oidPattern.test(fork)) throw unknownBase(layer);
      forks.add(fork);
    }

    if (cutoff) continue;
    if (expected) {
      if (after !== expected) throw unknownBase(layer);
    } else {
      if (after !== base && !(await git.contains(base, after))) throw unknownBase(layer);
      if (await git.contains(head, after)) {
        cutoff = common;
        continue;
      }
    }
    if (present && intersections.length === 1 && intersections[0] === before) cutoff = before;
    else expected = before;
  }
  if (!cutoff && expected) throw unknownBase(layer);
  cutoff ??= common;
  if (
    cutoff === common &&
    parentCutoff &&
    (cutoff === parentCutoff || !(await git.contains(cutoff, parentCutoff)))
  )
    throw unknownBase(layer);
  for (const fork of forks) {
    if (!(await coversFork(git, writer, repo, cutoff, fork))) throw unknownBase(layer);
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
    const plan: { layer: MergeStackLayer; cutoff: string }[] = [];
    for (const [i, layer] of layers.entries()) {
      const cutoff = await layerBase(git, writer, repo, layer, tips[i]!, plan.at(-1)?.cutoff);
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
