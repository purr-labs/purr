import type { Outbound } from "../fetch.ts";
import type { TtlCache } from "../cache.ts";
import type { ImageRef } from "./reference.ts";

const DAY = 24 * 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface DockerImageFacts {
  publishedAt: string | null;
  official: boolean;
  pulls: number | null;
  stars: number | null;
  digest: string | null;
  pinCurrent: boolean | null;
  visible: boolean;
  versionNotFound: boolean;
  unavailable: string[];
}

const ACCEPT_HEADER = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

interface HubRepoResponse {
  pull_count?: number;
  star_count?: number;
  description?: string;
  status_description?: string;
}

interface HubTagImage {
  architecture?: string;
  os?: string;
  digest?: string;
}

interface HubTagResponse {
  tag_last_pushed?: string;
  digest?: string;
  images?: HubTagImage[];
  tag_status?: string;
}

interface OciPlatform {
  os?: string;
  architecture?: string;
}

interface OciManifestEntry {
  digest?: string;
  platform?: OciPlatform;
}

interface OciManifestResponse {
  manifests?: OciManifestEntry[];
  config?: { digest?: string };
}

interface OciBlobResponse {
  created?: string;
}

export const fetchDockerFacts = async (
  ref: ImageRef,
  pinnedDigest: string | null,
  deps: { outbound: Outbound; cache: TtlCache; fresh?: boolean },
): Promise<DockerImageFacts> => {
  const { outbound, cache, fresh } = deps;

  if (ref.registry === "docker.io") {
    // 1. Docker Hub
    let ns = "library";
    let repoName = ref.repository;
    if (ref.repository.includes("/")) {
      const parts = ref.repository.split("/");
      ns = parts[0]!;
      repoName = parts[1]!;
    }

    const official = ns === "library";
    const repoUrl = `https://hub.docker.com/v2/repositories/${ns}/${repoName}/`;
    const repoKey = `docker:hub:repo:${ns}/${repoName}`;

    const repoDoc = await cache.get<HubRepoResponse | null>(repoKey, DAY, async () => {
      const res = await outbound.json<HubRepoResponse>(repoUrl, { fresh });
      if (res.kind === "not-found") return { kind: "not-found" };
      if (res.kind !== "ok" || !isRecord(res.value)) return { kind: "unavailable" };
      return { kind: "ok", value: res.value };
    });

    if (repoDoc.kind === "not-found") {
      return {
        publishedAt: null,
        official,
        pulls: null,
        stars: null,
        digest: null,
        pinCurrent: null,
        visible: false,
        versionNotFound: false,
        unavailable: [],
      };
    }

    if (repoDoc.kind === "unavailable") {
      return {
        publishedAt: null,
        official,
        pulls: null,
        stars: null,
        digest: null,
        pinCurrent: null,
        visible: true,
        versionNotFound: false,
        unavailable: ["docker.io"],
      };
    }

    const pulls = typeof repoDoc.value?.pull_count === "number" ? repoDoc.value.pull_count : null;
    const stars = typeof repoDoc.value?.star_count === "number" ? repoDoc.value.star_count : null;

    const tagUrl = `https://hub.docker.com/v2/repositories/${ns}/${repoName}/tags/${ref.tag}`;
    const tagKey = `docker:hub:tag:${ns}/${repoName}@${ref.tag}`;

    const tagDoc = await cache.get<HubTagResponse | null>(tagKey, DAY, async () => {
      const res = await outbound.json<HubTagResponse>(tagUrl, { fresh });
      if (res.kind === "not-found") return { kind: "not-found" };
      if (res.kind !== "ok" || !isRecord(res.value)) return { kind: "unavailable" };
      return { kind: "ok", value: res.value };
    });

    if (tagDoc.kind === "not-found") {
      return {
        publishedAt: null,
        official,
        pulls,
        stars,
        digest: null,
        pinCurrent: null,
        visible: true,
        versionNotFound: true,
        unavailable: [],
      };
    }

    if (tagDoc.kind === "unavailable") {
      return {
        publishedAt: null,
        official,
        pulls,
        stars,
        digest: null,
        pinCurrent: null,
        visible: true,
        versionNotFound: false,
        unavailable: ["docker.io"],
      };
    }

    const tagData = tagDoc.value;
    const publishedAt =
      typeof tagData?.tag_last_pushed === "string" ? tagData.tag_last_pushed : null;
    const digest = typeof tagData?.digest === "string" ? tagData.digest : null;
    const images = Array.isArray(tagData?.images) ? tagData.images : [];

    let pinCurrent: boolean | null = null;
    if (pinnedDigest) {
      pinCurrent = pinnedDigest === digest || images.some((img) => img.digest === pinnedDigest);
    }

    return {
      publishedAt,
      official,
      pulls,
      stars,
      digest,
      pinCurrent,
      visible: true,
      versionNotFound: false,
      unavailable: [],
    };
  }

  // 2. Public OCI registries (ghcr.io, quay.io, mcr.microsoft.com, etc.)
  const manifestUrl = `https://${ref.registry}/v2/${ref.repository}/manifests/${ref.tag}`;
  let token: string | null = null;

  let initialRes = await outbound.request<OciManifestResponse>(manifestUrl, {
    headers: { accept: ACCEPT_HEADER },
    fresh,
  });

  if (initialRes.kind === "unavailable") {
    return {
      publishedAt: null,
      official: false,
      pulls: null,
      stars: null,
      digest: null,
      pinCurrent: null,
      visible: true,
      versionNotFound: false,
      unavailable: [ref.registry],
    };
  }

  if (initialRes.status === 401) {
    const authHeader = initialRes.headers.get("www-authenticate") ?? "";
    const realmMatch = /realm="([^"]+)"/.exec(authHeader);
    const serviceMatch = /service="([^"]+)"/.exec(authHeader);
    const scopeMatch = /scope="([^"]+)"/.exec(authHeader);

    if (realmMatch) {
      const tokenUrl = new URL(realmMatch[1]!);
      if (serviceMatch) tokenUrl.searchParams.set("service", serviceMatch[1]!);
      if (scopeMatch) tokenUrl.searchParams.set("scope", scopeMatch[1]!);

      const tokenRes = await outbound.request<Record<string, unknown>>(tokenUrl.toString(), {
        fresh,
      });
      if (tokenRes.kind === "unavailable") {
        return {
          publishedAt: null,
          official: false,
          pulls: null,
          stars: null,
          digest: null,
          pinCurrent: null,
          visible: true,
          versionNotFound: false,
          unavailable: [ref.registry],
        };
      }

      if (tokenRes.status === 401 || tokenRes.status === 403) {
        return {
          publishedAt: null,
          official: false,
          pulls: null,
          stars: null,
          digest: null,
          pinCurrent: null,
          visible: false,
          versionNotFound: false,
          unavailable: [],
        };
      }

      if (tokenRes.status === 200 && tokenRes.value) {
        token =
          typeof tokenRes.value.token === "string"
            ? tokenRes.value.token
            : typeof tokenRes.value.access_token === "string"
              ? tokenRes.value.access_token
              : null;
      }
    }

    if (token) {
      initialRes = await outbound.request<OciManifestResponse>(manifestUrl, {
        headers: {
          accept: ACCEPT_HEADER,
          authorization: `Bearer ${token}`,
        },
        fresh,
      });
    }
  }

  if (initialRes.kind === "unavailable") {
    return {
      publishedAt: null,
      official: false,
      pulls: null,
      stars: null,
      digest: null,
      pinCurrent: null,
      visible: true,
      versionNotFound: false,
      unavailable: [ref.registry],
    };
  }

  if (initialRes.status === 404) {
    return {
      publishedAt: null,
      official: false,
      pulls: null,
      stars: null,
      digest: null,
      pinCurrent: null,
      visible: true,
      versionNotFound: true,
      unavailable: [],
    };
  }

  if (initialRes.status !== 200) {
    return {
      publishedAt: null,
      official: false,
      pulls: null,
      stars: null,
      digest: null,
      pinCurrent: null,
      visible: true,
      versionNotFound: false,
      unavailable: [ref.registry],
    };
  }

  const digest = initialRes.headers.get("docker-content-digest");
  const manifestData = initialRes.value;

  const allDigests: string[] = digest ? [digest] : [];
  let configDigest: string | null = null;

  if (manifestData && Array.isArray(manifestData.manifests)) {
    for (const m of manifestData.manifests) {
      if (typeof m.digest === "string") allDigests.push(m.digest);
    }

    const chosen =
      manifestData.manifests.find(
        (m) => m.platform?.os === "linux" && m.platform?.architecture === "amd64",
      ) ??
      manifestData.manifests.find(
        (m) => !(m.platform?.os === "unknown" && m.platform?.architecture === "unknown"),
      );

    if (chosen && typeof chosen.digest === "string") {
      const platUrl = `https://${ref.registry}/v2/${ref.repository}/manifests/${chosen.digest}`;
      const platRes = await outbound.request<OciManifestResponse>(platUrl, {
        headers: {
          accept: ACCEPT_HEADER,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        fresh,
      });
      if (
        platRes.kind === "response" &&
        platRes.status === 200 &&
        platRes.value &&
        isRecord(platRes.value.config) &&
        typeof platRes.value.config.digest === "string"
      ) {
        configDigest = platRes.value.config.digest;
      }
    }
  } else if (
    manifestData &&
    isRecord(manifestData.config) &&
    typeof manifestData.config.digest === "string"
  ) {
    configDigest = manifestData.config.digest;
  }

  let publishedAt: string | null = null;
  if (configDigest) {
    const blobUrl = `https://${ref.registry}/v2/${ref.repository}/blobs/${configDigest}`;
    const blobRes = await outbound.request<OciBlobResponse>(blobUrl, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      fresh,
    });
    if (
      blobRes.kind === "response" &&
      blobRes.status === 200 &&
      blobRes.value &&
      typeof blobRes.value.created === "string"
    ) {
      const createdTime = Date.parse(blobRes.value.created);
      if (createdTime >= Date.parse("1980-01-01T00:00:00Z")) {
        publishedAt = blobRes.value.created;
      }
    }
  }

  let pinCurrent: boolean | null = null;
  if (pinnedDigest) {
    pinCurrent = allDigests.includes(pinnedDigest);
  }

  return {
    publishedAt,
    official: false,
    pulls: null,
    stars: null,
    digest,
    pinCurrent,
    visible: true,
    versionNotFound: false,
    unavailable: [],
  };
};
