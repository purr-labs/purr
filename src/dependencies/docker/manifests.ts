import * as yaml from "yaml";
import type { DeclaredDependency, ManifestReader, WorkspaceInfo } from "../types.ts";
import { parseImageRef } from "./reference.ts";

const getBasename = (p: string): string => {
  const parts = p.split(/[/\\]/);
  return parts[parts.length - 1] ?? "";
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: dockerfile excluded file extensions
const DOCKERFILE_EXCLUDED_EXTS = new Set([".md", ".txt", ".bak", ".orig"]);

const matchesDockerfile = (path: string): boolean => {
  const base = getBasename(path);
  for (const ext of DOCKERFILE_EXCLUDED_EXTS) {
    if (base.endsWith(ext)) return false;
  }
  if (base === "Dockerfile" || base === "Containerfile") return true;
  if (base.startsWith("Dockerfile.")) return true;
  if (base.endsWith(".Dockerfile") || base.endsWith(".dockerfile")) return true;
  return false;
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: compose excluded file extensions
const COMPOSE_EXCLUDED_EXTS = new Set([".bak", ".orig", ".txt", ".md"]);

const matchesCompose = (path: string): boolean => {
  const base = getBasename(path);
  for (const ext of COMPOSE_EXCLUDED_EXTS) {
    if (base.endsWith(ext)) return false;
  }
  if (base === "compose.yaml" || base === "compose.yml") return true;
  if (base === "docker-compose.yaml" || base === "docker-compose.yml") return true;
  if (/^docker-compose\..*\.ya?ml$/.test(base)) return true;
  return false;
};

/**
 * Manifest reader for Dockerfile and Containerfile files (spec §4.1).
 */
export const dockerfileReader: ManifestReader = {
  matches: matchesDockerfile,
  read(text: string, _path: string): DeclaredDependency[] {
    const rawLines = text.split(/\r?\n/);
    let escapeChar = "\\";
    let i = 0;

    // Parser directives at the top of the file before any instruction or non-directive comment
    while (i < rawLines.length) {
      const trimmed = rawLines[i]!.trim();
      if (trimmed === "") {
        i++;
        continue;
      }
      const matchDirective = /^#\s*([a-zA-Z0-9_-]+)\s*=\s*(.*)$/.exec(trimmed);
      if (matchDirective) {
        const directiveName = matchDirective[1]!.toLowerCase();
        if (directiveName === "escape") {
          const val = matchDirective[2]!.trim();
          if (val) escapeChar = val[0]!;
        }
        i++;
        continue;
      }
      break;
    }

    const instructions: { line: number; text: string }[] = [];
    let heredocDelimiter: string | null = null;
    let heredocStripLeadingTabs = false;

    while (i < rawLines.length) {
      const rawLine = rawLines[i]!;
      const lineNum = i + 1;

      if (heredocDelimiter !== null) {
        let checkLine = rawLine;
        if (heredocStripLeadingTabs) {
          checkLine = checkLine.replace(/^\t+/, "");
        }
        if (checkLine.trim() === heredocDelimiter) {
          heredocDelimiter = null;
        }
        i++;
        continue;
      }

      const trimmed = rawLine.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        i++;
        continue;
      }

      let accumulated = trimmed;
      const startLine = lineNum;
      while (accumulated.endsWith(escapeChar) && i + 1 < rawLines.length) {
        accumulated = accumulated.slice(0, -escapeChar.length).trimEnd();
        i++;
        const nextRaw = rawLines[i]!.trim();
        if (nextRaw.startsWith("#")) continue;
        accumulated += " " + nextRaw;
      }
      i++;

      const heredocMatch = /<<(-)?\s*(["']?)([\w-]+)\2/.exec(accumulated);
      if (heredocMatch) {
        heredocStripLeadingTabs = !!heredocMatch[1];
        heredocDelimiter = heredocMatch[3]!;
      }

      instructions.push({ line: startLine, text: accumulated });
    }

    const globalArgs = new Map<string, string>();
    const stageNames = new Set<string>();
    let firstFromSeen = false;
    let stageIndex = 0;
    const deps: DeclaredDependency[] = [];

    for (const inst of instructions) {
      const parts = inst.text.trim().split(/\s+/);
      if (parts.length === 0) continue;
      const verb = parts[0]!.toUpperCase();

      if (verb === "ARG" && !firstFromSeen) {
        const argRest = inst.text.slice(inst.text.indexOf(parts[0]!) + parts[0]!.length).trim();
        const eqIdx = argRest.indexOf("=");
        if (eqIdx !== -1) {
          const name = argRest.slice(0, eqIdx).trim();
          let val = argRest.slice(eqIdx + 1).trim();
          if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
          ) {
            val = val.slice(1, -1);
          }
          globalArgs.set(name, val);
        } else {
          const name = argRest.split(/\s+/)[0]!;
          if (name) {
            globalArgs.set(name, "");
          }
        }
        continue;
      }

      if (verb === "FROM") {
        firstFromSeen = true;
        const currentStage = stageIndex;
        stageIndex++;

        let refToken: string | null = null;
        let stageName: string | null = null;

        for (let idx = 1; idx < parts.length; idx++) {
          const part = parts[idx]!;
          if (part.startsWith("--")) {
            continue;
          }
          if (refToken === null) {
            refToken = part;
            continue;
          }
          if (part.toUpperCase() === "AS" && idx + 1 < parts.length) {
            stageName = parts[idx + 1]!;
            break;
          }
        }

        if (stageName) {
          stageNames.add(stageName.toLowerCase());
        }

        if (!refToken) continue;

        let hasUnresolved = false;
        const substituted = refToken.replace(
          /\$\{([^}]+)\}|\$([a-zA-Z0-9_]+)/g,
          (_match, braced, bare) => {
            const expr = braced ?? bare;
            const colonDash = expr.indexOf(":-");
            if (colonDash !== -1) {
              const varName = expr.slice(0, colonDash);
              const defaultVal = expr.slice(colonDash + 2);
              const val = globalArgs.get(varName);
              return val ? val : defaultVal;
            }
            const val = globalArgs.get(expr);
            if (val) {
              return val;
            }
            hasUnresolved = true;
            return "";
          },
        );

        if (hasUnresolved) {
          continue;
        }

        if (substituted.toLowerCase() === "scratch") {
          continue;
        }
        if (stageNames.has(substituted.toLowerCase())) {
          continue;
        }

        const parsed = parseImageRef(substituted);
        if (!parsed) {
          continue;
        }

        deps.push({
          ecosystem: "docker",
          name: parsed.name,
          declaredAs: parsed.name,
          section: `stage:${currentStage}`,
          spec: refToken,
          range: parsed.tag,
          source: "registry",
          line: inst.line,
        });
      }
    }

    return deps;
  },
  workspaceInfo(_text: string, _path: string): WorkspaceInfo {
    return { name: null, memberGlobs: [] };
  },
};

/**
 * Manifest reader for compose.yaml and docker-compose.yml files (spec §4.1).
 */
export const composeReader: ManifestReader = {
  matches: matchesCompose,
  read(text: string, _path: string): DeclaredDependency[] {
    const lineCounter = new yaml.LineCounter();
    const doc = yaml.parseDocument(text, { lineCounter });
    if (doc.errors.length > 0 || !doc.contents || !yaml.isMap(doc.contents)) {
      return [];
    }

    const deps: DeclaredDependency[] = [];
    const servicesPair = doc.contents.items.find(
      (p) => yaml.isScalar(p.key) && p.key.value === "services" && yaml.isMap(p.value),
    );
    if (!servicesPair || !yaml.isMap(servicesPair.value)) return [];

    for (const serviceItem of servicesPair.value.items) {
      if (!yaml.isScalar(serviceItem.key) || !yaml.isMap(serviceItem.value)) continue;
      const serviceName = String(serviceItem.key.value);
      const serviceMap = serviceItem.value;

      const hasBuild = serviceMap.items.some(
        (p) => yaml.isScalar(p.key) && p.key.value === "build",
      );
      if (hasBuild) continue;

      const imagePair = serviceMap.items.find(
        (p) => yaml.isScalar(p.key) && p.key.value === "image" && yaml.isScalar(p.value),
      );
      if (!imagePair || !yaml.isScalar(imagePair.key) || !yaml.isScalar(imagePair.value)) continue;

      const rawImage = String(imagePair.value.value);
      const line = imagePair.key.range ? lineCounter.linePos(imagePair.key.range[0]).line : 1;

      let hasUnresolved = false;
      const substituted = rawImage.replace(
        /\$\{([^}]+)\}|\$([a-zA-Z0-9_]+)/g,
        (_match, braced, bare) => {
          const expr = braced ?? bare;
          const colonDash = expr.indexOf(":-");
          if (colonDash !== -1) {
            return expr.slice(colonDash + 2);
          }
          hasUnresolved = true;
          return "";
        },
      );

      if (hasUnresolved) continue;

      const parsed = parseImageRef(substituted);
      if (!parsed) continue;

      deps.push({
        ecosystem: "docker",
        name: parsed.name,
        declaredAs: parsed.name,
        section: `service:${serviceName}`,
        spec: rawImage,
        range: parsed.tag,
        source: "registry",
        line,
      });
    }

    return deps;
  },
  workspaceInfo(_text: string, _path: string): WorkspaceInfo {
    return { name: null, memberGlobs: [] };
  },
};
