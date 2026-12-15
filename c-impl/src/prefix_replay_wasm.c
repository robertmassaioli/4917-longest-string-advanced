#define I4917_PREFIX_REPLAY_WASM 1
#include "../experiments/backtracking-parallel/prefix_r2_combined.c"
#include "4917/prefix_replay_wasm.h"

#include <limits.h>

typedef struct {
    uint64_t prefix_id;
    uint64_t suffix_start;
    unsigned free_suffix_nibbles;
    bool ran;
    bool failed;
    search_result buckets[I4917_MEMORY_SIZE + 1U];
    uint64_t *winner_ids[I4917_MEMORY_SIZE + 1U];
    size_t winner_id_count[I4917_MEMORY_SIZE + 1U];
    size_t winner_id_capacity[I4917_MEMORY_SIZE + 1U];
} i4917_prefix_replay_handle;

static bool append_winner_id(i4917_prefix_replay_handle *handle, unsigned length, uint64_t id) {
    size_t count = handle->winner_id_count[length];
    if (count == handle->winner_id_capacity[length]) {
        size_t capacity =
            handle->winner_id_capacity[length] ? handle->winner_id_capacity[length] * 2U : 16U;
        if (capacity < handle->winner_id_capacity[length] || capacity > SIZE_MAX / sizeof(uint64_t))
            return false;
        uint64_t *next = realloc(handle->winner_ids[length], capacity * sizeof(uint64_t));
        if (next == NULL)
            return false;
        handle->winner_ids[length] = next;
        handle->winner_id_capacity[length] = capacity;
    }
    handle->winner_ids[length][count] = id;
    handle->winner_id_count[length] = count + 1U;
    return true;
}

static bool materialize_family(i4917_prefix_replay_handle *handle,
                               const wasm_winner_family *family) {
    unsigned free_cells[I4917_MEMORY_SIZE];
    unsigned free_count = 0;
    const uint16_t in_length_mask = (uint16_t)((UINT32_C(1) << family->length) - 1U);
    for (unsigned cell = 0; cell < family->length; ++cell) {
        const uint16_t bit = (uint16_t)(UINT16_C(1) << cell);
        if ((in_length_mask & bit) != 0 && (family->assigned & bit) == 0)
            free_cells[free_count++] = cell;
    }

    const uint64_t family_size = power16(free_count);
    for (uint64_t variant = 0; variant < family_size; ++variant) {
        uint64_t values = family->original_values;
        uint64_t digits = variant;
        for (unsigned i = 0; i < free_count; ++i) {
            const unsigned cell = free_cells[i];
            const unsigned value = (unsigned)(digits & UINT64_C(15));
            digits >>= 4U;
            values |= (uint64_t)value << (4U * cell);
        }
        if (!values_have_output_or_store(values, family->length))
            continue;
        const uint64_t id = make_id(values, family->length)
                            << (4U * (I4917_MEMORY_SIZE - family->length));
        if (!append_winner_id(handle, family->length, id))
            return false;
    }
    return true;
}

static int compare_u64(const void *left, const void *right) {
    const uint64_t a = *(const uint64_t *)left;
    const uint64_t b = *(const uint64_t *)right;
    return (a > b) - (a < b);
}

static bool prefix_block_is_valid(uint32_t prefix_id, uint64_t suffix_start,
                                  unsigned free_suffix_nibbles) {
    if (prefix_id >= (UINT32_C(1) << 28U) || free_suffix_nibbles > 9U)
        return false;
    const uint64_t suffix_domain = UINT64_C(1) << 36U;
    const uint64_t block_size = power16(free_suffix_nibbles);
    return suffix_start < suffix_domain && suffix_start % block_size == 0 &&
           block_size <= suffix_domain - suffix_start;
}

static bool solve_effective_length(i4917_prefix_replay_handle *handle, unsigned length) {
    search_result *result = &handle->buckets[length];
    result->best = 0;
    const unsigned fixed_count = I4917_MEMORY_SIZE - handle->free_suffix_nibbles;
    const uint64_t block_start = (handle->prefix_id << 36U) | handle->suffix_start;
    uint8_t fixed_digits[I4917_MEMORY_SIZE] = {0};
    for (unsigned cell = 0; cell < fixed_count; ++cell) {
        const unsigned shift = 4U * (I4917_MEMORY_SIZE - cell - 1U);
        fixed_digits[cell] = (uint8_t)((block_start >> shift) & UINT64_C(15));
    }

    /* Fixed cells beyond this effective length must all be zero. */
    for (unsigned cell = length; cell < fixed_count; ++cell) {
        if (fixed_digits[cell] != 0)
            return true;
    }
    if (length > 1U && length <= fixed_count && fixed_digits[length - 1U] == 0)
        return true;

    const uint16_t in_length_mask = (uint16_t)((UINT32_C(1) << length) - 1U);
    const uint16_t padding_mask = (uint16_t)~in_length_mask;
    const unsigned resolved_fixed_count = fixed_count < length ? fixed_count : length;
    uint16_t fixed_mask = resolved_fixed_count == 16U
                              ? UINT16_MAX
                              : (uint16_t)((UINT32_C(1) << resolved_fixed_count) - 1U);
    uint64_t original_values = 0;
    branch_state base = {0};
    for (unsigned cell = 0; cell < resolved_fixed_count; ++cell) {
        base.machine.memory[cell] = fixed_digits[cell];
        original_values |= (uint64_t)fixed_digits[cell] << (4U * cell);
    }
    base.resolved = (uint16_t)(padding_mask | fixed_mask);

    if (length <= fixed_count) {
        /* This aligned block contributes exactly one ID to this bucket. */
        uint8_t prefix[I4917_MEMORY_SIZE] = {0};
        search_branch(length, in_length_mask, original_values, in_length_mask, base, result, false,
                      prefix, length);
        return !result->winner_storage_failed;
    }

    /* The last significant nibble is still inside the block's free suffix.
       Fix it nonzero, then let the combined prefix-replay search branch over
       earlier unresolved cells. Cells after length are resolved padding. */
    const unsigned last_cell = length - 1U;
    const uint16_t last_bit = (uint16_t)(UINT16_C(1) << last_cell);
    for (unsigned value = 1; value < 16U; ++value) {
        branch_state start = base;
        start.machine.memory[last_cell] = (uint8_t)value;
        start.resolved = (uint16_t)(start.resolved | last_bit);
        uint64_t assigned_values = original_values | ((uint64_t)value << (4U * last_cell));
        uint16_t assigned = (uint16_t)(fixed_mask | last_bit);
        uint8_t prefix[I4917_MEMORY_SIZE] = {0};
        search_branch(length, in_length_mask, assigned_values, assigned, start, result, false,
                      prefix, resolved_fixed_count + 1U);
        if (result->winner_storage_failed)
            return false;
    }
    return true;
}

/* C ABI. `summary` has 16 buckets of 16 uint32 words. Every 64-bit field is
   encoded low word first. Bucket N stores results for effective length N+1:
   halted, cycled, pruned, errors, best score, winner count, first full ID,
   and total IDs represented by the bucket. */
void *i4917_prefix_replay_create(uint32_t prefix_id, uint32_t suffix_start_lo,
                                 uint32_t suffix_start_hi, uint32_t free_suffix_nibbles) {
    const uint64_t suffix_start = ((uint64_t)suffix_start_hi << 32U) | suffix_start_lo;
    if (!prefix_block_is_valid(prefix_id, suffix_start, free_suffix_nibbles))
        return NULL;
    i4917_prefix_replay_handle *handle = calloc(1, sizeof(*handle));
    if (handle == NULL)
        return NULL;
    handle->prefix_id = prefix_id;
    handle->suffix_start = suffix_start;
    handle->free_suffix_nibbles = free_suffix_nibbles;
    return handle;
}

uint32_t i4917_prefix_replay_run(void *opaque) {
    i4917_prefix_replay_handle *handle = opaque;
    if (handle == NULL || handle->ran || handle->failed)
        return 0;
    handle->ran = true;
    for (unsigned length = 1; length <= I4917_MEMORY_SIZE; ++length) {
        active_result = &handle->buckets[length];
        if (!solve_effective_length(handle, length)) {
            handle->failed = true;
            return 0;
        }
        search_result *result = &handle->buckets[length];
        if (length >= 7U && result->best <= 15U) {
            result->winners = 0;
            result->have_first_winner = false;
            clear_winner_families(result);
        }
        for (size_t i = 0; i < result->winner_family_count; ++i) {
            if (!materialize_family(handle, &result->winner_families[i])) {
                handle->failed = true;
                return 0;
            }
        }
        if (handle->winner_id_count[length] != result->winners) {
            /* Buckets hidden by the browser's long-program score threshold
               intentionally report no winners even when low scores tie. */
            handle->failed = true;
            return 0;
        }
        if (handle->winner_id_count[length] > 1U)
            qsort(handle->winner_ids[length], handle->winner_id_count[length], sizeof(uint64_t),
                  compare_u64);
        if (result->have_first_winner)
            result->first_winner <<= 4U * (I4917_MEMORY_SIZE - length);
        clear_winner_families(result);
    }
    active_result = NULL;
    return 1;
}

uint32_t i4917_prefix_replay_summary(const void *opaque, uint32_t *output, uint32_t word_count) {
    const i4917_prefix_replay_handle *handle = opaque;
    if (handle == NULL || !handle->ran || handle->failed || output == NULL ||
        word_count < I4917_MEMORY_SIZE * 16U)
        return 0;
    memset(output, 0, I4917_MEMORY_SIZE * 16U * sizeof(uint32_t));
    for (unsigned length = 1; length <= I4917_MEMORY_SIZE; ++length) {
        const search_result *result = &handle->buckets[length];
        uint32_t *bucket = output + (length - 1U) * 16U;
        const uint64_t total =
            result->halted + result->cycled + result->errors + result->statically_pruned;
        const uint64_t fields[8] = {result->halted,
                                    result->cycled,
                                    result->statically_pruned,
                                    result->errors,
                                    result->best,
                                    result->winners,
                                    result->have_first_winner ? result->first_winner : 0,
                                    total};
        for (unsigned field = 0; field < 8U; ++field) {
            bucket[field * 2U] = (uint32_t)fields[field];
            bucket[field * 2U + 1U] = (uint32_t)(fields[field] >> 32U);
        }
    }
    return 1;
}

uint32_t i4917_prefix_replay_copy_winners(const void *opaque, uint32_t effective_length,
                                          uint32_t offset_lo, uint32_t offset_hi, uint32_t *output,
                                          uint32_t capacity) {
    const i4917_prefix_replay_handle *handle = opaque;
    if (handle == NULL || !handle->ran || handle->failed || output == NULL ||
        effective_length == 0 || effective_length > I4917_MEMORY_SIZE)
        return 0;
    const uint64_t offset = ((uint64_t)offset_hi << 32U) | offset_lo;
    const size_t count = handle->winner_id_count[effective_length];
    if (offset >= count)
        return 0;
    uint64_t available = count - offset;
    if (available > capacity)
        available = capacity;
    for (uint64_t i = 0; i < available; ++i) {
        uint64_t id = handle->winner_ids[effective_length][(size_t)(offset + i)];
        output[2U * i] = (uint32_t)id;
        output[2U * i + 1U] = (uint32_t)(id >> 32U);
    }
    return (uint32_t)available;
}

void i4917_prefix_replay_destroy(void *opaque) {
    i4917_prefix_replay_handle *handle = opaque;
    if (handle == NULL)
        return;
    for (unsigned length = 1; length <= I4917_MEMORY_SIZE; ++length) {
        clear_winner_families(&handle->buckets[length]);
        free(handle->winner_ids[length]);
    }
    free(handle);
}
