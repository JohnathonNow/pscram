#include <emscripten.h>
#include <sqlite3.h>

#include "minilang.h"
#include "ml_compiler.h"
#include "ml_json.h"
#include "ml_macros.h"
#include "ml_types.h"
#include "stringmap.h"

#include <ctype.h>
#include <inttypes.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

/* External declarations from csrc/ml_kernel.c */
typedef void (*mlk_stdout_cb)(const char *data, size_t len, void *ctx);
typedef void (*mlk_display_cb)(const char *mime, const char *data, size_t len, void *ctx);
typedef void (*mlk_result_cb)(const char *type_name, const char *repr, size_t repr_len, int is_nil, void *ctx);
typedef void (*mlk_error_cb)(const char *err_type, const char *err_msg, const char *traceback, void *ctx);
typedef void (*mlk_var_cb)(const char *name, const char *type_name, const char *preview, int is_user, void *ctx);

extern void mlk_init(const char *exec_name);
extern void mlk_add_library_path(const char *path);
extern void *mlk_create_compiler(void);
extern void *mlk_create_parser(void);
extern void mlk_use_session(void *compiler, void *parser);
extern void mlk_eval(
    const char *source_name,
    const char *code,
    mlk_stdout_cb stdout_cb,
    mlk_display_cb display_cb,
    mlk_result_cb result_cb,
    mlk_error_cb error_cb,
    void *ctx
);
extern void mlk_call_function(
    const char *fn_name,
    void *const *args,
    size_t argc,
    mlk_stdout_cb stdout_cb,
    mlk_display_cb display_cb,
    mlk_result_cb result_cb,
    mlk_error_cb error_cb,
    void *ctx
);
extern void mlk_list_vars(mlk_var_cb cb, void *ctx);
extern void mlk_define(const char *name, void *val);
extern void mlk_last_value_tagged_json(mlk_stdout_cb cb, void *ctx);
extern int mlk_get_var_tagged_json(const char *name, mlk_stdout_cb cb, void *ctx);

extern void *mlk_val_nil(void);
extern void *mlk_val_bool(int v);
extern void *mlk_val_int(int64_t v);
extern void *mlk_val_real(double v);
extern void *mlk_val_string(const char *ptr, size_t len);
extern void *mlk_val_symbol(const char *name);
extern void *mlk_val_bytes(const unsigned char *ptr, size_t len);
extern void *mlk_val_time_str(const char *iso, size_t len, char *err_buf, size_t err_cap);
extern void *mlk_val_uuid(const char *str, size_t len, char *err_buf, size_t err_cap);
extern void *mlk_val_list_new(void);
extern void mlk_val_list_put(void *list, void *item);
extern void *mlk_val_tuple_new(void *const *items, size_t count);
extern void *mlk_val_set_new(void);
extern void mlk_val_set_insert(void *set, void *item);
extern void *mlk_val_map_new(void);
extern void mlk_val_map_insert(void *map, void *key, void *val);

/* ============================================================================
 * Growable string builder & JSON helpers
 * ============================================================================ */

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} sbuf_t;

static void sb_init(sbuf_t *b) {
    b->cap = 1024;
    b->len = 0;
    b->data = (char *)malloc(b->cap);
    if (b->data) b->data[0] = '\0';
}

static void sb_free(sbuf_t *b) {
    free(b->data);
    b->data = NULL;
    b->len = b->cap = 0;
}

static void sb_ensure(sbuf_t *b, size_t extra) {
    if (b->len + extra + 1 <= b->cap) return;
    size_t ncap = b->cap ? b->cap * 2 : 1024;
    while (ncap < b->len + extra + 1) ncap *= 2;
    char *nd = (char *)realloc(b->data, ncap);
    if (!nd) return;
    b->data = nd;
    b->cap = ncap;
}

static void sb_append(sbuf_t *b, const char *s, size_t n) {
    if (!s || n == 0) return;
    sb_ensure(b, n);
    if (!b->data) return;
    memcpy(b->data + b->len, s, n);
    b->len += n;
    b->data[b->len] = '\0';
}

static void sb_puts(sbuf_t *b, const char *s) {
    if (s) sb_append(b, s, strlen(s));
}

static void sb_putc(sbuf_t *b, char c) {
    sb_ensure(b, 1);
    if (!b->data) return;
    b->data[b->len++] = c;
    b->data[b->len] = '\0';
}

static void sb_json_str(sbuf_t *b, const char *s, size_t len) {
    sb_putc(b, '"');
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
            case '"':  sb_append(b, "\\\"", 2); break;
            case '\\': sb_append(b, "\\\\", 2); break;
            case '\b': sb_append(b, "\\b", 2); break;
            case '\f': sb_append(b, "\\f", 2); break;
            case '\n': sb_append(b, "\\n", 2); break;
            case '\r': sb_append(b, "\\r", 2); break;
            case '\t': sb_append(b, "\\t", 2); break;
            default:
                if (c < 0x20) {
                    char esc[8];
                    snprintf(esc, sizeof(esc), "\\u%04x", c);
                    sb_puts(b, esc);
                } else {
                    sb_putc(b, (char)c);
                }
                break;
        }
    }
    sb_putc(b, '"');
}

static void sb_json_cstr(sbuf_t *b, const char *s) {
    if (!s) s = "";
    sb_json_str(b, s, strlen(s));
}

static void sb_base64(sbuf_t *b, const unsigned char *data, size_t len) {
    static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (size_t i = 0; i < len; i += 3) {
        uint32_t b0 = data[i];
        uint32_t b1 = (i + 1 < len) ? data[i + 1] : 0;
        uint32_t b2 = (i + 2 < len) ? data[i + 2] : 0;
        uint32_t n = (b0 << 16) | (b1 << 8) | b2;
        char chunk[4];
        chunk[0] = tbl[(n >> 18) & 63];
        chunk[1] = tbl[(n >> 12) & 63];
        chunk[2] = (i + 1 < len) ? tbl[(n >> 6) & 63] : '=';
        chunk[3] = (i + 2 < len) ? tbl[n & 63] : '=';
        sb_append(b, chunk, 4);
    }
}

static unsigned char *b64_decode(const char *src, size_t len, size_t *out_len) {
    static int8_t dec[256];
    static int inited = 0;
    if (!inited) {
        memset(dec, -1, sizeof(dec));
        for (int i = 'A'; i <= 'Z'; ++i) dec[i] = (int8_t)(i - 'A');
        for (int i = 'a'; i <= 'z'; ++i) dec[i] = (int8_t)(i - 'a' + 26);
        for (int i = '0'; i <= '9'; ++i) dec[i] = (int8_t)(i - '0' + 52);
        dec['+'] = 62; dec['-'] = 62;
        dec['/'] = 63; dec['_'] = 63;
        inited = 1;
    }
    unsigned char *out = (unsigned char *)malloc((len * 3) / 4 + 4);
    if (!out) { *out_len = 0; return NULL; }
    size_t o = 0;
    uint32_t acc = 0;
    int bits = 0;
    for (size_t i = 0; i < len; ++i) {
        unsigned char c = (unsigned char)src[i];
        if (c == '=') break;
        int8_t v = dec[c];
        if (v < 0) continue;
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (unsigned char)((acc >> bits) & 0xffu);
        }
    }
    *out_len = o;
    return out;
}

static char *g_ret_buf = NULL;

static const char *ret_take(sbuf_t *b) {
    free(g_ret_buf);
    g_ret_buf = b->data ? b->data : strdup("{}");
    b->data = NULL;
    b->len = b->cap = 0;
    return g_ret_buf;
}

static double now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

/* ============================================================================
 * Multi-session Minilang state management
 * ============================================================================ */

#define MAX_SESSIONS 64

typedef struct {
    int active;
    void *compiler;
    void *parser;
} mlw_session_t;

static int g_initialized = 0;
static mlw_session_t g_sessions[MAX_SESSIONS];

EMSCRIPTEN_KEEPALIVE
int mlw_init(const char *workspace_root) {
    if (!g_initialized) {
        mlk_init("minilang-wasm");
        memset(g_sessions, 0, sizeof(g_sessions));
        g_initialized = 1;
    }
    if (workspace_root && *workspace_root) {
        chdir(workspace_root);
        mlk_add_library_path(workspace_root);
        char scripts_dir[512];
        snprintf(scripts_dir, sizeof(scripts_dir), "%s/scripts", workspace_root);
        mlk_add_library_path(scripts_dir);
    }
    return 0;
}

EMSCRIPTEN_KEEPALIVE
int mlw_chdir(const char *dir) {
    if (!dir || !*dir) return -1;
    return chdir(dir);
}

EMSCRIPTEN_KEEPALIVE
void mlw_add_library_path(const char *path) {
    if (path && *path) mlk_add_library_path(path);
}

EMSCRIPTEN_KEEPALIVE
int mlw_session_create(void) {
    if (!g_initialized) mlw_init("/workspace");
    for (int i = 1; i < MAX_SESSIONS; ++i) {
        if (!g_sessions[i].active) {
            g_sessions[i].active = 1;
            g_sessions[i].compiler = mlk_create_compiler();
            g_sessions[i].parser = mlk_create_parser();
            return i;
        }
    }
    return -1;
}

EMSCRIPTEN_KEEPALIVE
int mlw_session_reset(int handle) {
    if (handle <= 0 || handle >= MAX_SESSIONS || !g_sessions[handle].active) return -1;
    g_sessions[handle].compiler = mlk_create_compiler();
    g_sessions[handle].parser = mlk_create_parser();
    return 0;
}

EMSCRIPTEN_KEEPALIVE
int mlw_session_destroy(int handle) {
    if (handle <= 0 || handle >= MAX_SESSIONS) return -1;
    g_sessions[handle].active = 0;
    g_sessions[handle].compiler = NULL;
    g_sessions[handle].parser = NULL;
    return 0;
}

/* ============================================================================
 * Eval capture callbacks
 * ============================================================================ */

typedef struct {
    sbuf_t stdout_buf;
    sbuf_t displays_json;
    int display_count;
    int has_result;
    sbuf_t res_type;
    sbuf_t res_repr;
    int res_is_nil;
    int has_error;
    sbuf_t err_type;
    sbuf_t err_msg;
    sbuf_t err_tb;
} eval_capture_t;

static void cap_init(eval_capture_t *c) {
    memset(c, 0, sizeof(*c));
    sb_init(&c->stdout_buf);
    sb_init(&c->displays_json);
    sb_putc(&c->displays_json, '[');
    sb_init(&c->res_type);
    sb_init(&c->res_repr);
    sb_init(&c->err_type);
    sb_init(&c->err_msg);
    sb_init(&c->err_tb);
}

static void cap_free(eval_capture_t *c) {
    sb_free(&c->stdout_buf);
    sb_free(&c->displays_json);
    sb_free(&c->res_type);
    sb_free(&c->res_repr);
    sb_free(&c->err_type);
    sb_free(&c->err_msg);
    sb_free(&c->err_tb);
}

static void on_stdout(const char *data, size_t len, void *ctx) {
    eval_capture_t *c = (eval_capture_t *)ctx;
    sb_append(&c->stdout_buf, data, len);
}

static void on_display(const char *mime, const char *data, size_t len, void *ctx) {
    eval_capture_t *c = (eval_capture_t *)ctx;
    if (c->display_count > 0) sb_putc(&c->displays_json, ',');
    c->display_count++;
    sb_puts(&c->displays_json, "{\"mime\":");
    sb_json_cstr(&c->displays_json, mime ? mime : "text/plain");
    sb_puts(&c->displays_json, ",\"data\":");
    sb_json_str(&c->displays_json, data ? data : "", len);
    sb_putc(&c->displays_json, '}');
}

static void on_result(const char *type_name, const char *repr, size_t repr_len, int is_nil, void *ctx) {
    eval_capture_t *c = (eval_capture_t *)ctx;
    c->has_result = 1;
    c->res_is_nil = is_nil;
    c->res_type.len = 0;
    if (c->res_type.data) c->res_type.data[0] = '\0';
    sb_puts(&c->res_type, type_name ? type_name : "any");
    c->res_repr.len = 0;
    if (c->res_repr.data) c->res_repr.data[0] = '\0';
    sb_append(&c->res_repr, repr ? repr : "", repr_len);
}

static void on_error(const char *err_type, const char *err_msg, const char *tb, void *ctx) {
    eval_capture_t *c = (eval_capture_t *)ctx;
    c->has_error = 1;
    c->err_type.len = 0;
    if (c->err_type.data) c->err_type.data[0] = '\0';
    sb_puts(&c->err_type, err_type ? err_type : "Error");
    c->err_msg.len = 0;
    if (c->err_msg.data) c->err_msg.data[0] = '\0';
    sb_puts(&c->err_msg, err_msg ? err_msg : "");
    c->err_tb.len = 0;
    if (c->err_tb.data) c->err_tb.data[0] = '\0';
    sb_puts(&c->err_tb, tb ? tb : "");
}

EMSCRIPTEN_KEEPALIVE
const char *mlw_eval(int handle, const char *source_name, const char *code) {
    sbuf_t out;
    sb_init(&out);
    if (handle <= 0 || handle >= MAX_SESSIONS || !g_sessions[handle].active) {
        sb_puts(&out, "{\"ok\":false,\"error\":{\"error_type\":\"KernelError\",\"message\":\"Invalid session handle\",\"traceback\":\"\"}}");
        return ret_take(&out);
    }

    mlk_use_session(g_sessions[handle].compiler, g_sessions[handle].parser);

    eval_capture_t cap;
    cap_init(&cap);
    double t0 = now_ms();
    mlk_eval(
        source_name ? source_name : "<cell>",
        code ? code : "",
        on_stdout,
        on_display,
        on_result,
        on_error,
        &cap
    );
    double dt = now_ms() - t0;
    sb_putc(&cap.displays_json, ']');

    sb_puts(&out, "{\"ok\":");
    sb_puts(&out, cap.has_error ? "false" : "true");
    sb_puts(&out, ",\"stdout\":");
    sb_json_str(&out, cap.stdout_buf.data ? cap.stdout_buf.data : "", cap.stdout_buf.len);
    sb_puts(&out, ",\"displays\":");
    sb_append(&out, cap.displays_json.data, cap.displays_json.len);
    if (cap.has_result && !cap.has_error) {
        sb_puts(&out, ",\"result\":{\"type\":");
        sb_json_cstr(&out, cap.res_type.data);
        sb_puts(&out, ",\"repr\":");
        sb_json_str(&out, cap.res_repr.data ? cap.res_repr.data : "", cap.res_repr.len);
        sb_puts(&out, ",\"is_nil\":");
        sb_puts(&out, cap.res_is_nil ? "true}" : "false}");
    } else {
        sb_puts(&out, ",\"result\":null");
    }
    if (cap.has_error) {
        sb_puts(&out, ",\"error\":{\"error_type\":");
        sb_json_cstr(&out, cap.err_type.data);
        sb_puts(&out, ",\"message\":");
        sb_json_cstr(&out, cap.err_msg.data);
        sb_puts(&out, ",\"traceback\":");
        sb_json_cstr(&out, cap.err_tb.data);
        sb_putc(&out, '}');
    } else {
        sb_puts(&out, ",\"error\":null");
    }
    char num[64];
    snprintf(num, sizeof(num), ",\"duration_ms\":%.3f}", dt);
    sb_puts(&out, num);

    cap_free(&cap);
    return ret_take(&out);
}

/* ============================================================================
 * Tagged JSON <-> Minilang Value Conversion (for /invoke and var sync)
 * ============================================================================ */

static void *tagged_ml_from_decoded(ml_value_t *Decoded, char *err_buf, size_t err_cap) {
    if (!Decoded || Decoded == MLNil) return mlk_val_nil();
    Decoded = ml_deref(Decoded);
    if (!ml_is(Decoded, MLMapT)) {
        /* Plain fallback */
        return (void *)Decoded;
    }
    ml_value_t *TypeVal = ml_map_search(Decoded, ml_cstring("type"));
    if (!TypeVal || !ml_is(ml_deref(TypeVal), MLStringT)) {
        return (void *)Decoded;
    }
    const char *t = ml_string_value(ml_deref(TypeVal));
    ml_value_t *V = ml_map_search(Decoded, ml_cstring("value"));
    if (V) V = ml_deref(V);

    if (strcmp(t, "nil") == 0 || strcmp(t, "null") == 0) {
        return mlk_val_nil();
    } else if (strcmp(t, "boolean") == 0 || strcmp(t, "bool") == 0) {
        int b = (V && ml_is(V, MLBooleanT)) ? ml_boolean_value(V) : 0;
        return mlk_val_bool(b);
    } else if (strcmp(t, "integer") == 0 || strcmp(t, "int") == 0) {
        int64_t iv = 0;
        if (V && ml_is(V, MLIntegerT)) iv = ml_integer_value(V);
        else if (V && ml_is(V, MLRealT)) iv = (int64_t)ml_real_value(V);
        return mlk_val_int(iv);
    } else if (strcmp(t, "real") == 0 || strcmp(t, "float") == 0 || strcmp(t, "number") == 0) {
        double dv = 0.0;
        if (V && ml_is(V, MLRealT)) dv = ml_real_value(V);
        else if (V && ml_is(V, MLIntegerT)) dv = (double)ml_integer_value(V);
        return mlk_val_real(dv);
    } else if (strcmp(t, "string") == 0 || strcmp(t, "str") == 0) {
        if (V && ml_is(V, MLStringT)) {
            return mlk_val_string(ml_string_value(V), ml_string_length(V));
        }
        return mlk_val_string("", 0);
    } else if (strcmp(t, "symbol") == 0 || strcmp(t, "method") == 0) {
        const char *s = (V && ml_is(V, MLStringT)) ? ml_string_value(V) : "";
        return mlk_val_symbol(s);
    } else if (strcmp(t, "bytes") == 0 || strcmp(t, "address") == 0) {
        if (V && ml_is(V, MLStringT)) {
            size_t blen = 0;
            unsigned char *raw = b64_decode(ml_string_value(V), ml_string_length(V), &blen);
            void *res = mlk_val_bytes(raw, blen);
            free(raw);
            return res;
        }
        return mlk_val_bytes(NULL, 0);
    } else if (strcmp(t, "time") == 0) {
        if (V && ml_is(V, MLStringT)) {
            void *res = mlk_val_time_str(ml_string_value(V), ml_string_length(V), err_buf, err_cap);
            return res ? res : mlk_val_nil();
        }
        return mlk_val_nil();
    } else if (strcmp(t, "uuid") == 0) {
        if (V && ml_is(V, MLStringT)) {
            void *res = mlk_val_uuid(ml_string_value(V), ml_string_length(V), err_buf, err_cap);
            return res ? res : mlk_val_nil();
        }
        return mlk_val_nil();
    } else if (strcmp(t, "list") == 0) {
        void *lst = mlk_val_list_new();
        if (V && ml_is(V, MLListT)) {
            ML_LIST_FOREACH(V, Node) {
                void *item = tagged_ml_from_decoded(Node->Value, err_buf, err_cap);
                mlk_val_list_put(lst, item);
            }
        }
        return lst;
    } else if (strcmp(t, "tuple") == 0) {
        size_t n = (V && ml_is(V, MLListT)) ? (size_t)ml_list_length(V) : 0;
        void **items = n > 0 ? (void **)malloc(n * sizeof(void *)) : NULL;
        size_t idx = 0;
        if (V && ml_is(V, MLListT)) {
            ML_LIST_FOREACH(V, Node) {
                items[idx++] = tagged_ml_from_decoded(Node->Value, err_buf, err_cap);
            }
        }
        void *tup = mlk_val_tuple_new(items, n);
        free(items);
        return tup;
    } else if (strcmp(t, "set") == 0) {
        void *s = mlk_val_set_new();
        if (V && ml_is(V, MLListT)) {
            ML_LIST_FOREACH(V, Node) {
                mlk_val_set_insert(s, tagged_ml_from_decoded(Node->Value, err_buf, err_cap));
            }
        }
        return s;
    } else if (strcmp(t, "map") == 0) {
        void *m = mlk_val_map_new();
        if (V && ml_is(V, MLMapT)) {
            ML_MAP_FOREACH(V, Node) {
                ml_value_t *k = ml_deref(Node->Key);
                void *kv = ml_is(k, MLStringT)
                    ? mlk_val_string(ml_string_value(k), ml_string_length(k))
                    : (void *)k;
                void *vv = tagged_ml_from_decoded(Node->Value, err_buf, err_cap);
                mlk_val_map_insert(m, kv, vv);
            }
        } else if (V && ml_is(V, MLListT)) {
            ML_LIST_FOREACH(V, Node) {
                ml_value_t *pair = ml_deref(Node->Value);
                if (ml_is(pair, MLListT) && ml_list_length(pair) >= 2) {
                    void *kv = tagged_ml_from_decoded(ml_list_get(pair, 1), err_buf, err_cap);
                    void *vv = tagged_ml_from_decoded(ml_list_get(pair, 2), err_buf, err_cap);
                    mlk_val_map_insert(m, kv, vv);
                }
            }
        }
        return m;
    }
    return mlk_val_nil();
}

static void on_tagged_cb(const char *data, size_t len, void *ctx) {
    sbuf_t *b = (sbuf_t *)ctx;
    sb_append(b, data, len);
}

static int is_valid_ident(const char *s) {
    if (!s || !*s) return 0;
    if (!(isalpha((unsigned char)s[0]) || s[0] == '_')) return 0;
    for (const char *p = s + 1; *p; ++p) {
        if (!(isalnum((unsigned char)*p) || *p == '_')) return 0;
    }
    return 1;
}

EMSCRIPTEN_KEEPALIVE
const char *mlw_invoke(
    const char *source_name,
    const char *code,
    const char *params_tagged_json,
    const char *args_tagged_json,
    const char *fn_name
) {
    if (!g_initialized) mlw_init("/workspace");

    void *comp = mlk_create_compiler();
    void *parser = mlk_create_parser();
    mlk_use_session(comp, parser);

    char err_buf[256] = {0};

    /* Bind Params map + individual identifier params */
    void *params_map = mlk_val_map_new();
    if (params_tagged_json && *params_tagged_json) {
        ml_value_t *dec = ml_json_decode(params_tagged_json, strlen(params_tagged_json));
        if (dec && !ml_is_error(dec) && ml_is(dec, MLMapT)) {
            ML_MAP_FOREACH(dec, Node) {
                ml_value_t *k = ml_deref(Node->Key);
                if (!ml_is(k, MLStringT)) continue;
                const char *kname = ml_string_value(k);
                void *v = tagged_ml_from_decoded(Node->Value, err_buf, sizeof(err_buf));
                mlk_val_map_insert(params_map, mlk_val_string(kname, strlen(kname)), v);
                if (is_valid_ident(kname)) {
                    mlk_define(kname, v);
                }
            }
        }
    }
    mlk_define("Params", params_map);

    /* Bind Args list */
    void *args_list = mlk_val_list_new();
    void **fn_args = NULL;
    size_t fn_argc = 0;
    if (args_tagged_json && *args_tagged_json) {
        ml_value_t *dec = ml_json_decode(args_tagged_json, strlen(args_tagged_json));
        if (dec && !ml_is_error(dec) && ml_is(dec, MLListT)) {
            fn_argc = (size_t)ml_list_length(dec);
            if (fn_argc > 0) fn_args = (void **)malloc(fn_argc * sizeof(void *));
            size_t idx = 0;
            ML_LIST_FOREACH(dec, Node) {
                void *v = tagged_ml_from_decoded(Node->Value, err_buf, sizeof(err_buf));
                mlk_val_list_put(args_list, v);
                if (fn_args) fn_args[idx++] = v;
            }
        }
    }
    mlk_define("Args", args_list);

    eval_capture_t cap;
    cap_init(&cap);
    double t0 = now_ms();
    mlk_eval(
        source_name ? source_name : "<invoke>",
        code ? code : "",
        on_stdout,
        on_display,
        on_result,
        on_error,
        &cap
    );
    if (!cap.has_error && fn_name && *fn_name) {
        mlk_call_function(
            fn_name,
            fn_args,
            fn_argc,
            on_stdout,
            on_display,
            on_result,
            on_error,
            &cap
        );
    }
    double dt = now_ms() - t0;
    free(fn_args);
    sb_putc(&cap.displays_json, ']');

    sbuf_t tagged_res;
    sb_init(&tagged_res);
    if (!cap.has_error) {
        mlk_last_value_tagged_json(on_tagged_cb, &tagged_res);
    } else {
        sb_puts(&tagged_res, "null");
    }

    sbuf_t out;
    sb_init(&out);
    sb_puts(&out, "{\"ok\":");
    sb_puts(&out, cap.has_error ? "false" : "true");
    sb_puts(&out, ",\"stdout\":");
    sb_json_str(&out, cap.stdout_buf.data ? cap.stdout_buf.data : "", cap.stdout_buf.len);
    sb_puts(&out, ",\"displays\":");
    sb_append(&out, cap.displays_json.data, cap.displays_json.len);
    sb_puts(&out, ",\"result\":");
    sb_append(&out, tagged_res.data ? tagged_res.data : "null", tagged_res.len ? tagged_res.len : 4);
    if (cap.has_error) {
        sb_puts(&out, ",\"error\":{\"error_type\":");
        sb_json_cstr(&out, cap.err_type.data);
        sb_puts(&out, ",\"message\":");
        sb_json_cstr(&out, cap.err_msg.data);
        sb_puts(&out, ",\"traceback\":");
        sb_json_cstr(&out, cap.err_tb.data);
        sb_putc(&out, '}');
    } else {
        sb_puts(&out, ",\"error\":null");
    }
    char num[64];
    snprintf(num, sizeof(num), ",\"duration_ms\":%.3f}", dt);
    sb_puts(&out, num);

    sb_free(&tagged_res);
    cap_free(&cap);
    return ret_take(&out);
}

/* ============================================================================
 * Variable inspection & cross-cell variable sync
 * ============================================================================ */

typedef struct {
    sbuf_t buf;
    int count;
    int user_only;
} var_list_ctx_t;

static void on_var_inspect(const char *name, const char *type_name, const char *preview, int is_user, void *ctx) {
    var_list_ctx_t *vc = (var_list_ctx_t *)ctx;
    if (vc->user_only && !is_user) return;
    if (vc->count > 0) sb_putc(&vc->buf, ',');
    vc->count++;
    sb_puts(&vc->buf, "{\"name\":");
    sb_json_cstr(&vc->buf, name);
    sb_puts(&vc->buf, ",\"type\":");
    sb_json_cstr(&vc->buf, type_name);
    sb_puts(&vc->buf, ",\"preview\":");
    sb_json_cstr(&vc->buf, preview);
    sb_puts(&vc->buf, ",\"is_user\":");
    sb_puts(&vc->buf, is_user ? "true}" : "false}");
}

EMSCRIPTEN_KEEPALIVE
const char *mlw_inspect(int handle) {
    sbuf_t out;
    sb_init(&out);
    if (handle <= 0 || handle >= MAX_SESSIONS || !g_sessions[handle].active) {
        sb_puts(&out, "[]");
        return ret_take(&out);
    }
    mlk_use_session(g_sessions[handle].compiler, g_sessions[handle].parser);
    var_list_ctx_t vc;
    sb_init(&vc.buf);
    vc.count = 0;
    vc.user_only = 0;
    sb_putc(&vc.buf, '[');
    mlk_list_vars(on_var_inspect, &vc);
    sb_putc(&vc.buf, ']');
    sb_free(&out);
    return ret_take(&vc.buf);
}

typedef struct {
    sbuf_t names;
    int count;
} name_collect_t;

static void on_user_var_name(const char *name, const char *type_name, const char *preview, int is_user, void *ctx) {
    (void)type_name; (void)preview;
    if (!is_user) return;
    name_collect_t *nc = (name_collect_t *)ctx;
    if (nc->count > 0) sb_putc(&nc->names, '\n');
    nc->count++;
    sb_puts(&nc->names, name);
}

EMSCRIPTEN_KEEPALIVE
const char *mlw_get_vars(int handle) {
    sbuf_t out;
    sb_init(&out);
    if (handle <= 0 || handle >= MAX_SESSIONS || !g_sessions[handle].active) {
        sb_puts(&out, "{}");
        return ret_take(&out);
    }
    mlk_use_session(g_sessions[handle].compiler, g_sessions[handle].parser);
    name_collect_t nc;
    sb_init(&nc.names);
    nc.count = 0;
    mlk_list_vars(on_user_var_name, &nc);

    sb_putc(&out, '{');
    int first = 1;
    if (nc.names.data && nc.names.len > 0) {
        char *p = nc.names.data;
        while (*p) {
            char *nl = strchr(p, '\n');
            if (nl) *nl = '\0';
            sbuf_t val_buf;
            sb_init(&val_buf);
            if (mlk_get_var_tagged_json(p, on_tagged_cb, &val_buf) && val_buf.len > 0) {
                if (!first) sb_putc(&out, ',');
                first = 0;
                sb_json_cstr(&out, p);
                sb_putc(&out, ':');
                sb_append(&out, val_buf.data, val_buf.len);
            }
            sb_free(&val_buf);
            if (!nl) break;
            p = nl + 1;
        }
    }
    sb_putc(&out, '}');
    sb_free(&nc.names);
    return ret_take(&out);
}

EMSCRIPTEN_KEEPALIVE
int mlw_set_var_tagged(int handle, const char *name, const char *tagged_json) {
    if (handle <= 0 || handle >= MAX_SESSIONS || !g_sessions[handle].active) return -1;
    if (!name || !*name || !tagged_json) return -1;
    mlk_use_session(g_sessions[handle].compiler, g_sessions[handle].parser);
    ml_value_t *dec = ml_json_decode(tagged_json, strlen(tagged_json));
    if (!dec || ml_is_error(dec)) return -1;
    char err_buf[256] = {0};
    void *v = tagged_ml_from_decoded(dec, err_buf, sizeof(err_buf));
    mlk_define(name, v);
    return 0;
}

EMSCRIPTEN_KEEPALIVE
int mlw_set_var_plain_json(int handle, const char *name, const char *plain_json) {
    if (handle <= 0 || handle >= MAX_SESSIONS || !g_sessions[handle].active) return -1;
    if (!name || !*name || !plain_json) return -1;
    mlk_use_session(g_sessions[handle].compiler, g_sessions[handle].parser);
    ml_value_t *dec = ml_json_decode(plain_json, strlen(plain_json));
    if (!dec || ml_is_error(dec)) return -1;
    mlk_define(name, (void *)dec);
    return 0;
}

/* ============================================================================
 * Direct SQLite3 WASM API (Schema, Parameterized Query, Cluster Raw Blobs)
 * ============================================================================ */

static void sb_sqlite_cell_json(sbuf_t *out, sqlite3_stmt *stmt, int col, int raw_blobs) {
    int ctype = sqlite3_column_type(stmt, col);
    switch (ctype) {
        case SQLITE_NULL:
            sb_puts(out, "null");
            break;
        case SQLITE_INTEGER: {
            char buf[32];
            snprintf(buf, sizeof(buf), "%" PRId64, (int64_t)sqlite3_column_int64(stmt, col));
            sb_puts(out, buf);
            break;
        }
        case SQLITE_FLOAT: {
            double d = sqlite3_column_double(stmt, col);
            if (isnan(d) || isinf(d)) {
                sb_puts(out, "null");
            } else {
                char buf[48];
                snprintf(buf, sizeof(buf), "%.17g", d);
                sb_puts(out, buf);
            }
            break;
        }
        case SQLITE_TEXT: {
            const unsigned char *txt = sqlite3_column_text(stmt, col);
            int len = sqlite3_column_bytes(stmt, col);
            sb_json_str(out, txt ? (const char *)txt : "", len > 0 ? (size_t)len : 0);
            break;
        }
        case SQLITE_BLOB: {
            const unsigned char *blob = (const unsigned char *)sqlite3_column_blob(stmt, col);
            int len = sqlite3_column_bytes(stmt, col);
            if (raw_blobs) {
                sb_puts(out, "{\"__blob_b64__\":\"");
                if (blob && len > 0) sb_base64(out, blob, (size_t)len);
                sb_puts(out, "\"}");
            } else {
                char preview[128];
                if (!blob || len <= 0) {
                    snprintf(preview, sizeof(preview), "<blob 0 B>");
                } else {
                    int n = len < 16 ? len : 16;
                    char hex[40];
                    for (int i = 0; i < n; ++i) snprintf(hex + i * 2, 3, "%02x", blob[i]);
                    hex[n * 2] = '\0';
                    snprintf(preview, sizeof(preview), "<blob %d B: %s%s>", len, hex, len > 16 ? "..." : "");
                }
                sb_json_cstr(out, preview);
            }
            break;
        }
        default:
            sb_puts(out, "null");
            break;
    }
}

EMSCRIPTEN_KEEPALIVE
const char *mlw_sqlite_schema(const char *abs_path, const char *rel_path) {
    sbuf_t out;
    sb_init(&out);
    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(abs_path, &db, SQLITE_OPEN_READONLY, NULL);
    if (rc != SQLITE_OK || !db) {
        const char *err = db ? sqlite3_errmsg(db) : "Failed to open SQLite database";
        sb_puts(&out, "{\"error\":");
        sb_json_cstr(&out, err);
        sb_putc(&out, '}');
        if (db) sqlite3_close_v2(db);
        return ret_take(&out);
    }

    sb_puts(&out, "{\"path\":");
    sb_json_cstr(&out, rel_path ? rel_path : abs_path);
    sb_puts(&out, ",\"tables\":[");

    sqlite3_stmt *stmt = NULL;
    const char *q = "SELECT name, type, COALESCE(sql, '') FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name";
    if (sqlite3_prepare_v2(db, q, -1, &stmt, NULL) == SQLITE_OK) {
        int tcount = 0;
        while (sqlite3_step(stmt) == SQLITE_ROW) {
            const char *tname = (const char *)sqlite3_column_text(stmt, 0);
            const char *tkind = (const char *)sqlite3_column_text(stmt, 1);
            const char *tsql = (const char *)sqlite3_column_text(stmt, 2);
            if (!tname) continue;
            if (tcount > 0) sb_putc(&out, ',');
            tcount++;

            /* Row count */
            int64_t row_count = 0;
            char cnt_sql[512];
            snprintf(cnt_sql, sizeof(cnt_sql), "SELECT COUNT(*) FROM \"%s\"", tname);
            sqlite3_stmt *cs = NULL;
            if (sqlite3_prepare_v2(db, cnt_sql, -1, &cs, NULL) == SQLITE_OK) {
                if (sqlite3_step(cs) == SQLITE_ROW) row_count = sqlite3_column_int64(cs, 0);
                sqlite3_finalize(cs);
            }

            sb_puts(&out, "{\"name\":");
            sb_json_cstr(&out, tname);
            sb_puts(&out, ",\"kind\":");
            sb_json_cstr(&out, tkind ? tkind : "table");
            sb_puts(&out, ",\"sql\":");
            sb_json_cstr(&out, tsql ? tsql : "");
            char nbuf[64];
            snprintf(nbuf, sizeof(nbuf), ",\"row_count\":%" PRId64 ",\"columns\":[", row_count);
            sb_puts(&out, nbuf);

            char prag[512];
            snprintf(prag, sizeof(prag), "PRAGMA table_info(\"%s\")", tname);
            sqlite3_stmt *ps = NULL;
            if (sqlite3_prepare_v2(db, prag, -1, &ps, NULL) == SQLITE_OK) {
                int cidx = 0;
                while (sqlite3_step(ps) == SQLITE_ROW) {
                    if (cidx > 0) sb_putc(&out, ',');
                    cidx++;
                    int cid = sqlite3_column_int(ps, 0);
                    const char *cname = (const char *)sqlite3_column_text(ps, 1);
                    const char *ctype = (const char *)sqlite3_column_text(ps, 2);
                    int notnull = sqlite3_column_int(ps, 3);
                    int pk = sqlite3_column_int(ps, 5);
                    char cbuf[64];
                    snprintf(cbuf, sizeof(cbuf), "{\"cid\":%d,\"name\":", cid);
                    sb_puts(&out, cbuf);
                    sb_json_cstr(&out, cname ? cname : "");
                    sb_puts(&out, ",\"col_type\":");
                    sb_json_cstr(&out, ctype ? ctype : "");
                    sb_puts(&out, notnull ? ",\"notnull\":true" : ",\"notnull\":false");
                    sb_puts(&out, pk ? ",\"pk\":true}" : ",\"pk\":false}");
                }
                sqlite3_finalize(ps);
            }
            sb_puts(&out, "]}");
        }
        sqlite3_finalize(stmt);
    }

    sb_puts(&out, "]}");
    sqlite3_close_v2(db);
    return ret_take(&out);
}

static void bind_plain_params(sqlite3_stmt *stmt, ml_value_t *params_map) {
    if (!params_map || !ml_is(params_map, MLMapT)) return;
    ML_MAP_FOREACH(params_map, Node) {
        ml_value_t *k = ml_deref(Node->Key);
        if (!ml_is(k, MLStringT)) continue;
        const char *kname = ml_string_value(k);
        char pname[160];
        const char prefixes[3] = {':', '@', '$'};
        int idx = 0;
        for (int p = 0; p < 3 && idx == 0; ++p) {
            snprintf(pname, sizeof(pname), "%c%s", prefixes[p], kname);
            idx = sqlite3_bind_parameter_index(stmt, pname);
        }
        if (idx <= 0) continue;
        ml_value_t *v = ml_deref(Node->Value);
        if (!v || v == MLNil) {
            sqlite3_bind_null(stmt, idx);
        } else if (ml_is(v, MLBooleanT)) {
            sqlite3_bind_int64(stmt, idx, ml_boolean_value(v) ? 1 : 0);
        } else if (ml_is(v, MLIntegerT)) {
            sqlite3_bind_int64(stmt, idx, ml_integer_value(v));
        } else if (ml_is(v, MLRealT)) {
            sqlite3_bind_double(stmt, idx, ml_real_value(v));
        } else if (ml_is(v, MLStringT)) {
            sqlite3_bind_text(stmt, idx, ml_string_value(v), (int)ml_string_length(v), SQLITE_TRANSIENT);
        } else {
            ml_stringbuffer_t tmp[1] = {ML_STRINGBUFFER_INIT};
            ml_json_encode(tmp, v);
            const char *s = ml_stringbuffer_get_string(tmp);
            sqlite3_bind_text(stmt, idx, s ? s : "", (int)tmp->Length, SQLITE_TRANSIENT);
        }
    }
}

EMSCRIPTEN_KEEPALIVE
const char *mlw_sqlite_query(
    const char *abs_path,
    const char *rel_path,
    const char *sql,
    const char *params_plain_json,
    int limit,
    int readonly,
    int raw_blobs
) {
    sbuf_t out;
    sb_init(&out);
    double t0 = now_ms();

    if (limit <= 0) limit = 500;
    if (limit > 50000) limit = 50000;

    int is_mem = (abs_path && strcmp(abs_path, ":memory:") == 0);
    int flags = readonly && !is_mem
        ? SQLITE_OPEN_READONLY
        : (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);

    sqlite3 *db = NULL;
    int rc = sqlite3_open_v2(abs_path ? abs_path : ":memory:", &db, flags, NULL);
    if (rc != SQLITE_OK || !db) {
        const char *err = db ? sqlite3_errmsg(db) : "Failed to open SQLite database";
        sb_puts(&out, "{\"ok\":false,\"error\":");
        sb_json_cstr(&out, err);
        sb_putc(&out, '}');
        if (db) sqlite3_close_v2(db);
        return ret_take(&out);
    }

    if (readonly) {
        sqlite3_exec(db, "PRAGMA query_only = ON;", NULL, NULL, NULL);
    }

    ml_value_t *params_map = NULL;
    if (params_plain_json && *params_plain_json) {
        ml_value_t *dec = ml_json_decode(params_plain_json, strlen(params_plain_json));
        if (dec && !ml_is_error(dec) && ml_is(dec, MLMapT)) {
            params_map = dec;
        }
    }

    const char *cur = sql ? sql : "";
    sbuf_t cols_json;
    sbuf_t rows_json;
    sb_init(&cols_json);
    sb_init(&rows_json);
    sb_puts(&cols_json, "[]");
    sb_puts(&rows_json, "[]");
    int row_count = 0;
    int truncated = 0;
    int total_changes = 0;
    const char *err_str = NULL;
    char err_copy[512] = {0};

    while (*cur) {
        while (*cur && isspace((unsigned char)*cur)) cur++;
        if (!*cur) break;
        sqlite3_stmt *stmt = NULL;
        const char *tail = NULL;
        rc = sqlite3_prepare_v2(db, cur, -1, &stmt, &tail);
        if (rc != SQLITE_OK) {
            snprintf(err_copy, sizeof(err_copy), "%s", sqlite3_errmsg(db));
            err_str = err_copy;
            if (stmt) sqlite3_finalize(stmt);
            break;
        }
        if (!stmt) {
            if (!tail || tail == cur) break;
            cur = tail;
            continue;
        }

        if (readonly && !sqlite3_stmt_readonly(stmt)) {
            snprintf(err_copy, sizeof(err_copy), "Write statement blocked in read-only mode (enable 'Allow Write' to execute)");
            err_str = err_copy;
            sqlite3_finalize(stmt);
            break;
        }

        bind_plain_params(stmt, params_map);
        int ncols = sqlite3_column_count(stmt);
        if (ncols > 0) {
            cols_json.len = 0;
            rows_json.len = 0;
            row_count = 0;
            truncated = 0;
            sb_putc(&cols_json, '[');
            for (int c = 0; c < ncols; ++c) {
                if (c > 0) sb_putc(&cols_json, ',');
                const char *cname = sqlite3_column_name(stmt, c);
                sb_json_cstr(&cols_json, cname ? cname : "");
            }
            sb_putc(&cols_json, ']');

            sb_putc(&rows_json, '[');
            for (;;) {
                rc = sqlite3_step(stmt);
                if (rc == SQLITE_ROW) {
                    if (row_count >= limit) {
                        truncated = 1;
                        break;
                    }
                    if (row_count > 0) sb_putc(&rows_json, ',');
                    sb_putc(&rows_json, '[');
                    for (int c = 0; c < ncols; ++c) {
                        if (c > 0) sb_putc(&rows_json, ',');
                        sb_sqlite_cell_json(&rows_json, stmt, c, raw_blobs);
                    }
                    sb_putc(&rows_json, ']');
                    row_count++;
                } else if (rc == SQLITE_DONE) {
                    break;
                } else {
                    snprintf(err_copy, sizeof(err_copy), "%s", sqlite3_errmsg(db));
                    err_str = err_copy;
                    break;
                }
            }
            sb_putc(&rows_json, ']');
        } else {
            rc = sqlite3_step(stmt);
            if (rc != SQLITE_DONE && rc != SQLITE_ROW) {
                snprintf(err_copy, sizeof(err_copy), "%s", sqlite3_errmsg(db));
                err_str = err_copy;
            } else {
                total_changes += sqlite3_changes(db);
            }
        }

        sqlite3_finalize(stmt);
        if (err_str) break;
        if (!tail || tail == cur) break;
        cur = tail;
    }

    double dt = now_ms() - t0;
    sqlite3_close_v2(db);

    if (err_str) {
        sb_puts(&out, "{\"ok\":false,\"path\":");
        sb_json_cstr(&out, rel_path ? rel_path : "");
        sb_puts(&out, ",\"error\":");
        sb_json_cstr(&out, err_str);
        char num[64];
        snprintf(num, sizeof(num), ",\"duration_ms\":%.3f}", dt);
        sb_puts(&out, num);
    } else {
        sb_puts(&out, "{\"ok\":true,\"path\":");
        sb_json_cstr(&out, rel_path ? rel_path : "");
        sb_puts(&out, ",\"columns\":");
        sb_append(&out, cols_json.data, cols_json.len);
        sb_puts(&out, ",\"rows\":");
        sb_append(&out, rows_json.data, rows_json.len);
        char num[160];
        snprintf(
            num, sizeof(num),
            ",\"row_count\":%d,\"changes\":%d,\"truncated\":%s,\"duration_ms\":%.3f,\"error\":null}",
            row_count, total_changes, truncated ? "true" : "false", dt
        );
        sb_puts(&out, num);
    }

    sb_free(&cols_json);
    sb_free(&rows_json);
    return ret_take(&out);
}
