#!/usr/bin/env bun
// perf/heapSnapshot.mjs — heap snapshots of the memory-tabs scenario, and a diff of two.
//   bun perf/heapSnapshot.mjs capture [--root <checkout>] --out <file.heapsnapshot>
//   bun perf/heapSnapshot.mjs diff <base> <head> [--top N]
//
// Why this exists (AGENTS.md §7, a custom tool needs a written reason): DevTools'
// snapshot comparison is interactive only, and `perf.mjs --heap` samples allocation
// for scroll scenarios without taking snapshots. Nothing in the repo compares two
// builds' heaps by constructor, and memory-tabs' budget (heapAfterCloseMB) has no
// headroom to trim blind. This is a dev-only tool with no dependency; `perf:check`
// never runs it. Snapshots are written outside the repo (e.g. /tmp/purr-heap).
//
// capture: boots the fixture for <checkout> (its web must be built with
//   `bun run build:web:perf`, default: this checkout), runs memory-tabs once, and after
//   cycle 3's GC (the moment heapAfterCloseMB is read) streams
//   HeapProfiler.takeHeapSnapshot's chunks to <file>. Takes the machine lock like perf.mjs.
// diff: by constructor (node type + name; strings collapse to one row per string type,
//   "system / X / detail" names to "system / X"): count and self-size deltas, sorted by
//   self-size delta. Their sum equals the total heap delta (an "(other)" row carries
//   the rows not shown). Then self size of each script's source, bytecode, function
//   metadata and closures, grouped by script. In a bundled build a script is a chunk
//   (index-*.js, multi-identity-*.js), not a source module; hashes are stripped so
//   two builds' chunks line up. Retained size (dominator tree) is not built.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

/** A snapshot's nodes and edges as typed views over its flat arrays, found by `meta` field names. */
const layout = (snap) => {
  const { meta } = snap.snapshot;
  const nodeFields = meta.node_fields;
  const edgeFields = meta.edge_fields;
  const nf = nodeFields.length;
  const ef = edgeFields.length;
  const nodeAt = (name) => nodeFields.indexOf(name);
  const edgeAt = (name) => edgeFields.indexOf(name);
  const count = snap.nodes.length / nf;
  const firstEdge = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++)
    firstEdge[i + 1] = firstEdge[i] + snap.nodes[i * nf + nodeAt("edge_count")];
  const nodeTypes = meta.node_types[0];
  const edgeTypes = meta.edge_types[0];
  return {
    count,
    firstEdge,
    type: (i) => nodeTypes[snap.nodes[i * nf + nodeAt("type")]],
    name: (i) => snap.strings[snap.nodes[i * nf + nodeAt("name")]],
    size: (i) => snap.nodes[i * nf + nodeAt("self_size")],
    // Named edges only (property, internal, context, shortcut); element/hidden edges are indexed.
    edgeName: (e) => {
      const type = edgeTypes[snap.edges[e * ef + edgeAt("type")]];
      return type === "element" || type === "hidden"
        ? undefined
        : snap.strings[snap.edges[e * ef + edgeAt("name_or_index")]];
    },
    edgeTo: (e) => snap.edges[e * ef + edgeAt("to_node")] / nf,
  };
};

const STRING_TYPES = new Set(["string", "concatenated string", "sliced string"]);
const SCRIPT_PREFIX = "system / Script / ";

/** The row a node belongs to: strings and V8's "system / X / detail" objects collapse. */
export const constructorKey = (type, name) => {
  if (STRING_TYPES.has(type)) return `${type}\t(string)`;
  if (name.startsWith("system / ")) return `${type}\t${name.split(" / ").slice(0, 2).join(" / ")}`;
  return `${type}\t${name}`;
};

/** A script URL as a chunk name: origin and the content hash dropped, so two builds line up. */
export const chunkOf = (url) => {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    // not a URL: keep as is
  }
  return pathname.replace(/^\/(assets\/)?/, "").replace(/-[A-Za-z0-9_-]{8}(\.[cm]?js)$/, "-*$1");
};

/** Count and self size per constructor, and self size per script chunk, of one parsed snapshot. */
export const summarize = (snap) => {
  const g = layout(snap);
  const byConstructor = new Map();
  let total = 0;
  for (let i = 0; i < g.count; i++) {
    const key = constructorKey(g.type(i), g.name(i));
    const row = byConstructor.get(key) ?? { count: 0, size: 0 };
    row.count++;
    row.size += g.size(i);
    byConstructor.set(key, row);
    total += g.size(i);
  }
  // Script ownership: a Script node and what it holds, the function infos that name it
  // (with their bytecode and metadata), and the closures of those infos. First owner wins.
  const owner = Array.from({ length: g.count });
  const claim = (node, chunk) => {
    if (owner[node] === undefined) owner[node] = chunk;
  };
  const SCRIPT_HELD = new Set(["source", "line_ends", "infos"]);
  const INFO_HELD = new Set([
    "trusted_function_data",
    "untrusted_function_data",
    "raw_outer_scope_info_or_feedback_metadata",
  ]);
  const infoChunk = new Map();
  for (let i = 0; i < g.count; i++) {
    const name = g.name(i);
    if (g.type(i) !== "code") continue;
    if (name.startsWith(SCRIPT_PREFIX)) {
      const chunk = chunkOf(name.slice(SCRIPT_PREFIX.length));
      claim(i, chunk);
      for (let e = g.firstEdge[i]; e < g.firstEdge[i + 1]; e++)
        if (SCRIPT_HELD.has(g.edgeName(e))) claim(g.edgeTo(e), chunk);
    }
  }
  for (let i = 0; i < g.count; i++) {
    if (g.type(i) !== "code" || !g.name(i).startsWith("system / SharedFunctionInfo")) continue;
    let chunk;
    for (let e = g.firstEdge[i]; e < g.firstEdge[i + 1]; e++) {
      if (g.edgeName(e) !== "script") continue;
      const script = g.name(g.edgeTo(e));
      if (script.startsWith(SCRIPT_PREFIX)) chunk = chunkOf(script.slice(SCRIPT_PREFIX.length));
    }
    if (chunk === undefined) continue;
    infoChunk.set(i, chunk);
    claim(i, chunk);
    for (let e = g.firstEdge[i]; e < g.firstEdge[i + 1]; e++)
      if (INFO_HELD.has(g.edgeName(e))) claim(g.edgeTo(e), chunk);
  }
  for (let i = 0; i < g.count; i++) {
    if (g.type(i) !== "closure") continue;
    for (let e = g.firstEdge[i]; e < g.firstEdge[i + 1]; e++) {
      if (g.edgeName(e) !== "shared") continue;
      const chunk = infoChunk.get(g.edgeTo(e));
      if (chunk !== undefined) claim(i, chunk);
    }
  }
  const byScript = new Map();
  for (let i = 0; i < g.count; i++)
    if (owner[i] !== undefined) byScript.set(owner[i], (byScript.get(owner[i]) ?? 0) + g.size(i));
  return { total, byConstructor, byScript };
};

/** Deltas head − base: constructor rows (count, size), script rows (size) and the totals. */
export const diffSummaries = (base, head) => {
  const rows = [];
  for (const key of new Set([...base.byConstructor.keys(), ...head.byConstructor.keys()])) {
    const a = base.byConstructor.get(key) ?? { count: 0, size: 0 };
    const b = head.byConstructor.get(key) ?? { count: 0, size: 0 };
    const [type, name] = key.split("\t");
    if (a.count !== b.count || a.size !== b.size)
      rows.push({ type, name, count: b.count - a.count, size: b.size - a.size });
  }
  rows.sort((x, y) => y.size - x.size);
  const scripts = [];
  for (const chunk of new Set([...base.byScript.keys(), ...head.byScript.keys()])) {
    const size = (head.byScript.get(chunk) ?? 0) - (base.byScript.get(chunk) ?? 0);
    scripts.push({
      chunk,
      size,
      base: base.byScript.get(chunk) ?? 0,
      head: head.byScript.get(chunk) ?? 0,
    });
  }
  scripts.sort((x, y) => y.size - x.size);
  return { total: head.total - base.total, rows, scripts };
};

const kb = (bytes) =>
  `${bytes >= 0 ? "+" : "-"}${(Math.abs(bytes) / 1000).toFixed(1)}`.padStart(10);

/** The diff as text: the `top` largest increases, the `top` largest decreases, the rest as one row. */
export const formatDiff = ({ total, rows, scripts }, top = 40) => {
  const gains = rows.filter((row) => row.size >= 0);
  const losses = rows.filter((row) => row.size < 0);
  const shown = new Set([
    ...gains.slice(0, top),
    ...losses.slice(Math.max(0, losses.length - top)),
  ]);
  const lines = [
    `total heap delta ${kb(total).trim()} KB (self size; sum of every row below)`,
    "",
    `${"KB".padStart(10)} ${"count".padStart(8)}  node type / constructor`,
  ];
  let restSize = 0;
  let restCount = 0;
  let restRows = 0;
  for (const row of rows) {
    if (!shown.has(row)) {
      restSize += row.size;
      restCount += row.count;
      restRows++;
      continue;
    }
    lines.push(`${kb(row.size)} ${String(row.count).padStart(8)}  ${row.type} / ${row.name}`);
  }
  if (restRows > 0)
    lines.push(`${kb(restSize)} ${String(restCount).padStart(8)}  (other ${restRows} rows)`);
  lines.push(
    "",
    "self size of script source, bytecode, function infos and closures, by script chunk",
    `${"KB".padStart(10)} ${"base KB".padStart(9)} ${"head KB".padStart(9)}  chunk`,
  );
  for (const s of scripts.slice(0, top))
    lines.push(
      `${kb(s.size)} ${(s.base / 1000).toFixed(1).padStart(9)} ${(s.head / 1000).toFixed(1).padStart(9)}  ${s.chunk}`,
    );
  return lines.join("\n");
};

export const loadSnapshot = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

/** One memory-tabs run whose snapshot callback streams the heap snapshot to `out`. */
const capture = async ({ root, out }) => {
  const { ChromeClient, getFreePort } = await import("../.smoke/cdp.mjs");
  const { bootFixture } = await import("./fixture.mjs");
  const { runScenario, takeMachineLock } = await import("./perf.mjs");
  const { SCENARIOS } = await import("./scenarios.mjs");
  const assets = path.join(root, "web", "dist", "assets");
  const perfBuilt =
    fs.existsSync(assets) &&
    fs
      .readdirSync(assets)
      .filter((f) => f.endsWith(".js"))
      .some((f) => fs.readFileSync(path.join(assets, f), "utf8").includes("__purrPerf"));
  if (!perfBuilt)
    throw new Error(
      `${root}: web/dist is missing or not a PURR_PERF build (bun run build:web:perf)`,
    );
  await takeMachineLock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purr-heap-capture-"));
  const server = await bootFixture({
    root,
    port: await getFreePort(),
    dir: path.join(dir, "fixture"),
  });
  const chrome = await ChromeClient.launch(path.join(dir, "chrome"), {
    extraArgs: ["--enable-precise-memory-info"],
  });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const fd = fs.openSync(out, "w");
  try {
    const memoryTabs = SCENARIOS.find((s) => s.name === "memory-tabs");
    const snapshot = async ({ send }) => {
      const onEvent = (msg) => {
        if (msg.method === "HeapProfiler.addHeapSnapshotChunk") fs.writeSync(fd, msg.params.chunk);
      };
      chrome.eventListeners.add(onEvent);
      try {
        await send("HeapProfiler.enable");
        await send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
      } finally {
        chrome.eventListeners.delete(onEvent);
      }
    };
    const scenario = { ...memoryTabs, run: (ctx) => memoryTabs.run({ ...ctx, snapshot }) };
    const metrics = await runScenario(chrome, server.url, scenario, { heap: false, root });
    console.error(`heapAfterCloseMB ${metrics.heapAfterCloseMB.toFixed(3)} -> ${out}`);
  } finally {
    fs.closeSync(fd);
    await chrome.close();
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const flag = (args, name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

const main = async () => {
  const [command, ...args] = process.argv.slice(2);
  if (command === "capture") {
    const out = flag(args, "--out");
    if (!out) throw new Error("usage: heapSnapshot.mjs capture [--root <checkout>] --out <file>");
    await capture({ root: path.resolve(flag(args, "--root") ?? ROOT), out });
  } else if (command === "diff") {
    const files = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
    if (files.length !== 2 || args.includes("--retained"))
      throw new Error(
        "usage: heapSnapshot.mjs diff <base> <head> [--top N]  (--retained is not built)",
      );
    const top = Number(flag(args, "--top") ?? 40);
    const diff = diffSummaries(
      summarize(loadSnapshot(files[0])),
      summarize(loadSnapshot(files[1])),
    );
    console.log(formatDiff(diff, top));
  } else {
    throw new Error("usage: heapSnapshot.mjs capture|diff ...");
  }
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message ?? error);
    process.exitCode = 1;
  });
}
