import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MoveService } from "../src/moveService.ts";

const fixtureDir = join(tmpdir(), `purr-smoke-fixture-${Date.now()}`);
mkdirSync(fixtureDir, { recursive: true });

try {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fixtureDir });
  execFileSync("git", ["config", "user.email", "smoke@test.com"], { cwd: fixtureDir });
  execFileSync("git", ["config", "user.name", "smoke"], { cwd: fixtureDir });

  // Base commit
  writeFileSync(
    join(fixtureDir, "fileA.ts"),
    `export function calculateStuff(n: number): number {\n  return n * 42;\n}\n`,
  );
  writeFileSync(join(fixtureDir, "fileB.ts"), `export const empty = true;\n`);
  execFileSync("git", ["add", "."], { cwd: fixtureDir });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: fixtureDir });
  const baseRev = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixtureDir,
    encoding: "utf8",
  }).trim();

  // Head commit: moved function from fileA.ts to fileB.ts
  writeFileSync(join(fixtureDir, "fileA.ts"), ``);
  writeFileSync(
    join(fixtureDir, "fileB.ts"),
    `export const empty = true;\n\nexport function calculateStuff(n: number): number {\n  return n * 42;\n}\n`,
  );
  execFileSync("git", ["add", "."], { cwd: fixtureDir });
  execFileSync("git", ["commit", "-qm", "head"], { cwd: fixtureDir });
  const headRev = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixtureDir,
    encoding: "utf8",
  }).trim();

  const service = new MoveService();
  try {
    const result = await service.getMoves({
      repoDir: fixtureDir,
      baseRev,
      headRev,
    });
    console.log(`SMOKE_MOVES_COUNT:${result.moves.length}`);
    if (result.moves.length === 0) {
      process.exit(2);
    }
  } finally {
    await service.terminate();
  }
} finally {
  rmSync(fixtureDir, { recursive: true, force: true });
}
