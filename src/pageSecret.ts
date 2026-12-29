// The secret that tells the pages purr opened from any other program that can reach its port.
// Whatever a page sends by itself another program can send too, so the server makes one at each
// start and hands it to the page it opens, in the address's fragment, which no browser sends on.
// Only the AI routes ask for it. It must never be in a served page, a log, an error, or the
// arguments or environment of a program purr starts: another user can read some of those.
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PAGE_SECRET_PARAM } from "@purr/api-types";

export const createPageSecret = (): string => randomBytes(32).toString("base64url");

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

/** Whether `sent`, a request's header, is `secret`, in a time that tells nothing of it. */
export const isSecret = (sent: string | string[] | undefined, secret: string): boolean =>
  typeof sent === "string" && timingSafeEqual(digest(sent), digest(secret));

/** The address that opens the page at `address` with `secret`. */
export const pageLink = (address: string, secret: string): string =>
  `${address}/#${PAGE_SECRET_PARAM}=${secret}`;

/** How long the file may stay for a browser that is slow to start. */
const BROWSER_START_MS = 60_000;

/**
 * Opens `link` in the default browser through a file only this user can read: the browser's
 * command line, which others can, names the file. Calls `failed` when nothing opened it. Answers
 * how to delete the file early; that never throws, and may be called again.
 */
export const openInBrowser = (link: string, failed: () => void): (() => void) => {
  let dir: string | null = null;
  const remove = (): void => {
    clearTimeout(timer);
    if (dir === null) return;
    try {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    } catch {
      // Still held, or not ours to delete any more: tried again as the server closes. Left
      // behind, it is this user's alone to read, and its secret ends with the server.
    }
  };
  const timer = setTimeout(remove, BROWSER_START_MS);
  timer.unref();
  const giveUp = (): void => {
    remove();
    failed();
  };
  try {
    // Made for this user alone (0700).
    dir = mkdtempSync(join(tmpdir(), "purr-open-"));
    const file = join(dir, "purr.html");
    writeFileSync(
      file,
      `<!doctype html><meta charset="utf-8"><title>purr</title>` +
        `<meta http-equiv="refresh" content="0;url=${link}"><a href="${link}">Open purr</a>\n`,
      { mode: 0o600, flag: "wx" },
    );
    const child = spawn("open", [file], { stdio: "ignore", detached: true });
    child.once("error", giveUp);
    child.once("exit", (code) => {
      if (code !== 0) giveUp();
    });
    child.unref();
  } catch {
    giveUp();
  }
  return remove;
};

/**
 * Leads the reader to the page at `address`: `open` opens it in the default browser, and `showLink`
 * shows the link that does, when it is not opened or no browser is there. `showLink` is only for a
 * terminal: what purr logs, a file may keep. Without it the address alone is logged. Answers how
 * to delete what the browser is opened on, as `openInBrowser`.
 */
export const showPage = ({
  address,
  secret,
  open,
  showLink,
}: {
  address: string;
  secret: string;
  open: boolean;
  showLink: ((link: string) => void) | undefined;
}): (() => void) => {
  const link = pageLink(address, secret);
  const tellLink =
    showLink ??
    (() => console.log("purr — AI features need the link purr shows when it runs in a terminal"));
  if (open || !showLink) console.log(`  ${address}`);
  if (open) {
    return openInBrowser(link, () => {
      console.log("purr — no browser opened; open purr yourself");
      tellLink(link);
    });
  }
  tellLink(link);
  return () => {};
};
