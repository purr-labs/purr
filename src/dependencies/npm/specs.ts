import semver from "semver";
import type { SpecSource } from "../types.ts";

export interface ClassifiedSpec {
  source: SpecSource;
  name: string; // registry name; declaredAs unless an alias names another
  range: string | null; // registry range; null unless source is "registry"
  catalog: string | null; // catalog name for source "catalog" ("default" for "catalog:")
}

const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

const GIT_SHORTHAND_RE = /^[^@\s/:]+\/[^@\s/:]+(?:#.*)?$/;

const DIST_TAG_RE = /^[a-z][a-z0-9._-]*$/i;

/** npm package-name validity (scoped or not, lowercase, url-safe, ≤ 214 chars). */
export const isValidPackageName = (name: string): boolean => {
  if (!name || name.length > 214) return false;
  return PACKAGE_NAME_RE.test(name);
};

/**
 * Printable ASCII that `encodeURIComponent` leaves as is. Total: the ASCII test
 * comes first, so a lone surrogate (which makes it throw) is just false.
 */
const isUrlSafe = (part: string): boolean =>
  /^[\x21-\x7e]*$/.test(part) && encodeURIComponent(part) === part;

/**
 * A name an existing npm package may have: npm's own `validForOldPackages`
 * rule (validate-npm-package-name). Older packages may have capitals and
 * `~'!()*`, which a new name may not (`JSONStream`), and `@scope/_x` or `-x` are
 * valid either way. Only URL-safe ASCII passes, so neither a location
 * (`HTTPS://…/pkg`) nor a look-alike letter (the Kelvin sign) does. Capped at
 * npm's 214 characters, which npm only warns about for old names.
 */
export const isExistingPackageName = (name: string): boolean => {
  if (!name || name.length > 214 || name.startsWith(".") || name.startsWith("_")) return false;
  const lower = name.toLowerCase();
  if (lower === "node_modules" || lower === "favicon.ico") return false;
  if (isUrlSafe(name)) return true;
  const [, scope = "", pkg = ""] = /^@([^/]+)\/([^/]+)$/.exec(name) ?? [];
  return scope !== "" && !pkg.startsWith(".") && isUrlSafe(scope) && isUrlSafe(pkg);
};

const parseNpmAlias = (rest: string): { name: string; range: string } => {
  const atIndex = rest.lastIndexOf("@");
  if (rest.startsWith("@")) {
    if (atIndex > 0) {
      return {
        name: rest.slice(0, atIndex),
        range: rest.slice(atIndex + 1) || "*",
      };
    }
    return { name: rest, range: "*" };
  }
  if (atIndex !== -1) {
    return {
      name: rest.slice(0, atIndex),
      range: rest.slice(atIndex + 1) || "*",
    };
  }
  return { name: rest, range: "*" };
};

/** A package.json (or pnpm catalog) spec. */
export const classifySpec = (declaredAs: string, spec: string): ClassifiedSpec => {
  if (spec.startsWith("workspace:")) {
    return {
      source: "workspace",
      name: declaredAs,
      range: null,
      catalog: null,
    };
  }

  if (
    spec.startsWith("file:") ||
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("/")
  ) {
    return {
      source: "file",
      name: declaredAs,
      range: null,
      catalog: null,
    };
  }

  if (spec.startsWith("link:")) {
    return {
      source: "link",
      name: declaredAs,
      range: null,
      catalog: null,
    };
  }

  if (spec.startsWith("catalog:")) {
    const catalogName = spec.slice("catalog:".length);
    return {
      source: "catalog",
      name: declaredAs,
      range: null,
      catalog: catalogName || "default",
    };
  }

  if (
    spec.startsWith("git+") ||
    spec.startsWith("git://") ||
    spec.startsWith("git@") ||
    spec.startsWith("github:") ||
    spec.startsWith("gitlab:") ||
    spec.startsWith("bitbucket:") ||
    GIT_SHORTHAND_RE.test(spec)
  ) {
    return {
      source: "git",
      name: declaredAs,
      range: null,
      catalog: null,
    };
  }

  if (spec.startsWith("http://") || spec.startsWith("https://")) {
    return {
      source: "url",
      name: declaredAs,
      range: null,
      catalog: null,
    };
  }

  if (spec.startsWith("npm:")) {
    const { name, range } = parseNpmAlias(spec.slice(4));
    if (isValidPackageName(name)) {
      return {
        source: "registry",
        name,
        range,
        catalog: null,
      };
    }
    return {
      source: "other",
      name: declaredAs,
      range: null,
      catalog: null,
    };
  }

  if (semver.validRange(spec) !== null || DIST_TAG_RE.test(spec)) {
    return {
      source: "registry",
      name: declaredAs,
      range: spec,
      catalog: null,
    };
  }

  return {
    source: "other",
    name: declaredAs,
    range: null,
    catalog: null,
  };
};

/** A deno.json import value ("npm:…", "jsr:…", URL, path). null when not an npm: specifier. */
export const classifyDenoImport = (value: string): ClassifiedSpec | null => {
  if (!value.startsWith("npm:")) return null;
  const rest = value.slice(4);

  let specPart: string;
  if (rest.startsWith("@")) {
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) return null;
    const subpathIdx = rest.indexOf("/", slashIdx + 1);
    specPart = subpathIdx !== -1 ? rest.slice(0, subpathIdx) : rest;
  } else {
    const subpathIdx = rest.indexOf("/");
    specPart = subpathIdx !== -1 ? rest.slice(0, subpathIdx) : rest;
  }

  const { name, range } = parseNpmAlias(specPart);
  if (!isValidPackageName(name)) return null;

  return {
    source: "registry",
    name,
    range,
    catalog: null,
  };
};
