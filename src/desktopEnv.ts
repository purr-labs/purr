// Pure helpers for the desktop entrypoint (`desktop/main.ts`). They live here,
// not in `desktop/`, so `node --test` covers them: `desktop/` is Deno-only glue
// that the Node toolchain never type-checks or runs.

/**
 * The port `deno desktop` chose, from `DENO_SERVE_ADDRESS` (`tcp:127.0.0.1:<port>`).
 *
 * No fallback to a random port on purpose: outside `deno desktop` there is no
 * window to point at the server, and a silently random port is a server nobody
 * can reach. Fail loudly, naming the input.
 */
export const parseServeAddress = (raw: string | undefined): number => {
  // IPv4-shaped host on purpose: it matches exactly what deno desktop emits (tcp:127.0.0.1:<port>).
  const match = raw === undefined ? null : /^tcp:[^:]+:(\d{1,5})$/.exec(raw);
  const port = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`DENO_SERVE_ADDRESS is not tcp:<host>:<port>: ${raw ?? "(unset)"}`);
  }
  return port;
};

/**
 * `front` entries first, then whatever in `back` is not already present; empty
 * segments dropped; order otherwise preserved. Used to put the user's
 * login-shell PATH ahead of the bare PATH Finder launches apps with.
 */
export const mergePath = (front: string, back: string): string => {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of [...front.split(":"), ...back.split(":")]) {
    if (entry === "" || seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  return merged.join(":");
};

/**
 * The PATH a login shell printed, out of whatever else it printed. A profile
 * that echoes a banner puts it BEFORE the value; a shell that prints on exit
 * puts noise after nothing (the value is the last thing `exec printenv`
 * writes). So: the last non-empty line, trimmed. Empty in, empty out.
 */
export const pathFromShellOutput = (stdout: string): string => {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.at(-1) ?? "";
};
