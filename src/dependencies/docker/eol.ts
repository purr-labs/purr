import type { EolFact } from "@purr/api-types";
import type { Outbound } from "../fetch.ts";
import type { TtlCache } from "../cache.ts";

const DAY = 24 * 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface EolTarget {
  product: string;
  cycle?: string;
  codename?: string;
}

interface ProductRule {
  product: string;
  cycleRule: "major" | "major.minor" | "ubuntu" | "debian";
}

const PRODUCT_RULES: { match: (name: string) => boolean; rule: ProductRule }[] = [
  { match: (n) => n === "docker.io/library/node", rule: { product: "nodejs", cycleRule: "major" } },
  {
    match: (n) => n === "docker.io/library/python",
    rule: { product: "python", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/golang",
    rule: { product: "go", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/ruby",
    rule: { product: "ruby", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/php",
    rule: { product: "php", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/redis",
    rule: { product: "redis", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/nginx",
    rule: { product: "nginx", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/mysql",
    rule: { product: "mysql", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/mongo" || n === "docker.io/library/mongodb",
    rule: { product: "mongodb", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/postgres",
    rule: { product: "postgresql", cycleRule: "major" },
  },
  {
    match: (n) => n === "docker.io/library/eclipse-temurin",
    rule: { product: "eclipse-temurin", cycleRule: "major" },
  },
  {
    match: (n) => n === "docker.io/library/amazoncorretto",
    rule: { product: "amazon-corretto", cycleRule: "major" },
  },
  {
    match: (n) => n.startsWith("mcr.microsoft.com/dotnet/"),
    rule: { product: "dotnet", cycleRule: "major" },
  },
  {
    match: (n) => n === "docker.io/library/alpine",
    rule: { product: "alpine-linux", cycleRule: "major.minor" },
  },
  {
    match: (n) => n === "docker.io/library/debian",
    rule: { product: "debian", cycleRule: "debian" },
  },
  {
    match: (n) => n === "docker.io/library/ubuntu",
    rule: { product: "ubuntu", cycleRule: "ubuntu" },
  },
];

/**
 * Resolves the endoflife.date product targets (runtime and base OS) from an image name and tag (spec §4.4).
 */
export const resolveEolTargets = (imageName: string, tag: string): EolTarget[] => {
  const targets: EolTarget[] = [];

  const found = PRODUCT_RULES.find((p) => p.match(imageName));
  if (found) {
    const { product, cycleRule } = found.rule;
    const prefix = tag.split("-")[0]!;

    if (cycleRule === "major") {
      const match = /^(\d+)/.exec(prefix);
      if (match) {
        targets.push({ product, cycle: match[1]! });
      }
    } else if (cycleRule === "major.minor") {
      const match = /^(\d+\.\d+)/.exec(prefix);
      if (match) {
        targets.push({ product, cycle: match[1]! });
      }
    } else if (cycleRule === "ubuntu") {
      const matchVersion = /^(\d+\.\d+)/.exec(prefix);
      if (matchVersion) {
        targets.push({ product, cycle: matchVersion[1]! });
      } else if (/^[a-zA-Z]+$/.test(prefix)) {
        targets.push({ product, codename: prefix.toLowerCase() });
      }
    } else if (cycleRule === "debian") {
      const matchVersion = /^(\d+)/.exec(prefix);
      if (matchVersion) {
        targets.push({ product, cycle: matchVersion[1]! });
      } else if (/^[a-zA-Z]+$/.test(prefix)) {
        targets.push({ product, codename: prefix.toLowerCase() });
      }
    }
  }

  // Base OS from tag suffix (spec §4.4)
  const alpineMatch = /-alpine(\d+\.\d+)/.exec(tag);
  if (alpineMatch) {
    targets.push({ product: "alpine-linux", cycle: alpineMatch[1]! });
  }

  const debianMatch = /-(bookworm|bullseye|buster|trixie)\b/.exec(tag);
  if (debianMatch) {
    targets.push({ product: "debian", codename: debianMatch[1]!.toLowerCase() });
  }

  const ubuntuMatch = /-(jammy|noble|focal)\b/.exec(tag);
  if (ubuntuMatch) {
    targets.push({ product: "ubuntu", codename: ubuntuMatch[1]!.toLowerCase() });
  }

  return targets;
};

interface EolRelease {
  name: string;
  codename?: string;
  eolFrom: string | null;
  isEol: boolean;
}

interface EolProductResponse {
  label: string;
  releases: EolRelease[];
}

export const fetchEolFacts = async (
  targets: EolTarget[],
  deps: { outbound: Outbound; cache: TtlCache; fresh?: boolean },
): Promise<EolFact[]> => {
  const { outbound, cache, fresh } = deps;
  const facts: EolFact[] = [];

  for (const target of targets) {
    const cacheKey = `eol:${target.product}`;
    const productDoc = await cache.get<EolProductResponse | null>(cacheKey, DAY, async () => {
      const url = `https://endoflife.date/api/v1/products/${target.product}/`;
      const res = await outbound.json<unknown>(url, { fresh });
      if (res.kind !== "ok" || !isRecord(res.value)) return { kind: "unavailable" };

      const resultObj = isRecord(res.value.result) ? res.value.result : res.value;
      const label = typeof resultObj.label === "string" ? resultObj.label : target.product;

      const rawReleases = Array.isArray(resultObj.releases) ? resultObj.releases : [];
      const releases: EolRelease[] = [];
      for (const r of rawReleases) {
        if (!isRecord(r) || typeof r.name !== "string") continue;
        const codename = typeof r.codename === "string" ? r.codename : undefined;
        const eolFrom = typeof r.eolFrom === "string" ? r.eolFrom : null;
        const isEol = typeof r.isEol === "boolean" ? r.isEol : false;
        releases.push({ name: r.name, codename, eolFrom, isEol });
      }

      return { kind: "ok", value: { label, releases } };
    });

    if (productDoc.kind !== "ok" || !productDoc.value) continue;
    const { label, releases } = productDoc.value;

    let matched: EolRelease | undefined;
    if (target.cycle) {
      matched = releases.find((r) => r.name === target.cycle);
    } else if (target.codename) {
      matched = releases.find((r) => {
        if (!r.codename) return false;
        const firstWord = r.codename.trim().split(/\s+/)[0] ?? "";
        return firstWord.toLowerCase() === target.codename!.toLowerCase();
      });
    }

    if (!matched) continue;

    const eolDate = matched.eolFrom;
    const isEol = eolDate !== null && matched.isEol;

    facts.push({
      product: target.product,
      label,
      cycle: matched.name,
      eolDate,
      isEol,
      introduced: false,
    });
  }

  return facts;
};
