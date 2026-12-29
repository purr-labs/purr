// Where the user's own programs are, and what of purr's environment one started for AI gets.
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

import { knownBinDirs, mergePath } from "../../desktopEnv.ts";
import { probeShell, SHELL_PROBE_TIMEOUT_MS, userShells } from "../../shellPath.ts";

/**
 * The PATH to find agents on. Started from a terminal purr has the user's own already. The desktop
 * app does not, so there the user's shell is asked first.
 */
export const programPath = async (desktop: boolean, shells = userShells()): Promise<string> => {
  const inherited = process.env.PATH ?? "";
  if (!desktop) return inherited;
  let path = inherited;
  for (const shell of shells) {
    const probed = await probeShell(shell, { timeoutMs: SHELL_PROBE_TIMEOUT_MS });
    if (probed === null) continue;
    path = mergePath(probed.path, inherited);
    break;
  }
  return mergePath(path, knownBinDirs(process.platform, process.env.HOME ?? "").join(delimiter));
};

const isProgram = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** The file `name` starts on `path`; null when there is none. A relative one is never looked for. */
export const findProgram = (name: string, path: string): string | null => {
  // Windows starts a program by its name without the ending.
  const endings =
    process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD").split(";")] : [""];
  const dirs = isAbsolute(name) ? [""] : path.split(delimiter).filter((dir) => isAbsolute(dir));
  if (!isAbsolute(name) && /[\\/]/.test(name)) return null;
  for (const dir of dirs) {
    for (const ending of endings) {
      const file = (dir === "" ? name : join(dir, name)) + ending;
      if (isProgram(file)) return file;
    }
  }
  return null;
};

/**
 * What any program needs to run as the user: who and where they are, their language, how they
 * reach the network, and where their tools' own files are.
 */
const COMMON = new RegExp(
  `^(${[
    "HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z]+|TZ|TMPDIR|XDG_[A-Z_]+",
    "(HTTPS?|ALL|NO)_PROXY|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS",
    "NVM_DIR|FNM_DIR|VOLTA_HOME|ASDF_DIR|ASDF_DATA_DIR|MISE_DATA_DIR|MISE_CONFIG_DIR",
    "PNPM_HOME|BUN_INSTALL|DENO_INSTALL|NIX_PROFILES|NIX_SSL_CERT_FILE",
    "USERPROFILE|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA",
    "PROGRAMFILES(\\(X86\\))?|PROGRAMW6432|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|TEMP|TMP",
  ].join("|")})$`,
  "i",
);

/**
 * The environment of a program started for AI: `COMMON` and what `login` names, which the agent
 * signs in with. Everything else stays out, GitHub's and purr's own tokens above all.
 */
export const programEnv = (
  path: string,
  login: RegExp | null,
  from: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(from)) {
    if (value !== undefined && (COMMON.test(name) || login?.test(name))) env[name] = value;
  }
  // One spelling: Windows' own is `Path`, and a child given both picks either.
  return { ...env, PATH: path };
};
