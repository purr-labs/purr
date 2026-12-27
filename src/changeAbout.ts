// What is said of a change, read for its conversations with a model (`ai/about.ts`), whichever
// provider serves it: its provider's path says what it is read from at the time (`AboutSource`).

import { MAX_ARTIFACT_BODY_BYTES } from "@purr/api-types";
import type { ArtifactSummary, ProviderCapabilities, ReviewPayload } from "@purr/api-types";
import { isPrRev } from "@purr/scope";
import { talkOf, type AboutChange, type Talk } from "./ai/about.ts";
import type { ArtifactService } from "./artifacts/service.ts";
import type { ArtifactRead } from "./changeRoutes.ts";
import * as git from "./git.ts";
import { splitReviewPayload } from "./prLayers.ts";
import { changeKey, type ChangeRef } from "./providers/dispatch.ts";
import type { Session } from "./review.ts";
import { prCommitRefsOf } from "./routeReads.ts";
import { knownScopeRevs, resolvedHeadScope } from "./scopeResolver.ts";

/** The most commits of a change whose messages a model may read, and of those together. */
const MAX_AI_COMMITS = 1000;
const MAX_AI_COMMITS_BYTES = 5 * 1024 * 1024;

/** A change as it is served now, and how what is said of it is read. */
export interface AboutSource {
  readonly id: ChangeRef;
  readonly session: Session;
  /** Its review, as the page shows it. */
  readonly review: () => Promise<ReviewPayload>;
  /**
   * As `ChangeHost.artifactRead`, for several requests that are one reading: all of them go out
   * as the one it is served to now, and are refused once that is somebody else.
   */
  readonly artifactRead: (commit: string) => ArtifactRead | Promise<ArtifactRead>;
}

/**
 * Reads what is said of a change for its conversations, always of the session it is served from
 * at the time, `served`, which refuses once whose it is does not stand. It is no request: like a
 * refresh in the background it holds no admission, so a release never waits for it.
 */
export type AboutOf = (
  capabilities: ProviderCapabilities,
  served: () => Promise<AboutSource>,
  /** How the stack it is in is read, where its provider has them. */
  stack?: AboutChange["stack"],
) => AboutChange;

export const createAboutOf =
  (artifacts: Pick<ArtifactService, "newest" | "source">): AboutOf =>
  (capabilities, served, stack) => {
    const talk = async (): Promise<Talk> => {
      const { session, review: read } = await served();
      // Without what only the reader sees: a review they have not sent, or a comment waiting to be.
      const { shared } = splitReviewPayload(await read());
      const { base, head, pr } = session;
      const commits = await prCommitRefsOf(session);
      const known = knownScopeRevs(session);
      return talkOf(shared, {
        author: pr.author?.login,
        base,
        head,
        isRev: (rev) => isPrRev({ base, head, commits }, rev, known),
      });
    };
    let talking: Promise<Talk> | null = null;
    /** The newest version of each artifact, and how to read one. */
    const newestArtifacts = async () => {
      const { id, session, artifactRead } = await served();
      const { ops, ctx, account } = await artifactRead(resolvedHeadScope(session).right);
      const key = changeKey(id);
      const list = await artifacts.newest(ops, key, ctx, account);
      return {
        list,
        source: async (one: ArtifactSummary) =>
          await artifacts.source(ops, key, ctx, one.key, one.newest.fingerprint, account),
      };
    };
    const entryOf = ({ key, format, newest }: ArtifactSummary) => ({
      key,
      title: newest.title,
      format,
      size: newest.size,
      by: (newest.updatedBy ?? newest.createdBy)?.login,
    });
    return {
      talk: () => {
        // Asked for twice at once, it is read once.
        talking ??= talk().finally(() => {
          talking = null;
        });
        return talking;
      },
      commits: async (signal) => {
        const { session } = await served();
        const all = session.pr.commits.map(({ oid }) => oid);
        const read = all.slice(0, MAX_AI_COMMITS);
        const texts = await git.commitTexts(read, MAX_AI_COMMITS_BYTES, {
          dir: session.dir,
          signal,
        });
        return {
          commits: texts.map(({ oid, author, message }) => ({ oid, by: author, message })),
          hasMore: session.commitsPaging !== undefined || all.length > read.length,
        };
      },
      ...(capabilities.artifacts
        ? {
            artifacts: {
              list: async () => {
                const { list } = await newestArtifacts();
                return { artifacts: list.artifacts.map(entryOf), hasMore: list.truncated };
              },
              read: async (key) => {
                const { list, source } = await newestArtifacts();
                const one = list.artifacts.find((artifact) => artifact.key === key);
                if (one === undefined) return null;
                const entry = entryOf(one);
                const isText =
                  one.format !== "unsupported" && entry.size <= MAX_ARTIFACT_BODY_BYTES;
                return { ...entry, text: isText ? (await source(one)).body : null };
              },
            },
          }
        : {}),
      ...(capabilities.nativeStacks && stack ? { stack } : {}),
    };
  };
