#ifndef I4917_PREFIX_REPLAY_WASM_H
#define I4917_PREFIX_REPLAY_WASM_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* `suffix_start` is a low-36-bit value aligned to 16^free_suffix_nibbles.
   The selected block contains exactly 16^free_suffix_nibbles IDs in the
   specified seven-nibble prefix. `free_suffix_nibbles=9` selects the complete
   prefix range. */
void *i4917_prefix_replay_create(uint32_t prefix_id, uint32_t suffix_start_lo,
                                 uint32_t suffix_start_hi,
                                 uint32_t free_suffix_nibbles);
uint32_t i4917_prefix_replay_run(void *handle);
/* 16 effective-length buckets, 16 uint32 words each. u64 fields are low word
   then high word. Per bucket: halted, cycled, pruned, errors, best score,
   winner count, first full candidate ID, represented ID count. */
uint32_t i4917_prefix_replay_summary(const void *handle, uint32_t *output,
                                     uint32_t word_count);
uint32_t i4917_prefix_replay_copy_winners(const void *handle,
                                          uint32_t effective_length,
                                          uint32_t offset_lo, uint32_t offset_hi,
                                          uint32_t *output_low_high_pairs,
                                          uint32_t capacity);
void i4917_prefix_replay_destroy(void *handle);

#ifdef __cplusplus
}
#endif

#endif
