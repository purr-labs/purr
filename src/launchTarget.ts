import { isUrlShaped } from "@purr/github-refs";

import { insideRepo } from "./git.ts";
import { notAPullRequestOn, type GitHub } from "./github.ts";
import type { ProviderCapabilities } from "@purr/api-types";
import { parsePrRef, type PrRef } from "./sessions.ts";
import type { Account } from "./account/account.ts";

/** What the command line asks a launch to open: a target, or else its directory's own PR. */
export interface LaunchRequest {
  readonly target: string | undefined;
}

/** What came of a launch, once its window can open. A launch that fails has none: it rejects. */
export type LaunchOutcome =
  /** The PR is open; `ref` spells its repository as GitHub does. */
  | { kind: "opened"; ref: PrRef; host: string; title: string }
  /** The local change `name` (`<owner>/<repo>#<number>`, as shown) is open: it is on no host. */
  | { kind: "local"; name: string; title: string }
  /** The PR named is not open here (another window has it, say), and why; its tab says so too. */
  | { kind: "refused"; error: string }
  /** No PR is open: none was named, or the page is told what came of the locator that was. */
  | { kind: "none" }
  /** The target is kept until an account of `host` can act. */
  | { kind: "sign-in"; host: string }
  /** The target is kept until `host` is added. */
  | { kind: "add-server"; host: string }
  /** `host`, which the launch needs, could not be started: only where purr has several. */
  | { kind: "host-failed"; host: string; error: string };

/** `target` as a page is told it: a link only generically, for it may hold a password. */
export const launchTargetLabel = (target: string): string =>
  isUrlShaped(target) ? "the PR URL given" : target;

/** The repo the cwd's branch belongs to, split into a PR ref with `number`. */
export const refInCwdRepo = async (number: number, github: GitHub): Promise<PrRef> => {
  const repo = await github.currentRepo();
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`unexpected repo name: ${repo}`);
  // Canonical lowercase, like every parsed ref — this feeds /api/launch and the URL hash.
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

/**
 * How the web UI launches on the command line's `target`: the PR to pre-open now (`initial`), or
 * the target the server resolves once it can (`launchTarget`). It is resolved now when signed in,
 * and kept as the launch intent otherwise. Never a locator: the server's dispatcher resolves one.
 */
export const launchIntent = async (
  target: string | undefined,
  {
    account,
    github,
    capabilities,
  }: {
    account: Account;
    github: GitHub;
    capabilities: ProviderCapabilities;
  },
): Promise<{ initial: PrRef | null; launchTarget: string | null }> => {
  if (account.state().kind === "signed-in") {
    // Signed in at startup: a target that does not resolve fails the launch.
    const initial = await resolveLaunchTarget(github, target, {
      origin: account.host().web,
      capabilities,
    });
    return { initial, launchTarget: null };
  }
  // Not signed in at startup (signed out or unverified): the raw target is the pending launch
  // intent, resolved once signed in.
  return {
    initial: null,
    launchTarget: target !== undefined ? target : (await insideRepo()) ? "" : null,
  };
};
