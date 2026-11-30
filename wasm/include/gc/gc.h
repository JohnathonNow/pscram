#ifndef ML_WASM_GC_H
#define ML_WASM_GC_H

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>

typedef uintptr_t GC_word;
typedef void (*GC_finalization_proc)(void *obj, void *client_data);
typedef void *(*GC_fn_type)(void *client_data);
typedef void (*GC_warn_proc)(char *msg, GC_word arg);

static inline void GC_INIT(void) {}
static inline void GC_disable(void) {}
static inline void GC_gcollect(void) {}
static inline void GC_gcollect_and_unmap(void) {}
static inline void GC_dump(void) {}
static inline void GC_set_max_heap_size(GC_word n) { (void)n; }
static inline void GC_set_pages_executable(int v) { (void)v; }
static inline GC_warn_proc GC_set_warn_proc(GC_warn_proc p) { (void)p; return NULL; }
static inline void GC_add_roots(void *low, void *high) { (void)low; (void)high; }
static inline void GC_remove_roots(void *low, void *high) { (void)low; (void)high; }
static inline void GC_alloc_lock(void) {}
static inline void GC_alloc_unlock(void) {}
static inline void *GC_call_with_alloc_lock(GC_fn_type fn, void *client_data) {
    return fn ? fn(client_data) : NULL;
}

static inline void *GC_malloc(size_t n) {
    return calloc(1, n ? n : 1);
}
static inline void *GC_malloc_atomic(size_t n) {
    return calloc(1, n ? n : 1);
}
static inline void *GC_calloc(size_t nmemb, size_t size) {
    size_t total = nmemb * size;
    return calloc(1, total ? total : 1);
}
static inline void *GC_realloc(void *ptr, size_t n) {
    return realloc(ptr, n ? n : 1);
}
static inline void *GC_memalign(size_t align, size_t n) {
    void *p = NULL;
    if (align < sizeof(void *)) align = sizeof(void *);
    if (posix_memalign(&p, align, n ? n : 1) != 0) return NULL;
    memset(p, 0, n ? n : 1);
    return p;
}
static inline void *GC_base(void *p) { return p; }
static inline size_t GC_size(const void *p) { (void)p; return 0; }
static inline size_t GC_get_heap_size(void) { return 0; }
static inline size_t GC_get_free_bytes(void) { return 0; }
static inline void GC_get_heap_usage_safe(
    GC_word *pheap_size,
    GC_word *pfree_bytes,
    GC_word *punmapped_bytes,
    GC_word *pbytes_since_gc,
    GC_word *ptotal_bytes
) {
    if (pheap_size) *pheap_size = 0;
    if (pfree_bytes) *pfree_bytes = 0;
    if (punmapped_bytes) *punmapped_bytes = 0;
    if (pbytes_since_gc) *pbytes_since_gc = 0;
    if (ptotal_bytes) *ptotal_bytes = 0;
}

static inline void GC_register_finalizer(
    void *obj,
    GC_finalization_proc fn,
    void *cd,
    GC_finalization_proc *ofn,
    void **ocd
) {
    (void)obj; (void)fn; (void)cd;
    if (ofn) *ofn = NULL;
    if (ocd) *ocd = NULL;
}
static inline void GC_register_finalizer_no_order(
    void *obj,
    GC_finalization_proc fn,
    void *cd,
    GC_finalization_proc *ofn,
    void **ocd
) {
    (void)obj; (void)fn; (void)cd;
    if (ofn) *ofn = NULL;
    if (ocd) *ocd = NULL;
}
static inline int GC_general_register_disappearing_link(void **link, const void *obj) {
    (void)link; (void)obj;
    return 0;
}
static inline int GC_unregister_disappearing_link(void **link) {
    (void)link;
    return 0;
}

char *GC_strdup(const char *s);
int GC_vasprintf(char **strp, const char *fmt, va_list ap);
int GC_asprintf(char **strp, const char *fmt, ...);

#define GC_MALLOC(n) GC_malloc(n)
#define GC_MALLOC_ATOMIC(n) GC_malloc_atomic(n)
#define GC_MALLOC_UNCOLLECTABLE(n) GC_malloc(n)
#define GC_MALLOC_ATOMIC_UNCOLLECTABLE(n) GC_malloc_atomic(n)
#define GC_REALLOC(p, n) GC_realloc((p), (n))
#define GC_FREE(p) free(p)

#endif
