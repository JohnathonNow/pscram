#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${DIST_DIR:-$ROOT_DIR/dist}"
BUILD_DIR="$ROOT_DIR/target/wasm-build"
INIT_DIR="$BUILD_DIR/init"
OBJ_DIR="$BUILD_DIR/obj"

# Locate emcc (either already in PATH or in ~/.emsdk)
if ! command -v emcc >/dev/null 2>&1; then
  if [ -f "$HOME/.emsdk/emsdk_env.sh" ]; then
    # shellcheck disable=SC1091
    source "$HOME/.emsdk/emsdk_env.sh" >/dev/null
  fi
fi

if ! command -v emcc >/dev/null 2>&1; then
  echo "Error: emcc not found. Install Emscripten (emsdk) and add it to PATH." >&2
  exit 1
fi

mkdir -p "$INIT_DIR" "$OBJ_DIR" "$DIST_DIR/wasm"

ML_SRC="$ROOT_DIR/minilang/src"
WASM_INC="$ROOT_DIR/wasm/include"
CSRC="$ROOT_DIR/csrc"

COMMON_CFLAGS=(
  -std=gnu99
  -O2
  -DWasm
  -D_GNU_SOURCE
  -DML_TRAMPOLINE
  -DML_SCHEDULER
  -DML_UUID
  -DML_MINIJS
  -DML_MODULES
  -DML_LIBRARY
  '-DML_CONFIG_HASH="minilang-notebook-wasm"'
  -sUSE_SQLITE3=1
  -I"$WASM_INC"
  -I"$ML_SRC"
  -I"$INIT_DIR"
  -I"$CSRC"
  -Wno-unused-parameter
  -Wno-unused-function
  -Wno-unused-variable
  -Wno-missing-field-initializers
  -Wno-sign-compare
  -Wno-initializer-overrides
  -Wno-incompatible-pointer-types-discards-qualifiers
  -Wno-pointer-sign
  -Wno-parentheses
  -Wno-switch
  -Wno-format
)

# Invalidate cached objects if compiler flags changed
FLAGS_STAMP="$BUILD_DIR/.cflags.stamp"
FLAGS_SIG="${COMMON_CFLAGS[*]}"
if [ ! -f "$FLAGS_STAMP" ] || [ "$(cat "$FLAGS_STAMP")" != "$FLAGS_SIG" ]; then
  rm -rf "$OBJ_DIR" "$INIT_DIR"
  mkdir -p "$OBJ_DIR" "$INIT_DIR"
  printf '%s' "$FLAGS_SIG" > "$FLAGS_STAMP"
fi

ML_MODS=(
  ml_base16
  ml_base64
  ml_boolean
  ml_bytecode
  ml_cbor
  ml_compiler
  ml_console
  ml_debugger
  ml_file
  ml_function
  ml_json
  ml_list
  ml_logging
  ml_map
  ml_method
  ml_number
  ml_object
  ml_opcodes
  ml_pqueue
  ml_runtime
  ml_sequence
  ml_set
  ml_slice
  ml_stream
  ml_string
  ml_time
  ml_tuple
  ml_types
  ml_uuid
  ml_minijs
  ml_module
  ml_library
)

ML_PLAIN_SRCS=(
  inthash
  sha256
  stringmap
  uuidmap
)

echo "[1/4] Generating Minilang *_init.c headers..."
python3 - "$ML_SRC" "$INIT_DIR" "${COMMON_CFLAGS[@]}" -- "${ML_MODS[@]}" <<'PY'
import os, subprocess, sys

ml_src = sys.argv[1]
init_dir = sys.argv[2]
sep = sys.argv.index("--")
cflags = sys.argv[3:sep]
mods = sys.argv[sep + 1:]

for mod in mods:
    src = os.path.join(ml_src, f"{mod}.c")
    init_file = os.path.join(init_dir, f"{mod}_init.c")
    # Placeholder so #include "<mod>_init.c" succeeds during preprocessing
    if not os.path.exists(init_file):
        open(init_file, "w").close()
    cmd = ["emcc", "-E", "-P", "-DGENERATE_INIT"] + cflags + [src]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        sys.stderr.write(f"Preprocess failed for {src}:\n{proc.stderr}\n")
        sys.exit(proc.returncode)
    text = proc.stdout.replace(");", ");\n")
    lines = []
    for line in text.splitlines():
        idx = line.find("INIT_CODE ")
        if idx != -1:
            rest = line[idx + len("INIT_CODE "):]
            end = rest.find(");")
            if end != -1:
                lines.append(rest[:end + 2])
    new_content = "\n".join(lines) + ("\n" if lines else "")
    old_content = open(init_file).read() if os.path.exists(init_file) else None
    if new_content != old_content:
        with open(init_file, "w") as f:
            f.write(new_content)
PY

echo "[2/4] Compiling Minilang + Notebook C kernel + SQLite3 to WebAssembly..."
OBJS=()

compile_one() {
  local src="$1"
  local obj="$2"
  if [ ! -f "$obj" ] || [ "$src" -nt "$obj" ]; then
    emcc "${COMMON_CFLAGS[@]}" -c "$src" -o "$obj"
  fi
  OBJS+=("$obj")
}

for mod in "${ML_MODS[@]}"; do
  compile_one "$ML_SRC/${mod}.c" "$OBJ_DIR/${mod}.o"
done

for src in "${ML_PLAIN_SRCS[@]}"; do
  compile_one "$ML_SRC/${src}.c" "$OBJ_DIR/${src}.o"
done

for cfile in ml_kernel ml_ui ml_io ml_log ml_db; do
  compile_one "$CSRC/${cfile}.c" "$OBJ_DIR/${cfile}.o"
done

compile_one "$ROOT_DIR/wasm/ml_wasm_stubs.c" "$OBJ_DIR/ml_wasm_stubs.o"
compile_one "$ROOT_DIR/wasm/ml_wasm_bridge.c" "$OBJ_DIR/ml_wasm_bridge.o"

EXPORTED_FUNCS='["_mlw_init","_mlw_chdir","_mlw_add_library_path","_mlw_session_create","_mlw_session_reset","_mlw_session_destroy","_mlw_eval","_mlw_invoke","_mlw_inspect","_mlw_get_vars","_mlw_set_var_tagged","_mlw_set_var_plain_json","_mlw_sqlite_schema","_mlw_sqlite_query"]'

emcc -O2 \
  "${OBJS[@]}" \
  -sUSE_SQLITE3=1 \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createMinilangKernel \
  -sENVIRONMENT=web,worker,node \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=33554432 \
  -sSTACK_SIZE=2097152 \
  -sEXIT_RUNTIME=0 \
  -sFORCE_FILESYSTEM=1 \
  -sEXPORTED_FUNCTIONS="$EXPORTED_FUNCS" \
  -sEXPORTED_RUNTIME_METHODS='["FS","ccall","cwrap","UTF8ToString","stringToUTF8","lengthBytesUTF8"]' \
  -o "$DIST_DIR/wasm/minilang_kernel.js"

echo "[3/4] Bundling sample_workspace/ into $DIST_DIR/wasm/workspace_bundle.json..."
python3 - "$ROOT_DIR/sample_workspace" "$DIST_DIR/wasm/workspace_bundle.json" <<'PY'
import base64, json, os, sys

src_root = sys.argv[1]
out_path = sys.argv[2]

SKIP_DIRS = {".git", "target", "node_modules", "__pycache__", ".mlnb_checkpoints"}
SKIP_PREFIXES = (".minilang-secrets", ".mlnb-permissions", ".mlnb-schedules")
BINARY_EXTS = {
    ".sqlite", ".sqlite3", ".db", ".db3",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
    ".pdf", ".cbor", ".mlog", ".zip", ".gz", ".wasm",
}

files = []
dirs = []
for cur, dnames, fnames in os.walk(src_root):
    dnames[:] = sorted(d for d in dnames if d not in SKIP_DIRS and not d.startswith("."))
    rel_dir = os.path.relpath(cur, src_root).replace("\\", "/")
    if rel_dir != ".":
        dirs.append(rel_dir)
    for fn in sorted(fnames):
        if any(fn.startswith(p) for p in SKIP_PREFIXES):
            continue
        if fn == "polyglot_sales.sqlite":
            continue
        full = os.path.join(cur, fn)
        rel = os.path.relpath(full, src_root).replace("\\", "/")
        ext = os.path.splitext(fn)[1].lower()
        raw = open(full, "rb").read()
        is_bin = ext in BINARY_EXTS
        if not is_bin:
            try:
                text = raw.decode("utf-8")
                files.append({"path": rel, "encoding": "utf8", "content": text})
                continue
            except UnicodeDecodeError:
                is_bin = True
        files.append({
            "path": rel,
            "encoding": "base64",
            "content": base64.b64encode(raw).decode("ascii"),
        })

with open(out_path, "w", encoding="utf-8") as f:
    json.dump({"dirs": dirs, "files": files}, f, separators=(",", ":"))

print(f"  Bundled {len(files)} files across {len(dirs)} directories ({os.path.getsize(out_path) // 1024} KB)")
PY

echo "[4/4] Assembling static site in $DIST_DIR..."
rm -rf "$DIST_DIR/js"
cp -r "$ROOT_DIR/web/js" "$DIST_DIR/js"
cp "$ROOT_DIR/web/style.css" "$DIST_DIR/style.css"

# Generate static demo index.html with relative paths and window.__MLNB_WASM_DEMO__ enabled
python3 - "$ROOT_DIR/web/index.html" "$DIST_DIR/index.html" <<'PY'
import sys

html = open(sys.argv[1], encoding="utf-8").read()
html = html.replace('href="/style.css"', 'href="./style.css"')
html = html.replace(
    '<script type="module" src="/js/main.js"></script>',
    '<script>window.__MLNB_WASM_DEMO__ = true;</script>\n  <script type="module" src="./js/main.js"></script>',
)
with open(sys.argv[2], "w", encoding="utf-8") as f:
    f.write(html)
PY

echo "Done! Static WASM demo built in: $DIST_DIR"
ls -lh "$DIST_DIR/wasm/minilang_kernel.wasm" "$DIST_DIR/wasm/minilang_kernel.js" "$DIST_DIR/wasm/workspace_bundle.json"
