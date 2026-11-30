#ifndef ML_CONFIG_H
#define ML_CONFIG_H

#include <stddef.h>
#include <stdint.h>

uint32_t arc4random(void);
void arc4random_buf(void *buf, size_t nbytes);

#endif
