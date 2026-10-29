export interface PerfRequest {
  seq: number;
  method: string;
  route: string;
  pr: string | null;
  at: number;
}

export const parsePrFromPath = (rawPath: string): string | null => {
  let pathname = rawPath;
  try {
    pathname = new URL(rawPath, "http://localhost").pathname;
  } catch {
    pathname = rawPath.split("?")[0] ?? rawPath;
  }
  const clean = pathname.replace(/^\/api\//, "").replace(/^\//, "");
  const m = clean.match(/^pr\/([^/]+)\/([^/]+)\/(\d+)(?:\/|$)/);
  if (m) {
    return `${m[1]}/${m[2]}#${m[3]}`;
  }
  return null;
};

export const normalizeRoute = (rawPath: string): string => {
  let pathname = rawPath;
  try {
    pathname = new URL(rawPath, "http://localhost").pathname;
  } catch {
    pathname = rawPath.split("?")[0] ?? rawPath;
  }
  const clean = pathname.replace(/^\/api\//, "").replace(/\/$/, "");
  const parts = clean.split("/");
  if (parts[0] === "prs" && parts[1] === "activity") return "activity";
  if (parts[0] === "pr" && parts.length >= 4) {
    const route = parts.slice(4).join("/");
    return route || "session";
  }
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
