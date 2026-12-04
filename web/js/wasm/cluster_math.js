/**
 * Client-side Cluster & Dimensionality Reduction engine for the Static WASM Demo.
 * Mirrors `src/cluster.rs`: Direct, PCA (2D), Per-Column PCA, K-Means + PCA, and t-SNE
 * with BLOB/JSON/scalar vector decoding and categorical/continuous/cluster color encoding.
 */

const CLUSTER_PALETTE = [
  "#7aa2f7", "#4ade80", "#f59e0b", "#c084fc", "#22d3ee", "#f87171", "#fb923c", "#a3e635",
  "#ec4899", "#14b8a6", "#eab308", "#818cf8", "#38bdf8", "#fb7185", "#34d399", "#a78bfa",
];

function decodeBaseSixtyFourBytes(encoded) {
  const bin = atob(encoded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeBlobVector(bytes) {
  if (!bytes || bytes.length === 0) return null;
  // 1. Try UTF-8 JSON numeric array
  try {
    const txt = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    if (txt.startsWith("[") && txt.endsWith("]")) {
      const parsed = JSON.parse(txt);
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => typeof v === "number" && Number.isFinite(v))) {
        return parsed;
      }
    }
  } catch { /* not utf8 json */ }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // 2. Try packed little-endian float32
  if (bytes.length >= 8 && bytes.length % 4 === 0 && bytes.length <= 16384) {
    const n = bytes.length / 4;
    const vec = new Array(n);
    let ok = true;
    for (let i = 0; i < n; i++) {
      const v = dv.getFloat32(i * 4, true);
      if (!Number.isFinite(v) || Math.abs(v) > 1e15) { ok = false; break; }
      vec[i] = v;
    }
    if (ok) return vec;
  }
  // 3. Try packed little-endian float64
  if (bytes.length >= 16 && bytes.length % 8 === 0 && bytes.length <= 32768) {
    const n = bytes.length / 8;
    const vec = new Array(n);
    let ok = true;
    for (let i = 0; i < n; i++) {
      const v = dv.getFloat64(i * 8, true);
      if (!Number.isFinite(v) || Math.abs(v) > 1e15) { ok = false; break; }
      vec[i] = v;
    }
    if (ok) return vec;
  }
  return null;
}

function extractVector(cell) {
  if (cell === null || cell === undefined) return null;
  if (typeof cell === "number" && Number.isFinite(cell)) return [cell];
  if (typeof cell === "object" && typeof cell.__blob_b64__ === "string") {
    return decodeBlobVector(decodeBaseSixtyFourBytes(cell.__blob_b64__));
  }
  if (typeof cell === "string") {
    const s = cell.trim();
    if (!s) return null;
    if (s.startsWith("[") && s.endsWith("]")) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => typeof v === "number" && Number.isFinite(v))) {
          return parsed;
        }
      } catch { /* ignore */ }
    }
    if (s.includes(",")) {
      const parts = s.split(",").map((p) => Number(p.trim()));
      if (parts.length > 1 && parts.every((v) => Number.isFinite(v))) return parts;
    }
    const num = Number(s);
    if (Number.isFinite(num)) return [num];
  }
  return null;
}

function displayCell(cell) {
  if (cell === null || cell === undefined) return null;
  if (typeof cell === "object" && typeof cell.__blob_b64__ === "string") {
    const bytes = decodeBaseSixtyFourBytes(cell.__blob_b64__);
    if (bytes.length === 0) return "<blob 0 B>";
    const vec = decodeBlobVector(bytes);
    if (vec) {
      const preview = vec.slice(0, 6).map((v) => v.toFixed(4)).join(", ");
      return `<vec[${vec.length}]: [${preview}${vec.length > 6 ? ", ..." : ""}]>`;
    }
    const hex = Array.from(bytes.slice(0, 16)).map((b) => b.toString(16).padStart(2, "0")).join("");
    return `<blob ${bytes.length} B: ${hex}${bytes.length > 16 ? "..." : ""}>`;
  }
  return cell;
}

function labelCell(cell) {
  if (cell === null || cell === undefined) return "(NULL)";
  if (typeof cell === "number") {
    if (!Number.isFinite(cell)) return "(NULL)";
    if (Math.abs(cell - Math.round(cell)) < 1e-9 && Math.abs(cell) < 1e15) return String(Math.round(cell));
    return Number(cell.toFixed(4)).toString();
  }
  if (typeof cell === "object" && typeof cell.__blob_b64__ === "string") {
    const bytes = decodeBaseSixtyFourBytes(cell.__blob_b64__);
    return `<blob ${bytes.length} B>`;
  }
  return String(cell);
}

// Deterministic PRNG for reproducible K-Means / t-SNE / PCA initialization
function createSeededRng(initSeed) {
  let a = initSeed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function standardize(matrix) {
  const n = matrix.length;
  const d = matrix[0].length;
  const means = new Float64Array(d);
  const stds = new Float64Array(d);
  for (let i = 0; i < n; i++) {
    const row = matrix[i];
    for (let j = 0; j < d; j++) means[j] += row[j];
  }
  for (let j = 0; j < d; j++) means[j] /= n;
  for (let i = 0; i < n; i++) {
    const row = matrix[i];
    for (let j = 0; j < d; j++) {
      const diff = row[j] - means[j];
      stds[j] += diff * diff;
    }
  }
  for (let j = 0; j < d; j++) {
    stds[j] = Math.sqrt(stds[j] / Math.max(1, n));
    if (stds[j] < 1e-12) stds[j] = 1.0;
  }
  return matrix.map((row) => {
    const out = new Float64Array(d);
    for (let j = 0; j < d; j++) out[j] = (row[j] - means[j]) / stds[j];
    return out;
  });
}

function pcaProject(matrix, nComp = 2) {
  const n = matrix.length;
  const d = matrix[0].length;
  const X = standardize(matrix);
  const rng = createSeededRng(42);
  let totalVar = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < d; j++) totalVar += X[i][j] * X[i][j];
  }
  totalVar /= Math.max(1, n);

  const comps = [];
  const scores = [];
  const eigVals = [];
  const R = X.map((row) => Float64Array.from(row));

  for (let c = 0; c < Math.min(nComp, d); c++) {
    const v = new Float64Array(d);
    let norm = 0;
    for (let j = 0; j < d; j++) {
      v[j] = rng() - 0.5;
      norm += v[j] * v[j];
    }
    norm = Math.sqrt(norm) || 1;
    for (let j = 0; j < d; j++) v[j] /= norm;

    const u = new Float64Array(n);
    for (let iter = 0; iter < 50; iter++) {
      // u = R * v
      for (let i = 0; i < n; i++) {
        let sum = 0;
        const row = R[i];
        for (let j = 0; j < d; j++) sum += row[j] * v[j];
        u[i] = sum;
      }
      // v_new = R^T * u
      const vn = new Float64Array(d);
      for (let i = 0; i < n; i++) {
        const ui = u[i];
        const row = R[i];
        for (let j = 0; j < d; j++) vn[j] += row[j] * ui;
      }
      let vnNorm = 0;
      for (let j = 0; j < d; j++) vnNorm += vn[j] * vn[j];
      vnNorm = Math.sqrt(vnNorm);
      if (vnNorm < 1e-12) break;
      for (let j = 0; j < d; j++) v[j] = vn[j] / vnNorm;
    }

    let eig = 0;
    for (let i = 0; i < n; i++) {
      let s = 0;
      const row = R[i];
      for (let j = 0; j < d; j++) s += row[j] * v[j];
      u[i] = s;
      eig += s * s;
    }
    eig /= Math.max(1, n);
    comps.push(v);
    scores.push(Float64Array.from(u));
    eigVals.push(eig);

    // Deflate R = R - u * v^T
    for (let i = 0; i < n; i++) {
      const ui = u[i];
      const row = R[i];
      for (let j = 0; j < d; j++) row[j] -= ui * v[j];
    }
  }

  while (scores.length < nComp) {
    scores.push(new Float64Array(n));
    eigVals.push(0);
  }
  const explained = totalVar > 1e-12
    ? [eigVals[0] / totalVar, (eigVals[1] || 0) / totalVar]
    : [1, 0];
  return { scores, explained };
}

function runKMeans(matrix, k) {
  const n = matrix.length;
  const d = matrix[0].length;
  const effK = Math.max(2, Math.min(k, n));
  const X = standardize(matrix);
  const rng = createSeededRng(1337);

  // K-Means++ initialization
  const centers = [];
  centers.push(Float64Array.from(X[Math.floor(rng() * n)]));
  const dists = new Float64Array(n);
  for (let c = 1; c < effK; c++) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      let best = Infinity;
      for (let ci = 0; ci < centers.length; ci++) {
        let s = 0;
        for (let j = 0; j < d; j++) {
          const df = X[i][j] - centers[ci][j];
          s += df * df;
        }
        if (s < best) best = s;
      }
      dists[i] = best;
      total += best;
    }
    let r = rng() * total;
    let pick = 0;
    for (let i = 0; i < n; i++) {
      r -= dists[i];
      if (r <= 0) { pick = i; break; }
    }
    centers.push(Float64Array.from(X[pick]));
  }

  const labels = new Int32Array(n);
  for (let iter = 0; iter < 40; iter++) {
    let changed = false;
    for (let i = 0; i < n; i++) {
      let bestC = 0;
      let bestD = Infinity;
      for (let c = 0; c < effK; c++) {
        let s = 0;
        for (let j = 0; j < d; j++) {
          const df = X[i][j] - centers[c][j];
          s += df * df;
        }
        if (s < bestD) { bestD = s; bestC = c; }
      }
      if (labels[i] !== bestC) { labels[i] = bestC; changed = true; }
    }
    if (!changed && iter > 0) break;

    const sums = Array.from({ length: effK }, () => new Float64Array(d));
    const counts = new Int32Array(effK);
    for (let i = 0; i < n; i++) {
      const c = labels[i];
      counts[c]++;
      for (let j = 0; j < d; j++) sums[c][j] += X[i][j];
    }
    for (let c = 0; c < effK; c++) {
      if (counts[c] > 0) {
        for (let j = 0; j < d; j++) centers[c][j] = sums[c][j] / counts[c];
      }
    }
  }
  return Array.from(labels);
}

function runTsne2D(matrix) {
  const n = matrix.length;
  if (n <= 2) {
    return { x: matrix.map((_, i) => i), y: matrix.map(() => 0) };
  }
  // Pre-reduce to <= 20 dims if very high dim, or use standardized matrix
  const X = standardize(matrix);
  const d = X[0].length;

  // Pairwise squared distances
  const D = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let s = 0;
      for (let k = 0; k < d; k++) {
        const df = X[i][k] - X[j][k];
        s += df * df;
      }
      D[i * n + j] = s;
      D[j * n + i] = s;
    }
  }

  // Gaussian affinities P with fixed perplexity
  const perp = Math.min(30, Math.max(5, Math.floor((n - 1) / 3)));
  const targetH = Math.log(perp);
  const P = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    let lo = 1e-6;
    let hi = 1e6;
    let beta = 1.0;
    const rowP = new Float64Array(n);
    for (let it = 0; it < 25; it++) {
      let sumP = 0;
      for (let j = 0; j < n; j++) {
        if (j === i) { rowP[j] = 0; continue; }
        const val = Math.exp(-D[i * n + j] * beta);
        rowP[j] = val;
        sumP += val;
      }
      if (sumP < 1e-12) sumP = 1e-12;
      let H = 0;
      for (let j = 0; j < n; j++) {
        const pj = rowP[j] / sumP;
        rowP[j] = pj;
        if (pj > 1e-12) H -= pj * Math.log(pj);
      }
      if (Math.abs(H - targetH) < 1e-3) break;
      if (H > targetH) { lo = beta; beta = (hi > 1e5) ? beta * 2 : 0.5 * (lo + hi); }
      else { hi = beta; beta = 0.5 * (lo + hi); }
    }
    for (let j = 0; j < n; j++) P[i * n + j] = rowP[j];
  }
  // Symmetrize
  const inv2n = 1 / (2 * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sym = Math.max(1e-12, (P[i * n + j] + P[j * n + i]) * inv2n);
      P[i * n + j] = sym;
      P[j * n + i] = sym;
    }
  }

  // Initialize from PCA for smooth fast convergence
  const initPca = pcaProject(matrix, 2);
  const Yx = Float64Array.from(initPca.scores[0], (v) => v * 0.1);
  const Yy = Float64Array.from(initPca.scores[1], (v) => v * 0.1);
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const Q = new Float64Array(n * n);
  const iters = n > 250 ? 90 : 160;
  const lr = 80.0;

  for (let iter = 0; iter < iters; iter++) {
    const exag = iter < 30 ? 4.0 : 1.0;
    const mom = iter < 40 ? 0.5 : 0.8;
    let sumQ = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = Yx[i] - Yx[j];
        const dy = Yy[i] - Yy[j];
        const q = 1.0 / (1.0 + dx * dx + dy * dy);
        Q[i * n + j] = q;
        Q[j * n + i] = q;
        sumQ += 2 * q;
      }
    }
    if (sumQ < 1e-12) sumQ = 1e-12;
    for (let i = 0; i < n; i++) {
      let gx = 0;
      let gy = 0;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const qij = Q[i * n + j];
        const mult = 4.0 * (exag * P[i * n + j] - qij / sumQ) * qij;
        gx += mult * (Yx[i] - Yx[j]);
        gy += mult * (Yy[i] - Yy[j]);
      }
      vx[i] = mom * vx[i] - lr * gx;
      vy[i] = mom * vy[i] - lr * gy;
      Yx[i] += vx[i];
      Yy[i] += vy[i];
    }
  }
  return { x: Array.from(Yx), y: Array.from(Yy) };
}

export function computeClusterGraph(req, columns, rawRows, truncated) {
  const t0 = performance.now();
  const xIdx = columns.indexOf(req.x_col);
  if (xIdx < 0) throw new Error(`X column '${req.x_col}' not found in result set`);
  const yIdx = req.y_col ? columns.indexOf(req.y_col) : -1;
  if (req.y_col && yIdx < 0) throw new Error(`Y column '${req.y_col}' not found in result set`);
  const colorIdx = req.color_col ? columns.indexOf(req.color_col) : -1;

  const valid = [];
  let xDim = 0;
  let yDim = 0;

  for (let r = 0; r < rawRows.length; r++) {
    const row = rawRows[r];
    const xv = extractVector(row[xIdx]);
    if (!xv || xv.length === 0) continue;
    let yv = null;
    if (yIdx >= 0) {
      yv = extractVector(row[yIdx]);
      if (!yv || yv.length === 0) continue;
    }
    if (xDim === 0) xDim = xv.length;
    if (yv && yDim === 0) yDim = yv.length;
    if (xv.length !== xDim) continue;
    if (yv && yv.length !== yDim) continue;
    valid.push({ r, row, xv, yv });
  }

  if (valid.length === 0) {
    throw new Error(`No numeric or vector values found in column '${req.x_col}'${req.y_col ? ` / '${req.y_col}'` : ""}`);
  }

  const totalDim = xDim + yDim;
  const combined = valid.map((v) => (v.yv ? [...v.xv, ...v.yv] : [...v.xv]));
  const algoReq = (req.algorithm || "auto").toLowerCase();
  let algoUsed = algoReq;
  if (algoUsed === "auto") {
    algoUsed = (xDim === 1 && yDim === 1) ? "direct" : "pca";
  }

  let xs = [];
  let ys = [];
  let xLabel = req.x_col;
  let yLabel = req.y_col || "Index";
  let explained = null;
  let clusters = null;

  if (algoUsed === "direct" && xDim === 1 && yDim === 1) {
    xs = valid.map((v) => v.xv[0]);
    ys = valid.map((v) => v.yv[0]);
  } else if (algoUsed === "per_col_pca" && yIdx >= 0) {
    const px = xDim > 1 ? pcaProject(valid.map((v) => v.xv), 1).scores[0] : valid.map((v) => v.xv[0]);
    const py = yDim > 1 ? pcaProject(valid.map((v) => v.yv), 1).scores[0] : valid.map((v) => v.yv[0]);
    xs = Array.from(px);
    ys = Array.from(py);
    xLabel = xDim > 1 ? `${req.x_col} (PC1)` : req.x_col;
    yLabel = yDim > 1 ? `${req.y_col} (PC1)` : req.y_col;
  } else if (algoUsed === "tsne") {
    const res = runTsne2D(combined);
    xs = res.x;
    ys = res.y;
    xLabel = "t-SNE 1";
    yLabel = "t-SNE 2";
  } else if (algoUsed === "kmeans_pca") {
    const k = Math.max(2, Math.min(16, Number(req.k) || 4));
    clusters = runKMeans(combined, k);
    if (xDim === 1 && yDim === 1) {
      xs = valid.map((v) => v.xv[0]);
      ys = valid.map((v) => v.yv[0]);
    } else {
      const p = pcaProject(combined, 2);
      xs = Array.from(p.scores[0]);
      ys = Array.from(p.scores[1]);
      explained = p.explained;
      xLabel = `PC1 (${(explained[0] * 100).toFixed(1)}%)`;
      yLabel = `PC2 (${(explained[1] * 100).toFixed(1)}%)`;
    }
  } else {
    algoUsed = "pca";
    const p = pcaProject(combined, 2);
    xs = Array.from(p.scores[0]);
    ys = Array.from(p.scores[1]);
    explained = p.explained;
    xLabel = `PC1 (${(explained[0] * 100).toFixed(1)}%)`;
    yLabel = `PC2 (${(explained[1] * 100).toFixed(1)}%)`;
  }

  // Centroids if K-Means ran
  const centroids = [];
  if (clusters) {
    const map = new Map();
    for (let i = 0; i < valid.length; i++) {
      const c = clusters[i];
      if (!map.has(c)) map.set(c, { sx: 0, sy: 0, count: 0 });
      const e = map.get(c);
      e.sx += xs[i];
      e.sy += ys[i];
      e.count++;
    }
    for (const [c, e] of [...map.entries()].sort((a, b) => a[0] - b[0])) {
      centroids.push({
        cluster: c,
        x: e.sx / e.count,
        y: e.sy / e.count,
        count: e.count,
        label: `Cluster ${c + 1}`,
      });
    }
  }

  // Color encoding
  let colorMode = "none";
  let categories = [];
  let cMin = null;
  let cMax = null;
  const pointColorGroup = new Array(valid.length).fill(null);
  const pointColorValue = new Array(valid.length).fill(null);
  const pointColorLabel = new Array(valid.length).fill("");

  if (colorIdx >= 0) {
    const rawVals = valid.map((v) => v.row[colorIdx]);
    const numericVals = rawVals.map((c) => (typeof c === "number" && Number.isFinite(c) ? c : null));
    const distinctLabels = new Map();
    for (const c of rawVals) {
      const lbl = labelCell(c);
      distinctLabels.set(lbl, (distinctLabels.get(lbl) || 0) + 1);
    }
    const allNum = numericVals.every((v) => v !== null);
    if (allNum && distinctLabels.size > 12) {
      colorMode = "continuous";
      cMin = Math.min(...numericVals);
      cMax = Math.max(...numericVals);
      for (let i = 0; i < valid.length; i++) {
        pointColorValue[i] = numericVals[i];
        pointColorLabel[i] = labelCell(rawVals[i]);
      }
    } else {
      colorMode = "categorical";
      const ordered = [...distinctLabels.entries()].sort((a, b) => b[1] - a[1]);
      const idxMap = new Map();
      categories = ordered.map(([label, count], idx) => {
        idxMap.set(label, idx);
        return {
          index: idx,
          label,
          color: CLUSTER_PALETTE[idx % CLUSTER_PALETTE.length],
          count,
        };
      });
      for (let i = 0; i < valid.length; i++) {
        const lbl = labelCell(rawVals[i]);
        pointColorGroup[i] = idxMap.get(lbl) ?? 0;
        pointColorValue[i] = displayCell(rawVals[i]);
        pointColorLabel[i] = lbl;
      }
    }
  } else if (clusters) {
    colorMode = "cluster";
    const counts = new Map();
    for (const c of clusters) counts.set(c, (counts.get(c) || 0) + 1);
    categories = [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([c, count]) => ({
      index: c,
      label: `Cluster ${c + 1}`,
      color: CLUSTER_PALETTE[c % CLUSTER_PALETTE.length],
      count,
    }));
    for (let i = 0; i < valid.length; i++) {
      pointColorGroup[i] = clusters[i];
      pointColorValue[i] = clusters[i];
      pointColorLabel[i] = `Cluster ${clusters[i] + 1}`;
    }
  }

  const displayRows = valid.map((v) => v.row.map(displayCell));
  const points = valid.map((_, i) => ({
    row_index: i,
    x: xs[i],
    y: ys[i],
    color_group: pointColorGroup[i],
    color_value: pointColorValue[i],
    color_label: pointColorLabel[i],
    cluster: clusters ? clusters[i] : null,
  }));

  return {
    path: req.path,
    source_label: req.table ? `Table: ${req.table}` : "Custom SQL",
    algorithm_used: algoUsed,
    x_label: xLabel,
    y_label: yLabel,
    x_dim: xDim,
    y_dim: yDim,
    total_dim: totalDim,
    explained_variance: explained,
    columns,
    rows: displayRows,
    points,
    centroids,
    color: {
      mode: colorMode,
      column: req.color_col || null,
      categories,
      min: cMin,
      max: cMax,
    },
    truncated: !!truncated,
    duration_ms: performance.now() - t0,
  };
}
