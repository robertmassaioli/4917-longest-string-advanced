#include "4917/machine.h"

#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct {
    i4917_state machine;
    uint16_t resolved;
} branch_state;

typedef struct {
    uint64_t halted, cycled, errors, winners, statically_pruned;
    uint64_t terminal_families, backtracked_regions;
    uint64_t decision_points, cycle_comparisons, transition_work;
    uint64_t best, first_winner;
    unsigned max_decision_depth;
    bool have_first_winner;
} search_result;

typedef enum { STEP_OK, STEP_HALTED, STEP_NEEDS_VALUE, STEP_ERROR } step_status;

/* The first prototype is intentionally single-threaded. Keep instrumentation
   local to this command; parallel workers will need per-worker counters. */
static search_result *active_result;

static unsigned bit_count(uint16_t value) {
    unsigned count = 0;
    while (value != 0) {
        count += value & 1U;
        value = (uint16_t)(value >> 1U);
    }
    return count;
}

/* Search families always have at least the initial cell assigned, so no
   exponent above 15 is needed (including for length-16 searches). */
static const uint64_t powers16[16] = {
    UINT64_C(1), UINT64_C(16), UINT64_C(256), UINT64_C(4096),
    UINT64_C(65536), UINT64_C(1048576), UINT64_C(16777216),
    UINT64_C(268435456), UINT64_C(4294967296), UINT64_C(68719476736),
    UINT64_C(1099511627776), UINT64_C(17592186044416),
    UINT64_C(281474976710656), UINT64_C(4503599627370496),
    UINT64_C(72057594037927936), UINT64_C(1152921504606846976)
};

static const uint64_t powers13[16] = {
    UINT64_C(1), UINT64_C(13), UINT64_C(169), UINT64_C(2197),
    UINT64_C(28561), UINT64_C(371293), UINT64_C(4826809),
    UINT64_C(62748517), UINT64_C(815730721), UINT64_C(10604499373),
    UINT64_C(137858491849), UINT64_C(1792160394037),
    UINT64_C(23298085122481), UINT64_C(302875106592253),
    UINT64_C(3937376385699289), UINT64_C(51185893014090757)
};

static uint64_t make_id(uint64_t original_values, unsigned length) {
    uint64_t id = 0;
    for (unsigned cell = 0; cell < length; ++cell)
        id = (id << 4U) | ((original_values >> (4U * cell)) & UINT64_C(15));
    return id;
}

static bool is_static_opcode(unsigned opcode) {
    return opcode == 8U || opcode == 11U || opcode == 12U;
}

static bool same_branch_state(const branch_state *left, const branch_state *right,
                              search_result *result) {
    ++result->cycle_comparisons;
    return left->resolved == right->resolved && left->machine.pc == right->machine.pc &&
           left->machine.r0 == right->machine.r0 && left->machine.r1 == right->machine.r1 &&
           memcmp(left->machine.memory, right->machine.memory, I4917_MEMORY_SIZE) == 0;
}

static bool next_unresolved_read(const branch_state *state, uint8_t *cell) {
    const uint8_t pc = state->machine.pc;
    const uint8_t next = (uint8_t)((pc + 1U) & 15U);
    const uint16_t pc_bit = (uint16_t)(UINT16_C(1) << pc);
    if ((state->resolved & pc_bit) == 0) {
        *cell = pc;
        return true;
    }

    const uint8_t opcode = state->machine.memory[pc];
    if (opcode < 8U) return false;

    const uint16_t next_bit = (uint16_t)(UINT16_C(1) << next);
    if ((state->resolved & next_bit) == 0) {
        *cell = next;
        return true;
    }

    if (opcode == 9U || opcode == 10U) {
        const uint8_t address = state->machine.memory[next];
        const uint16_t address_bit = (uint16_t)(UINT16_C(1) << address);
        if ((state->resolved & address_bit) == 0) {
            *cell = address;
            return true;
        }
    }
    return false;
}

/* One deterministic transition. The first write to an unresolved destination
   resolves runtime memory without assigning that cell's original nibble. */
static step_status known_step(branch_state *state, uint8_t *missing) {
    if (next_unresolved_read(state, missing)) return STEP_NEEDS_VALUE;
    const uint8_t pc = state->machine.pc;
    const uint8_t opcode = state->machine.memory[pc];
    const uint8_t next = (uint8_t)((pc + 1U) & 15U);
    const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
    const uint8_t operand = opcode >= 8U ? state->machine.memory[next] : 0U;
    const uint8_t target = opcode == 9U || opcode == 10U
        ? state->machine.memory[operand] : 0U;
    if (opcode == 11U || opcode == 12U) {
        const uint8_t destination = operand;
        state->resolved = (uint16_t)(state->resolved | (uint16_t)(UINT16_C(1) << destination));
    }
    ++active_result->transition_work;
    switch (opcode) {
    case 0:
        state->machine.pc = next;
        return STEP_HALTED;
    case 1:
        state->machine.r0 = (uint8_t)((state->machine.r0 + state->machine.r1) & 15U);
        state->machine.pc = next;
        break;
    case 2:
        state->machine.r0 = (uint8_t)((state->machine.r0 + 16U - state->machine.r1) & 15U);
        state->machine.pc = next;
        break;
    case 3:
        state->machine.r0 = (uint8_t)((state->machine.r0 + 1U) & 15U);
        state->machine.pc = next;
        break;
    case 4:
        state->machine.r1 = (uint8_t)((state->machine.r1 + 1U) & 15U);
        state->machine.pc = next;
        break;
    case 5:
        state->machine.r0 = (uint8_t)((state->machine.r0 - 1U) & 15U);
        state->machine.pc = next;
        break;
    case 6:
        state->machine.r1 = (uint8_t)((state->machine.r1 - 1U) & 15U);
        state->machine.pc = next;
        break;
    case 7:
        state->machine.pc = next;
        break;
    case 8: {
        const uint64_t characters = operand < 10U ? 1U : 2U;
        if (state->machine.output_characters > UINT64_MAX - characters)
            return STEP_ERROR;
        state->machine.output_characters += characters;
        state->machine.pc = after_operand;
        break;
    }
    case 9:
        state->machine.r0 = target;
        state->machine.pc = after_operand;
        break;
    case 10:
        state->machine.r1 = target;
        state->machine.pc = after_operand;
        break;
    case 11:
        state->machine.memory[operand] = state->machine.r0;
        state->machine.pc = after_operand;
        break;
    case 12:
        state->machine.memory[operand] = state->machine.r1;
        state->machine.pc = after_operand;
        break;
    case 13:
        state->machine.pc = operand;
        break;
    case 14:
        state->machine.pc = state->machine.r0 == 0U ? operand : after_operand;
        break;
    case 15:
        state->machine.pc = state->machine.r0 != 0U ? operand : after_operand;
        break;
    default:
        return STEP_ERROR;
    }
    return STEP_OK;
}

static void add_class(search_result *result, uint64_t original_values, unsigned length,
                      uint16_t in_length_mask, uint16_t assigned,
                      unsigned assigned_count, bool has_static_opcode,
                      i4917_termination termination, uint64_t output_characters) {
    uint64_t id = make_id(original_values, length);
    unsigned free_count = length - assigned_count;
    uint64_t class_size = powers16[free_count];
    uint64_t pruned = has_static_opcode ? 0 : powers13[free_count];
    uint64_t included = class_size - pruned;
    uint64_t class_first_id = id;
    if (!has_static_opcode && included != 0) {
        /* Free initial nibbles may contain a static OUTPUT/STORE even though
           they were never read. The smallest included ID puts 8 in the
           rightmost free cell and leaves every earlier free cell zero. */
        for (unsigned cell = length; cell > 0; --cell) {
            unsigned index = cell - 1U;
            uint16_t bit = (uint16_t)(UINT16_C(1) << index);
            if ((in_length_mask & bit) != 0 && (assigned & bit) == 0) {
                unsigned shift = 4U * (length - index - 1U);
                class_first_id |= UINT64_C(8) << shift;
                break;
            }
        }
    }
    result->statically_pruned += pruned;

    if (termination == I4917_HALTED) {
        result->halted += included;
        if (output_characters > result->best) {
            result->best = output_characters;
            result->winners = included;
            result->first_winner = class_first_id;
            result->have_first_winner = included != 0;
        } else if (output_characters == result->best && included != 0) {
            result->winners += included;
            if (!result->have_first_winner || class_first_id < result->first_winner) {
                result->first_winner = class_first_id;
                result->have_first_winner = true;
            }
        }
    } else if (termination == I4917_CYCLE) {
        result->cycled += included;
    } else {
        result->errors += included;
    }
}

/* Floyd's detector only follows deterministic transitions. If either pointer
   reaches an unset read, replay from the segment start to find the earliest
   branch point in execution order. Output is ignored during speculative steps,
   as it is not part of cycle identity. */
static bool find_cycle(branch_state start, uint64_t *prefix_out, uint64_t *period_out,
                       search_result *result) {
    branch_state tortoise = start;
    branch_state hare = start;
    tortoise.machine.output_characters = 0;
    hare.machine.output_characters = 0;
    uint8_t missing = 0;
    for (;;) {
        if (known_step(&tortoise, &missing) != STEP_OK) return false;
        if (known_step(&hare, &missing) != STEP_OK) return false;
        if (known_step(&hare, &missing) != STEP_OK) return false;
        if (same_branch_state(&tortoise, &hare, result)) break;
    }

    uint64_t prefix = 0;
    tortoise = start;
    tortoise.machine.output_characters = 0;
    while (!same_branch_state(&tortoise, &hare, result)) {
        if (known_step(&tortoise, &missing) != STEP_OK ||
            known_step(&hare, &missing) != STEP_OK || prefix == UINT64_MAX)
            return false;
        ++prefix;
    }

    uint64_t period = 1;
    hare = tortoise;
    if (known_step(&hare, &missing) != STEP_OK) return false;
    while (!same_branch_state(&tortoise, &hare, result)) {
        if (known_step(&hare, &missing) != STEP_OK || period == UINT64_MAX)
            return false;
        ++period;
    }
    *prefix_out = prefix;
    *period_out = period;
    return true;
}

static void search_branch(unsigned length, uint16_t in_length_mask,
                          uint64_t original_values, uint16_t assigned,
                          unsigned assigned_count, bool has_static_opcode,
                          branch_state start, search_result *result);

static void close_branch(unsigned length, uint16_t in_length_mask,
                         uint64_t original_values, uint16_t assigned,
                         unsigned assigned_count, bool has_static_opcode,
                         branch_state state, i4917_termination termination,
                         search_result *result) {
    add_class(result, original_values, length, in_length_mask, assigned,
              assigned_count, has_static_opcode, termination,
              state.machine.output_characters);
    ++result->terminal_families;
}

static void search_branch(unsigned length, uint16_t in_length_mask,
                          uint64_t original_values, uint16_t assigned,
                          unsigned assigned_count, bool has_static_opcode,
                          branch_state start, search_result *result) {
    if (assigned_count == length && !has_static_opcode) {
        /* A complete candidate is statically rejected regardless of execution. */
        ++result->statically_pruned;
        ++result->terminal_families;
        return;
    }
    uint64_t prefix = 0, period = 0;
    if (find_cycle(start, &prefix, &period, result)) {
        /* Replay through the first repeated state to preserve output-overflow
           behavior from the canonical evaluator. */
        if (prefix <= UINT64_MAX - period) {
            uint64_t limit = prefix + period;
            branch_state replay = start;
            bool completed = false;
            uint8_t missing = 0;
            for (uint64_t step = 0; step < limit; ++step) {
                step_status status = known_step(&replay, &missing);
                if (status == STEP_NEEDS_VALUE) {
                    ++result->decision_points;
                    unsigned depth = bit_count(assigned);
                    if (depth > result->max_decision_depth)
                        result->max_decision_depth = depth;
                    uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
                    for (unsigned value = 0; value < 16; ++value) {
                        branch_state child = replay;
                        child.machine.memory[missing] = (uint8_t)value;
                        child.resolved = (uint16_t)(child.resolved | bit);
                        uint64_t child_values = original_values |
                            ((uint64_t)value << (4U * missing));
                        ++result->backtracked_regions;
                        search_branch(length, in_length_mask, child_values,
                                      (uint16_t)(assigned | bit), assigned_count + 1U,
                                      has_static_opcode || is_static_opcode(value),
                                      child, result);
                    }
                    return;
                }
                if (status == STEP_ERROR) {
                    close_branch(length, in_length_mask, original_values, assigned,
                                 assigned_count, has_static_opcode, replay,
                                 I4917_RUN_ERROR, result);
                    completed = true;
                    break;
                }
                if (status == STEP_HALTED) {
                    close_branch(length, in_length_mask, original_values, assigned,
                                 assigned_count, has_static_opcode, replay,
                                 I4917_HALTED, result);
                    completed = true;
                    break;
                }
            }
            if (!completed) {
                close_branch(length, in_length_mask, original_values, assigned,
                             assigned_count, has_static_opcode, replay,
                             I4917_CYCLE, result);
                return;
            }
            return;
        }
    }

    /* Either a new initial nibble is needed, or execution halts/errors before
       any repeated state. This sequential pass finds the first such event. */
    branch_state state = start;
    uint8_t missing = 0;
    for (;;) {
        step_status status = known_step(&state, &missing);
        if (status == STEP_NEEDS_VALUE) {
            ++result->decision_points;
            unsigned depth = bit_count(assigned);
            if (depth > result->max_decision_depth)
                result->max_decision_depth = depth;
            uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
            for (unsigned value = 0; value < 16; ++value) {
                branch_state child = state;
                child.machine.memory[missing] = (uint8_t)value;
                child.resolved = (uint16_t)(child.resolved | bit);
                uint64_t child_values = original_values |
                    ((uint64_t)value << (4U * missing));
                ++result->backtracked_regions;
                search_branch(length, in_length_mask, child_values,
                              (uint16_t)(assigned | bit), assigned_count + 1U,
                              has_static_opcode || is_static_opcode(value), child, result);
            }
            return;
        }
        if (status == STEP_ERROR) {
            close_branch(length, in_length_mask, original_values, assigned,
                         assigned_count, has_static_opcode, state,
                         I4917_RUN_ERROR, result);
            return;
        }
        if (status == STEP_HALTED) {
            close_branch(length, in_length_mask, original_values, assigned,
                         assigned_count, has_static_opcode, state,
                         I4917_HALTED, result);
            return;
        }
    }
}

static bool parse_length(int argc, char **argv, unsigned *length) {
    if (argc != 3 || strcmp(argv[1], "--length") != 0 || argv[2][0] == '\0')
        return false;
    char *end = NULL;
    unsigned long parsed = strtoul(argv[2], &end, 10);
    if (*end != '\0' || parsed < 1 || parsed > I4917_MEMORY_SIZE) return false;
    *length = (unsigned)parsed;
    return true;
}

static void print_result(unsigned length, const search_result *result,
                         double elapsed_cpu_seconds) {
    uint64_t skipped_prefix = powers16[length - 1U];
    uint64_t searched = UINT64_C(15) * skipped_prefix;
    char search_space[32];
    if (length == I4917_MEMORY_SIZE)
        (void)snprintf(search_space, sizeof(search_space), "18446744073709551616");
    else
        (void)snprintf(search_space, sizeof(search_space), "%" PRIu64, powers16[length]);

    printf("{\"schema\":\"4917-search-v2\","
           "\"algorithm\":\"demand-driven-backtracking-v1\",\"length\":%u,"
           "\"candidate_count\":\"%" PRIu64 "\",\"search_space_count\":\"%s\","
           "\"skipped_candidate_count\":\"%" PRIu64 "\","
           "\"statically_pruned\":\"%" PRIu64 "\","
           "\"halted\":\"%" PRIu64 "\",\"cycled\":\"%" PRIu64 "\","
           "\"errors\":\"%" PRIu64 "\",\"exhaustive\":%s,"
           "\"best_output_characters\":\"%" PRIu64 "\","
           "\"winner_count\":\"%" PRIu64 "\",\"first_winner\":[",
           length, searched - result->statically_pruned, search_space,
           skipped_prefix + result->statically_pruned, result->statically_pruned,
           result->halted, result->cycled, result->errors,
           result->errors == 0 ? "true" : "false", result->best, result->winners);

    for (unsigned cell = 0; cell < length; ++cell) {
        unsigned shift = 4U * (length - cell - 1U);
        unsigned nibble = result->have_first_winner
            ? (unsigned)((result->first_winner >> shift) & UINT64_C(15)) : 0;
        printf("%s%u", cell == 0 ? "" : ",", nibble);
    }
    printf("],\"terminal_families\":\"%" PRIu64
           "\",\"backtracked_regions\":\"%" PRIu64
           "\",\"decision_points\":\"%" PRIu64
           "\",\"max_decision_depth\":%u,\"cycle_comparisons\":\"%" PRIu64
           "\",\"transition_work\":\"%" PRIu64
           "\",\"elapsed_cpu_seconds\":%.6f}\n",
           result->terminal_families, result->backtracked_regions, result->decision_points,
           result->max_decision_depth, result->cycle_comparisons,
           result->transition_work, elapsed_cpu_seconds);
}

int main(int argc, char **argv) {
    unsigned length = 0;
    if (!parse_length(argc, argv, &length)) {
        fprintf(stderr, "usage: %s --length 1..16\n", argv[0]);
        return 2;
    }

    search_result result = {0};
    active_result = &result;
    result.best = 1;
    clock_t started = clock();
    const uint16_t in_length_mask = (uint16_t)((UINT32_C(1) << length) - 1U);
    const uint16_t padding_mask = (uint16_t)~in_length_mask;
    for (unsigned first = 1; first < 16; ++first) {
        branch_state root = {0};
        root.machine.memory[0] = (uint8_t)first;
        root.resolved = (uint16_t)(padding_mask | UINT16_C(1));
        search_branch(length, in_length_mask, first, UINT16_C(1), 1U,
                      is_static_opcode(first), root, &result);
    }
    double elapsed = (double)(clock() - started) / (double)CLOCKS_PER_SEC;
    print_result(length, &result, elapsed);
    return 0;
}
