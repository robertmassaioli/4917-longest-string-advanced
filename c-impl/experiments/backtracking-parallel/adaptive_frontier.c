#include "4917/machine.h"

#include <inttypes.h>
#include <pthread.h>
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

#define WORKER_COUNT 5U
#define FRONTIER_TARGET (WORKER_COUNT * 5U)
#define FRONTIER_CAPACITY 64U

typedef struct {
    unsigned length;
    uint16_t in_length_mask;
    uint64_t original_values;
    uint16_t assigned;
    branch_state start;
} search_task;

typedef struct {
    branch_state branchpoint;
    uint64_t original_values;
    uint16_t assigned;
    uint8_t missing;
    uint8_t next_value;
} sibling_frame;

typedef struct {
    search_task items[FRONTIER_CAPACITY];
    unsigned head, count, active;
    bool stopping;
    pthread_mutex_t mutex;
    pthread_cond_t changed;
} task_frontier;

static task_frontier frontier = {
    .mutex = PTHREAD_MUTEX_INITIALIZER,
    .changed = PTHREAD_COND_INITIALIZER
};
static _Thread_local search_result *active_result;
static _Thread_local unsigned worker_id;
static search_result worker_results[WORKER_COUNT];

static bool frontier_push(search_task task) {
    pthread_mutex_lock(&frontier.mutex);
    bool pushed = false;
    if (frontier.count < FRONTIER_CAPACITY) {
        unsigned slot = (frontier.head + frontier.count) % FRONTIER_CAPACITY;
        frontier.items[slot] = task;
        ++frontier.count;
        pushed = true;
        pthread_cond_signal(&frontier.changed);
    }
    pthread_mutex_unlock(&frontier.mutex);
    return pushed;
}

/* Raise a shallow task's value siblings only while the shared runnable
   frontier is below its target. Remaining values stay on this worker's DFS
   stack, so tasks are split coarsely first and refined again as supply falls. */
static void expand_frame(sibling_frame *frame, unsigned length,
                         uint16_t in_length_mask) {
    pthread_mutex_lock(&frontier.mutex);
    while (frame->next_value < 16U && frontier.count < FRONTIER_TARGET &&
           frontier.count < FRONTIER_CAPACITY) {
        unsigned value = frame->next_value++;
        uint16_t bit = (uint16_t)(UINT16_C(1) << frame->missing);
        search_task task = {
            .length = length,
            .in_length_mask = in_length_mask,
            .original_values = frame->original_values |
                ((uint64_t)value << (4U * frame->missing)),
            .assigned = (uint16_t)(frame->assigned | bit),
            .start = frame->branchpoint
        };
        task.start.machine.memory[frame->missing] = (uint8_t)value;
        task.start.resolved = (uint16_t)(task.start.resolved | bit);
        unsigned slot = (frontier.head + frontier.count) % FRONTIER_CAPACITY;
        frontier.items[slot] = task;
        ++frontier.count;
        pthread_cond_signal(&frontier.changed);
    }
    pthread_mutex_unlock(&frontier.mutex);
}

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
        const uint8_t operand = state->machine.memory[next];
        const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
        state->machine.pc = state->machine.r0 == 0U ? operand : after_operand;
        break;
    }
    case 15: {
        const uint8_t operand = state->machine.memory[next];
        const uint8_t after_operand = (uint8_t)((pc + 2U) & 15U);
        state->machine.pc = state->machine.r0 != 0U ? operand : after_operand;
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
        }
    } else if (termination == I4917_CYCLE) {
        result->cycled += included;
    } else {
        result->errors += included;
    }
}

static void search_branch(unsigned length, uint16_t in_length_mask,
                          uint64_t original_values, uint16_t assigned,
                          branch_state start, search_result *result);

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
                          branch_state start, search_result *result) {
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
                ++result->decision_points;
                unsigned depth = bit_count(assigned);
                if (depth > result->max_decision_depth)
                    result->max_decision_depth = depth;

                /* Every decision assigns a fresh cell, so at most one frame
                   per memory cell can be active. */
                uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
                stack[stack_size] = (sibling_frame){
                    .branchpoint = state,
                    .original_values = original_values,
                    .assigned = assigned,
                    .missing = missing,
                    .next_value = 1
                };
                expand_frame(&stack[stack_size], length, in_length_mask);
                ++stack_size;

                /* Launch sibling zero now; queued siblings become independent
                   frontier tasks and unqueued siblings remain in this DFS. */
                branch_start = state;
                branch_start.machine.memory[missing] = 0;
                branch_start.resolved = (uint16_t)(branch_start.resolved | bit);
                assigned = (uint16_t)(assigned | bit);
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
                uint16_t bit = (uint16_t)(UINT16_C(1) << frame->missing);
                branch_start = frame->branchpoint;
                branch_start.machine.memory[frame->missing] = (uint8_t)value;
                branch_start.resolved = (uint16_t)(branch_start.resolved | bit);
                original_values = frame->original_values |
                    ((uint64_t)value << (4U * frame->missing));
                assigned = (uint16_t)(frame->assigned | bit);
                ++result->backtracked_regions;
                found_sibling = true;
                break;
            }
            --stack_size;
        }
        if (!found_sibling) return;
    }
}

static bool parse_args(int argc, char **argv, unsigned *length) {
    if (argc != 5 || strcmp(argv[1], "--length") != 0 ||
        strcmp(argv[3], "--threads") != 0 || strcmp(argv[4], "5") != 0 || argv[2][0] == '\0')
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
           "\"algorithm\":\"adaptive-frontier-backtracking-v1\",\"worker_count\":5,\"length\":%u,"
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

static void *worker_main(void *argument) {
    worker_id = (unsigned)(uintptr_t)argument;
    search_result *result = &worker_results[worker_id];
    active_result = result;
    result->best = 1;
    for (;;) {
        pthread_mutex_lock(&frontier.mutex);
        while (frontier.count == 0 && frontier.active != 0)
            pthread_cond_wait(&frontier.changed, &frontier.mutex);
        if (frontier.count == 0 && frontier.active == 0) {
            frontier.stopping = true;
            pthread_cond_broadcast(&frontier.changed);
            pthread_mutex_unlock(&frontier.mutex);
            return NULL;
        }
        search_task task = frontier.items[frontier.head];
        frontier.head = (frontier.head + 1U) % FRONTIER_CAPACITY;
        --frontier.count;
        ++frontier.active;
        pthread_mutex_unlock(&frontier.mutex);

        search_branch(task.length, task.in_length_mask, task.original_values,
                      task.assigned, task.start, result);

        pthread_mutex_lock(&frontier.mutex);
        --frontier.active;
        pthread_cond_broadcast(&frontier.changed);
        pthread_mutex_unlock(&frontier.mutex);
    }
}

int main(int argc, char **argv) {
    unsigned length = 0;
    if (!parse_args(argc, argv, &length)) {
        fprintf(stderr, "usage: %s --length 1..16 --threads 5\n", argv[0]);
        return 2;
    }

    search_result aggregate = {0};
    aggregate.best = 1;
    const uint16_t in_length_mask = (uint16_t)((UINT32_C(1) << length) - 1U);
    const uint16_t padding_mask = (uint16_t)~in_length_mask;
    for (unsigned first = 1; first < 16; ++first) {
        branch_state root = {0};
        root.machine.memory[0] = (uint8_t)first;
        root.resolved = (uint16_t)(padding_mask | UINT16_C(1));
        search_task task = {
            .length = length, .in_length_mask = in_length_mask,
            .original_values = first, .assigned = UINT16_C(1), .start = root
        };
        if (!frontier_push(task)) {
            fprintf(stderr, "initial frontier overflow\n");
            return 2;
        }
    }

    pthread_t workers[WORKER_COUNT];
    clock_t started = clock();
    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        if (pthread_create(&workers[i], NULL, worker_main, (void *)(uintptr_t)i) != 0) {
            fprintf(stderr, "failed to create worker %u\n", i);
            return 2;
        }
    }
    for (unsigned i = 0; i < WORKER_COUNT; ++i) pthread_join(workers[i], NULL);
    double elapsed = (double)(clock() - started) / (double)CLOCKS_PER_SEC;

    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        search_result *r = &worker_results[i];
        aggregate.halted += r->halted; aggregate.cycled += r->cycled;
        aggregate.errors += r->errors; aggregate.statically_pruned += r->statically_pruned;
        aggregate.terminal_families += r->terminal_families;
        aggregate.backtracked_regions += r->backtracked_regions;
        aggregate.decision_points += r->decision_points;
        aggregate.cycle_comparisons += r->cycle_comparisons;
        aggregate.transition_work += r->transition_work;
        if (r->max_decision_depth > aggregate.max_decision_depth)
            aggregate.max_decision_depth = r->max_decision_depth;
        if (r->best > aggregate.best) {
            aggregate.best = r->best; aggregate.winners = r->winners;
            aggregate.first_winner = r->first_winner;
            aggregate.have_first_winner = r->have_first_winner;
        } else if (r->best == aggregate.best) {
            aggregate.winners += r->winners;
            if (r->have_first_winner && (!aggregate.have_first_winner ||
                r->first_winner < aggregate.first_winner)) {
                aggregate.first_winner = r->first_winner;
                aggregate.have_first_winner = true;
            }
        }
    }
    print_result(length, &aggregate, elapsed);
    return 0;
}
