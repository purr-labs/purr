import { test } from "node:test";
import assert from "node:assert/strict";
import { createInsightService, validateInsightQuery } from "../src/dependencies/insight.ts";
import type { FetchLike } from "../src/dependencies/fetch.ts";
import { createOutbound } from "../src/dependencies/fetch.ts";
import { createTtlCache } from "../src/dependencies/cache.ts";
import { createDisposerScope } from "../src/cache.ts";

const NOW = Date.parse("2026-10-10T00:00:00Z");
type Routes = Record<string, unknown>;

const testScope = createDisposerScope();

const fakeFetch =
  (routes: Routes, seen: string[] = []): FetchLike =>
  async (url, init) => {
    const key = init?.method === "POST" ? `POST ${url}` : url;
    seen.push(key);
    const route = routes[key];
    if (route === undefined) return new Response("{}", { status: 404 });
    if (typeof route === "function") {
      // oxlint-disable-next-line no-unsafe-type-assertion -- test router handler
      const res = (route as (url: string, init?: RequestInit) => unknown)(url, init);
      if (res instanceof Response) return res;
      return new Response(JSON.stringify(res), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (route instanceof Response) return route;
    return new Response(JSON.stringify(route), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

const service = (routes: Routes, seen?: string[]) =>
  createInsightService({
    outbound: createOutbound({ fetch: fakeFetch(routes, seen), now: () => NOW, scope: testScope }),
    cache: createTtlCache({ now: () => NOW, dir: null, scope: testScope }),
    now: () => NOW,
  });

void test("Docker case 1: Hub repo 200, tag 200 with EOL runtime and base OS facts", async () => {
  const routes: Routes = {
    "https://hub.docker.com/v2/repositories/library/node/": {
      pull_count: 1000000,
      star_count: 5000,
      description: "Node.js",
      status_description: "active",
    },
    "https://hub.docker.com/v2/repositories/library/node/tags/18-alpine3.18": {
      tag_last_pushed: "2025-03-27T18:38:34Z",
      digest: "sha256:8d64000000000000000000000000000000000000000000000000000000000000",
      images: [
        {
          architecture: "amd64",
          os: "linux",
          digest: "sha256:929b000000000000000000000000000000000000000000000000000000000000",
        },
      ],
      tag_status: "active",
    },
    "https://endoflife.date/api/v1/products/nodejs/": {
      result: {
        label: "Node.js",
        releases: [{ name: "18", eolFrom: "2025-04-30", isEol: true }],
      },
    },
    "https://endoflife.date/api/v1/products/alpine-linux/": {
      result: {
        label: "Alpine Linux",
        releases: [{ name: "3.18", eolFrom: "2025-05-09", isEol: true }],
      },
    },
  };

  const got = await service(routes).insight({
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "18-alpine3.18",
    range: "18-alpine3.18",
  });

  assert.equal(got.publishedAt, "2025-03-27T18:38:34Z");
  assert.equal(got.details.kind, "docker");
  if (got.details.kind === "docker") {
    assert.equal(got.details.official, true);
  }
  assert.equal(got.endOfLife.length, 2);
  assert.deepEqual(got.endOfLife, [
    {
      product: "nodejs",
      label: "Node.js",
      cycle: "18",
      eolDate: "2025-04-30",
      isEol: true,
      introduced: false,
    },
    {
      product: "alpine-linux",
      label: "Alpine Linux",
      cycle: "3.18",
      eolDate: "2025-05-09",
      isEol: true,
      introduced: false,
    },
  ]);
  const eolSignals = got.signals.filter((s) => s.kind === "end-of-life");
  assert.equal(eolSignals.length, 2);
  assert.equal(eolSignals[0]!.text, "Node.js 18 end-of-life");
  assert.equal(eolSignals[1]!.text, "Alpine Linux 3.18 end-of-life");
});

void test("Docker case 2: pinnedDigest matches platform digest (pinCurrent: true) vs dead (pinCurrent: false)", async () => {
  const routes: Routes = {
    "https://hub.docker.com/v2/repositories/library/node/": {
      pull_count: 100,
      star_count: 50,
    },
    "https://hub.docker.com/v2/repositories/library/node/tags/18-alpine": {
      tag_last_pushed: "2025-03-27T18:38:34Z",
      digest: "sha256:8d64000000000000000000000000000000000000000000000000000000000000",
      images: [
        {
          architecture: "amd64",
          os: "linux",
          digest: "sha256:929b000000000000000000000000000000000000000000000000000000000000",
        },
      ],
    },
  };

  const got1 = await service(routes).insight({
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "18-alpine",
    range: "18-alpine",
    pin: "sha256:929b000000000000000000000000000000000000000000000000000000000000",
  });
  if (got1.details.kind === "docker") {
    assert.equal(got1.details.pinCurrent, true);
  }

  const got2 = await service(routes).insight({
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "18-alpine",
    range: "18-alpine",
    pin: "sha256:dead000000000000000000000000000000000000000000000000000000000000",
  });
  if (got2.details.kind === "docker") {
    assert.equal(got2.details.pinCurrent, false);
  }
});

void test("Docker case 3: Hub repo 404 (visible: false, no not-found signal); Hub repo 200 + tag 404 (versionNotFound: true, signal not-found)", async () => {
  // 1. Repo 404
  const gotRepo404 = await service({}).insight({
    ecosystem: "docker",
    name: "docker.io/user/missing",
    version: "1.0",
    range: "1.0",
  });
  assert.equal(gotRepo404.notFound, false);
  assert.equal(gotRepo404.versionNotFound, false);
  if (gotRepo404.details.kind === "docker") {
    assert.equal(gotRepo404.details.visible, false);
  }
  assert.ok(!gotRepo404.signals.some((s) => s.kind === "not-found"));

  // 2. Repo 200 + Tag 404
  const routesTag404: Routes = {
    "https://hub.docker.com/v2/repositories/user/app/": { pull_count: 10 },
  };
  const gotTag404 = await service(routesTag404).insight({
    ecosystem: "docker",
    name: "docker.io/user/app",
    version: "missing-tag",
    range: "missing-tag",
  });
  assert.equal(gotTag404.versionNotFound, true);
  if (gotTag404.details.kind === "docker") {
    assert.equal(gotTag404.details.visible, true);
  }
  assert.ok(gotTag404.signals.some((s) => s.kind === "not-found"));
});

void test("Docker case 4: ghcr 401 with WWW-Authenticate, token 200, index picks linux/amd64 and created time; attestation entry not fetched", async () => {
  const seen: string[] = [];
  const routes: Routes = {
    "https://ghcr.io/v2/astral-sh/uv/manifests/0.5": (_u: string, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (!auth) {
        return new Response("{}", {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:astral-sh/uv:pull"',
          },
        });
      }
      return new Response(
        JSON.stringify({
          manifests: [
            { platform: { os: "unknown", architecture: "unknown" }, digest: "sha256:attest" },
            {
              platform: { os: "linux", architecture: "amd64" },
              digest: "sha256:aa00000000000000000000000000000000000000000000000000000000000000",
            },
          ],
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/vnd.oci.image.index.v1+json",
            "docker-content-digest": "sha256:indexdigest",
          },
        },
      );
    },
    "https://ghcr.io/token?service=ghcr.io&scope=repository%3Aastral-sh%2Fuv%3Apull": {
      token: "secret-token",
    },
    "https://ghcr.io/v2/astral-sh/uv/manifests/sha256:aa00000000000000000000000000000000000000000000000000000000000000":
      {
        config: {
          digest: "sha256:config000000000000000000000000000000000000000000000000000000000",
        },
      },
    "https://ghcr.io/v2/astral-sh/uv/blobs/sha256:config000000000000000000000000000000000000000000000000000000000":
      {
        created: "2026-09-01T00:00:00Z",
      },
  };

  const got = await service(routes, seen).insight({
    ecosystem: "docker",
    name: "ghcr.io/astral-sh/uv",
    version: "0.5",
    range: "0.5",
  });

  assert.equal(got.publishedAt, "2026-09-01T00:00:00Z");
  assert.ok(!seen.some((u) => u.includes("sha256:attest")), "attestation entry never fetched");
});

void test("Docker case 5: ghcr token step 403 → visible: false, no signal", async () => {
  const routes: Routes = {
    "https://ghcr.io/v2/astral-sh/uv/manifests/0.5": () =>
      new Response("{}", {
        status: 401,
        headers: {
          "www-authenticate":
            'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:astral-sh/uv:pull"',
        },
      }),
    "https://ghcr.io/token?service=ghcr.io&scope=repository%3Aastral-sh%2Fuv%3Apull": () =>
      new Response("{}", { status: 403 }),
  };

  const got = await service(routes).insight({
    ecosystem: "docker",
    name: "ghcr.io/astral-sh/uv",
    version: "0.5",
    range: "0.5",
  });

  if (got.details.kind === "docker") {
    assert.equal(got.details.visible, false);
  }
  assert.equal(got.signals.length, 0);
});

void test("Docker case 6: OCI config created: 1970-01-01T00:00:00Z → publishedAt: null", async () => {
  const routes: Routes = {
    "https://quay.io/v2/repo/app/manifests/1.0": () =>
      new Response(
        JSON.stringify({
          config: { digest: "sha256:epochconfig000000000000000000000000000000000000000000000000" },
        }),
        {
          status: 200,
          headers: { "docker-content-digest": "sha256:manifest" },
        },
      ),
    "https://quay.io/v2/repo/app/blobs/sha256:epochconfig000000000000000000000000000000000000000000000000":
      {
        created: "1970-01-01T00:00:00Z",
      },
  };

  const got = await service(routes).insight({
    ecosystem: "docker",
    name: "quay.io/repo/app",
    version: "1.0",
    range: "1.0",
  });

  assert.equal(got.publishedAt, null);
});

void test("Docker case 7: EOL cases (ubuntu noble, python bookworm, dotnet 8.0, node:lts, golang eolFrom null)", async () => {
  // 1. ubuntu:noble
  const routesUbuntu: Routes = {
    "https://hub.docker.com/v2/repositories/library/ubuntu/": { pull_count: 10 },
    "https://hub.docker.com/v2/repositories/library/ubuntu/tags/noble": {
      tag_last_pushed: "2024-05-01T00:00:00Z",
    },
    "https://endoflife.date/api/v1/products/ubuntu/": {
      result: {
        label: "Ubuntu",
        releases: [
          { name: "24.04", codename: "Noble Numbat", eolFrom: "2029-05-31", isEol: false },
        ],
      },
    },
  };
  const gotUbuntu = await service(routesUbuntu).insight({
    ecosystem: "docker",
    name: "docker.io/library/ubuntu",
    version: "noble",
    range: "noble",
  });
  assert.equal(gotUbuntu.endOfLife.length, 1);
  assert.equal(gotUbuntu.endOfLife[0]!.isEol, false);
  assert.equal(gotUbuntu.signals.filter((s) => s.kind === "end-of-life").length, 0);

  // 2. python:3.12-bookworm
  const routesPython: Routes = {
    "https://hub.docker.com/v2/repositories/library/python/": { pull_count: 10 },
    "https://hub.docker.com/v2/repositories/library/python/tags/3.12-bookworm": {
      tag_last_pushed: "2024-05-01T00:00:00Z",
    },
    "https://endoflife.date/api/v1/products/python/": {
      result: {
        label: "Python",
        releases: [{ name: "3.12", eolFrom: "2028-10-31", isEol: false }],
      },
    },
    "https://endoflife.date/api/v1/products/debian/": {
      result: {
        label: "Debian",
        releases: [{ name: "12", codename: "Bookworm", eolFrom: "2028-06-30", isEol: false }],
      },
    },
  };
  const gotPython = await service(routesPython).insight({
    ecosystem: "docker",
    name: "docker.io/library/python",
    version: "3.12-bookworm",
    range: "3.12-bookworm",
  });
  assert.equal(gotPython.endOfLife.length, 2);
  assert.equal(gotPython.endOfLife[0]!.product, "python");
  assert.equal(gotPython.endOfLife[0]!.cycle, "3.12");
  assert.equal(gotPython.endOfLife[1]!.product, "debian");
  assert.equal(gotPython.endOfLife[1]!.cycle, "12");

  // 3. mcr.microsoft.com/dotnet/sdk:8.0
  const routesDotnet: Routes = {
    "https://mcr.microsoft.com/v2/dotnet/sdk/manifests/8.0": () =>
      new Response(JSON.stringify({ config: { digest: "sha256:cfg" } }), {
        status: 200,
        headers: { "docker-content-digest": "sha256:man" },
      }),
    "https://mcr.microsoft.com/v2/dotnet/sdk/blobs/sha256:cfg": { created: "2024-01-01T00:00:00Z" },
    "https://endoflife.date/api/v1/products/dotnet/": {
      result: {
        label: ".NET",
        releases: [{ name: "8", eolFrom: "2026-11-10", isEol: false }],
      },
    },
  };
  const gotDotnet = await service(routesDotnet).insight({
    ecosystem: "docker",
    name: "mcr.microsoft.com/dotnet/sdk",
    version: "8.0",
    range: "8.0",
  });
  assert.equal(gotDotnet.endOfLife.length, 1);
  assert.equal(gotDotnet.endOfLife[0]!.cycle, "8");

  // 4. node:lts -> no facts
  const routesLts: Routes = {
    "https://hub.docker.com/v2/repositories/library/node/": { pull_count: 10 },
    "https://hub.docker.com/v2/repositories/library/node/tags/lts": {
      tag_last_pushed: "2024-01-01T00:00:00Z",
    },
  };
  const gotLts = await service(routesLts).insight({
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "lts",
    range: "lts",
  });
  assert.equal(gotLts.endOfLife.length, 0);

  // 5. golang:1.23 with eolFrom: null -> fact not EOL
  const routesGo: Routes = {
    "https://hub.docker.com/v2/repositories/library/golang/": { pull_count: 10 },
    "https://hub.docker.com/v2/repositories/library/golang/tags/1.23": {
      tag_last_pushed: "2024-01-01T00:00:00Z",
    },
    "https://endoflife.date/api/v1/products/go/": {
      result: {
        label: "Go",
        releases: [{ name: "1.23", eolFrom: null, isEol: false }],
      },
    },
  };
  const gotGo = await service(routesGo).insight({
    ecosystem: "docker",
    name: "docker.io/library/golang",
    version: "1.23",
    range: "1.23",
  });
  assert.equal(gotGo.endOfLife.length, 1);
  assert.equal(gotGo.endOfLife[0]!.isEol, false);
});

void test("Docker case 8: validation rejects non-public registry, uppercase, bad version before any network", () => {
  assert.throws(
    () =>
      validateInsightQuery({
        ecosystem: "docker",
        name: "registry.corp.internal/base",
        version: "1.0",
        range: "1.0",
      }),
    /non-public registry/,
  );

  assert.throws(
    () =>
      validateInsightQuery({
        ecosystem: "docker",
        name: "Node",
        version: "20",
        range: "20",
      }),
    /invalid image name/,
  );

  assert.throws(
    () =>
      validateInsightQuery({
        ecosystem: "docker",
        name: "docker.io/library/node",
        version: "../x",
        range: "../x",
      }),
    /invalid version tag/,
  );

  assert.throws(
    () =>
      validateInsightQuery({
        ecosystem: "docker",
        name: "docker.io/library/node",
        version: "20",
        range: "20",
        pin: "latest",
      }),
    /invalid pin digest/,
  );
});

void test("Docker case 9: bump says which end-of-life it leaves or adds", async () => {
  const routesNodeAlpine: Routes = {
    "https://hub.docker.com/v2/repositories/library/node/": { pull_count: 100 },
    "https://hub.docker.com/v2/repositories/library/node/tags/18-alpine3.18": {
      tag_last_pushed: "2023-05-01T00:00:00Z",
    },
    "https://hub.docker.com/v2/repositories/library/node/tags/22-alpine": {
      tag_last_pushed: "2024-05-01T00:00:00Z",
    },
    "https://hub.docker.com/v2/repositories/library/node/tags/18": {
      tag_last_pushed: "2023-05-01T00:00:00Z",
    },
    "https://hub.docker.com/v2/repositories/library/node/tags/20": {
      tag_last_pushed: "2024-05-01T00:00:00Z",
    },
    "https://endoflife.date/api/v1/products/nodejs/": {
      result: {
        label: "Node.js",
        releases: [
          { name: "22", eolFrom: "2027-04-30", isEol: false },
          { name: "20", eolFrom: "2026-04-30", isEol: false },
          { name: "18", eolFrom: "2025-04-30", isEol: true },
        ],
      },
    },
    "https://endoflife.date/api/v1/products/alpine-linux/": {
      result: {
        label: "Alpine Linux",
        releases: [{ name: "3.18", eolFrom: "2025-05-09", isEol: true }],
      },
    },
  };

  // 1. previous 18-alpine3.18 -> new 22-alpine: leaves two EOLs, no current EOL
  const gotLeave = await service(routesNodeAlpine).insight({
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "22-alpine",
    range: "22-alpine",
    previousVersion: "18-alpine3.18",
  });
  const leavesSigs = gotLeave.signals.filter((s) => s.kind === "leaves-end-of-life");
  assert.equal(leavesSigs.length, 2);
  assert.deepEqual(
    leavesSigs.map((s) => s.text),
    ["Leaves Node.js 18 end-of-life", "Leaves Alpine Linux 3.18 end-of-life"],
  );
  assert.equal(gotLeave.signals.filter((s) => s.kind === "end-of-life").length, 0);

  // 2. previous 20 -> new 18: introduces EOL
  const gotAdd = await service(routesNodeAlpine).insight({
    ecosystem: "docker",
    name: "docker.io/library/node",
    version: "18",
    range: "18",
    previousVersion: "20",
  });
  assert.equal(gotAdd.endOfLife.length, 1);
  assert.equal(gotAdd.endOfLife[0]!.introduced, true);
  const eolSig = gotAdd.signals.find((s) => s.kind === "end-of-life");
  assert.ok(eolSig);
  assert.equal(eolSig.text, "Node.js 18 end-of-life · new");
});
