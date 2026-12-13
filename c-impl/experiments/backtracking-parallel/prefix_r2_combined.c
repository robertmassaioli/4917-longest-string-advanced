#include "4917/machine.h"

#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef I4917_PREFIX_REPLAY_WASM
#include <pthread.h>
#endif
#include <time.h>

typedef struct {
    i4917_state machine;
    uint16_t resolved;
} branch_state;

typedef struct {
#ifdef I4917_PREFIX_REPLAY_WASM
    uint64_t original_values;
    uint16_t assigned;
    uint8_t length;
} wasm_winner_family;
#endif

typedef struct {
    uint64_t halted, cycled, errors, winners, statically_pruned;
    uint64_t terminal_families, backtracked_regions;
    uint64_t decision_points, cycle_comparisons, transition_work;
    uint64_t best, first_winner;
    unsigned max_decision_depth;
    bool have_first_winner;
#ifdef I4917_PREFIX_REPLAY_WASM
    wasm_winner_family *winner_families;
    size_t winner_family_count;
    size_t winner_family_capacity;
    bool winner_storage_failed;
#endif
} search_result;

typedef enum { STEP_OK, STEP_HALTED, STEP_NEEDS_VALUE, STEP_ERROR } step_status;

/* Each worker keeps its instrumentation private; replay also uses a temporary
   per-thread result so reconstruction work does not inflate subtree counters. */
#ifdef I4917_PREFIX_REPLAY_WASM
static search_result *active_result;
#else
static _Thread_local search_result *active_result;
#endif

#define WORKER_COUNT 12U
#define TASK_PREFIX_DECISIONS 3U

#ifndef I4917_PREFIX_REPLAY_WASM
typedef struct {
    uint8_t count;
    uint8_t values[I4917_MEMORY_SIZE];
} replay_task;

typedef struct {
    replay_task *items;
    size_t count, capacity;
} task_list;

static task_list pending_tasks;
static size_t next_task;
static pthread_mutex_t queue_mutex = PTHREAD_MUTEX_INITIALIZER;

static void enqueue_task(const uint8_t *prefix, unsigned count) {
    if (pending_tasks.count == pending_tasks.capacity) {
        size_t capacity = pending_tasks.capacity ? pending_tasks.capacity * 2U : 256U;
        replay_task *items = realloc(pending_tasks.items, capacity * sizeof(*items));
        if (items == NULL) abort();
        pending_tasks.items = items;
        pending_tasks.capacity = capacity;
    }
    replay_task *task = &pending_tasks.items[pending_tasks.count++];
    task->count = (uint8_t)count;
    memcpy(task->values, prefix, count);
}
#else
/* The assigned-prefix WASM entry point never uses frontier tasks. */
static void enqueue_task(const uint8_t *prefix, unsigned count) {
    (void)prefix;
    (void)count;
}
#endif

static unsigned bit_count(uint16_t value) {
    unsigned count = 0;
    while (value != 0) {
        count += value & 1U;
        value = (uint16_t)(value >> 1U);
    }
    return count;
}

static uint64_t power16(unsigned exponent) {
    return UINT64_C(1) << (4U * exponent);
}

static uint64_t power13(unsigned exponent) {
    uint64_t value = 1;
    for (unsigned i = 0; i < exponent; ++i) value *= 13;
    return value;
}

static uint64_t make_id(uint64_t original_values, unsigned length) {
    uint64_t id = 0;
    for (unsigned cell = 0; cell < length; ++cell)
        id = (id << 4U) | ((original_values >> (4U * cell)) & UINT64_C(15));
    return id;
}

/* original_values stores cell zero in its least significant nibble, so scan
   it directly for static pruning. This avoids reversing every terminal
   family's ID when the family cannot affect winner accounting. */
static bool values_have_output_or_store(uint64_t original_values, unsigned length) {
    for (unsigned cell = 0; cell < length; ++cell) {
        unsigned opcode = (unsigned)((original_values >> (4U * cell)) & UINT64_C(15));
        if (opcode == 8U || opcode == 11U || opcode == 12U) return true;
    }
    return false;
}

static bool assigned_values_have_output_or_store(uint64_t original_values,
                                                  uint16_t assigned,
                                                  unsigned length) {
    for (unsigned cell = 0; cell < length; ++cell) {
        uint16_t bit = (uint16_t)(UINT16_C(1) << cell);
        if ((assigned & bit) == 0) continue;
        unsigned opcode = (unsigned)((original_values >> (4U * cell)) & UINT64_C(15));
        if (opcode == 8U || opcode == 11U || opcode == 12U) return true;
    }
    return false;
}

/* At the final original-nibble decision, 13 assignments can be counted as
   statically pruned without interpreting them when prior original assignments
   contain no OUTPUT/STORE. Always inspect original assignments: STORE may
   have changed runtime memory by the time this decision is reached. */
static bool can_prune_final_decision(uint64_t original_values, uint16_t assigned,
                                     unsigned length, uint8_t missing) {
    uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
    uint16_t in_length_mask = (uint16_t)((UINT32_C(1) << length) - 1U);
    return (assigned & bit) == 0 &&
           bit_count((uint16_t)(in_length_mask & (uint16_t)~assigned)) == 1U &&
           !assigned_values_have_output_or_store(original_values, assigned, length);
}

static bool same_branch_state(const branch_state *left, const branch_state *right,
                              search_result *result) {
    ++result->cycle_comparisons;
    return left->resolved == right->resolved && left->machine.pc == right->machine.pc &&
           left->machine.r0 == right->machine.r0 && left->machine.r1 == right->machine.r1 &&
           memcmp(left->machine.memory, right->machine.memory, I4917_MEMORY_SIZE) == 0;
}

#ifdef I4917_PREFIX_REPLAY_WASM
static void clear_winner_families(search_result *result) {
    free(result->winner_families);
    result->winner_families = NULL;
    result->winner_family_count = 0;
    result->winner_family_capacity = 0;
}

static bool append_winner_family(search_result *result, uint64_t original_values,
                                 uint16_t assigned, unsigned length) {
    if (result->winner_family_count == result->winner_family_capacity) {
        size_t next_capacity = result->winner_family_capacity
            ? result->winner_family_capacity * 2U : 16U;
        if (next_capacity < result->winner_family_capacity ||
            next_capacity > SIZE_MAX / sizeof(*result->winner_families))
            return false;
        wasm_winner_family *next = realloc(result->winner_families,
                                           next_capacity * sizeof(*next));
        if (next == NULL) return false;
        result->winner_families = next;
        result->winner_family_capacity = next_capacity;
    }
    result->winner_families[result->winner_family_count++] = (wasm_winner_family){
        .original_values = original_values,
        .assigned = assigned,
        .length = (uint8_t)length
    };
    return true;
}
#endif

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
    /* A conditional branch whose condition is false does not consume its
       operand. Leave that original cell unresolved until some later read or
       write actually depends on it. */
    if ((opcode == 14U && state->machine.r0 != 0U) ||
        (opcode == 15U && state->machine.r0 == 0U))
        return false;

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
        const uint8_t operand = state->machine.memory[next];
        const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
        const uint64_t characters = operand < 10U ? 1U : 2U;
        if (state->machine.output_characters > UINT64_MAX - characters)
            return STEP_ERROR;
        state->machine.output_characters += characters;
        state->machine.pc = after_operand;
        break;
    }
    case 9: {
        const uint8_t operand = state->machine.memory[next];
        const uint8_t target = state->machine.memory[operand];
        state->machine.r0 = target;
        state->machine.pc = (uint8_t)((pc + 2U) & 15U);
        break;
    }
    case 10: {
        const uint8_t operand = state->machine.memory[next];
        const uint8_t target = state->machine.memory[operand];
        state->machine.r1 = target;
        state->machine.pc = (uint8_t)((pc + 2U) & 15U);
        break;
    }
    case 11: {
        const uint8_t operand = state->machine.memory[next];
        const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
        state->resolved = (uint16_t)(state->resolved | (uint16_t)(UINT16_C(1) << operand));
        state->machine.memory[operand] = state->machine.r0;
        state->machine.pc = after_operand;
        break;
    }
    case 12: {
        const uint8_t operand = state->machine.memory[next];
        const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
        state->resolved = (uint16_t)(state->resolved | (uint16_t)(UINT16_C(1) << operand));
        state->machine.memory[operand] = state->machine.r1;
        state->machine.pc = after_operand;
        break;
    }
    case 13:
        state->machine.pc = state->machine.memory[next];
        break;
    case 14: {
        const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
        if (state->machine.r0 == 0U)
            state->machine.pc = state->machine.memory[next];
        else
            state->machine.pc = after_operand;
        break;
    }
    case 15: {
        const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
        if (state->machine.r0 != 0U)
            state->machine.pc = state->machine.memory[next];
        else
            state->machine.pc = after_operand;
        break;
    }
    default:
        return STEP_ERROR;
    }
    return STEP_OK;
}

static void add_class(search_result *result, uint64_t original_values, unsigned length,
                      uint16_t in_length_mask, uint16_t assigned,
                      unsigned free_count, i4917_termination termination,
                      uint64_t output_characters) {
    uint64_t class_size = power16(free_count);
    bool has_static_opcode = values_have_output_or_store(original_values, length);
    uint64_t pruned = has_static_opcode ? 0 : power13(free_count);
    uint64_t included = class_size - pruned;
    result->statically_pruned += pruned;

    if (termination == I4917_HALTED) {
        result->halted += included;
        if (output_characters > result->best ||
            (output_characters == result->best && included != 0)) {
            bool new_best = output_characters > result->best;
            uint64_t class_first_id = make_id(original_values, length);
            if (included != 0 && !has_static_opcode) {
                /* Free initial nibbles may contain a static OUTPUT/STORE even
                   though they were never read. The smallest included ID puts
                   8 in the rightmost free cell and leaves earlier ones zero. */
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
            if (output_characters > result->best) {
                result->best = output_characters;
                result->winners = included;
                result->first_winner = class_first_id;
                result->have_first_winner = included != 0;
            } else {
                result->winners += included;
                if (!result->have_first_winner || class_first_id < result->first_winner) {
                    result->first_winner = class_first_id;
                    result->have_first_winner = true;
                }
            }
#ifdef I4917_PREFIX_REPLAY_WASM
            if (included != 0) {
                if (new_best) clear_winner_families(result);
                if (!append_winner_family(result, original_values, assigned, length))
                    result->winner_storage_failed = true;
            }
#endif
        }
    } else if (termination == I4917_CYCLE) {
        result->cycled += included;
    } else {
        result->errors += included;
    }
}

static void search_branch(unsigned length, uint16_t in_length_mask,
                          uint64_t original_values, uint16_t assigned,
                          branch_state start, search_result *result,
                          bool split_frontier, uint8_t *prefix, unsigned prefix_count);

static void close_branch(unsigned length, uint16_t in_length_mask,
                         uint64_t original_values, uint16_t assigned,
                         branch_state state, i4917_termination termination,
                         search_result *result) {
    unsigned free_count = bit_count((uint16_t)(in_length_mask & (uint16_t)~assigned));
    add_class(result, original_values, length, in_length_mask, assigned, free_count, termination,
              state.machine.output_characters);
    ++result->terminal_families;
}

/* Output is intentionally absent from cycle identity. If the real transition
   reports output overflow before Brent's checkpoint meets the current state,
   replay only that exceptional path to preserve the canonical first-repeat
   boundary: overflow before the first repeat is an error; otherwise it is a
   cycle. This path is unreachable for ordinary search lengths. */
static i4917_termination overflow_termination(branch_state start,
                                               search_result *result) {
    branch_state tortoise = start;
    branch_state hare = start;
    tortoise.machine.output_characters = 0;
    hare.machine.output_characters = 0;
    uint8_t missing = 0;
    for (;;) {
        if (known_step(&tortoise, &missing) != STEP_OK ||
            known_step(&hare, &missing) != STEP_OK ||
            known_step(&hare, &missing) != STEP_OK)
            return I4917_RUN_ERROR;
        if (same_branch_state(&tortoise, &hare, result)) break;
    }

    uint64_t prefix = 0;
    tortoise = start;
    tortoise.machine.output_characters = 0;
    while (!same_branch_state(&tortoise, &hare, result)) {
        if (known_step(&tortoise, &missing) != STEP_OK ||
            known_step(&hare, &missing) != STEP_OK || prefix == UINT64_MAX)
            return I4917_RUN_ERROR;
        ++prefix;
    }
    uint64_t period = 1;
    hare = tortoise;
    if (known_step(&hare, &missing) != STEP_OK) return I4917_RUN_ERROR;
    while (!same_branch_state(&tortoise, &hare, result)) {
        if (known_step(&hare, &missing) != STEP_OK || period == UINT64_MAX)
            return I4917_RUN_ERROR;
        ++period;
    }
    if (prefix > UINT64_MAX - period) return I4917_RUN_ERROR;

    branch_state replay = start;
    for (uint64_t step = 0; step < prefix + period; ++step) {
        if (known_step(&replay, &missing) != STEP_OK) return I4917_RUN_ERROR;
    }
    return I4917_CYCLE;
}

static void search_branch(unsigned length, uint16_t in_length_mask,
                          uint64_t original_values, uint16_t assigned,
                          branch_state start, search_result *result,
                          bool split_frontier, uint8_t *prefix, unsigned prefix_count) {
    typedef struct {
        branch_state branchpoint;
        uint64_t original_values;
        uint16_t assigned;
        uint8_t missing;
        uint8_t next_value;
        bool final_decision_prune;
        unsigned prefix_count;
    } sibling_frame;
    sibling_frame stack[I4917_MEMORY_SIZE];
    unsigned stack_size = 0;
    branch_state branch_start = start;

    /* Brent's online detector advances the real execution exactly once. Each
       child starts with a fresh checkpoint, and known_step checks for
       unresolved reads before the next transition, so the first read in
       execution order is always the branch point. Cycle identity deliberately
       omits output_characters, matching the canonical evaluator. The explicit
       stack replaces recursive calls; each frame retains the branchpoint so
       siblings always start from identical memory, including after STORE. */
    for (;;) {
        branch_state state = branch_start;
        branch_state checkpoint = branch_start;
        uint64_t power = 1;
        uint64_t distance = 0;
        uint8_t missing = 0;
        bool spawned_child = false;

        for (;;) {
            step_status status = known_step(&state, &missing);
            if (status == STEP_NEEDS_VALUE) {
                if (split_frontier && bit_count(assigned) >= TASK_PREFIX_DECISIONS) {
                    enqueue_task(prefix, prefix_count);
                    break;
                }
                ++result->decision_points;
                unsigned depth = bit_count(assigned);
                if (depth > result->max_decision_depth)
                    result->max_decision_depth = depth;

                /* Every decision assigns a fresh cell, so at most one frame
                   per memory cell can be active. */
                uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
                bool final_decision_prune = can_prune_final_decision(
                    original_values, assigned, length, missing);
                stack[stack_size++] = (sibling_frame){
                    .branchpoint = state,
                    .original_values = original_values,
                    .assigned = assigned,
                    .missing = missing,
                    .next_value = final_decision_prune ? 11U : 1U,
                    .final_decision_prune = final_decision_prune,
                    .prefix_count = prefix_count
                };

                /* Launch the first sibling now; final-decision pruning keeps
                   only original opcodes 8, 11, and 12. */
                branch_start = state;
                unsigned first_value = final_decision_prune ? 8U : 0U;
                if (final_decision_prune) result->statically_pruned += 13U;
                branch_start.machine.memory[missing] = (uint8_t)first_value;
                branch_start.resolved = (uint16_t)(branch_start.resolved | bit);
                assigned = (uint16_t)(assigned | bit);
                original_values |= (uint64_t)first_value << (4U * missing);
                prefix[prefix_count++] = (uint8_t)first_value;
                ++result->backtracked_regions;
                spawned_child = true;
                break;
            }
            if (status == STEP_ERROR) {
                close_branch(length, in_length_mask, original_values, assigned,
                             state, overflow_termination(branch_start, result), result);
                break;
            }
            if (status == STEP_HALTED) {
                close_branch(length, in_length_mask, original_values, assigned,
                             state, I4917_HALTED, result);
                break;
            }

            ++distance;
            if (same_branch_state(&checkpoint, &state, result)) {
                close_branch(length, in_length_mask, original_values, assigned,
                             state, I4917_CYCLE, result);
                break;
            }
            if (distance == power) {
                checkpoint = state;
                power = power <= UINT64_MAX / 2U ? power * 2U : UINT64_MAX;
                distance = 0;
            }
        }

        if (spawned_child) continue;

        /* The current path terminated. Resume the nearest frame with an
           unlaunched sibling, restoring all machine state before assigning
           that sibling's original nibble. */
        bool found_sibling = false;
        while (stack_size != 0) {
            sibling_frame *frame = &stack[stack_size - 1U];
            if (frame->next_value < 16U) {
                unsigned value = frame->next_value++;
                if (frame->final_decision_prune && value != 11U && value != 12U)
                    continue;
                uint16_t bit = (uint16_t)(UINT16_C(1) << frame->missing);
                branch_start = frame->branchpoint;
                branch_start.machine.memory[frame->missing] = (uint8_t)value;
                branch_start.resolved = (uint16_t)(branch_start.resolved | bit);
                original_values = frame->original_values |
                    ((uint64_t)value << (4U * frame->missing));
                assigned = (uint16_t)(frame->assigned | bit);
                prefix_count = frame->prefix_count;
                prefix[prefix_count++] = (uint8_t)value;
                ++result->backtracked_regions;
                found_sibling = true;
                break;
            }
            --stack_size;
        }
        if (!found_sibling) return;
    }
}

/* Replay from the root through exactly one dynamically encountered read at a
   time. Each replay segment starts with a fresh Brent checkpoint, just as a
   child does in search_branch; prefix slots therefore describe decision
   order, never fixed memory addresses. */
#ifndef I4917_PREFIX_REPLAY_WASM
static bool replay_until_read(branch_state start, branch_state *at_read) {
    branch_state state = start;
    branch_state checkpoint = start;
    uint64_t power = 1, distance = 0;
    uint8_t missing = 0;
    for (;;) {
        step_status status = known_step(&state, &missing);
        if (status == STEP_NEEDS_VALUE) {
            *at_read = state;
            return true;
        }
        if (status != STEP_OK) return false;
        ++distance;
        if (same_branch_state(&checkpoint, &state, active_result)) return false;
        if (distance == power) {
            checkpoint = state;
            power = power <= UINT64_MAX / 2U ? power * 2U : UINT64_MAX;
            distance = 0;
        }
    }
}

typedef struct {
    unsigned length;
    uint16_t in_length_mask;
    search_result result;
} worker_context;

static void *worker_main(void *opaque) {
    worker_context *context = opaque;
    active_result = &context->result;
    for (;;) {
        pthread_mutex_lock(&queue_mutex);
        size_t index = next_task++;
        pthread_mutex_unlock(&queue_mutex);
        if (index >= pending_tasks.count) break;

        const replay_task *task = &pending_tasks.items[index];
        branch_state state = {0};
        uint16_t padding_mask = (uint16_t)~context->in_length_mask;
        state.machine.memory[0] = task->values[0];
        state.resolved = (uint16_t)(padding_mask | UINT16_C(1));
        uint64_t original_values = task->values[0];
        uint16_t assigned = UINT16_C(1);
        search_result replay_counters = {0};
        search_result *saved_result = active_result;
        active_result = &replay_counters;
        bool valid = true;
        for (unsigned i = 1; i < task->count; ++i) {
            branch_state at_read;
            if (!replay_until_read(state, &at_read)) {
                valid = false;
                break;
            }
            uint8_t missing = 0;
            (void)next_unresolved_read(&at_read, &missing);
            uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
            unsigned value = task->values[i];
            state = at_read;
            state.machine.memory[missing] = (uint8_t)value;
            state.resolved = (uint16_t)(state.resolved | bit);
            assigned = (uint16_t)(assigned | bit);
            original_values |= (uint64_t)value << (4U * missing);
        }
        active_result = saved_result;
        if (!valid) abort();
        uint8_t prefix[I4917_MEMORY_SIZE];
        memcpy(prefix, task->values, task->count);
        search_branch(context->length, context->in_length_mask, original_values,
                      assigned, state, &context->result, false,
                      prefix, task->count);
    }
    return NULL;
}

static void merge_results(search_result *into, const search_result *from) {
    into->halted += from->halted;
    into->cycled += from->cycled;
    into->errors += from->errors;
    into->statically_pruned += from->statically_pruned;
    into->terminal_families += from->terminal_families;
    into->backtracked_regions += from->backtracked_regions;
    into->decision_points += from->decision_points;
    into->cycle_comparisons += from->cycle_comparisons;
    into->transition_work += from->transition_work;
    if (from->max_decision_depth > into->max_decision_depth)
        into->max_decision_depth = from->max_decision_depth;
    if (from->best > into->best) {
        into->best = from->best;
        into->winners = from->winners;
        into->first_winner = from->first_winner;
        into->have_first_winner = from->have_first_winner;
    } else if (from->best == into->best) {
        into->winners += from->winners;
        if (from->have_first_winner &&
            (!into->have_first_winner || from->first_winner < into->first_winner)) {
            into->first_winner = from->first_winner;
            into->have_first_winner = true;
        }
    }
}

static bool parse_length(int argc, char **argv, unsigned *length) {
    if (argc != 5 || strcmp(argv[1], "--length") != 0 || argv[2][0] == '\0' ||
        strcmp(argv[3], "--threads") != 0 || strcmp(argv[4], "12") != 0)
        return false;
    char *end = NULL;
    unsigned long parsed = strtoul(argv[2], &end, 10);
    if (*end != '\0' || parsed < 1 || parsed > I4917_MEMORY_SIZE) return false;
    *length = (unsigned)parsed;
    return true;
}

static void print_result(unsigned length, const search_result *result,
                         double elapsed_cpu_seconds) {
    uint64_t skipped_prefix = power16(length - 1U);
    uint64_t searched = UINT64_C(15) * skipped_prefix;
    char search_space[32];
    if (length == I4917_MEMORY_SIZE)
        (void)snprintf(search_space, sizeof(search_space), "18446744073709551616");
    else
        (void)snprintf(search_space, sizeof(search_space), "%" PRIu64, power16(length));

    printf("{\"schema\":\"4917-search-v2\","
           "\"algorithm\":\"prefix-replay-parallel-v1\",\"length\":%u,"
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
        fprintf(stderr, "usage: %s --length 1..16 --threads 12\n", argv[0]);
        return 2;
    }

    search_result result = {0};
    result.best = 1;
    active_result = &result;
    clock_t started = clock();
    const uint16_t in_length_mask = (uint16_t)((UINT32_C(1) << length) - 1U);
    const uint16_t padding_mask = (uint16_t)~in_length_mask;
    for (unsigned first = 1; first < 16; ++first) {
        branch_state root = {0};
        root.machine.memory[0] = (uint8_t)first;
        root.resolved = (uint16_t)(padding_mask | UINT16_C(1));
        uint8_t prefix[I4917_MEMORY_SIZE] = {(uint8_t)first};
        search_branch(length, in_length_mask, first, UINT16_C(1), root, &result,
                      true, prefix, 1U);
    }
    worker_context contexts[WORKER_COUNT] = {0};
    pthread_t workers[WORKER_COUNT];
    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        contexts[i].length = length;
        contexts[i].in_length_mask = in_length_mask;
        contexts[i].result.best = 1;
        if (pthread_create(&workers[i], NULL, worker_main, &contexts[i]) != 0) abort();
    }
    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        if (pthread_join(workers[i], NULL) != 0) abort();
        merge_results(&result, &contexts[i].result);
    }
    free(pending_tasks.items);
    double elapsed = (double)(clock() - started) / (double)CLOCKS_PER_SEC;
    print_result(length, &result, elapsed);
    return 0;
}
#endif
