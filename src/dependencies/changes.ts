import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { DependencyChangeItem, DependencyChangesPayload } from "@purr/api-types";
import { blobAt, blobContent, filesInRange, gitText, inDir } from "../git.ts";
import { underConflict } from "../scopeResolver.ts";
import { ABSENT_BLOB } from "../state.ts";
import type { DisposerScope } from "../cache.ts";
import type { DeclaredDependency, LockEntry } from "./types.ts";
import { ECOSYSTEMS, type ManifestScope, type PreviousSide } from "./ecosystems.ts";

export interface ChangesInput {
  dir: string; // session.dir
  left: string; // ResolvedScope.left (commit or tree oid)
  right: string; // ResolvedScope.right
  conflicted: ReadonlySet<string>; // ResolvedScope.conflicted
  scope: string; // echoed
  view: string; // resolutionOf(resolved)
  owner?: string; // PR repository's owner for image privacy checks
  ownerScope?: DisposerScope;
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
  const oldFormatPaths = new Set<string>();
  let reportedAllPrivate = false;

  const changes = await filesInRange(input.left, input.right, input.dir);

  for (const change of changes) {
    if (change.status === "removed") continue;

    const lockEco = ECOSYSTEMS.find((e) =>
      e.lockfileReaders?.some((r) => r.names.includes(basename(change.path))),
    );
    if (lockEco && lockEco.resolveLockEntry) {
      const lockReader = lockEco.lockfileReaders!.find((r) =>
        r.names.includes(basename(change.path)),
      )!;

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
      if (rightSize > caps.lockfileBytes) {
        notes.push({
          path: change.path,
          message: `${change.path} is too large (> ${caps.lockfileBytes} bytes)`,
        });
        continue;
      }

      const rightText = await blobContent(rightBlobOid, input.dir);
      const rightEntries = lockReader.entries(rightText);
      if (rightEntries === null) {
        if (!oldFormatPaths.has(change.path)) {
          oldFormatPaths.add(change.path);
          notes.push({
            path: change.path,
            message: `${change.path} lockfile format is too old to list package changes`,
          });
        }
        continue;
      }

      let leftEntries: LockEntry[] = [];
      if (change.status !== "added") {
        const leftBlobOid = await blobAt(input.left, change.oldPath, input.dir);
        if (leftBlobOid !== ABSENT_BLOB) {
          const leftSize = await getBlobSize(leftBlobOid, input.dir);
          if (leftSize > caps.lockfileBytes) {
            notes.push({
              path: change.path,
              message: `${change.oldPath} is too large (> ${caps.lockfileBytes} bytes)`,
            });
            continue;
          }
          const leftText = await blobContent(leftBlobOid, input.dir);
          const parsedLeft = lockReader.entries(leftText);
          if (parsedLeft === null) {
            if (!oldFormatPaths.has(change.path)) {
              oldFormatPaths.add(change.path);
              notes.push({
                path: change.path,
                message: `${change.path} lockfile format is too old to list package changes`,
              });
            }
            continue;
          }
          leftEntries = parsedLeft;
        }
      }

      const leftEntriesByName = new Map<string, Map<string, LockEntry>>();
      for (const e of leftEntries) {
        if (e.source !== "registry") continue;
        let vMap = leftEntriesByName.get(e.name);
        if (!vMap) {
          vMap = new Map();
          leftEntriesByName.set(e.name, vMap);
        }
        if (!vMap.has(e.version)) {
          vMap.set(e.version, e);
        }
      }

      const rightEntriesByName = new Map<string, Map<string, LockEntry>>();
      for (const e of rightEntries) {
        if (e.source !== "registry") continue;
        let vMap = rightEntriesByName.get(e.name);
        if (!vMap) {
          vMap = new Map();
          rightEntriesByName.set(e.name, vMap);
        }
        if (!vMap.has(e.version)) {
          vMap.set(e.version, e);
        }
      }

      interface CandidateFinding {
        entry: LockEntry;
        previousEntry: LockEntry | null;
        changeType: "added" | "changed";
      }

      const candidateFindings: CandidateFinding[] = [];

      for (const [name, rightVersionMap] of rightEntriesByName) {
        const leftVersionMap = leftEntriesByName.get(name) ?? new Map<string, LockEntry>();
        const addedVersions: string[] = [];
        for (const v of rightVersionMap.keys()) {
          if (!leftVersionMap.has(v)) {
            addedVersions.push(v);
          }
        }
        if (addedVersions.length === 0) continue;

        const removedVersions: string[] = [];
        for (const v of leftVersionMap.keys()) {
          if (!rightVersionMap.has(v)) {
            removedVersions.push(v);
          }
        }

        const isOneForOne = addedVersions.length === 1 && removedVersions.length === 1;
        if (isOneForOne) {
          const addedV = addedVersions[0]!;
          const removedV = removedVersions[0]!;
          const entry = rightVersionMap.get(addedV)!;
          const previousEntry = leftVersionMap.get(removedV)!;
          candidateFindings.push({
            entry,
            previousEntry,
            changeType: "changed",
          });
        } else {
          for (const addedV of addedVersions) {
            const entry = rightVersionMap.get(addedV)!;
            candidateFindings.push({
              entry,
              previousEntry: null,
              changeType: "added",
            });
          }
        }
      }

      if (candidateFindings.length > 2000) {
        notes.push({
          path: change.path,
          message: `${change.path}: too many package changes to check`,
        });
        continue;
      }

      if (candidateFindings.length === 0) {
        continue;
      }

      const rightScope = await lockEco.prepare({
        dir: input.dir,
        side: "right",
        rev: input.right,
        path: change.path,
        owner: input.owner ?? "",
        caps,
        ownerScope: input.ownerScope,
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

      for (const finding of candidateFindings) {
        const resolution = lockEco.resolveLockEntry(
          rightScope,
          finding.entry,
          finding.previousEntry,
        );
        if (!resolution) continue;

        const id = createHash("sha1")
          .update(
            `${change.path}\0lockfile\0${finding.entry.name}\0${finding.entry.version}\0${rightBlobOid}`,
          )
          .digest("hex");

        const line =
          finding.changeType === "changed" ? finding.entry.versionLine : finding.entry.line;

        items.push({
          id,
          path: change.path,
          line,
          ecosystem: lockEco.id,
          name: finding.entry.name,
          declaredAs: finding.entry.name,
          displayName: resolution.displayName,
          section: "lockfile",
          change: finding.changeType,
          origin: "lockfile",
          spec: finding.entry.version,
          previousSpec: finding.previousEntry ? finding.previousEntry.version : null,
          version: resolution.version,
          previousVersion: resolution.previousVersion,
          versionSource: resolution.versionSource,
          lockfile: change.path,
          lookup: resolution.lookup,
          previousLookup: resolution.previousLookup,
          signals: resolution.signals,
        });
      }

      continue;
    }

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
      ownerScope: input.ownerScope,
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
          ownerScope: input.ownerScope,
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
        origin: "manifest",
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
