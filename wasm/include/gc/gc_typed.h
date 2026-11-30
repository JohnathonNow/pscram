#ifndef ML_WASM_GC_TYPED_H
#define ML_WASM_GC_TYPED_H

#include <gc/gc.h>

typedef GC_word GC_descr;

#define GC_WORDSZ (8 * sizeof(GC_word))
#define GC_BITMAP_SIZE(t) ((sizeof(t) / sizeof(GC_word) + GC_WORDSZ - 1) / GC_WORDSZ)
#define GC_set_bit(bm, index) ((bm)[(index) / GC_WORDSZ] |= ((GC_word)1 << ((index) % GC_WORDSZ)))
#define GC_get_bit(bm, index) (((bm)[(index) / GC_WORDSZ] >> ((index) % GC_WORDSZ)) & 1)
#define GC_WORD_OFFSET(t, f) (offsetof(t, f) / sizeof(GC_word))
#define GC_WORD_LEN(t) (sizeof(t) / sizeof(GC_word))

static inline GC_descr GC_make_descriptor(const GC_word *bm, size_t len) {
    (void)bm;
    (void)len;
    return 0;
}

static inline void *GC_malloc_explicitly_typed(size_t lb, GC_descr d) {
    (void)d;
    return GC_malloc(lb);
}

#define GC_MALLOC_EXPLICITLY_TYPED(lb, d) GC_malloc_explicitly_typed((lb), (d))

#endif
