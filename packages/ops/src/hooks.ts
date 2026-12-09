import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runGit, runGitChecked } from "./gitBlob.ts";

export const PURR_HOOK_NAMES = ["post-commit", "post-rewrite", "pre-push"] as const;
export type PurrHookName = (typeof PURR_HOOK_NAMES)[number];

const MARKER_START = "# >>> purr-ops hook >>>";
const MARKER_END = "# <<< purr-ops hook <<<";

const shellSingleQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** Resolves the effective hooks directory honoring `core.hooksPath` or `git rev-parse --git-path hooks`. */
export const resolveGitHooksDir = async (repoDir: string): Promise<string> => {
  const configured = await runGit(repoDir, ["config", "--get", "core.hooksPath"]);
  if (configured.exitCode === 0) {
    const raw = configured.stdout.toString("utf8").trim();
    if (raw.length > 0) {
      return isAbsolute(raw) ? raw : resolve(repoDir, raw);
    }
  }
  const rawHooks = (await runGitChecked(repoDir, ["rev-parse", "--git-path", "hooks"]))
    .toString("utf8")
    .trim();
  return isAbsolute(rawHooks) ? rawHooks : resolve(repoDir, rawHooks);
};

export interface InstallHooksOptions {
  readonly bunBin?: string;
  readonly cliPath?: string;
}

const hookActionBlock = (hook: PurrHookName, bunBin: string, cliPath: string): string => {
  const cmd = `${shellSingleQuote(bunBin)} ${shellSingleQuote(cliPath)}`;
  if (hook === "post-commit") {
    return [
      MARKER_START,
      'if [ -z "${PURR_OPS_SYNCING:-}" ]; then',
      `  ${cmd} seal --commit HEAD >/dev/null 2>&1 || true`,
      "fi",
      MARKER_END,
    ].join("\n");
  }
  if (hook === "post-rewrite") {
    return [
      MARKER_START,
      'if [ -n "$PURR_STDIN_FILE" ]; then',
      `  ${cmd} rewrite < "$PURR_STDIN_FILE" >/dev/null 2>&1 || true`,
      "fi",
      MARKER_END,
    ].join("\n");
  }
  return [
    MARKER_START,
    'if [ -z "${PURR_OPS_SYNCING:-}" ]; then',
    `  PURR_OPS_SYNCING=1 ${cmd} sync --remote "$1" >/dev/null 2>&1 || true`,
    "fi",
    MARKER_END,
  ].join("\n");
};

const buildHookScript = (hook: PurrHookName, bunBin: string, cliPath: string): string => {
  const needsStdin = hook === "post-rewrite" || hook === "pre-push";
  const lines: string[] = [
    "#!/bin/sh",
    `PURR_ORIG_HOOK="$(dirname "$0")/${hook}.purr-orig"`,
    'PURR_STDIN_FILE=""',
  ];

  if (needsStdin) {
    lines.push(
      "if [ ! -t 0 ]; then",
      '  PURR_STDIN_FILE="$(mktemp "${TMPDIR:-/tmp}/purr-ops-stdin.XXXXXX")"',
      "  trap 'rm -f \"$PURR_STDIN_FILE\"' EXIT",
      '  cat > "$PURR_STDIN_FILE"',
      "fi",
    );
  }

  lines.push(
    'if [ -x "$PURR_ORIG_HOOK" ]; then',
    '  if [ -n "$PURR_STDIN_FILE" ]; then',
    '    "$PURR_ORIG_HOOK" "$@" < "$PURR_STDIN_FILE"',
    "  else",
    '    "$PURR_ORIG_HOOK" "$@"',
    "  fi",
    "  orig_rc=$?",
    '  if [ "$orig_rc" -ne 0 ]; then',
    '    exit "$orig_rc"',
    "  fi",
    "fi",
    hookActionBlock(hook, bunBin, cliPath),
    "",
  );
  return lines.join("\n");
};

const readFileIfExists = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw err;
  }
};

/**
 * Installs `post-commit`, `post-rewrite`, and `pre-push` hooks non-destructively.
 * Any pre-existing hook is preserved as `<hook>.purr-orig` and chained before `@purr/ops`,
 * forwarding non-zero exit codes. Safe and idempotent across repeated invocations.
 */
export const installPurrOpsHooks = async (
  repoDir: string,
  options?: InstallHooksOptions,
): Promise<{ readonly hooksDir: string; readonly installed: readonly PurrHookName[] }> => {
  const hooksDir = await resolveGitHooksDir(repoDir);
  await mkdir(hooksDir, { recursive: true });

  const bunBin = options?.bunBin ?? process.execPath;
  const cliPath = options?.cliPath ?? fileURLToPath(new URL("./cli.ts", import.meta.url));

  for (const hook of PURR_HOOK_NAMES) {
    const hookPath = join(hooksDir, hook);
    const origBackupPath = join(hooksDir, `${hook}.purr-orig`);

    const existing = await readFileIfExists(hookPath);
    if (existing !== null && !existing.includes(MARKER_START)) {
      const backupExists = (await readFileIfExists(origBackupPath)) !== null;
      if (!backupExists) {
        await rename(hookPath, origBackupPath);
      }
    }

    const nextScript = buildHookScript(hook, bunBin, cliPath);
    if (existing !== nextScript) {
      await writeFile(hookPath, nextScript, "utf8");
      await chmod(hookPath, 0o755);
    }
  }

  return { hooksDir, installed: PURR_HOOK_NAMES };
};
