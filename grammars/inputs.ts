// What a grammars/dist build was built from. Kept out of the build's own input
// files (below), so changing it never marks an existing build stale.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "./verify.ts";

/** The sources a grammars/dist build depends on, hashed into its build-inputs.json. */
const GRAMMAR_INPUT_FILES = ["Dockerfile", "build.ts", "verify.ts", "manifest.json"] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Whether `distDir` was built from `root`'s grammar sources: its
 * build-inputs.json records the hash of every input file as it is in
 * `root/grammars`. The build is reproducible, so such a dist is the one those
 * sources build.
 */
export const distMatchesSources = (root: string, distDir: string): boolean => {
  const buildInputsPath = join(distDir, "build-inputs.json");
  if (!existsSync(join(distDir, "manifest.json")) || !existsSync(buildInputsPath)) {
    return false;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(buildInputsPath, "utf8"));
    if (!isRecord(raw) || typeof raw.manifestSha256 !== "string" || !isRecord(raw.files)) {
      return false;
    }
    const grammarsDir = join(root, "grammars");
    for (const file of GRAMMAR_INPUT_FILES) {
      const srcPath = join(grammarsDir, file);
      if (!existsSync(srcPath)) return false;
      const expectedHash = sha256Hex(readFileSync(srcPath));
      if (raw.files[file] !== expectedHash) return false;
      if (file === "manifest.json" && raw.manifestSha256 !== expectedHash) return false;
    }
    return true;
  } catch {
    return false;
  }
};
