import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createPerfProbe, installPerfProbe } from "./perfProbe.ts";
import { normalizeRoute, recordRequest } from "./perfInstrumentation.ts";
import { sessionQuery } from "./queries/session.ts";
import { fixtureRef, makeSession } from "./test/fixtures.tsx";

const isForbidden = (r: { method: string; route: string }): boolean =>
  (r.method === "GET" && r.route === "session") ||
  (r.method === "GET" && r.route === "diff") ||
  (r.method === "POST" && r.route === "diff/bulk");

describe("perfProbe", () => {
  it("the probe is absent when __PURR_PERF__ is false", () => {
    const client = new QueryClient();
    delete (window as { __purrPerf?: unknown }).__purrPerf;
    installPerfProbe(client);
    expect(window.__purrPerf).toBeUndefined();
  });

  it("public perf API contains no mutation or test-driver methods", () => {
    const p = createPerfProbe(new QueryClient());
    expect(Object.keys(p).toSorted()).toEqual(
      ["entries", "fetching", "gcTimes", "renders", "requests"].toSorted(),
    );
  });

  it("all own properties of the public probe are read-only inspections", () => {
    expect(Object.getOwnPropertyNames(createPerfProbe(new QueryClient())).toSorted()).toEqual(
      ["entries", "fetching", "gcTimes", "renders", "requests"].toSorted(),
    );
  });

  it("length checkpoint still sees a forbidden request after 500 records", () => {
    const p = createPerfProbe(new QueryClient());
    for (let i = 0; i < 500; i++) recordRequest("GET", "/api/activity");
    const cp = p.requests().length;
    recordRequest("GET", "/api/pr/octo/smoke/42/session");
    expect(
      p
        .requests()
        .slice(cp)
        .some((r) => r.route === "session"),
    ).toBe(true);
  });

  it("returned request records cannot mutate the log", () => {
    const p = createPerfProbe(new QueryClient());
    recordRequest("GET", "/api/pr/octo/smoke/42/session");
    p.requests().at(-1)!.route = "activity";
    expect(p.requests().at(-1)!.route).toBe("session");
  });

  it("reinstallation does not duplicate records or wrap fetch", () => {
    const c = new QueryClient();
    const p = createPerfProbe(c);
    const cp = p.requests().at(-1)?.seq ?? 0;
    installPerfProbe(c);
    installPerfProbe(c);
    recordRequest("GET", "/api/pr/octo/smoke/42/session");
    expect(p.requests(cp).filter((r) => r.route === "session")).toHaveLength(1);
  });

  it("installation does not permanently replace the browser transport", () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    const c = new QueryClient();
    installPerfProbe(c);
    c.clear();
    expect(window.fetch).toBe(network);
    vi.unstubAllGlobals();
  });

  it("normalizes real production session requests for forbidden-count assertions", () => {
    const c = new QueryClient();
    const p = createPerfProbe(c);
    recordRequest("GET", "/api/pr/octo/smoke/42/session?snapshot=A");
    expect(p.requests().some((r) => r.route === "session")).toBe(true);
    c.clear();
  });

  it("background filter detects a real normalized session request", () => {
    const c = new QueryClient();
    const p = createPerfProbe(c);
    const cp = p.requests().at(-1)?.seq ?? 0;
    recordRequest("GET", "/api/pr/octo/smoke/107/session");
    const requests = p.requests(cp);
    const bgRequests = requests.filter(
      (r) =>
        (r.route === "session" || r.route === "diff") &&
        (r.pr === "octo/smoke#107" || r.pr === "octo/smoke#108"),
    );
    expect(bgRequests).toHaveLength(1);
    expect(bgRequests[0]?.pr).toBe("octo/smoke#107");
    expect(bgRequests[0]?.route).toBe("session");
    c.clear();
  });

  it("entry keys are detached from QueryCache keys", () => {
    const c = new QueryClient();
    const key = ["global", "test", { nested: ["safe"] }];
    c.setQueryData(key, 1);
    const q = c.getQueryCache().getAll()[0]!;
    const entry = createPerfProbe(c).entries()[0]!;
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (entry.queryKey as unknown[])[0] = "corrupt";
    } catch {}
    expect(q.queryKey[0]).toBe("global");
    c.clear();
  });

  it("nested entry key objects cannot mutate QueryCache identity", () => {
    const c = new QueryClient();
    c.setQueryData(["global", "test", { nested: ["safe"] }], 1);
    const q = c.getQueryCache().getAll()[0]!;
    const entry = createPerfProbe(c).entries()[0]!;
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (entry.queryKey[2] as { nested: string[] }).nested[0] = "corrupt";
    } catch {}
    expect(q.queryKey[2]).toEqual({ nested: ["safe"] });
    c.clear();
  });

  it("the probe never mutates the cache", () => {
    const client = new QueryClient();
    const query = sessionQuery(fixtureRef);
    const initialSession = makeSession();
    client.setQueryData(query.queryKey, initialSession);

    const probe = createPerfProbe(client);

    const cacheBefore = client
      .getQueryCache()
      .getAll()
      .map((q) => ({
        hash: q.queryHash,
        data: q.state.data,
        status: q.state.status,
        gcTime: q.gcTime,
      }));

    const entries = probe.entries();
    expect(entries.length).toBe(1);
    expect(entries[0]?.hash).toBe(client.getQueryCache().getAll()[0]?.queryHash);

    const requests = probe.requests();
    expect(Array.isArray(requests)).toBe(true);

    const fetching = probe.fetching();
    expect(fetching).toBe(0);

    const gcTimes = probe.gcTimes();
    expect(gcTimes.length).toBe(1);

    const rendersAll = probe.renders();
    expect(typeof rendersAll).toBe("object");

    const rendersRow = probe.renders("row:test");
    expect(rendersRow).toBe(0);

    const cacheAfter = client
      .getQueryCache()
      .getAll()
      .map((q) => ({
        hash: q.queryHash,
        data: q.state.data,
        status: q.state.status,
        gcTime: q.gcTime,
      }));

    expect(cacheAfter).toEqual(cacheBefore);
    expect(client.getQueryData(query.queryKey)).toEqual(initialSession);
  });

  it("normalizes real production API paths into canonical route names", () => {
    expect(normalizeRoute("/api/pr/octo/smoke/42/session?snapshot=A")).toBe("session");
    expect(normalizeRoute("/api/pr/octo/smoke/42/diff?scope=head&path=a.ts")).toBe("diff");
    expect(normalizeRoute("/api/pr/octo/smoke/42/diff/bulk")).toBe("diff/bulk");
    expect(normalizeRoute("/api/pr/octo/smoke/42/status")).toBe("status");
    expect(normalizeRoute("/api/pr/octo/smoke/42/checks")).toBe("checks");
    expect(normalizeRoute("/api/pr/octo/smoke/42/annotations")).toBe("annotations");
    expect(normalizeRoute("/api/activity?prs=octo%2Fsmoke%2342")).toBe("activity");
    expect(normalizeRoute("/api/connectivity")).toBe("connectivity");
    expect(normalizeRoute("/api/boot")).toBe("boot");
    expect(normalizeRoute("/api/auth")).toBe("auth");
  });

  it("forbidden request filter catches injected session, diff, and diff/bulk requests", () => {
    expect(
      isForbidden({
        method: "GET",
        route: normalizeRoute("/api/pr/octo/smoke/42/session?snapshot=A"),
      }),
    ).toBe(true);
    expect(
      isForbidden({ method: "GET", route: normalizeRoute("/api/pr/octo/smoke/42/diff?path=a.ts") }),
    ).toBe(true);
    expect(
      isForbidden({ method: "POST", route: normalizeRoute("/api/pr/octo/smoke/42/diff/bulk") }),
    ).toBe(true);
    expect(isForbidden({ method: "GET", route: normalizeRoute("/api/activity?prs=...") })).toBe(
      false,
    );
    expect(isForbidden({ method: "GET", route: normalizeRoute("/api/connectivity") })).toBe(false);
  });

  it("disabled UI readers are not ownership observers", () => {
    const client = new QueryClient();
    const def = sessionQuery(fixtureRef);
    client.setQueryData(def.queryKey, makeSession());
    const off = new QueryObserver(client, { ...def, enabled: false }).subscribe(() => {});
    const entry = createPerfProbe(client)
      .entries()
      .find((item) => item.area === "session");
    expect(entry?.ownershipObservers).toBe(0);
    expect(entry?.isActive).toBe(false);
    off();
    client.clear();
  });

  it("reports activity using the query's public active state", () => {
    const client = new QueryClient();
    const def = sessionQuery(fixtureRef);
    client.setQueryData(def.queryKey, makeSession());
    const disabled = new QueryObserver(client, { ...def, enabled: false }).subscribe(() => {});
    const enabled = new QueryObserver(client, { ...def, enabled: true }).subscribe(() => {});
    const entry = createPerfProbe(client)
      .entries()
      .find((item) => item.area === "session");
    expect(entry?.observers).toBe(2);
    expect(entry?.isActive).toBe(true);
    enabled();
    expect(
      createPerfProbe(client)
        .entries()
        .find((item) => item.area === "session")?.isActive,
    ).toBe(false);
    disabled();
    client.clear();
  });
});
