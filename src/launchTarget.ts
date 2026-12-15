import { isUrlShaped } from "@purr/github-refs";

import { insideRepo } from "./git.ts";
import { notAPullRequestOn, type GitHub } from "./github.ts";
import type { ProviderCapabilities } from "@purr/api-types";
import { parsePrRef, type PrRef } from "./sessions.ts";

/** The repo the cwd's branch belongs to, split into a PR ref with `number`. */
export const refInCwdRepo = async (number: number, github: GitHub): Promise<PrRef> => {
  const repo = await github.currentRepo();
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`unexpected repo name: ${repo}`);
  // Canonical lowercase, like every parsed ref — this feeds /api/boot and the URL hash.
  return { owner: owner.toLowerCase(), repo: name.toLowerCase(), number };
};

/**
 * Resolves a launch target (number, branch, URL, owner/repo#N, or inferred cwd branch)
 * to a canonical lowercase PrRef.
 *
 * An explicit `target` (`origin` is the configured host's web origin):
 * - PR URLs on `origin` and owner/repo#N resolve anywhere; any other URL is refused.
 * - Bare numbers and branch names resolve against the upstream/base repo (requiring insideRepo()).
 * - If not inside a repo and not a self-contained URL or owner/repo#N, throws:
 *   `cannot resolve "${spec}" — pass a PR URL or owner/repo#N, or run inside a clone`.
 * - If resolution fails (e.g. PR not found), throws the underlying error (e.g. SubjectNotFoundError).
 *
 * If `target` is undefined, null, or empty string:
 * - If inside a repo, infers the PR for the current branch. If no PR exists, returns null.
 * - If not inside a repo, returns null.
 */
export async function resolveLaunchTarget(
  github: GitHub,
  target: string,
  host: { origin: string; capabilities: ProviderCapabilities },
): Promise<PrRef>;
export async function resolveLaunchTarget(
  github: GitHub,
  target: string | null | undefined,
  host: { origin: string; capabilities: ProviderCapabilities },
): Promise<PrRef | null>;
export async function resolveLaunchTarget(
  github: GitHub,
  target: string | null | undefined,
  { origin, capabilities }: { origin: string; capabilities: ProviderCapabilities },
): Promise<PrRef | null> {
  const trimmed = target?.trim();
  if (!trimmed) {
    if (!(await insideRepo())) return null;
    try {
      const { pr } = await github.pullRequest(undefined, { capabilities });
      return await refInCwdRepo(pr.number, github);
    } catch {
      return null;
    }
  }

  const parsed = parsePrRef(trimmed, { origin });
  if (parsed) return parsed;
  // A link that is not a PR on this host (another host, credentials, another scheme) is
  // refused here, before any branch lookup could read it as `owner:branch`.
  if (isUrlShaped(trimmed)) throw new Error(notAPullRequestOn(origin));

  if (!(await insideRepo())) {
    throw new Error(
      `cannot resolve "${trimmed}" — pass a PR URL or owner/repo#N, or run inside a clone`,
    );
  }

  const { pr } = await github.pullRequest(trimmed, { capabilities });
  return await refInCwdRepo(pr.number, github);
}
