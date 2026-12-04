/**
 * Static WASM Demo Backend for pSCRAM / Minilang Notebook.
 *
 * Runs the real C Minilang 2.17 kernel + MiniJS UI compiler + SQLite3 compiled
 * to WebAssembly via Emscripten, paired with an in-memory workspace filesystem
 * (Emscripten MEMFS + localStorage persistence) so any static web server can
 * host an interactive demo with zero backend server required.
 */

import { computeClusterGraph } from "./cluster_math.js";

const FS_STORAGE_KEY = "mlnb_wasm_demo_fs_v1";
const CP_STORAGE_KEY = "mlnb_wasm_demo_cp_v1";
const WORKSPACE_ROOT = "/workspace";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"]);
const SQLITE_EXTS = new Set(["sqlite", "sqlite3", "db", "db3"]);
const BINARY_EXTS = new Set([
  "sqlite", "sqlite3", "db", "db3", "png", "jpg", "jpeg", "gif", "webp",
  "ico", "bmp", "pdf", "cbor", "mlog", "zip", "gz", "wasm",
]);

function mimeForExt(ext) {
  const map = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon", bmp: "image/bmp",
    pdf: "application/pdf", json: "application/json", mnb: "application/json",
    html: "text/html; charset=utf-8", css: "text/css; charset=utf-8",
    js: "application/javascript; charset=utf-8", md: "text/markdown; charset=utf-8",
    csv: "text/csv; charset=utf-8", tsv: "text/tab-separated-values; charset=utf-8",
    sqlite: "application/x-sqlite3", sqlite3: "application/x-sqlite3", db: "application/x-sqlite3",
    zip: "application/zip",
  };
  return map[ext] || "application/octet-stream";
}

function normRelPath(p) {
  const parts = String(p || "").replace(/\\/g, "/").split("/");
  const out = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length) out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join("/");
}

function extOf(name) {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
}

function decodeBaseSixtyFourToBytes(encoded) {
  const bin = atob(encoded);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

function bytesToB64(u8) {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    s += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(s);
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errResponse(msg, status = 400, extra = {}) {
  return jsonResponse({ error: msg, ...extra }, status);
}

function taggedToPlain(val) {
  if (!val || typeof val !== "object" || !val.type) return val;
  switch (val.type) {
    case "nil": return null;
    case "boolean":
    case "integer":
    case "real":
    case "string":
    case "symbol":
    case "time":
    case "uuid":
    case "bytes":
      return val.value ?? null;
    case "list":
    case "tuple":
    case "set":
      return Array.isArray(val.value) ? val.value.map(taggedToPlain) : [];
    case "map":
      if (val.value && !Array.isArray(val.value) && typeof val.value === "object") {
        const out = {};
        for (const [k, v] of Object.entries(val.value)) out[k] = taggedToPlain(v);
        return out;
      }
      return val.value ?? {};
    default:
      return val.value ?? null;
  }
}

function plainToTagged(v) {
  if (v === null || v === undefined) return { type: "nil" };
  if (typeof v === "boolean") return { type: "boolean", value: v };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { type: "integer", value: v } : { type: "real", value: v };
  }
  if (typeof v === "string") return { type: "string", value: v };
  if (Array.isArray(v)) return { type: "list", value: v.map(plainToTagged) };
  if (typeof v === "object") {
    if (typeof v.type === "string" && ("value" in v || v.type === "nil")) return v;
    const map = {};
    for (const [k, val] of Object.entries(v)) map[k] = plainToTagged(val);
    return { type: "map", value: map };
  }
  return { type: "string", value: String(v) };
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildStoreZip(entries) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const len = data.length;

    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, len, true);
    ldv.setUint32(22, len, true);
    ldv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    localParts.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, len, true);
    cdv.setUint32(24, len, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length + len;
  }

  const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of centralParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

function makeUuid() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 3) | 8).toString(16);
  });
}

function convertScriptToNotebook(content, filename = "script.mini", language = "minilang") {
  const lines = String(content || "").split(/\r?\n/);
  const commentPrefix = language === "rust" ? "//" : ":>";
  const cells = [];
  let curKind = "code";
  let curLines = [];

  const flush = () => {
    const src = curLines.join("\n").replace(/^\n+|\n+$/g, "");
    if (src) {
      cells.push({
        id: makeUuid(),
        cell_type: curKind,
        language: curKind === "code" ? language : undefined,
        source: src,
        execution_count: null,
        output: null,
      });
    }
    curLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith(`${commentPrefix} %%`) || trimmed.startsWith("# %%")) {
      flush();
      curKind = /markdown|\bmd\b/i.test(trimmed) ? "markdown" : "code";
      continue;
    }
    if (curKind === "markdown" && trimmed.startsWith(commentPrefix)) {
      curLines.push(trimmed.slice(commentPrefix.length).replace(/^ /, ""));
    } else {
      curLines.push(line);
    }
  }
  flush();
  if (!cells.length) {
    cells.push({ id: makeUuid(), cell_type: "code", language, source: String(content || ""), execution_count: null, output: null });
  }
  return {
    version: 1,
    metadata: { title: filename, language },
    cells,
  };
}

function convertNotebookToScript(doc, language = "minilang") {
  const commentPrefix = language === "rust" ? "//" : ":>";
  const chunks = [];
  for (const cell of doc?.cells || []) {
    if (cell.cell_type === "markdown") {
      chunks.push(`${commentPrefix} %% [markdown]`);
      for (const l of String(cell.source || "").split("\n")) {
        chunks.push(`${commentPrefix} ${l}`);
      }
      chunks.push("");
    } else if (cell.cell_type === "sql") {
      chunks.push(`${commentPrefix} %% [sql]`);
      for (const l of String(cell.source || "").split("\n")) {
        chunks.push(`${commentPrefix} ${l}`);
      }
      chunks.push("");
    } else {
      chunks.push(`${commentPrefix} %%`);
      chunks.push(String(cell.source || ""));
      chunks.push("");
    }
  }
  return chunks.join("\n");
}

class WasmDemoBackend {
  constructor() {
    this.readyPromise = null;
    this.mod = null;
    this.kernels = new Map(); // id -> { id, handle, language, execCount, cwd, createdAt }
    this.blobUrlCache = new Map();
    this.overlay = this._loadOverlay();
    this.checkpoints = this._loadCheckpoints();
    this.nativeFetch = window.fetch.bind(window);
  }

  _loadOverlay() {
    try {
      const raw = localStorage.getItem(FS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          writes: parsed.writes || {},
          dirs: Array.isArray(parsed.dirs) ? parsed.dirs : [],
          deletes: Array.isArray(parsed.deletes) ? parsed.deletes : [],
        };
      }
    } catch { /* ignore */ }
    return { writes: {}, dirs: [], deletes: [] };
  }

  _saveOverlay() {
    try {
      localStorage.setItem(FS_STORAGE_KEY, JSON.stringify(this.overlay));
    } catch { /* ignore quota errors */ }
  }

  _loadCheckpoints() {
    try {
      const raw = localStorage.getItem(CP_STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }

  _saveCheckpoints() {
    try {
      localStorage.setItem(CP_STORAGE_KEY, JSON.stringify(this.checkpoints));
    } catch { /* ignore */ }
  }

  resetDemoWorkspace() {
    try {
      localStorage.removeItem(FS_STORAGE_KEY);
      localStorage.removeItem(CP_STORAGE_KEY);
    } catch { /* ignore */ }
    window.location.reload();
  }

  async ensureReady() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      const baseHref = new URL(".", window.location.href).href;
      const kernelModuleUrl = new URL("./wasm/minilang_kernel.js", baseHref).href;
      const bundleUrl = new URL("./wasm/workspace_bundle.json", baseHref).href;

      const results = await Promise.all([
        import(kernelModuleUrl),
        this.nativeFetch(bundleUrl),
      ]);
      const createMinilangKernel = results[0].default;
      const bundleResp = results[1];
      const bundle = bundleResp.ok ? await bundleResp.json() : { dirs: [], files: [] };

      const mod = await createMinilangKernel({
        locateFile: (file) => new URL(`./wasm/${file}`, baseHref).href,
      });
      this.mod = mod;

      // Mount /workspace in Emscripten MEMFS
      this._mkdirp(WORKSPACE_ROOT);
      for (const d of bundle.dirs || []) {
        this._mkdirp(`${WORKSPACE_ROOT}/${normRelPath(d)}`);
      }
      for (const f of bundle.files || []) {
        const rel = normRelPath(f.path);
        const abs = `${WORKSPACE_ROOT}/${rel}`;
        this._mkdirpParent(abs);
        if (f.encoding === "base64") {
          mod.FS.writeFile(abs, decodeBaseSixtyFourToBytes(f.content));
        } else {
          mod.FS.writeFile(abs, new TextEncoder().encode(f.content));
        }
      }

      // Replay persisted localStorage overlay
      for (const d of this.overlay.dirs) {
        this._mkdirp(`${WORKSPACE_ROOT}/${normRelPath(d)}`);
      }
      for (const del of this.overlay.deletes) {
        this._rmRecursive(`${WORKSPACE_ROOT}/${normRelPath(del)}`);
      }
      for (const [rel, entry] of Object.entries(this.overlay.writes)) {
        const abs = `${WORKSPACE_ROOT}/${normRelPath(rel)}`;
        this._mkdirpParent(abs);
        if (entry.encoding === "base64") {
          mod.FS.writeFile(abs, decodeBaseSixtyFourToBytes(entry.content));
        } else {
          mod.FS.writeFile(abs, new TextEncoder().encode(entry.content));
        }
      }

      mod.ccall("mlw_init", "number", ["string"], [WORKSPACE_ROOT]);
      return mod;
    })();
    return this.readyPromise;
  }

  _abs(rel) {
    const clean = normRelPath(rel);
    return clean ? `${WORKSPACE_ROOT}/${clean}` : WORKSPACE_ROOT;
  }

  _mkdirp(absPath) {
    const FS = this.mod.FS;
    const parts = absPath.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur += "/" + p;
      try {
        FS.stat(cur);
      } catch {
        try { FS.mkdir(cur); } catch { /* ignore */ }
      }
    }
  }

  _mkdirpParent(absPath) {
    const idx = absPath.lastIndexOf("/");
    if (idx > 0) this._mkdirp(absPath.slice(0, idx));
  }

  _exists(absPath) {
    try {
      this.mod.FS.stat(absPath);
      return true;
    } catch {
      return false;
    }
  }

  _stat(absPath) {
    try {
      return this.mod.FS.stat(absPath);
    } catch {
      return null;
    }
  }

  _rmRecursive(absPath) {
    const FS = this.mod.FS;
    const st = this._stat(absPath);
    if (!st) return;
    if (FS.isDir(st.mode)) {
      for (const name of FS.readdir(absPath)) {
        if (name === "." || name === "..") continue;
        this._rmRecursive(`${absPath}/${name}`);
      }
      try { FS.rmdir(absPath); } catch { /* ignore */ }
    } else {
      try { FS.unlink(absPath); } catch { /* ignore */ }
    }
  }

  _persistWrite(rel, bytes, isText = true) {
    const clean = normRelPath(rel);
    this.overlay.deletes = this.overlay.deletes.filter((d) => d !== clean);
    if (bytes.length <= 512 * 1024) {
      this.overlay.writes[clean] = isText
        ? { encoding: "utf8", content: new TextDecoder().decode(bytes) }
        : { encoding: "base64", content: bytesToB64(bytes) };
      this._saveOverlay();
    }
    this._invalidateBlob(clean);
  }

  _persistDir(rel) {
    const clean = normRelPath(rel);
    if (!clean) return;
    this.overlay.deletes = this.overlay.deletes.filter((d) => d !== clean);
    if (!this.overlay.dirs.includes(clean)) {
      this.overlay.dirs.push(clean);
      this._saveOverlay();
    }
  }

  _persistDelete(rel) {
    const clean = normRelPath(rel);
    delete this.overlay.writes[clean];
    for (const k of Object.keys(this.overlay.writes)) {
      if (k.startsWith(clean + "/")) delete this.overlay.writes[k];
    }
    this.overlay.dirs = this.overlay.dirs.filter((d) => d !== clean && !d.startsWith(clean + "/"));
    if (!this.overlay.deletes.includes(clean)) this.overlay.deletes.push(clean);
    this._saveOverlay();
    this._invalidateBlob(clean);
  }

  _invalidateBlob(rel) {
    const old = this.blobUrlCache.get(rel);
    if (old) {
      URL.revokeObjectURL(old);
      this.blobUrlCache.delete(rel);
    }
  }

  getRawBlobUrl(relPath) {
    if (!this.mod) return "";
    const clean = normRelPath(relPath);
    if (this.blobUrlCache.has(clean)) return this.blobUrlCache.get(clean);
    const abs = this._abs(clean);
    const st = this._stat(abs);
    if (!st || this.mod.FS.isDir(st.mode)) return "";
    const bytes = this.mod.FS.readFile(abs);
    const mime = mimeForExt(extOf(clean));
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    this.blobUrlCache.set(clean, url);
    return url;
  }

  _entryInfo(rel) {
    const clean = normRelPath(rel);
    const abs = this._abs(clean);
    const st = this.mod.FS.stat(abs);
    const isDir = this.mod.FS.isDir(st.mode);
    const name = clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
    const ext = isDir ? "" : extOf(name);
    return {
      name,
      path: clean,
      kind: isDir ? "dir" : "file",
      size: isDir ? 0 : st.size,
      modified: Math.floor((st.mtime?.getTime?.() || Date.now()) / 1000),
      extension: ext,
      is_notebook: ext === "mnb",
      is_image: IMAGE_EXTS.has(ext),
      is_pdf: ext === "pdf",
      is_markdown: ext === "md" || ext === "markdown",
      is_log: ext === "log" || ext === "mlog" || ext === "jsonl" || ext === "ndjson",
      is_sqlite: SQLITE_EXTS.has(ext),
      is_csv: ext === "csv" || ext === "tsv",
    };
  }

  _walkFiles(relDir = "", out = []) {
    const abs = this._abs(relDir);
    const st = this._stat(abs);
    if (!st || !this.mod.FS.isDir(st.mode)) return out;
    for (const name of this.mod.FS.readdir(abs)) {
      if (name === "." || name === ".." || name.startsWith(".")) continue;
      const childRel = relDir ? `${relDir}/${name}` : name;
      const childAbs = `${abs}/${name}`;
      const cst = this._stat(childAbs);
      if (!cst) continue;
      if (this.mod.FS.isDir(cst.mode)) {
        out.push(this._entryInfo(childRel));
        this._walkFiles(childRel, out);
      } else {
        out.push(this._entryInfo(childRel));
      }
    }
    return out;
  }

  _readText(rel) {
    const bytes = this.mod.FS.readFile(this._abs(rel));
    return new TextDecoder("utf-8").decode(bytes);
  }

  _callJson(fnName, argTypes, args) {
    const ptr = this.mod.ccall(fnName, "number", argTypes, args);
    const raw = this.mod.UTF8ToString(ptr);
    try {
      return JSON.parse(raw);
    } catch (err) {
      return { ok: false, error: `Invalid WASM JSON (${fnName}): ${err.message}` };
    }
  }

  _resolveScriptPath(requested) {
    const trimmed = normRelPath(requested);
    const ext = extOf(trimmed);
    const cands = [];
    if (ext) {
      cands.push(trimmed);
      if (!trimmed.startsWith("scripts/")) cands.push(`scripts/${trimmed}`);
    } else {
      cands.push(`${trimmed}.mini`, `scripts/${trimmed}.mini`, `${trimmed}.rs`, `scripts/${trimmed}.rs`);
    }
    for (const c of cands) {
      const abs = this._abs(c);
      const st = this._stat(abs);
      if (st && !this.mod.FS.isDir(st.mode)) return c;
    }
    return null;
  }

  _resolveUiPath(requested) {
    const trimmed = normRelPath(requested);
    const ext = extOf(trimmed);
    const cands = [];
    if (ext === "ui") {
      cands.push(trimmed);
      if (!trimmed.startsWith("uis/")) cands.push(`uis/${trimmed}`);
    } else if (ext === "mini") {
      cands.push(trimmed);
      if (!trimmed.startsWith("scripts/")) cands.push(`scripts/${trimmed}`);
    } else if (!ext) {
      cands.push(`${trimmed}.ui`, `uis/${trimmed}.ui`, `${trimmed}.mini`, `scripts/${trimmed}.mini`);
    }
    for (const c of cands) {
      const abs = this._abs(c);
      const st = this._stat(abs);
      if (st && !this.mod.FS.isDir(st.mode)) return c;
    }
    return null;
  }

  async compileUiBundles(relPath) {
    await this.ensureReady();
    const resolved = this._resolveUiPath(relPath);
    if (!resolved) {
      return { relPath, bundles: [], error: `UI file '${relPath}' not found` };
    }
    const code = this._readText(resolved);
    if (code.trimStart().startsWith("{")) {
      try {
        const parsed = JSON.parse(code);
        if (parsed && parsed.format === "minilang-ui") {
          return { relPath: resolved, bundles: [code], error: null };
        }
      } catch { /* compile as Minilang */ }
    }
    const dir = resolved.includes("/") ? resolved.slice(0, resolved.lastIndexOf("/")) : "";
    this.mod.ccall("mlw_chdir", "number", ["string"], [this._abs(dir)]);
    const res = this._callJson(
      "mlw_invoke",
      ["string", "string", "string", "string", "string"],
      [resolved, code, "{}", "[]", ""]
    );
    this.mod.ccall("mlw_chdir", "number", ["string"], [WORKSPACE_ROOT]);
    const bundles = (res.displays || [])
      .filter((d) => d.mime === "application/vnd.minilang.ui+json")
      .map((d) => d.data);
    const error = res.error
      ? `${res.error.error_type}: ${res.error.message}\n${res.error.traceback || ""}`
      : null;
    return { relPath: resolved, bundles, error };
  }

  async buildStandaloneUiHtml(relPath) {
    const { relPath: resolved, bundles, error } = await this.compileUiBundles(relPath);
    const baseHref = new URL(".", window.location.href).href;
    const theme = document.documentElement.dataset.theme || "dark";
    const titleEsc = resolved.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return `<!DOCTYPE html>
<html lang="en" data-theme="${theme}">
<head>
  <meta charset="UTF-8"/>
  <base href="${baseHref}"/>
  <title>${titleEsc} — Minilang UI (WASM Demo)</title>
  <link rel="stylesheet" href="./style.css"/>
  <style>
    body { overflow: auto; padding: 20px; background: var(--bg-app); }
    .standalone-wrap { max-width: 900px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
    .standalone-header { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
    .standalone-badge { font-size: 11px; color: var(--accent-cyan); font-family: var(--font-mono); }
  </style>
</head>
<body>
  <div class="standalone-wrap">
    <div class="standalone-header">
      <div class="brand"><span class="brand-logo">λ</span><span>${titleEsc}</span></div>
      <span class="standalone-badge">Static WASM Demo</span>
    </div>
    <div id="ui-mount"></div>
  </div>
  <script>
    window.__MLNB_WASM_DEMO__ = true;
    window.MlnbDemo = window.parent && window.parent.MlnbDemo ? window.parent.MlnbDemo : null;
  </script>
  <script type="module">
    import { MinijsUI } from "./js/minijs/index.js";
    const bundles = ${JSON.stringify(bundles)};
    const errMsg = ${JSON.stringify(error)};
    const mount = document.getElementById("ui-mount");
    if (errMsg) {
      const d = document.createElement("pre");
      d.className = "mlui-error-banner";
      d.textContent = errMsg;
      mount.appendChild(d);
    } else if (!bundles.length) {
      const d = document.createElement("div");
      d.className = "mlui-panel";
      d.textContent = "UI file executed without calling ui::show(...).";
      mount.appendChild(d);
    } else {
      for (const b of bundles) MinijsUI.mount(mount, b);
    }
  </script>
</body>
</html>`;
  }

  async renderUiIntoIframe(frame, relPath) {
    if (!frame) return;
    frame.srcdoc = await this.buildStandaloneUiHtml(relPath);
  }

  async openStandaloneUiWindow(relPath) {
    const html = await this.buildStandaloneUiHtml(relPath);
    const w = window.open("", "_blank");
    if (w) {
      w.document.open();
      w.document.write(html);
      w.document.close();
      w.MlnbDemo = this;
    }
  }

  async handleFetch(rawUrl, opts = {}) {
    await this.ensureReady();
    const urlObj = new URL(rawUrl, window.location.origin);
    const path = urlObj.pathname;
    const qs = urlObj.searchParams;
    const method = (opts.method || "GET").toUpperCase();

    const readJsonBody = () => {
      if (!opts.body) return {};
      if (typeof opts.body === "string") {
        try { return JSON.parse(opts.body); } catch { return {}; }
      }
      return {};
    };

    // --- Auth & Info & Permissions ---
    if (path === "/api/auth/status" || path === "/api/auth/me") {
      return jsonResponse({
        auth_required: false,
        required_group: null,
        authenticated: true,
        user: null,
        permissions: {
          username: "demo",
          groups: [],
          role: "wasm_demo",
          roles: ["wasm_demo"],
          capabilities: [
            "files:read", "files:write", "files:delete",
            "ui:view", "invoke:call", "sql:read", "sql:write", "kernel:exec",
          ],
          enforced: false,
        },
        access_token_ttl: 900,
        refresh_token_ttl: 604800,
      });
    }

    if (path === "/api/permissions/me") {
      return jsonResponse({
        ok: true,
        permissions: {
          username: "demo",
          groups: [],
          role: "wasm_demo",
          roles: ["wasm_demo"],
          capabilities: [
            "files:read", "files:write", "files:delete",
            "ui:view", "invoke:call", "sql:read", "sql:write", "kernel:exec",
          ],
          enforced: false,
        },
        builtin_roles: {},
        all_capabilities: [],
      });
    }

    if (path === "/api/info" || path === "/api/languages") {
      const languages = [
        {
          id: "minilang",
          name: "Minilang 2.17 (WASM)",
          extensions: ["mini", "ui"],
          supports_notebook: true,
          supports_invoke: true,
        },
        {
          id: "rust",
          name: "Rust (Unavailable in WASM Demo)",
          extensions: ["rs"],
          supports_notebook: false,
          supports_invoke: false,
        },
      ];
      if (path === "/api/languages") return jsonResponse({ languages });
      return jsonResponse({
        app: "Minilang Notebook (Static WASM Demo)",
        version: "0.1.0-wasm",
        minilang_version: "2.17.0 (WASM)",
        languages,
        auth_required: false,
        required_group: null,
        permissions_enforced: false,
        wasm_demo: true,
        agy: { available: false, reason: "Disabled in static WASM demo" },
        root_name: "demo-workspace",
        root_path: WORKSPACE_ROOT,
      });
    }

    // --- Strictly Disabled Server-Only Features ---
    if (path === "/api/jobs" && method === "GET") {
      return jsonResponse({ ok: true, jobs: [], running: 0, demo_disabled: true });
    }
    if (path.startsWith("/api/jobs")) {
      return errResponse("Background Jobs require native server processes and are disabled in the static WASM demo.", 501);
    }
    if (path === "/api/services" && method === "GET") {
      return jsonResponse({ ok: true, services: [], running: 0, demo_disabled: true });
    }
    if (path.startsWith("/api/services")) {
      return errResponse("Persistent Background Services require the native server and are disabled in the static WASM demo.", 501);
    }
    if (path.startsWith("/api/schedules")) {
      return errResponse("Scheduled Jobs & Webhooks require the native server and are disabled in the static WASM demo.", 501);
    }
    if (path.startsWith("/api/secrets")) {
      return errResponse("Encrypted Disk Secrets Vault requires the native server and is disabled in the static WASM demo.", 501);
    }
    if (path.startsWith("/api/debug")) {
      return errResponse("Interactive Bytecode Debugger requires a native worker process and is disabled in the static WASM demo.", 501);
    }
    if (path.startsWith("/api/agy")) {
      return errResponse("Inline AI Assistant (agy / Gemini) requires the native CLI or server API keys and is disabled in the static WASM demo.", 501);
    }
    if (path.startsWith("/api/permissions/policy") || path.startsWith("/api/permissions/check")) {
      return errResponse("Server RBAC Policy administration is disabled in the static WASM demo.", 501);
    }

    // --- File Browser & CRUD ---
    if (path === "/api/files" && method === "GET") {
      const rel = normRelPath(qs.get("path") || "");
      const showHidden = qs.get("show_hidden") === "true" || qs.get("show_hidden") === "1";
      const abs = this._abs(rel);
      const st = this._stat(abs);
      if (!st || !this.mod.FS.isDir(st.mode)) {
        return errResponse(`Directory '${rel}' not found`, 404);
      }
      const entries = [];
      for (const name of this.mod.FS.readdir(abs)) {
        if (name === "." || name === "..") continue;
        if (!showHidden && name.startsWith(".")) continue;
        const childRel = rel ? `${rel}/${name}` : name;
        entries.push(this._entryInfo(childRel));
      }
      entries.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : (rel ? "" : null);
      return jsonResponse({ path: rel, parent, entries });
    }

    if (path === "/api/files/search" && method === "GET") {
      const q = (qs.get("q") || "").trim().toLowerCase();
      const all = this._walkFiles("");
      const entries = q
        ? all.filter((e) => e.name.toLowerCase().includes(q) || e.path.toLowerCase().includes(q))
        : all;
      return jsonResponse({ query: q, entries: entries.slice(0, 120) });
    }

    if (path === "/api/files/grep" && method === "GET") {
      const q = qs.get("q") || "";
      const caseSensitive = qs.get("case") === "true";
      const extFilter = (qs.get("ext") || "").trim().toLowerCase().replace(/^\./, "");
      const limit = Math.min(500, Math.max(1, Number(qs.get("limit")) || 200));
      const needle = caseSensitive ? q : q.toLowerCase();
      const matches = [];
      if (needle) {
        for (const e of this._walkFiles("")) {
          if (matches.length >= limit) break;
          if (e.kind !== "file" || BINARY_EXTS.has(e.extension)) continue;
          if (extFilter && e.extension !== extFilter) continue;
          let txt = "";
          try { txt = this._readText(e.path); } catch { continue; }
          if (e.is_notebook) {
            try {
              const doc = JSON.parse(txt);
              (doc.cells || []).forEach((cell, cidx) => {
                const lines = String(cell.source || "").split("\n");
                lines.forEach((line, lidx) => {
                  if (matches.length >= limit) return;
                  const hay = caseSensitive ? line : line.toLowerCase();
                  const pos = hay.indexOf(needle);
                  if (pos >= 0) {
                    matches.push({
                      path: e.path,
                      line: lidx + 1,
                      col: pos + 1,
                      text: line,
                      match_start: pos,
                      match_end: pos + q.length,
                      cell_index: cidx,
                      cell_id: cell.id,
                    });
                  }
                });
              });
              continue;
            } catch { /* fallback to plain text */ }
          }
          const lines = txt.split("\n");
          for (let i = 0; i < lines.length && matches.length < limit; i++) {
            const line = lines[i];
            const hay = caseSensitive ? line : line.toLowerCase();
            const pos = hay.indexOf(needle);
            if (pos >= 0) {
              matches.push({
                path: e.path,
                line: i + 1,
                col: pos + 1,
                text: line,
                match_start: pos,
                match_end: pos + q.length,
              });
            }
          }
        }
      }
      return jsonResponse({ query: q, count: matches.length, matches });
    }

    if (path === "/api/file/raw" && method === "GET") {
      const rel = normRelPath(qs.get("path") || "");
      const abs = this._abs(rel);
      const st = this._stat(abs);
      if (!st || this.mod.FS.isDir(st.mode)) return errResponse(`File '${rel}' not found`, 404);
      const bytes = this.mod.FS.readFile(abs);
      return new Response(bytes, {
        status: 200,
        headers: { "Content-Type": mimeForExt(extOf(rel)) },
      });
    }

    if (path === "/api/file/zip" && method === "GET") {
      const rel = normRelPath(qs.get("path") || "");
      const abs = this._abs(rel);
      const st = this._stat(abs);
      if (!st) return errResponse(`Path '${rel}' not found`, 404);
      const entries = [];
      if (this.mod.FS.isDir(st.mode)) {
        for (const e of this._walkFiles(rel)) {
          if (e.kind !== "file") continue;
          const arcName = rel ? e.path.slice(rel.length + 1) : e.path;
          entries.push({ name: arcName, data: this.mod.FS.readFile(this._abs(e.path)) });
        }
      } else {
        const name = rel.includes("/") ? rel.slice(rel.lastIndexOf("/") + 1) : rel;
        entries.push({ name, data: this.mod.FS.readFile(abs) });
      }
      const zip = buildStoreZip(entries);
      return new Response(zip, {
        status: 200,
        headers: { "Content-Type": "application/zip" },
      });
    }

    if (path === "/api/file" && method === "GET") {
      const rel = normRelPath(qs.get("path") || "");
      const abs = this._abs(rel);
      const st = this._stat(abs);
      if (!st || this.mod.FS.isDir(st.mode)) return errResponse(`File '${rel}' not found`, 404);
      const info = this._entryInfo(rel);
      const isBin = BINARY_EXTS.has(info.extension);
      let content = "";
      if (!isBin) {
        try { content = this._readText(rel); } catch { content = ""; }
      }
      return jsonResponse({
        ...info,
        is_binary: isBin,
        mime: mimeForExt(info.extension),
        content,
      });
    }

    if (path === "/api/file" && method === "PUT") {
      const body = readJsonBody();
      const rel = normRelPath(body.path || "");
      if (!rel) return errResponse("Missing file path", 400);
      const abs = this._abs(rel);
      this._mkdirpParent(abs);
      const bytes = new TextEncoder().encode(String(body.content ?? ""));
      this.mod.FS.writeFile(abs, bytes);
      this._persistWrite(rel, bytes, true);
      return jsonResponse({ ok: true, path: rel, size: bytes.length });
    }

    if (path === "/api/file" && method === "DELETE") {
      const rel = normRelPath(qs.get("path") || "");
      if (!rel) return errResponse("Missing path", 400);
      this._rmRecursive(this._abs(rel));
      this._persistDelete(rel);
      return jsonResponse({ ok: true, deleted: rel });
    }

    if (path === "/api/file/new" && method === "POST") {
      const body = readJsonBody();
      const rel = normRelPath(body.path || "");
      if (!rel) return errResponse("Missing path", 400);
      const abs = this._abs(rel);
      if (body.kind === "dir" || body.kind === "folder") {
        this._mkdirp(abs);
        this._persistDir(rel);
        return jsonResponse({ ok: true, path: rel, kind: "dir" });
      }
      this._mkdirpParent(abs);
      let content = body.content ?? "";
      if (!content && body.kind === "notebook") {
        content = JSON.stringify({
          version: 1,
          metadata: { title: rel.split("/").pop(), language: "minilang" },
          cells: [{ id: makeUuid(), cell_type: "code", language: "minilang", source: "println(\"Hello from WASM Minilang!\")\n", execution_count: null, output: null }],
        }, null, 2);
      } else if (!content && body.kind === "ui") {
        content = `var count := 0\nlet label := ui::text("Count: 0")\nlet dec := ui::button("-1";) do count := old - 1; label:set_text('Count: {count}') end\nlet inc := ui::button("+1";) do count := old + 1; label:set_text('Count: {count}') end\nui::show(ui::panel("Counter", ui::hbox(dec, label, inc)))\n`;
      }
      const bytes = new TextEncoder().encode(content);
      this.mod.FS.writeFile(abs, bytes);
      this._persistWrite(rel, bytes, true);
      return jsonResponse({ ok: true, path: rel, kind: "file" });
    }

    if (path === "/api/file/rename" && method === "POST") {
      const body = readJsonBody();
      const from = normRelPath(body.from || "");
      const to = normRelPath(body.to || "");
      if (!from || !to) return errResponse("Missing from/to paths", 400);
      const fromAbs = this._abs(from);
      const toAbs = this._abs(to);
      if (!this._exists(fromAbs)) return errResponse(`'${from}' not found`, 404);
      this._mkdirpParent(toAbs);
      this.mod.FS.rename(fromAbs, toAbs);
      const st = this._stat(toAbs);
      this._persistDelete(from);
      if (st && !this.mod.FS.isDir(st.mode)) {
        const bytes = this.mod.FS.readFile(toAbs);
        this._persistWrite(to, bytes, !BINARY_EXTS.has(extOf(to)));
      } else {
        this._persistDir(to);
      }
      return jsonResponse({ ok: true, from, to });
    }

    if (path === "/api/file/copy" && method === "POST") {
      const body = readJsonBody();
      const from = normRelPath(body.from || "");
      const to = normRelPath(body.to || "");
      if (!from || !to) return errResponse("Missing from/to paths", 400);
      const fromAbs = this._abs(from);
      const toAbs = this._abs(to);
      const st = this._stat(fromAbs);
      if (!st || this.mod.FS.isDir(st.mode)) return errResponse(`File '${from}' not found`, 404);
      this._mkdirpParent(toAbs);
      const bytes = this.mod.FS.readFile(fromAbs);
      this.mod.FS.writeFile(toAbs, bytes);
      this._persistWrite(to, bytes, !BINARY_EXTS.has(extOf(to)));
      return jsonResponse({ ok: true, from, to });
    }

    if (path === "/api/file/upload" && method === "POST") {
      const dir = normRelPath(qs.get("path") || "");
      const uploaded = [];
      if (opts.body instanceof FormData) {
        for (const [, val] of opts.body.entries()) {
          if (val && typeof val.arrayBuffer === "function") {
            const rel = normRelPath(dir ? `${dir}/${val.name}` : val.name);
            const abs = this._abs(rel);
            this._mkdirpParent(abs);
            const bytes = new Uint8Array(await val.arrayBuffer());
            this.mod.FS.writeFile(abs, bytes);
            this._persistWrite(rel, bytes, !BINARY_EXTS.has(extOf(rel)));
            uploaded.push(rel);
          }
        }
      }
      return jsonResponse({ ok: true, uploaded });
    }

    if (path === "/api/scripts" && method === "GET") {
      const scripts = this._walkFiles("")
        .filter((e) => e.kind === "file" && (e.extension === "mini" || e.extension === "rs"))
        .map((e) => ({ name: e.name, path: e.path, language: e.extension === "rs" ? "rust" : "minilang" }));
      return jsonResponse({ scripts });
    }

    if (path === "/api/uis" && method === "GET") {
      const uis = this._walkFiles("")
        .filter((e) => e.kind === "file" && e.extension === "ui")
        .map((e) => ({ name: e.name, path: e.path }));
      return jsonResponse({ uis });
    }

    if (path === "/api/log" && method === "GET") {
      const rel = normRelPath(qs.get("path") || "");
      const q = (qs.get("q") || "").toLowerCase();
      const order = qs.get("order") || "desc";
      const limit = Math.min(1000, Math.max(1, Number(qs.get("limit")) || 200));
      const abs = this._abs(rel);
      if (!this._exists(abs)) return errResponse(`Log file '${rel}' not found`, 404);
      const raw = this._readText(rel);
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      let entries = lines.map((line, i) => {
        try {
          const obj = JSON.parse(line);
          return { index: i + 1, timestamp: obj.timestamp || obj.time || null, level: obj.level || "info", type: "json", data: obj, raw: line };
        } catch {
          return { index: i + 1, timestamp: null, level: /error|fail/i.test(line) ? "error" : (/warn/i.test(line) ? "warn" : "info"), type: "text", data: line, raw: line };
        }
      });
      if (q) entries = entries.filter((e) => e.raw.toLowerCase().includes(q));
      if (order === "desc") entries.reverse();
      return jsonResponse({ path: rel, format: "text", total: entries.length, entries: entries.slice(0, limit) });
    }

    // --- Notebook Conversion & Checkpoints ---
    if ((path === "/api/notebook/from-mini" || path === "/api/notebook/from-script") && method === "POST") {
      const body = readJsonBody();
      return jsonResponse(convertScriptToNotebook(body.content || "", body.filename || "script.mini", body.language || "minilang"));
    }

    if ((path === "/api/notebook/to-mini" || path === "/api/notebook/to-script") && method === "POST") {
      const body = readJsonBody();
      const lang = body.language || body.doc?.metadata?.language || "minilang";
      return jsonResponse({ content: convertNotebookToScript(body.doc || body, lang) });
    }

    if (path === "/api/notebook/checkpoints" && method === "GET") {
      const nbPath = normRelPath(qs.get("path") || "");
      const list = (this.checkpoints[nbPath] || []).map((c) => ({
        id: c.id, path: c.path, label: c.label, created_at: c.created_at,
        cell_count: c.cell_count, size_bytes: c.size_bytes,
      }));
      return jsonResponse({ ok: true, checkpoints: list });
    }

    if (path === "/api/notebook/checkpoints" && method === "POST") {
      const body = readJsonBody();
      const nbPath = normRelPath(body.path || "");
      const doc = body.doc || JSON.parse(this._readText(nbPath));
      const id = `${new Date().toISOString().replace(/[-:.]/g, "")}-${makeUuid().slice(0, 8)}`;
      const rec = {
        id,
        path: nbPath,
        label: (body.label || "").trim() || "Checkpoint",
        created_at: new Date().toISOString(),
        cell_count: (doc.cells || []).length,
        size_bytes: JSON.stringify(doc).length,
        doc,
      };
      if (!this.checkpoints[nbPath]) this.checkpoints[nbPath] = [];
      this.checkpoints[nbPath].unshift(rec);
      this.checkpoints[nbPath] = this.checkpoints[nbPath].slice(0, 20);
      this._saveCheckpoints();
      return jsonResponse({ ok: true, checkpoint: rec });
    }

    const cpMatch = path.match(/^\/api\/notebook\/checkpoints\/([^/]+)$/);
    if (cpMatch) {
      const cpId = decodeURIComponent(cpMatch[1]);
      const nbPath = normRelPath(qs.get("path") || "");
      const list = this.checkpoints[nbPath] || [];
      if (method === "GET") {
        const found = list.find((c) => c.id === cpId);
        return found ? jsonResponse({ ok: true, checkpoint: found }) : errResponse("Checkpoint not found", 404);
      }
      if (method === "DELETE") {
        const before = list.length;
        this.checkpoints[nbPath] = list.filter((c) => c.id !== cpId);
        this._saveCheckpoints();
        return jsonResponse({ ok: true, removed: this.checkpoints[nbPath].length < before });
      }
    }

    // --- SQLite Database Browser, SQL Cells & Cluster Plot ---
    if (path === "/api/sqlite/list" && method === "GET") {
      const dbs = this._walkFiles("")
        .filter((e) => e.kind === "file" && e.is_sqlite)
        .map((e) => e.path)
        .sort();
      return jsonResponse({ ok: true, databases: dbs });
    }

    if (path === "/api/sqlite/schema" && method === "GET") {
      const rel = normRelPath(qs.get("path") || "");
      const abs = this._abs(rel);
      if (!this._exists(abs)) return errResponse(`Database '${rel}' not found`, 404);
      const res = this._callJson("mlw_sqlite_schema", ["string", "string"], [abs, rel]);
      if (res.error) return errResponse(res.error, 400);
      return jsonResponse(res);
    }

    if (path === "/api/sqlite/query" && method === "POST") {
      const body = readJsonBody();
      const rel = normRelPath(body.path || "");
      const abs = this._abs(rel);
      if (!this._exists(abs)) return errResponse(`Database '${rel}' not found`, 404);
      const res = this._callJson(
        "mlw_sqlite_query",
        ["string", "string", "string", "string", "number", "number", "number"],
        [abs, rel, body.sql || "", "{}", Number(body.limit) || 500, body.allow_write ? 0 : 1, 0]
      );
      if (!res.ok) return errResponse(res.error || "SQL query failed", 400);
      return jsonResponse(res);
    }

    if (path === "/api/sqlite/cluster" && method === "POST") {
      const body = readJsonBody();
      const rel = normRelPath(body.path || "");
      const abs = this._abs(rel);
      if (!this._exists(abs)) return errResponse(`Database '${rel}' not found`, 404);
      const sql = body.sql && body.sql.trim()
        ? body.sql.trim()
        : (body.table ? `SELECT * FROM "${String(body.table).replace(/"/g, '""')}"` : "");
      if (!sql) return errResponse("Specify a table or SQL query for clustering", 400);
      const limit = Math.min(5000, Math.max(10, Number(body.limit) || 1000));
      const qres = this._callJson(
        "mlw_sqlite_query",
        ["string", "string", "string", "string", "number", "number", "number"],
        [abs, rel, sql, "{}", limit, 1, 1]
      );
      if (!qres.ok) return errResponse(qres.error || "Cluster SQL query failed", 400);
      try {
        const graph = computeClusterGraph(body, qres.columns || [], qres.rows || [], qres.truncated);
        return jsonResponse(graph);
      } catch (err) {
        return errResponse(err.message || "Cluster computation failed", 400);
      }
    }

    if (path === "/api/notebook/sql" && method === "POST") {
      const body = readJsonBody();
      const dbTrim = String(body.db || "").trim();
      if (!dbTrim) return errResponse("Select a SQLite database path (or ':memory:') for this SQL cell", 400);
      const isMem = dbTrim === ":memory:";
      const rel = isMem ? ":memory:" : normRelPath(dbTrim);
      const abs = isMem ? ":memory:" : this._abs(rel);
      if (!isMem && !this._exists(abs)) {
        if (body.allow_write) {
          this._mkdirpParent(abs);
        } else {
          return errResponse(`Database '${rel}' not found`, 404);
        }
      }

      // Gather named parameters from Minilang kernels
      const sqlParams = {};
      for (const kid of body.from_kernel_ids || []) {
        const k = this.kernels.get(kid);
        if (!k) continue;
        const tagged = this._callJson("mlw_get_vars", ["number"], [k.handle]);
        if (tagged && typeof tagged === "object") {
          for (const [name, tv] of Object.entries(tagged)) {
            sqlParams[name] = taggedToPlain(tv);
          }
        }
      }
      if (body.params && typeof body.params === "object") {
        Object.assign(sqlParams, body.params);
      }

      const qres = this._callJson(
        "mlw_sqlite_query",
        ["string", "string", "string", "string", "number", "number", "number"],
        [abs, rel, body.sql || "", JSON.stringify(sqlParams), Number(body.limit) || 500, body.allow_write ? 0 : 1, 0]
      );

      if (!qres.ok) {
        return jsonResponse({
          ok: false,
          db: rel,
          columns: [],
          rows: [],
          row_count: 0,
          changes: 0,
          truncated: false,
          duration_ms: qres.duration_ms || 0,
          stdout: "",
          displays: [],
          results: [],
          assigned_var: null,
          assigned_to: [],
          error: {
            error_type: "SqlError",
            message: qres.error || "SQL error",
            traceback: "",
          },
        });
      }

      const assignedTo = [];
      const assignVar = (body.assign_var || "").trim();
      if (assignVar && Array.isArray(qres.columns) && qres.columns.length > 0) {
        const rowMaps = (qres.rows || []).map((row) => {
          const obj = {};
          qres.columns.forEach((col, i) => { obj[col] = row[i] ?? null; });
          return obj;
        });
        const plainJson = JSON.stringify(rowMaps);
        for (const kid of body.target_kernel_ids || []) {
          const k = this.kernels.get(kid);
          if (!k) continue;
          const rc = this.mod.ccall(
            "mlw_set_var_plain_json",
            "number",
            ["number", "string", "string"],
            [k.handle, assignVar, plainJson]
          );
          if (rc === 0) assignedTo.push(kid);
        }
      }

      const displays = [];
      let stdout = "";
      if (Array.isArray(qres.columns) && qres.columns.length > 0) {
        const title = `${rel} (${qres.row_count} row${qres.row_count === 1 ? "" : "s"}${qres.truncated ? ", truncated" : ""})`;
        displays.push({
          mime: "application/vnd.minilang.table+json",
          data: JSON.stringify({
            title,
            columns: qres.columns,
            rows: qres.rows || [],
          }),
        });
      } else if (qres.changes > 0) {
        stdout = `OK (${qres.changes} row${qres.changes === 1 ? "" : "s"} affected)\n`;
      } else {
        stdout = "OK\n";
      }

      return jsonResponse({
        ok: true,
        db: rel,
        columns: qres.columns || [],
        rows: qres.rows || [],
        row_count: qres.row_count || 0,
        changes: qres.changes || 0,
        truncated: !!qres.truncated,
        duration_ms: qres.duration_ms || 0,
        stdout,
        displays,
        results: [],
        assigned_var: assignedTo.length > 0 ? assignVar : null,
        assigned_to: assignedTo,
        error: null,
      });
    }

    // --- Kernels ---
    if (path === "/api/kernels" && method === "GET") {
      const kernels = Array.from(this.kernels.values()).map((k) => ({
        id: k.id,
        language: k.language,
        alive: true,
        busy: false,
        pid: k.handle,
        state: "idle",
        execution_count: k.execCount,
        cwd: k.cwd,
      }));
      return jsonResponse({ kernels });
    }

    if (path === "/api/kernels" && method === "POST") {
      const body = readJsonBody();
      const lang = body.language || "minilang";
      if (lang === "rust") {
        return errResponse("Rust notebook cells require a native rustc/cargo toolchain and are disabled in the static WASM demo.", 501);
      }
      const id = body.session_id || body.id || `ml-${makeUuid().slice(0, 8)}`;
      if (!this.kernels.has(id)) {
        const handle = this.mod.ccall("mlw_session_create", "number", [], []);
        if (handle <= 0) return errResponse("Maximum WASM kernel sessions reached", 500);
        const cwd = body.cwd ? this._abs(body.cwd) : WORKSPACE_ROOT;
        this.kernels.set(id, { id, handle, language: "minilang", execCount: 0, cwd });
      }
      const k = this.kernels.get(id);
      return jsonResponse({
        id: k.id,
        language: k.language,
        alive: true,
        busy: false,
        pid: k.handle,
        state: "idle",
        execution_count: k.execCount,
        cwd: k.cwd,
      });
    }

    const kMatch = path.match(/^\/api\/kernels\/([^/]+)(?:\/([^/]+))?$/);
    if (kMatch) {
      const kid = decodeURIComponent(kMatch[1]);
      const action = kMatch[2] || "";
      const k = this.kernels.get(kid);

      if (method === "DELETE" && !action) {
        if (k) {
          this.mod.ccall("mlw_session_destroy", "number", ["number"], [k.handle]);
          this.kernels.delete(kid);
        }
        return jsonResponse({ ok: true, id: kid });
      }

      if (!k) return errResponse(`Kernel '${kid}' not found`, 404);

      if (action === "status" && method === "GET") {
        return jsonResponse({
          id: k.id,
          language: k.language,
          alive: true,
          busy: false,
          pid: k.handle,
          state: "idle",
          execution_count: k.execCount,
          cwd: k.cwd,
        });
      }
      if (action === "chdir" && method === "POST") {
        const body = readJsonBody();
        k.cwd = this._abs(body.path || "");
        return jsonResponse({ ok: true, cwd: k.cwd });
      }
      if (action === "restart" && method === "POST") {
        this.mod.ccall("mlw_session_reset", "number", ["number"], [k.handle]);
        k.execCount = 0;
        return jsonResponse({ ok: true, id: k.id, state: "idle", execution_count: 0 });
      }
      if (action === "interrupt" && method === "POST") {
        return jsonResponse({ ok: true, id: k.id });
      }
      if (action === "inspect" && method === "GET") {
        const rawVars = this._callJson("mlw_inspect", ["number"], [k.handle]);
        const list = Array.isArray(rawVars) ? rawVars : [];
        const userVars = list
          .filter((v) => v.is_user)
          .map((v) => ({
            name: v.name,
            type_name: v.type || "any",
            preview: v.preview || "",
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const globalsCount = list.length - userVars.length;
        return jsonResponse({
          type: "inspect_result",
          variables: userVars,
          globals_count: globalsCount,
        });
      }
      if (action === "complete" && method === "POST") {
        const body = readJsonBody();
        const code = String(body.code || "");
        const cursor = typeof body.cursor === "number" ? body.cursor : code.length;
        const before = code.slice(0, cursor);
        const m = before.match(/[A-Za-z_][A-Za-z0-9_:]*$/);
        const prefix = m ? m[0] : "";
        const start = cursor - prefix.length;
        const vars = this._callJson("mlw_inspect", ["number"], [k.handle]);
        const keywords = [
          "let", "var", "def", "fun", "do", "end", "if", "then", "elseif", "else",
          "for", "in", "while", "until", "loop", "next", "exit", "ret", "susp",
          "switch", "case", "with", "on", "and", "or", "not", "true", "false", "nil",
          "import", "export", "class", "meth", "ref", "each", "old",
        ];
        const set = new Set();
        const items = [];
        const add = (text, kind) => {
          if (!prefix || text.toLowerCase().startsWith(prefix.toLowerCase())) {
            if (!set.has(text)) {
              set.add(text);
              items.push({ text, kind });
            }
          }
        };
        if (Array.isArray(vars)) {
          for (const v of vars) add(v.name, v.is_user ? "variable" : "global");
        }
        for (const kw of keywords) add(kw, "keyword");
        items.sort((a, b) => a.text.localeCompare(b.text));
        return jsonResponse({
          matches: items.slice(0, 60).map((i) => i.text),
          items: items.slice(0, 60),
          cursor_start: start,
          cursor_end: cursor,
        });
      }
      if (action === "vars" && method === "GET") {
        const vars = this._callJson("mlw_get_vars", ["number"], [k.handle]);
        return jsonResponse({ ok: true, vars: vars || {} });
      }
      if (action === "vars" && method === "POST") {
        const body = readJsonBody();
        const vars = body.vars || {};
        let count = 0;
        for (const [name, tv] of Object.entries(vars)) {
          const rc = this.mod.ccall(
            "mlw_set_var_tagged",
            "number",
            ["number", "string", "string"],
            [k.handle, name, JSON.stringify(plainToTagged(tv))]
          );
          if (rc === 0) count++;
        }
        return jsonResponse({ ok: true, imported: count });
      }
      if (action === "sync-vars" && method === "POST") {
        const body = readJsonBody();
        const src = this.kernels.get(body.from_kernel_id);
        if (!src) return jsonResponse({ ok: true, synced: 0 });
        const vars = this._callJson("mlw_get_vars", ["number"], [src.handle]) || {};
        let count = 0;
        for (const [name, tv] of Object.entries(vars)) {
          const rc = this.mod.ccall(
            "mlw_set_var_tagged",
            "number",
            ["number", "string", "string"],
            [k.handle, name, JSON.stringify(tv)]
          );
          if (rc === 0) count++;
        }
        return jsonResponse({ ok: true, synced: count });
      }
      if ((action === "execute" || action === "execute-stream") && method === "POST") {
        const body = readJsonBody();
        if (body.language === "rust") {
          return errResponse("Rust cells require native rustc/cargo and are disabled in the static WASM demo.", 501);
        }
        k.execCount += 1;

        // Bind optional script run params (from File Editor "Run" panel)
        if (body.params && typeof body.params === "object") {
          const paramsTagged = {};
          for (const [pname, pval] of Object.entries(body.params)) {
            const tv = plainToTagged(pval);
            paramsTagged[pname] = tv;
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(pname)) {
              this.mod.ccall(
                "mlw_set_var_tagged",
                "number",
                ["number", "string", "string"],
                [k.handle, pname, JSON.stringify(tv)]
              );
            }
          }
          this.mod.ccall(
            "mlw_set_var_tagged",
            "number",
            ["number", "string", "string"],
            [k.handle, "Params", JSON.stringify({ type: "map", value: paramsTagged })]
          );
        }

        this.mod.ccall("mlw_chdir", "number", ["string"], [k.cwd || WORKSPACE_ROOT]);
        const ev = this._callJson(
          "mlw_eval",
          ["number", "string", "string"],
          [k.handle, body.source || `<cell:${k.execCount}>`, String(body.code || "")]
        );
        this.mod.ccall("mlw_chdir", "number", ["string"], [WORKSPACE_ROOT]);

        const results = ev.result
          ? [{
              type_name: ev.result.type || "any",
              repr: ev.result.repr ?? "",
              is_nil: !!ev.result.is_nil,
            }]
          : [];

        const payload = {
          type: "eval_result",
          execution_count: k.execCount,
          stdout: ev.stdout || "",
          displays: ev.displays || [],
          results,
          error: ev.error || null,
          duration_ms: ev.duration_ms || 0,
        };

        if (action === "execute") {
          return jsonResponse(payload);
        }

        // Emit standard SSE frames matching native /execute-stream
        const frames = [];
        if (payload.stdout) {
          frames.push(`event: stdout\ndata: ${JSON.stringify({ text: payload.stdout })}\n\n`);
        }
        for (const d of payload.displays) {
          frames.push(`event: display\ndata: ${JSON.stringify(d)}\n\n`);
        }
        frames.push(`event: result\ndata: ${JSON.stringify(payload)}\n\n`);
        return new Response(frames.join(""), {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
    }

    // --- /invoke ---
    if ((path === "/invoke" || path.startsWith("/invoke/")) && method === "POST") {
      const body = readJsonBody();
      const rawScript = path.startsWith("/invoke/")
        ? decodeURIComponent(path.slice("/invoke/".length))
        : (body.script || "");
      const resolved = this._resolveScriptPath(rawScript);
      if (!resolved) return errResponse(`Script '${rawScript}' not found`, 404);
      const ext = extOf(resolved);
      if (ext === "rs") {
        return errResponse("Invoking Rust (.rs) scripts requires native rustc/cargo and is disabled in the static WASM demo.", 501);
      }
      if (ext !== "mini" && ext !== "ui") {
        return errResponse(`Only '.mini' or '.ui' scripts can be invoked in the static WASM demo (got '${resolved}')`, 400);
      }

      const code = this._readText(resolved);
      const paramsObj = {};
      if (body.params && typeof body.params === "object") {
        for (const [k, v] of Object.entries(body.params)) {
          paramsObj[k] = plainToTagged(v);
        }
      }
      const argsArr = Array.isArray(body.args) ? body.args.map(plainToTagged) : [];
      const dir = resolved.includes("/") ? resolved.slice(0, resolved.lastIndexOf("/")) : "";

      this.mod.ccall("mlw_chdir", "number", ["string"], [this._abs(dir)]);
      const res = this._callJson(
        "mlw_invoke",
        ["string", "string", "string", "string", "string"],
        [resolved, code, JSON.stringify(paramsObj), JSON.stringify(argsArr), body.function || ""]
      );
      this.mod.ccall("mlw_chdir", "number", ["string"], [WORKSPACE_ROOT]);

      const status = res.ok ? 200 : 422;
      return jsonResponse({
        ok: !!res.ok,
        script: resolved,
        language: "minilang",
        stdout: res.stdout || "",
        displays: res.displays || [],
        result: res.result ?? { type: "nil" },
        error: res.error || null,
        duration_ms: res.duration_ms || 0,
      }, status);
    }

    // --- Standalone /ui/* ---
    if (path.startsWith("/ui/") && method === "GET") {
      const target = decodeURIComponent(path.slice("/ui/".length));
      const html = await this.buildStandaloneUiHtml(target);
      return new Response(html, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    return errResponse(`Endpoint '${method} ${path}' is not available in the static WASM demo.`, 501);
  }
}

export const demoBackend = new WasmDemoBackend();
if (typeof window !== "undefined") {
  window.MlnbDemo = demoBackend;
}
