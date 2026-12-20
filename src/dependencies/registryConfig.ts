import * as yaml from "yaml";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripQuotes = (s: string): string => s.replace(/^['"]|['"]$/g, "").trim();

/** The config files read, nearest-first per kind (§3.7). Keys are repo-relative paths. */
export const REGISTRY_CONFIG_NAMES: readonly string[] = [
  ".npmrc",
  ".yarnrc.yml",
  ".yarnrc",
  "bunfig.toml",
  "pnpm-workspace.yaml",
];

// oxlint-disable-next-line purr/no-adhoc-state -- constant: public registry hosts allowlist
export const PUBLIC_REGISTRY_HOSTS: ReadonlySet<string> = new Set([
  "registry.npmjs.org",
  "registry.yarnpkg.com",
]);

export interface RegistryPolicy {
  /** True when every name is private (a top-level registry override to a non-public host, or unknown). */
  allPrivate: boolean;
  /** Scopes ("@acme") whose names are private. */
  privateScopes: ReadonlySet<string>;
}

const isPublicRegistryUrl = (urlStr: string): boolean => {
  if (urlStr.includes("${")) return false;
  try {
    const trimmed = urlStr.trim();
    const url =
      trimmed.startsWith("http://") || trimmed.startsWith("https://")
        ? new URL(trimmed)
        : new URL(`https://${trimmed}`);
    return PUBLIC_REGISTRY_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
};

const getKind = (name: string): string | null => {
  const base = name.split(/[/\\]/).pop() ?? name;
  if (base === ".npmrc") return ".npmrc";
  if (base === ".yarnrc.yml") return ".yarnrc.yml";
  if (base === ".yarnrc") return ".yarnrc";
  if (base === "bunfig.toml") return "bunfig.toml";
  if (base === "pnpm-workspace.yaml") return "pnpm-workspace.yaml";
  return null;
};

const parseNpmrc = (text: string): { topLevelRegistry?: string; scopes: Map<string, string> } => {
  const scopes = new Map<string, string>();
  let topLevelRegistry: string | undefined;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";") || line.startsWith("//")) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;

    const key = line.slice(0, eqIdx).trim();
    const val = stripQuotes(line.slice(eqIdx + 1).trim());

    if (key === "registry") {
      topLevelRegistry = val;
    } else if (key.endsWith(":registry")) {
      const rawScope = key.slice(0, -":registry".length).trim();
      const scope = rawScope.startsWith("@") ? rawScope : `@${rawScope}`;
      scopes.set(scope, val);
    }
  }

  return { topLevelRegistry, scopes };
};

const parseYarnrcYml = (
  text: string,
): { topLevelRegistry?: string; scopes: Map<string, string> } => {
  const scopes = new Map<string, string>();
  let topLevelRegistry: string | undefined;

  const parsed: unknown = yaml.parse(text);
  if (!isRecord(parsed)) return { topLevelRegistry, scopes };

  if (typeof parsed.npmRegistryServer === "string") {
    topLevelRegistry = stripQuotes(parsed.npmRegistryServer);
  }

  if (isRecord(parsed.npmScopes)) {
    for (const [rawScope, scopeConf] of Object.entries(parsed.npmScopes)) {
      if (isRecord(scopeConf) && typeof scopeConf.npmRegistryServer === "string") {
        const scope = rawScope.startsWith("@") ? rawScope : `@${rawScope}`;
        scopes.set(scope, stripQuotes(scopeConf.npmRegistryServer));
      }
    }
  }

  return { topLevelRegistry, scopes };
};

const parseYarnrc = (text: string): { topLevelRegistry?: string; scopes: Map<string, string> } => {
  const scopes = new Map<string, string>();
  let topLevelRegistry: string | undefined;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const m = line.match(/^("[^"]+"|\S+)\s+("[^"]+"|\S+)/);
    if (!m || !m[1] || !m[2]) continue;

    const key = stripQuotes(m[1]);
    const val = stripQuotes(m[2]);

    if (key === "registry") {
      topLevelRegistry = val;
    } else if (key.endsWith(":registry")) {
      const rawScope = key.slice(0, -":registry".length).trim();
      const scope = rawScope.startsWith("@") ? rawScope : `@${rawScope}`;
      scopes.set(scope, val);
    }
  }

  return { topLevelRegistry, scopes };
};

const parseBunfig = (text: string): { topLevelRegistry?: string; scopes: Map<string, string> } => {
  const scopes = new Map<string, string>();
  let topLevelRegistry: string | undefined;
  let section = "";

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const secMatch = line.match(/^\[([a-zA-Z0-9_.]+)\]/);
    if (secMatch && secMatch[1]) {
      section = secMatch[1].toLowerCase();
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;

    const key = stripQuotes(line.slice(0, eqIdx).trim());
    const rest = line.slice(eqIdx + 1).trim();

    let url: string | undefined;
    const urlMatch = rest.match(/url\s*=\s*["']?([^"'\s}]+)/);
    if (urlMatch && urlMatch[1]) {
      url = urlMatch[1];
    } else {
      const plainMatch = rest.match(/^["']?([^"'\s]+)/);
      if (plainMatch && plainMatch[1]) {
        url = plainMatch[1];
      }
    }
    if (!url) continue;

    if (section === "install" && key === "registry") {
      topLevelRegistry = url;
    } else if (section === "install.scopes") {
      const scope = key.startsWith("@") ? key : `@${key}`;
      scopes.set(scope, url);
    }
  }

  return { topLevelRegistry, scopes };
};

const parsePnpmWorkspace = (
  text: string,
): { topLevelRegistry?: string; scopes: Map<string, string> } => {
  const scopes = new Map<string, string>();
  let topLevelRegistry: string | undefined;

  const parsed: unknown = yaml.parse(text);
  if (!isRecord(parsed)) return { topLevelRegistry, scopes };

  if (typeof parsed.registry === "string") {
    topLevelRegistry = stripQuotes(parsed.registry);
  } else if (isRecord(parsed.registries) && typeof parsed.registries.default === "string") {
    topLevelRegistry = stripQuotes(parsed.registries.default);
  }

  for (const [key, val] of Object.entries(parsed)) {
    if (key.endsWith(":registry") && typeof val === "string") {
      const rawScope = key.slice(0, -":registry".length).trim();
      const scope = rawScope.startsWith("@") ? rawScope : `@${rawScope}`;
      scopes.set(scope, stripQuotes(val));
    }
  }

  if (isRecord(parsed.registries)) {
    for (const [key, val] of Object.entries(parsed.registries)) {
      if (typeof val === "string") {
        if (key.startsWith("@")) {
          scopes.set(key, stripQuotes(val));
        } else if (key.endsWith(":registry")) {
          const rawScope = key.slice(0, -":registry".length).trim();
          const scope = rawScope.startsWith("@") ? rawScope : `@${rawScope}`;
          scopes.set(scope, stripQuotes(val));
        }
      }
    }
  }

  return { topLevelRegistry, scopes };
};

/** Builds the policy from the config files found for one manifest, nearest directory first. */
export const registryPolicy = (
  /** Each config's text, or null for one too large to read (it can't vouch for a registry). */
  files: readonly { name: string; text: string | null }[],
): RegistryPolicy => {
  const nearestByKind = new Map<string, string | null>();
  for (const f of files) {
    const kind = getKind(f.name);
    if (kind && !nearestByKind.has(kind)) {
      nearestByKind.set(kind, f.text);
    }
  }

  let allPrivate = false;
  const privateScopes = new Set<string>();

  for (const [kind, text] of nearestByKind) {
    // Unread, like unparseable: nothing it says is known, so nothing is public.
    if (text === null) {
      allPrivate = true;
      continue;
    }
    let parsed: { topLevelRegistry?: string; scopes: Map<string, string> };
    try {
      switch (kind) {
        case ".npmrc":
          parsed = parseNpmrc(text);
          break;
        case ".yarnrc.yml":
          parsed = parseYarnrcYml(text);
          break;
        case ".yarnrc":
          parsed = parseYarnrc(text);
          break;
        case "bunfig.toml":
          parsed = parseBunfig(text);
          break;
        case "pnpm-workspace.yaml":
          parsed = parsePnpmWorkspace(text);
          break;
        default:
          continue;
      }
    } catch {
      allPrivate = true;
      continue;
    }

    if (parsed.topLevelRegistry !== undefined) {
      if (!isPublicRegistryUrl(parsed.topLevelRegistry)) {
        allPrivate = true;
      }
    }

    for (const [scope, url] of parsed.scopes) {
      if (!isPublicRegistryUrl(url)) {
        privateScopes.add(scope);
      }
    }
  }

  return { allPrivate, privateScopes };
};

/** Whether `name` may be looked up: public policy and not one of the repository's own scopes. */
export const isPublicName = (
  policy: RegistryPolicy,
  ownScopes: ReadonlySet<string>,
  name: string,
): boolean => {
  if (policy.allPrivate) return false;

  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    const scope = slash !== -1 ? name.slice(0, slash) : name;
    if (ownScopes.has(scope)) return false;
    if (policy.privateScopes.has(scope)) return false;
  }

  return true;
};
