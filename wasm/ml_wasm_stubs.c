#include <gc/gc.h>
#include <uuid/uuid.h>
#include "minilang.h"
#include "ml_macros.h"
#include "ml_types.h"
#include "stringmap.h"

#include <ctype.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

/* ============================================================================
 * GC string helpers
 * ============================================================================ */

char *GC_strdup(const char *s) {
    if (!s) return NULL;
    size_t n = strlen(s) + 1;
    char *copy = (char *)GC_malloc_atomic(n);
    if (copy) memcpy(copy, s, n);
    return copy;
}

/* ============================================================================
 * RFC 4122 UUIDv4 implementation for WebAssembly
 * ============================================================================ */

static uint32_t g_uuid_state = 0x9e3779b9u;

static unsigned char wasm_rand_byte(void) {
#ifdef __EMSCRIPTEN__
    double r = emscripten_random();
    return (unsigned char)((uint32_t)(r * 256.0) & 0xffu);
#else
    g_uuid_state ^= g_uuid_state << 13;
    g_uuid_state ^= g_uuid_state >> 17;
    g_uuid_state ^= g_uuid_state << 5;
    return (unsigned char)(g_uuid_state & 0xffu);
#endif
}

uint32_t arc4random(void) {
    uint32_t b0 = wasm_rand_byte();
    uint32_t b1 = wasm_rand_byte();
    uint32_t b2 = wasm_rand_byte();
    uint32_t b3 = wasm_rand_byte();
    return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
}

void arc4random_buf(void *buf, size_t nbytes) {
    unsigned char *p = (unsigned char *)buf;
    for (size_t i = 0; i < nbytes; ++i) {
        p[i] = wasm_rand_byte();
    }
}

void uuid_generate_random(uuid_t out) {
    for (int i = 0; i < 16; ++i) {
        out[i] = wasm_rand_byte();
    }
    out[6] = (unsigned char)((out[6] & 0x0fu) | 0x40u);
    out[8] = (unsigned char)((out[8] & 0x3fu) | 0x80u);
}

void uuid_generate(uuid_t out) {
    uuid_generate_random(out);
}

static int hex_val(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

int uuid_parse(const char *in, uuid_t uu) {
    if (!in || strlen(in) != 36) return -1;
    int bi = 0;
    for (int i = 0; i < 36; ) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (in[i] != '-') return -1;
            ++i;
            continue;
        }
        int hi = hex_val((unsigned char)in[i]);
        int lo = hex_val((unsigned char)in[i + 1]);
        if (hi < 0 || lo < 0 || bi >= 16) return -1;
        uu[bi++] = (unsigned char)((hi << 4) | lo);
        i += 2;
    }
    return bi == 16 ? 0 : -1;
}

void uuid_unparse_lower(const uuid_t uu, char *out) {
    snprintf(
        out, 37,
        "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
        uu[0], uu[1], uu[2], uu[3], uu[4], uu[5], uu[6], uu[7],
        uu[8], uu[9], uu[10], uu[11], uu[12], uu[13], uu[14], uu[15]
    );
}

void uuid_unparse_upper(const uuid_t uu, char *out) {
    snprintf(
        out, 37,
        "%02X%02X%02X%02X-%02X%02X-%02X%02X-%02X%02X-%02X%02X%02X%02X%02X%02X",
        uu[0], uu[1], uu[2], uu[3], uu[4], uu[5], uu[6], uu[7],
        uu[8], uu[9], uu[10], uu[11], uu[12], uu[13], uu[14], uu[15]
    );
}

void uuid_unparse(const uuid_t uu, char *out) {
    uuid_unparse_lower(uu, out);
}

int uuid_compare(const uuid_t uu1, const uuid_t uu2) {
    return memcmp(uu1, uu2, 16);
}

void uuid_copy(uuid_t dst, const uuid_t src) {
    memcpy(dst, src, 16);
}

void uuid_clear(uuid_t uu) {
    memset(uu, 0, 16);
}

int uuid_is_null(const uuid_t uu) {
    for (int i = 0; i < 16; ++i) {
        if (uu[i] != 0) return 0;
    }
    return 1;
}

int wai_getExecutablePath(char *out, int capacity, int *dirname_length) {
    const char *path = "/workspace/minilang";
    int len = (int)strlen(path);
    if (out && capacity > 0) {
        int n = len < capacity - 1 ? len : capacity - 1;
        memcpy(out, path, (size_t)n);
        out[n] = '\0';
        if (dirname_length) *dirname_length = 10; /* "/workspace" */
    }
    return len;
}

int wai_getModulePath(char *out, int capacity, int *dirname_length) {
    return wai_getExecutablePath(out, capacity, dirname_length);
}

/* ============================================================================
 * Clean Demo-Mode Stubs for Strictly Server-Only Modules
 * ============================================================================ */

static ml_value_t *wasm_disabled_fn(void *Data, int Count, ml_value_t **Args) {
    (void)Count;
    (void)Args;
    const char *msg = (const char *)Data;
    return ml_error("DemoUnavailableError", "%s", msg ? msg : "Unavailable in static WASM demo");
}

void ml_wasm_disabled_modules_init(stringmap_t *Globals) {
    ml_value_t *jobs_err = ml_cfunction(
        (void *)"jobs::* requires native server processes and is disabled in the static WASM demo",
        wasm_disabled_fn
    );
    ml_value_t *JobsMod = ml_module("jobs",
        "start", jobs_err,
        "list", jobs_err,
        "get", jobs_err,
        "wait", jobs_err,
        "stop", jobs_err,
        "clear", jobs_err,
        "progress", jobs_err,
        NULL
    );

    ml_value_t *svc_err = ml_cfunction(
        (void *)"service::* background daemons require the native server and are disabled in the static WASM demo",
        wasm_disabled_fn
    );
    ml_value_t *SvcMod = ml_module("service",
        "start", svc_err,
        "stop", svc_err,
        "list", svc_err,
        "send", svc_err,
        "call", svc_err,
        "on", svc_err,
        "emit", svc_err,
        "recv", svc_err,
        "reply", svc_err,
        NULL
    );

    ml_value_t *ai_err = ml_cfunction(
        (void *)"ai / agy / gemini modules require native CLI or server API keys and are disabled in the static WASM demo",
        wasm_disabled_fn
    );
    ml_value_t *AiMod = ml_module("ai",
        "prompt", ai_err,
        "chat", ai_err,
        "agy", ai_err,
        "gemini", ai_err,
        NULL
    );
    ml_value_t *AgyMod = ml_module("agy",
        "prompt", ai_err,
        "ask", ai_err,
        "chat", ai_err,
        NULL
    );
    ml_value_t *GemMod = ml_module("gemini",
        "prompt", ai_err,
        "ask", ai_err,
        "chat", ai_err,
        "stream", ai_err,
        NULL
    );

    stringmap_insert(Globals, "jobs", JobsMod);
    stringmap_insert(Globals, "service", SvcMod);
    stringmap_insert(Globals, "ai", AiMod);
    stringmap_insert(Globals, "agy", AgyMod);
    stringmap_insert(Globals, "gemini", GemMod);

    ml_externals_default_add("jobs", JobsMod);
    ml_externals_default_add("service", SvcMod);
    ml_externals_default_add("ai", AiMod);
    ml_externals_default_add("agy", AgyMod);
    ml_externals_default_add("gemini", GemMod);
}
