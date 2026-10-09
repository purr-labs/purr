// The TUI's way to a PR another purr process owns on this host (review-
// revision spec §2.5): its review writes go through the owning server's
// port, and while the TUI shows the PR it leases it there, as a window does.

import { request } from "node:http";
import type { ReviewedBulkResult } from "@purr/api-types";
import { currentWhitespaceMode } from "./whitespaceMode.ts";
import { OwnedElsewhereError, type OwnerInfo } from "./prOwners.ts";

export interface OwnerRef {
  owner: string;
  repo: string;
  number: number;
}

export interface OwnerClient {
  /** Checks or unchecks `paths` in `commit`'s view (All changes when absent) on the owning server. */
  setReviewed(
    commit: string | undefined,
    paths: string[],
    reviewed: boolean,
    expectedHead: string,
  ): Promise<ReviewedBulkResult>;
  /** Holds a lease on the PR there (an event stream and presence); answers the release. */
  lease(): () => void;
}

/** A refusal or failure from the owning server, with its own message. */
export class OwnerRequestError extends Error {}

const call = (
  port: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const fail = (): void => {
      if (settled) return;
      settled = true;
      reject(new OwnerRequestError("the purr window that owns this PR is not responding"));
    };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: payload ? { "content-type": "application/json" } : {},
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Not JSON: reported by status alone.
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
        res.on("close", () => {
          if (!res.complete) fail();
        });
        res.on("error", fail);
        res.on("aborted", fail);
      },
    );
    req.on("error", fail);
    req.end(payload);
  });

const errorOf = (json: unknown, status: number): string =>
  typeof json === "object" && json !== null && "error" in json && typeof json.error === "string"
    ? json.error
    : `the owning purr window answered ${status}`;

/**
 * A client for `owner`'s server, once it has confirmed it is the process
 * the owner file names (a port can outlive its server and be reused).
 */
export const ownerClient = async (owner: OwnerInfo | null, ref: OwnerRef): Promise<OwnerClient> => {
  if (owner?.port === null || owner?.port === undefined) throw new OwnedElsewhereError(owner);
  const port = owner.port;
  const boot = await call(port, "GET", "/api/boot");
  const bootId =
    typeof boot.json === "object" && boot.json !== null && "bootId" in boot.json
      ? boot.json.bootId
      : undefined;
  if (boot.status !== 200 || (owner.instance !== undefined && bootId !== owner.instance)) {
    throw new OwnedElsewhereError({ ...owner, port: null });
  }
  const prPath = `/api/pr/${ref.owner}/${ref.repo}/${ref.number}`;
  const key = `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase();
  return {
    setReviewed: async (commit, paths, reviewed, expectedHead) => {
      const mode = currentWhitespaceMode();
      const { status, json } = await call(port, "POST", `${prPath}/reviewed/bulk`, {
        paths,
        ...(commit ? { commit } : {}),
        reviewed,
        expectedHead,
        mode,
      });
      if (status !== 200) throw new OwnerRequestError(errorOf(json, status));
      // oxlint-disable-next-line no-unsafe-type-assertion -- the owning server's own answer
      return json as ReviewedBulkResult;
    },
    lease: () => {
      const window = `tui-${process.pid}`;
      const stream = request({
        host: "127.0.0.1",
        port,
        method: "GET",
        path: `/api/events?window=${encodeURIComponent(window)}`,
      });
      stream.on("error", () => {});
      stream.end();
      let seq = 0;
      const send = (): void => {
        seq += 1;
        void call(port, "PUT", "/api/presence", { window, seq, prs: [key] }).catch(() => {});
      };
      send();
      const timer = setInterval(send, 30_000);
      timer.unref();
      return () => {
        clearInterval(timer);
        stream.destroy();
      };
    },
  };
};
