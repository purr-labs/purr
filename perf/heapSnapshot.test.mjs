// Standalone perf tooling test: `bun test perf/heapSnapshot.test.mjs` (not part of `bun run test`).
import assert from "node:assert/strict";
import test from "node:test";

import { chunkOf, diffSummaries, formatDiff, summarize } from "./heapSnapshot.mjs";

const NODE_TYPES = ["hidden", "array", "string", "object", "code", "closure"];
const EDGE_TYPES = ["context", "element", "property", "internal"];

/** A snapshot from `nodes` ({type, name, size, edges: [{name, to}]}); `to` indexes `nodes`. */
const makeSnapshot = (nodes) => {
  const strings = [];
  const str = (s) => {
    const at = strings.indexOf(s);
    if (at >= 0) return at;
    strings.push(s);
    return strings.length - 1;
  };
  const flatNodes = [];
  const flatEdges = [];
  nodes.forEach((n, id) => {
    flatNodes.push(
      NODE_TYPES.indexOf(n.type),
      str(n.name),
      id + 1,
      n.size,
      (n.edges ?? []).length,
      0,
    );
    for (const e of n.edges ?? [])
      flatEdges.push(EDGE_TYPES.indexOf("internal"), str(e.name), e.to * 6);
  });
  return {
    snapshot: {
      meta: {
        node_fields: ["type", "name", "id", "self_size", "edge_count", "detachedness"],
        node_types: [NODE_TYPES, "string", "number", "number", "number", "number"],
        edge_fields: ["type", "name_or_index", "to_node"],
        edge_types: [EDGE_TYPES, "string_or_number", "node"],
      },
    },
    nodes: flatNodes,
    edges: flatEdges,
    strings,
  };
};

const SCRIPT = "system / Script / http://127.0.0.1:1234/assets/index-AbCd1234.js";

// Script (0) holds its source (1); an info (2) names the script and holds bytecode (3); a closure (4) shares the info.
const base = makeSnapshot([
  { type: "code", name: SCRIPT, size: 80, edges: [{ name: "source", to: 1 }] },
  { type: "string", name: "const a=1;", size: 1000 },
  {
    type: "code",
    name: "system / SharedFunctionInfo / uZ",
    size: 60,
    edges: [
      { name: "script", to: 0 },
      { name: "trusted_function_data", to: 3 },
    ],
  },
  { type: "code", name: "system / BytecodeArray", size: 200 },
  { type: "closure", name: "uZ", size: 32, edges: [{ name: "shared", to: 2 }] },
  { type: "object", name: "Map", size: 48 },
  { type: "object", name: "Map", size: 48 },
]);
const head = makeSnapshot([
  {
    type: "code",
    name: SCRIPT.replace("AbCd1234", "WxYz5678"),
    size: 80,
    edges: [{ name: "source", to: 1 }],
  },
  { type: "string", name: "const a=1;const b=2;", size: 1400 },
  {
    type: "code",
    name: "system / SharedFunctionInfo / qq",
    size: 60,
    edges: [
      { name: "script", to: 0 },
      { name: "trusted_function_data", to: 3 },
    ],
  },
  { type: "code", name: "system / BytecodeArray", size: 200 },
  { type: "closure", name: "uZ", size: 32, edges: [{ name: "shared", to: 2 }] },
  { type: "object", name: "Map", size: 48 },
  { type: "object", name: "IdentityList", size: 40 },
  { type: "object", name: "IdentityList", size: 40 },
  { type: "object", name: "IdentityList", size: 40 },
]);

void test("diff reports the added constructor's count and self-size deltas; their sum equals the total delta", () => {
  const diff = diffSummaries(summarize(base), summarize(head));
  const added = diff.rows.find((r) => r.name === "IdentityList");
  assert.deepEqual([added.type, added.count, added.size], ["object", 3, 120]);
  assert.equal(diff.total, 400 + 120 - 48);
  assert.equal(
    diff.rows.reduce((sum, r) => sum + r.size, 0),
    diff.total,
  );
  const map = diff.rows.find((r) => r.name === "Map");
  assert.deepEqual([map.count, map.size], [-1, -48]);
  assert.equal(diff.rows[0].name, "(string)");
  // With one row shown per side, the middle row is folded into "(other)" and the sum still holds.
  assert.match(formatDiff(diff, 1), /\(other 1 rows\)/);
});

void test("source, bytecode, info and closures group by script chunk with the hash stripped", () => {
  const summary = summarize(head);
  assert.equal(chunkOf("http://127.0.0.1:1234/assets/index-WxYz5678.js"), "index-*.js");
  assert.deepEqual([...summary.byScript], [["index-*.js", 80 + 1400 + 60 + 200 + 32]]);
  const diff = diffSummaries(summarize(base), summary);
  assert.deepEqual(diff.scripts, [{ chunk: "index-*.js", size: 400, base: 1372, head: 1772 }]);
});
