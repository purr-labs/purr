import type { DependencyChangeItem, DependencySignal } from "@purr/api-types";
import type { DeclaredDependency } from "../types.ts";
import type {
  Ecosystem,
  ManifestContext,
  ManifestScope,
  PreviousSide,
  Resolution,
} from "../ecosystems.ts";
import { composeReader, dockerfileReader } from "./manifests.ts";
import { imageDisplayName, parseImageRef } from "./reference.ts";
import { ALLOWED_IMAGE_REGISTRIES, dockerInsight, validateDockerQuery } from "./insight.ts";

export interface DockerManifestScope extends ManifestScope {
  owner: string;
}

const isDockerManifestScope = (scope: ManifestScope): scope is DockerManifestScope =>
  "owner" in scope;

const isAllowedImage = (name: string, owner: string): boolean => {
  const slashIdx = name.indexOf("/");
  if (slashIdx === -1) return false;
  const registry = name.slice(0, slashIdx);
  if (!ALLOWED_IMAGE_REGISTRIES.has(registry)) {
    return false;
  }
  const repository = name.slice(slashIdx + 1);
  const firstSegment = repository.split("/")[0] ?? "";
  if (owner && firstSegment.toLowerCase() === owner.toLowerCase()) {
    return false;
  }
  return true;
};

export const dockerEcosystem: Ecosystem = {
  id: "docker",
  manifestReaders: [dockerfileReader, composeReader],
  // oxlint-disable-next-line require-await
  async prepare(ctx: ManifestContext): Promise<ManifestScope> {
    const scope: DockerManifestScope = {
      notes: [],
      owner: ctx.owner,
    };
    return scope;
  },
  resolve(
    rawScope: ManifestScope,
    dep: DeclaredDependency,
    previous: PreviousSide | null,
  ): Resolution | null {
    const owner = isDockerManifestScope(rawScope) ? rawScope.owner : "";
    if (!isAllowedImage(dep.name, owner)) {
      return null;
    }

    const prevDep = previous?.dep ?? null;

    const signals: DependencySignal[] = [];
    if (!dep.range || dep.range === "latest") {
      signals.push({
        kind: "no-version-tag",
        level: "caution",
        text: "No version tag",
        detail: "Any tag without a digest can move",
      });
    }

    const rightParsed = parseImageRef(dep.spec);
    const rightDigest = rightParsed?.digest ?? null;

    const leftParsed = prevDep ? parseImageRef(prevDep.spec) : null;
    const leftDigest = leftParsed?.digest ?? null;

    const version = dep.range ?? "latest";
    const previousVersion = prevDep?.range ?? null;

    const lookup: DependencyChangeItem["lookup"] = {
      ecosystem: "docker",
      name: dep.name,
      version,
      range: version,
      pin: rightDigest,
    };

    const previousLookup: DependencyChangeItem["previousLookup"] = prevDep
      ? {
          ecosystem: "docker",
          name: prevDep.name,
          version: prevDep.range ?? "latest",
          range: prevDep.range ?? "latest",
          pin: leftDigest,
        }
      : null;

    return {
      displayName: imageDisplayName(dep.spec),
      lookup,
      previousLookup,
      version,
      previousVersion,
      versionSource: "tag",
      lockfile: null,
      signals,
    };
  },
  validateQuery: validateDockerQuery,
  insight: dockerInsight,
};
