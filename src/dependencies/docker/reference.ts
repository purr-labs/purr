/**
 * Container image reference parsing according to the OCI / Docker specification (spec §4.1).
 */

export interface ImageRef {
  registry: string;
  repository: string;
  tag: string;
  digest: string | null;
  name: string /* registry/repository */;
}

const DIGEST_REGEX = /^[a-z0-9]+:[a-f0-9]{32,}$/;
const TAG_REGEX = /^[\w][\w.-]{0,127}$/;

/**
 * Normalises an image reference to registry/repository, tag, and optional digest.
 * Returns null when invalid (uppercase, empty, bad digest, etc.).
 */
export const parseImageRef = (ref: string): ImageRef | null => {
  if (!ref || typeof ref !== "string" || ref !== ref.toLowerCase()) {
    return null;
  }
  if (/\s/.test(ref)) {
    return null;
  }

  let rest = ref;
  let digest: string | null = null;

  const atIndex = ref.indexOf("@");
  if (atIndex !== -1) {
    digest = ref.slice(atIndex + 1);
    rest = ref.slice(0, atIndex);
    if (!DIGEST_REGEX.test(digest)) {
      return null;
    }
  }

  if (!rest) {
    return null;
  }

  let registry = "docker.io";
  let remainder = rest;

  const slashIndex = rest.indexOf("/");
  if (slashIndex !== -1) {
    const firstComponent = rest.slice(0, slashIndex);
    if (
      firstComponent.includes(".") ||
      firstComponent.includes(":") ||
      firstComponent === "localhost"
    ) {
      registry = firstComponent;
      remainder = rest.slice(slashIndex + 1);
    }
  }

  if (registry === "index.docker.io" || registry === "registry-1.docker.io") {
    registry = "docker.io";
  }

  if (!remainder) {
    return null;
  }

  let repoPart = remainder;
  let tag = "latest";

  const colonIndex = remainder.lastIndexOf(":");
  if (colonIndex !== -1) {
    repoPart = remainder.slice(0, colonIndex);
    tag = remainder.slice(colonIndex + 1);
    if (!tag || !TAG_REGEX.test(tag)) {
      return null;
    }
  }

  if (!repoPart) {
    return null;
  }

  let repository = repoPart;
  if (registry === "docker.io" && !repoPart.includes("/")) {
    repository = `library/${repoPart}`;
  }

  const name = `${registry}/${repository}`;

  return {
    registry,
    repository,
    tag,
    digest,
    name,
  };
};

/**
 * Extracts the image reference as written in the manifest without tag or digest (spec §8.6).
 * e.g. "node:22-alpine" -> "node", "ghcr.io/astral-sh/uv:0.5" -> "ghcr.io/astral-sh/uv", "node@sha256:..." -> "node".
 */
export const imageDisplayName = (ref: string): string => {
  let rest = ref;
  const atIdx = rest.indexOf("@");
  if (atIdx !== -1) {
    rest = rest.slice(0, atIdx);
  }
  const slashIdx = rest.indexOf("/");
  if (slashIdx === -1) {
    const colonIdx = rest.lastIndexOf(":");
    return colonIdx === -1 ? rest : rest.slice(0, colonIdx);
  }
  const firstComponent = rest.slice(0, slashIdx);
  const isRegistry =
    firstComponent.includes(".") || firstComponent.includes(":") || firstComponent === "localhost";
  if (isRegistry) {
    const remainder = rest.slice(slashIdx + 1);
    const colonIdx = remainder.lastIndexOf(":");
    const repoPart = colonIdx === -1 ? remainder : remainder.slice(0, colonIdx);
    return `${firstComponent}/${repoPart}`;
  }
  const colonIdx = rest.lastIndexOf(":");
  return colonIdx === -1 ? rest : rest.slice(0, colonIdx);
};
