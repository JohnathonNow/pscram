# Static WebAssembly (Emscripten) Demo

This branch adds a **zero-backend static demo** of pSCRAM / Minilang Notebook compiled to WebAssembly with Emscripten (`emcc`), so any plain static web server (GitHub Pages, Netlify, Nginx, S3, or `python3 -m http.server`) can serve an interactive workbench.

## What Runs Live in the Browser (WASM)

- **Minilang 2.17 C Runtime & Compiler** (`minilang/src/*` + `csrc/ml_kernel.c`) compiled to WebAssembly (`dist/wasm/minilang_kernel.wasm`) with multi-session REPL kernels, stdout/stderr, rich display outputs (`html`, `svg`, `markdown`, `table`, `chart`, `progress`), Variable Inspector, Autocomplete, and `import`/`export` modules.
- **Minilang Reactive UIs (`.ui` & `ml_minijs.c`)**: live `ui::show` widgets in notebook outputs, Live Side-by-Side Split Preview, Standalone UI launcher, and client-side `exec(...)` calling the in-browser WASM `/invoke` runner.
- **`/invoke` Script Execution**: full tagged JSON parameters, return values, and Invoke Tester panel for `.mini` scripts.
- **Real SQLite3 in WebAssembly** (`-sUSE_SQLITE3=1` linked into `minilang_kernel.wasm`):
  - Minilang `db::open(...)` on Emscripten MEMFS
  - Polyglot SQL Notebook Cells (with `:var` parameter injection from Minilang & `as: var` binding back to Minilang)
  - SQLite Database Browser (Tables/Views schema inspector, SQL query runner)
  - **Interactive Cluster Graph** (Direct, PCA 2D, Per-Column PCA, K-Means + PCA, t-SNE with BLOB vector decoding)
- **Virtual Workspace Filesystem**: pre-loaded with `sample_workspace/` (`dist/wasm/workspace_bundle.json`), mounted in Emscripten MEMFS (`/workspace`), and persisted across reloads in `localStorage` with a one-click **Reset** button. Includes `store::*`, `log(...)`, file CRUD, upload, ZIP export, Find in Files (Grep), Find & Replace, Notebook Checkpoints & Diff, and Markdown/CSV/Image/Log viewers.

## Strictly Disabled Features (Server-Only)

Only features that strictly require a native host OS or backend server are disabled in the static demo:

| Feature | Reason |
|---|---|
| **Rust Notebook Cells & `.rs` Execution** | Requires native `rustc` / `cargo` toolchain (`.rs` files remain viewable/editable). |
| **Local PAM / Unix Group Login & RBAC Policy Admin** | Requires host `/etc/pam.d` and server-side policy enforcement. |
| **Background Jobs, Persistent Services & Cron Schedules** | Requires native OS child processes, server sockets, and background daemons. |
| **Encrypted Disk Secrets Vault** | Requires server-side encrypted vault storage. |
| **Inline `agy` CLI & Gemini AI Modules** | Requires local `agy` binary or server-side API keys. |
| **Interactive Stepping Debugger** | Requires blocking native worker process / IPC. |
| **`http::*` (`libcurl`) & Raw POSIX Sockets** | Blocked by browser sandbox / requires native `libcurl`. |

## Building the Static Demo

Requires [Emscripten (`emcc`)](https://emscripten.org/) (auto-detected from `PATH` or `~/.emsdk`) and `python3`:

```bash
./scripts/build-wasm-demo.sh
```

This builds the self-contained static bundle into `dist/`:
- `dist/index.html`, `dist/style.css`, `dist/js/**`
- `dist/wasm/minilang_kernel.js` & `dist/wasm/minilang_kernel.wasm`
- `dist/wasm/workspace_bundle.json`

## Serving Locally with Any Static Web Server

```bash
python3 -m http.server -d dist 8080
# Open http://127.0.0.1:8080/
```

## GitHub Actions CI & Deployment

- **`.github/workflows/ci.yml`**: Runs the full native Rust/Minilang/API/frontend JS + Playwright browser E2E test suite (`native-tests`) alongside the Emscripten WASM build, `node scripts/test-wasm-demo.mjs` verification, and static HTTP serving check (`wasm-tests`).
- **`.github/workflows/deploy-wasm.yml`**: Builds and verifies `dist/` on pushes to `main` / `wasm-demo` (or manual `workflow_dispatch`) and force-pushes the contents of `dist/` (plus `.nojekyll`) directly to the root of a separate branch (`gh-pages` by default, configurable via the `target_branch` input).
