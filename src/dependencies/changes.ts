import { createHash } from "node:crypto";
import type { DependencyChangeItem, DependencyChangesPayload } from "@purr/api-types";
import { blobAt, blobContent, filesInRange, gitText, inDir } from "../git.ts";
import { underConflict } from "../scopeResolver.ts";
import { ABSENT_BLOB } from "../state.ts";
import type { DeclaredDependency } from "./types.ts";
import { ECOSYSTEMS, type ManifestScope, type PreviousSide } from "./ecosystems.ts";

export interface ChangesInput {
  dir: string; // session.dir
  left: string; // ResolvedScope.left (commit or tree oid)
  right: string; // ResolvedScope.right
  conflicted: ReadonlySet<string>; // ResolvedScope.conflicted
  scope: string; // echoed
  view: string; // resolutionOf(resolved)
  owner?: string; // PR repository's owner for image privacy checks
}

/** Caps for manifest and lockfile reads. */
export interface ChangeCaps {
  manifestBytes: number;
  lockfileBytes: number;
  scanFiles: number;
}

export const DEFAULT_CAPS: ChangeCaps = {
  manifestBytes: 1_048_576,
  lockfileBytes: 67_108_864,
  scanFiles: 2000,
};

const getBlobSize = async (oid: string, dir: string): Promise<number> => {
  const out = await gitText(inDir(dir, ["cat-file", "-s", oid]));
  return parseInt(out.trim(), 10) || 0;
};

export const cachedDependencyChanges = async <T>(
  map: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> => {
  let promise = map.get(key);
  if (!promise) {
    if (map.size >= 32) {
      const first = map.keys().next().value;
      if (first !== undefined) map.delete(first);
    }
    promise = load().catch((err) => {
      map.delete(key);
      throw err;
    });
    map.set(key, promise);
  }
  return promise;
};

export const dependencyChanges = async (
  input: ChangesInput,
  caps: ChangeCaps = DEFAULT_CAPS,
): Promise<DependencyChangesPayload> => {
  const items: DependencyChangeItem[] = [];
  const notes: { path: string | null; message: string }[] = [];
  let reportedAllPrivate = false;

  const changes = await filesInRange(input.left, input.right, input.dir);

  for (const change of changes) {
    if (change.status === "removed") continue;

    const eco = ECOSYSTEMS.find((e) => e.manifestReaders.some((r) => r.matches(change.path)));
    if (!eco) continue;
    const reader = eco.manifestReaders.find((r) => r.matches(change.path))!;

    if (
      underConflict(input, change.path) ||
      (change.oldPath !== change.path && underConflict(input, change.oldPath))
    ) {
      notes.push({ path: change.path, message: `${change.path} conflicted during replay` });
      continue;
    }

    const rightBlobOid = await blobAt(input.right, change.path, input.dir);
    if (rightBlobOid === ABSENT_BLOB) continue;

    const rightSize = await getBlobSize(rightBlobOid, input.dir);
    if (rightSize > caps.manifestBytes) {
      notes.push({
        path: change.path,
        message: `${change.path} is too large (> ${caps.manifestBytes} bytes)`,
      });
      continue;
    }

    const rightText = await blobContent(rightBlobOid, input.dir);
    let rightDeps: DeclaredDependency[];
    try {
      rightDeps = reader.read(rightText, change.path);
    } catch {
      notes.push({ path: change.path, message: `${change.path} could not be parsed at right` });
      continue;
    }

    let leftDeps: DeclaredDependency[] = [];
    if (change.status !== "added") {
      const leftBlobOid = await blobAt(input.left, change.oldPath, input.dir);
      if (leftBlobOid !== ABSENT_BLOB) {
        const leftSize = await getBlobSize(leftBlobOid, input.dir);
        if (leftSize > caps.manifestBytes) {
          notes.push({
            path: change.path,
            message: `${change.oldPath} is too large (> ${caps.manifestBytes} bytes)`,
          });
          continue;
        }
        const leftText = await blobContent(leftBlobOid, input.dir);
        try {
          leftDeps = reader.read(leftText, change.oldPath);
        } catch {
          notes.push({
            path: change.path,
            message: `${change.oldPath} could not be parsed at left`,
          });
          continue;
        }
      }
    }

    const leftDepListByDeclaredAs = new Map<string, DeclaredDependency[]>();
    for (const d of leftDeps) {
      const list = leftDepListByDeclaredAs.get(d.declaredAs);
      if (list) list.push(d);
      else leftDepListByDeclaredAs.set(d.declaredAs, [d]);
    }

    const rightScope = await eco.prepare({
      dir: input.dir,
      side: "right",
      rev: input.right,
      path: change.path,
      owner: input.owner ?? "",
      caps,
    });

    for (const note of rightScope.notes) {
      if (note.path === null) {
        if (!reportedAllPrivate) {
          reportedAllPrivate = true;
          notes.push(note);
        }
      } else {
        notes.push(note);
      }
    }

    let leftScope: ManifestScope | null = null;
    const getLeftScope = async (): Promise<ManifestScope> => {
      if (!leftScope) {
        leftScope = await eco.prepare({
          dir: input.dir,
          side: "left",
          rev: input.left,
          path: change.oldPath,
          owner: input.owner ?? "",
          caps,
        });
      }
      return leftScope;
    };

    for (const rightDep of rightDeps) {
      const leftMatches = leftDepListByDeclaredAs.get(rightDep.declaredAs);
      let changeType: "added" | "changed";
      let previousSpec: string | null = null;
      let previousSide: PreviousSide | null = null;

      if (!leftMatches || leftMatches.length === 0) {
        changeType = "added";
      } else {
        const sameSpec = leftMatches.find((m) => m.spec === rightDep.spec);
        if (sameSpec) {
          continue;
        }
        changeType = "changed";
        const sectionMatch = leftMatches.find((m) => m.section === rightDep.section);
        const prevDep = sectionMatch ?? leftMatches[0]!;
        previousSpec = prevDep.spec;
        if (change.status !== "added" && leftDeps.length > 0) {
          previousSide = { dep: prevDep, scope: await getLeftScope() };
        }
      }

      const resolution = eco.resolve(rightScope, rightDep, previousSide);
      if (!resolution) {
        continue;
      }

      const id = createHash("sha1")
        .update(`${change.path}\0${rightDep.section}\0${rightDep.declaredAs}\0${rightBlobOid}`)
        .digest("hex");

      items.push({
        id,
        path: change.path,
        line: rightDep.line,
        ecosystem: eco.id,
        name: rightDep.name,
        declaredAs: rightDep.declaredAs,
        displayName: resolution.displayName,
        section: rightDep.section,
        change: changeType,
        spec: rightDep.spec,
        previousSpec,
        version: resolution.version,
        previousVersion: resolution.previousVersion,
        versionSource: resolution.versionSource,
        lockfile: resolution.lockfile,
        lookup: resolution.lookup,
        previousLookup: resolution.previousLookup,
        signals: resolution.signals,
      });
    }
  }

  items.sort((a, b) => {
    if (a.path !== b.path) return a.path.localeCompare(b.path);
    if (a.line !== b.line) return a.line - b.line;
    return 0;
  });

  return {
    scope: input.scope,
    view: input.view,
    items,
    notes,
  };
};
