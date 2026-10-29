import type { DependencyInsightPayload, DependencySignal } from "@purr/api-types";
import { BadRequest } from "../../scope.ts";
import { parseImageRef } from "./reference.ts";
import { fetchDockerFacts } from "./registry.ts";
import { fetchEolFacts, resolveEolTargets } from "./eol.ts";
import type { EcosystemInsight, InsightDeps } from "../ecosystems.ts";
import type { InsightQuery } from "../insight.ts";

// oxlint-disable-next-line purr/no-adhoc-state -- constant: docker registry allowlist
export const ALLOWED_IMAGE_REGISTRIES = new Set([
  "docker.io",
  "ghcr.io",
  "quay.io",
  "mcr.microsoft.com",
  "public.ecr.aws",
  "gcr.io",
  "registry.k8s.io",
]);

export const validateDockerQuery = (query: InsightQuery): void => {
  const parsed = parseImageRef(query.name);
  if (!parsed) {
    throw new BadRequest("invalid image name");
  }
  if (!ALLOWED_IMAGE_REGISTRIES.has(parsed.registry)) {
    throw new BadRequest("non-public registry");
  }
  if (!query.version || !/^[\w][\w.-]{0,127}$/.test(query.version)) {
    throw new BadRequest("invalid version tag");
  }
  if (typeof query.range === "string" && query.range.length > 256) {
    throw new BadRequest("invalid range");
  }
  if (
    query.previousVersion !== undefined &&
    query.previousVersion !== null &&
    query.previousVersion !== ""
  ) {
    if (!/^[\w][\w.-]{0,127}$/.test(query.previousVersion)) {
      throw new BadRequest("invalid previousVersion");
    }
  }
  if (
    query.previousRange !== undefined &&
    query.previousRange !== null &&
    query.previousRange !== ""
  ) {
    if (typeof query.previousRange !== "string" || query.previousRange.length > 256) {
      throw new BadRequest("invalid previousRange");
    }
  }
  if (query.pin !== undefined && query.pin !== null && query.pin !== "") {
    if (!/^sha256:[0-9a-f]{64}$/.test(query.pin)) {
      throw new BadRequest("invalid pin digest");
    }
  }
};

export const dockerInsight = async (
  query: InsightQuery,
  deps: InsightDeps,
): Promise<DependencyInsightPayload> => {
  const { outbound, cache } = deps;
  const fresh = query.fresh;

  const parsed = parseImageRef(query.name)!;
  const tag = query.version ?? "latest";
  const refWithTag = { ...parsed, tag };
  const pinnedDigest = query.pin ?? parsed.digest ?? null;

  const prevEolTargets = query.previousVersion
    ? resolveEolTargets(parsed.name, query.previousVersion)
    : [];
  const [dockerFacts, currentEolFacts, prevEolFacts] = await Promise.all([
    fetchDockerFacts(refWithTag, pinnedDigest, { outbound, cache, fresh }),
    fetchEolFacts(resolveEolTargets(parsed.name, tag), { outbound, cache, fresh }),
    prevEolTargets.length > 0
      ? fetchEolFacts(prevEolTargets, { outbound, cache, fresh })
      : Promise.resolve([]),
  ]);

  if (query.previousVersion) {
    for (const fact of currentEolFacts) {
      const prevHadEol = prevEolFacts.some(
        (p) => p.product === fact.product && p.cycle === fact.cycle && p.isEol,
      );
      fact.introduced = fact.isEol && !prevHadEol;
    }
  } else {
    for (const fact of currentEolFacts) {
      fact.introduced = false;
    }
  }

  const signals: DependencySignal[] = [];

  if (query.previousVersion) {
    for (const prev of prevEolFacts) {
      if (prev.isEol) {
        const stillEol = currentEolFacts.some(
          (curr) => curr.product === prev.product && curr.cycle === prev.cycle && curr.isEol,
        );
        if (!stillEol) {
          signals.push({
            kind: "leaves-end-of-life",
            level: "good",
            text: `Leaves ${prev.label} ${prev.cycle} end-of-life`,
            detail: null,
          });
        }
      }
    }
  }

  if (dockerFacts.versionNotFound) {
    signals.push({
      kind: "not-found",
      level: "caution",
      text: "Tag not found",
      detail: null,
    });
  }

  for (const fact of currentEolFacts) {
    if (fact.isEol) {
      const text = fact.introduced
        ? `${fact.label} ${fact.cycle} end-of-life · new`
        : `${fact.label} ${fact.cycle} end-of-life`;
      signals.push({
        kind: "end-of-life",
        level: "caution",
        text,
        detail: fact.eolDate ? `End-of-life since ${fact.eolDate}` : null,
      });
    }
  }

  if (!tag || tag === "latest") {
    signals.push({
      kind: "no-version-tag",
      level: "caution",
      text: "No version tag",
      detail: "Any tag without a digest can move",
    });
  }

  const links: { label: string; url: string }[] =
    parsed.registry === "docker.io"
      ? [{ label: "Docker Hub", url: `https://hub.docker.com/r/${parsed.repository}` }]
      : [{ label: parsed.registry, url: `https://${parsed.name}` }];

  return {
    ecosystem: "docker",
    name: query.name,
    version: tag,
    versionSource: "tag",
    publishedAt: dockerFacts.publishedAt,
    latestVersion: null,
    latestPublishedAt: null,
    deprecated: null,
    license: null,
    repo: null,
    advisories: [],
    fixedByChange: [],
    endOfLife: currentEolFacts,
    links,
    details: {
      kind: "docker",
      registry: parsed.registry,
      official: dockerFacts.official,
      pulls: dockerFacts.pulls,
      stars: dockerFacts.stars,
      digest: dockerFacts.digest,
      pinnedDigest,
      pinCurrent: dockerFacts.pinCurrent,
      visible: dockerFacts.visible,
    },
    signals,
    unavailable: dockerFacts.unavailable,
    notFound: false,
    versionNotFound: dockerFacts.versionNotFound,
    noMatchingVersion: false,
  };
};

export const dockerEcosystemInsight: EcosystemInsight = {
  id: "docker",
  validateQuery: validateDockerQuery,
  insight: dockerInsight,
};
