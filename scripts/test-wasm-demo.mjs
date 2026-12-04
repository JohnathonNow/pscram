#!/usr/bin/env node
/**
 * End-to-end verification of the compiled Emscripten WASM Minilang kernel,
 * SQLite3 integration, MiniJS UI compiler, and Cluster Plot math in `dist/`.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const distDir = path.join(rootDir, "dist");

const kernelJsPath = path.join(distDir, "wasm", "minilang_kernel.js");
const bundlePath = path.join(distDir, "wasm", "workspace_bundle.json");
const clusterMathPath = path.join(distDir, "js", "wasm", "cluster_math.js");

const { default: createMinilangKernel } = await import(pathToFileURL(kernelJsPath).href);
const { computeClusterGraph } = await import(pathToFileURL(clusterMathPath).href);

const mod = await createMinilangKernel();
const bundle = JSON.parse(fs.readFileSync(bundlePath, "utf8"));

// Mount bundled workspace into Emscripten MEMFS at /workspace
function mkdirp(p) {
  const parts = p.split("/").filter(Boolean);
  let cur = "";
  for (const seg of parts) {
    cur += "/" + seg;
    try { mod.FS.stat(cur); } catch { try { mod.FS.mkdir(cur); } catch {} }
  }
}

mkdirp("/workspace");
for (const d of bundle.dirs) mkdirp(`/workspace/${d}`);
for (const f of bundle.files) {
  const abs = `/workspace/${f.path}`;
  mkdirp(path.posix.dirname(abs));
  const data = f.encoding === "base64"
    ? Buffer.from(f.content, "base64")
    : Buffer.from(f.content, "utf8");
  mod.FS.writeFile(abs, new Uint8Array(data));
}

assert.equal(mod.ccall("mlw_init", "number", ["string"], ["/workspace"]), 0);

function callJson(fn, types, args) {
  const ptr = mod.ccall(fn, "number", types, args);
  return JSON.parse(mod.UTF8ToString(ptr));
}

// 1. Multi-session Minilang REPL evaluation, stdout, variables, and isolation
const s1 = mod.ccall("mlw_session_create", "number", [], []);
const s2 = mod.ccall("mlw_session_create", "number", [], []);
assert.ok(s1 > 0 && s2 > 0 && s1 !== s2, "distinct sessions created");

const ev1 = callJson("mlw_eval", ["number", "string", "string"], [
  s1,
  "<cell:1>",
  'let x := 21\nprintln("hello wasm " + string(x * 2))\nx * 2\n',
]);
assert.equal(ev1.ok, true, JSON.stringify(ev1));
assert.equal(ev1.stdout, "hello wasm 42\n");
assert.equal(ev1.result.repr, "42");

// 1b. Deep loop & deep recursion stress test (verifies ML_TRAMPOLINE runs in O(1) WASM stack)
const evDeep = callJson("mlw_eval", ["number", "string", "string"], [
  s1,
  "<trampoline-stress>",
  `
var total := 0
for i in 1 .. 50000 do total := old + i end
fun sum_rec(n) if n <= 0 then ret 0 else ret n + sum_rec(n - 1) end
{"loop_sum" is total, "rec_sum" is sum_rec(5000)}
`,
]);
assert.equal(evDeep.ok, true, JSON.stringify(evDeep));
assert.ok(evDeep.result.repr.includes("loop_sum is 1250025000"), evDeep.result.repr);
assert.ok(evDeep.result.repr.includes("rec_sum is 12502500"), evDeep.result.repr);

// Session 2 is isolated from session 1
const ev2 = callJson("mlw_eval", ["number", "string", "string"], [s2, "<cell:1>", "x"]);
assert.equal(ev2.ok, false, "session 2 must not see session 1 variable x");

// Variable inspection & tagged variable sync
const vars1 = callJson("mlw_inspect", ["number"], [s1]);
assert.ok(vars1.some((v) => v.name === "x" && v.is_user && v.preview === "21"), JSON.stringify(vars1));

const taggedVars = callJson("mlw_get_vars", ["number"], [s1]);
assert.deepEqual(taggedVars.x, { type: "integer", value: 21 });

// 2. Rich displays: table, chart, and reactive MiniJS UI (ui::show + real greeter.ui)
const evUi = callJson("mlw_eval", ["number", "string", "string"], [
  s1,
  "<ui-cell>",
  `
table([{"k" is "a", "v" is 1}, {"k" is "b", "v" is 2}], "Demo Table")
var count := 0
let lbl := ui::text("Count: 0")
let btn := ui::button("+1";) do count := old + 1; lbl:set_text('Count: {count}') end
ui::show(ui::panel("WASM Counter", btn, lbl))
`,
]);
assert.equal(evUi.ok, true, JSON.stringify(evUi));
assert.ok(evUi.displays.some((d) => d.mime === "application/vnd.minilang.table+json"));
const uiDisp = evUi.displays.find((d) => d.mime === "application/vnd.minilang.ui+json");
assert.ok(uiDisp, "ui::show must emit application/vnd.minilang.ui+json");
const uiBundle = JSON.parse(uiDisp.data);
assert.equal(uiBundle.format, "minilang-ui");

// Compile actual sample_workspace/uis/greeter.ui
const greeterSrc = fs.readFileSync(path.join(rootDir, "sample_workspace/uis/greeter.ui"), "utf8");
const greeterRes = callJson("mlw_invoke", ["string", "string", "string", "string", "string"], [
  "uis/greeter.ui", greeterSrc, "{}", "[]", "",
]);
assert.equal(greeterRes.ok, true, JSON.stringify(greeterRes));
assert.ok(greeterRes.displays.some((d) => d.mime === "application/vnd.minilang.ui+json"));

// 3. Persistent MEMFS store::* + Minilang db::open() + uuid + import()
const evMods = callJson("mlw_eval", ["number", "string", "string"], [
  s1,
  "<mods-cell>",
  `
store::put("/workspace/tmp_cache.cbor", {"ok" is true, "nums" is [1, 2, 3]})
let loaded := store::get("/workspace/tmp_cache.cbor")
let conn := db::open("/workspace/notebooks/cluster_demo.sqlite")
let tables := conn:query("SELECT name FROM sqlite_master WHERE type='table'")
conn:close
{"store_ok" is loaded["ok"], "table_count" is tables:count, "id" is string(uuid())}
`,
]);
assert.equal(evMods.ok, true, JSON.stringify(evMods));
assert.ok(evMods.result.repr.includes("store_ok is true"), evMods.result.repr);

// 4. Clean error messages for strictly server-only modules
for (const snippet of [
  'http::get("https://example.com")',
  'jobs::list()',
  'service::list()',
  'ai::prompt("hi")',
]) {
  const errEv = callJson("mlw_eval", ["number", "string", "string"], [s1, "<disabled>", snippet]);
  assert.equal(errEv.ok, false, `Expected ${snippet} to fail cleanly in WASM demo`);
  assert.ok(
    /WASM demo|disabled/i.test(errEv.error?.message || ""),
    `Unexpected message for ${snippet}: ${JSON.stringify(errEv.error)}`
  );
}

// 5. /invoke with tagged JSON parameters & function call
const inv = callJson(
  "mlw_invoke",
  ["string", "string", "string", "string", "string"],
  [
    "math_test.mini",
    "fun mul(a, b) do ret a * b end\nn + 1\n",
    JSON.stringify({ n: { type: "integer", value: 9 } }),
    JSON.stringify([{ type: "integer", value: 6 }, { type: "integer", value: 7 }]),
    "mul",
  ]
);
assert.equal(inv.ok, true, JSON.stringify(inv));
assert.deepEqual(inv.result, { type: "integer", value: 42 });

// 6. Direct SQLite3 WASM schema + parameterized query + Cluster Plot math (PCA + K-Means + t-SNE)
const schema = callJson("mlw_sqlite_schema", ["string", "string"], [
  "/workspace/notebooks/cluster_demo.sqlite",
  "notebooks/cluster_demo.sqlite",
]);
assert.ok(Array.isArray(schema.tables) && schema.tables.length > 0, JSON.stringify(schema));
const firstTable = schema.tables[0];

const qres = callJson(
  "mlw_sqlite_query",
  ["string", "string", "string", "string", "number", "number", "number"],
  [
    "/workspace/notebooks/cluster_demo.sqlite",
    "notebooks/cluster_demo.sqlite",
    `SELECT * FROM "${firstTable.name}" LIMIT 100`,
    "{}",
    100,
    1,
    1,
  ]
);
assert.equal(qres.ok, true, JSON.stringify(qres));
assert.ok(qres.rows.length > 5);

// Verify read-only guard blocks writes
const roBlocked = callJson(
  "mlw_sqlite_query",
  ["string", "string", "string", "string", "number", "number", "number"],
  [
    "/workspace/notebooks/cluster_demo.sqlite",
    "notebooks/cluster_demo.sqlite",
    "CREATE TABLE should_fail (id INT)",
    "{}",
    100,
    1,
    0,
  ]
);
assert.equal(roBlocked.ok, false);

// Run PCA & K-Means cluster graph over real SQLite rows
const cols = qres.columns;
const xCol = cols.find((c) => /vec|embed|x|temp|feat|sepal/i.test(c)) || cols[1];
const yCol = cols.find((c) => c !== xCol && /y|press|humid|val|petal/i.test(c)) || cols[2] || null;
const colorCol = cols.find((c) => /cat|label|group|species|class|zone/i.test(c)) || null;

const graph = computeClusterGraph(
  {
    path: "notebooks/cluster_demo.sqlite",
    table: firstTable.name,
    x_col: xCol,
    y_col: yCol,
    color_col: colorCol,
    algorithm: "kmeans_pca",
    k: 3,
    limit: 100,
  },
  cols,
  qres.rows,
  qres.truncated
);
assert.ok(graph.points.length > 5, "cluster graph should produce points");
assert.ok(graph.centroids.length >= 2, "kmeans should produce centroids");

// 7. Verify demo_backend.js HTTP/SSE protocol contracts (execute-stream, inspect, notebook/sql)
const demoBackendPath = path.join(distDir, "js", "wasm", "demo_backend.js");
globalThis.window = {
  location: { origin: "http://127.0.0.1:8080", href: "http://127.0.0.1:8080/", reload() {} },
  fetch: async () => new Response(JSON.stringify(bundle), { status: 200 }),
};
globalThis.localStorage = {
  _m: new Map(),
  getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
  setItem(k, v) { this._m.set(k, String(v)); },
  removeItem(k) { this._m.delete(k); },
};
const { demoBackend } = await import(pathToFileURL(demoBackendPath).href);
// Point readyPromise directly to our already-mounted WASM module
demoBackend.mod = mod;
demoBackend.readyPromise = Promise.resolve(mod);

const mkRes = await demoBackend.handleFetch("/api/kernels", {
  method: "POST",
  body: JSON.stringify({ session_id: "nb-test-1", language: "minilang" }),
});
const mkJson = await mkRes.json();
assert.equal(mkJson.alive, true);
assert.equal(mkJson.busy, false);

const sseRes = await demoBackend.handleFetch("/api/kernels/nb-test-1/execute-stream", {
  method: "POST",
  body: JSON.stringify({ code: 'let ans := 6 * 7\nprintln("hi")\nans\n', language: "minilang" }),
});
assert.equal(sseRes.status, 200);
const sseText = await sseRes.text();
assert.ok(sseText.includes("event: stdout\n"), `missing stdout frame: ${sseText}`);
assert.ok(sseText.includes("event: result\n"), `missing result frame: ${sseText}`);
const resultLine = sseText.split("\n\n").find((f) => f.startsWith("event: result\n"));
assert.ok(resultLine, "must emit event: result frame");
const resultPayload = JSON.parse(resultLine.split("\n").find((l) => l.startsWith("data:")).slice(5).trim());
assert.equal(resultPayload.type, "eval_result");
assert.equal(resultPayload.stdout, "hi\n");
assert.equal(resultPayload.results.length, 1);
assert.equal(resultPayload.results[0].type_name, "integer");
assert.equal(resultPayload.results[0].repr, "42");
assert.equal(resultPayload.results[0].is_nil, false);

const inspRes = await demoBackend.handleFetch("/api/kernels/nb-test-1/inspect");
const inspJson = await inspRes.json();
assert.ok(inspJson.variables.some((v) => v.name === "ans" && v.type_name === "integer" && v.preview === "42"));
assert.ok(inspJson.globals_count > 10);

const sqlRes = await demoBackend.handleFetch("/api/notebook/sql", {
  method: "POST",
  body: JSON.stringify({
    db: "notebooks/cluster_demo.sqlite",
    sql: `SELECT * FROM "${firstTable.name}" LIMIT 5`,
    allow_write: false,
    assign_var: "sql_rows",
    target_kernel_ids: ["nb-test-1"],
  }),
});
const sqlJson = await sqlRes.json();
assert.equal(sqlJson.ok, true);
assert.equal(sqlJson.assigned_var, "sql_rows");
assert.ok(sqlJson.displays.some((d) => d.mime === "application/vnd.minilang.table+json"));

console.log(
  `PASS: WASM Minilang 2.17 + MiniJS UI + SQLite3 + Cluster Graph (${graph.points.length} pts, ${graph.algorithm_used}) + SSE Cell Output verified!`
);
