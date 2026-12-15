import { parsePrApiPath } from "@purr/api-types";

export interface PerfRequest {
  seq: number;
  method: string;
  route: string;
  pr: string | null;
  at: number;
}

const pathnameOf = (rawPath: string): string => {
  try {
    return new URL(rawPath, "http://localhost").pathname;
  } catch {
    return rawPath.split("?")[0] ?? rawPath;
  }
};

/** The locator a PR route names (`/api/pr/<locator>/…`), or null for any other route. */
export const parsePrFromPath = (rawPath: string): string | null =>
  parsePrApiPath(pathnameOf(rawPath))?.locator ?? null;

export const normalizeRoute = (rawPath: string): string => {
  const pathname = pathnameOf(rawPath);
  const pr = parsePrApiPath(pathname.replace(/\/$/, ""));
  if (pr) return pr.tail;
  const clean = pathname.replace(/^\/api\//, "").replace(/\/$/, "");
  const parts = clean.split("/");
  if (parts[0] === "prs" && parts[1] === "activity") return "activity";
  return clean || pathname;
};

let nextSeq = 1;
const requestLog: PerfRequest[] = [];
const renderCounts = new Map<string, number>();

export const recordRequest = (method: string, path: string): void => {
  requestLog.push({
    seq: nextSeq++,
    method: method.toUpperCase(),
    route: normalizeRoute(path),
    pr: parsePrFromPath(path),
    at: Date.now(),
  });
};

export const recordRender = (id: string): void => {
  renderCounts.set(id, (renderCounts.get(id) ?? 0) + 1);
};

export const getRequests = (sinceSeq?: number): PerfRequest[] => {
  const items = sinceSeq === undefined ? requestLog : requestLog.filter((r) => r.seq > sinceSeq);
  return items.map((r) => ({ ...r }));
};

export const getRenders = (id?: string): number | Record<string, number> => {
  if (id !== undefined) return renderCounts.get(id) ?? 0;
  return Object.fromEntries(renderCounts.entries());
};

export const resetPerfInstrumentation = (): void => {
  nextSeq = 1;
  requestLog.length = 0;
  renderCounts.clear();
};
