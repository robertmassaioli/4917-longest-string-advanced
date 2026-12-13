#include "4917/machine.h"

#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <pthread.h>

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

typedef struct {
    unsigned length;
    uint16_t in_length_mask;
    uint64_t original_values;
    uint16_t assigned;
    branch_state start;
} search_task;

#define WORKER_COUNT 5U
#define QUEUE_CAPACITY 64U
static search_task task_queue[QUEUE_CAPACITY];
static unsigned queue_head, queue_count, active_workers;
static bool queue_done;
static pthread_mutex_t queue_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t queue_changed = PTHREAD_COND_INITIALIZER;
static search_result worker_results[WORKER_COUNT];
static _Thread_local search_result *active_result;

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

/* Fill only currently idle worker slots. The queue plus active workers is
   bounded to the five-worker frontier after the initial roots drain. */
static unsigned enqueue_siblings(unsigned length, uint16_t in_length_mask,
                                 uint64_t original_values, uint16_t assigned,
                                 branch_state branchpoint, uint8_t missing,
                                 unsigned first_value, unsigned end_value) {
    pthread_mutex_lock(&queue_mutex);
    unsigned occupied = active_workers + queue_count;
    unsigned capacity = occupied < WORKER_COUNT ? WORKER_COUNT - occupied : 0U;
    unsigned count = end_value - first_value;
    if (count > capacity) count = capacity;
    for (unsigned offset = 0; offset < count; ++offset) {
        unsigned value = first_value + offset;
        uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
        search_task task = {
            .length = length,
            .in_length_mask = in_length_mask,
            .original_values = original_values |
                ((uint64_t)value << (4U * missing)),
            .assigned = (uint16_t)(assigned | bit),
            .start = branchpoint
        };
        task.start.machine.memory[missing] = (uint8_t)value;
        task.start.resolved = (uint16_t)(task.start.resolved | bit);
        unsigned tail = (queue_head + queue_count) % QUEUE_CAPACITY;
        task_queue[tail] = task;
        ++queue_count;
    }
    if (count != 0) pthread_cond_broadcast(&queue_changed);
    pthread_mutex_unlock(&queue_mutex);
    return count;
}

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
    typedef struct {
        branch_state branchpoint;
        uint64_t original_values;
        uint16_t assigned;
        uint8_t missing;
        uint8_t next_value;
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
                ++result->decision_points;
                unsigned depth = bit_count(assigned);
                if (depth > result->max_decision_depth)
                    result->max_decision_depth = depth;

                /* Every decision assigns a fresh cell, so at most one frame
                   per memory cell can be active. */
                uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
                unsigned queued = enqueue_siblings(length, in_length_mask,
                    original_values, assigned, state, missing, 1U, 16U);
                result->backtracked_regions += queued;
                stack[stack_size++] = (sibling_frame){
                    .branchpoint = state,
                    .original_values = original_values,
                    .assigned = assigned,
                    .missing = missing,
                    .next_value = (uint8_t)(1U + queued)
                };

                /* Launch child zero now; queued siblings have independent
                   branch state and every remaining value stays in this DFS. */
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

static bool parse_args(int argc, char **argv, unsigned *length, unsigned *threads) {
    bool have_length = false, have_threads = false;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--length") == 0 && i + 1 < argc) {
            char *end = NULL;
            unsigned long value = strtoul(argv[++i], &end, 10);
            if (*end != '\0' || value < 1 || value > I4917_MEMORY_SIZE) return false;
            *length = (unsigned)value;
            have_length = true;
        } else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc) {
            char *end = NULL;
            unsigned long value = strtoul(argv[++i], &end, 10);
            if (*end != '\0' || value != WORKER_COUNT) return false;
            *threads = (unsigned)value;
            have_threads = true;
        } else return false;
    }
    return have_length && have_threads;
}

static void *worker_main(void *argument) {
    unsigned index = (unsigned)(uintptr_t)argument;
    active_result = &worker_results[index];
    for (;;) {
        pthread_mutex_lock(&queue_mutex);
        while (queue_count == 0 && !queue_done)
            pthread_cond_wait(&queue_changed, &queue_mutex);
        if (queue_done) {
            pthread_mutex_unlock(&queue_mutex);
            return NULL;
        }
        search_task task = task_queue[queue_head];
        queue_head = (queue_head + 1U) % QUEUE_CAPACITY;
        --queue_count;
        ++active_workers;
        pthread_mutex_unlock(&queue_mutex);

        search_branch(task.length, task.in_length_mask, task.original_values,
                      task.assigned, task.start, active_result);

        pthread_mutex_lock(&queue_mutex);
        --active_workers;
        if (queue_count == 0 && active_workers == 0) {
            queue_done = true;
            pthread_cond_broadcast(&queue_changed);
        } else {
            pthread_cond_broadcast(&queue_changed);
        }
        pthread_mutex_unlock(&queue_mutex);
    }
}

static void print_result(unsigned length, const search_result *result,
                         double elapsed_cpu_seconds, double elapsed_wall_seconds) {
    uint64_t skipped_prefix = power16(length - 1U);
    uint64_t searched = UINT64_C(15) * skipped_prefix;
    char search_space[32];
    if (length == I4917_MEMORY_SIZE)
        (void)snprintf(search_space, sizeof(search_space), "18446744073709551616");
    else
        (void)snprintf(search_space, sizeof(search_space), "%" PRIu64, power16(length));

    printf("{\"schema\":\"4917-search-v2\","
           "\"algorithm\":\"global-queue-dynamic-v1\",\"length\":%u,\"threads\":%u,"
           "\"candidate_count\":\"%" PRIu64 "\",\"search_space_count\":\"%s\","
           "\"skipped_candidate_count\":\"%" PRIu64 "\","
           "\"statically_pruned\":\"%" PRIu64 "\","
           "\"halted\":\"%" PRIu64 "\",\"cycled\":\"%" PRIu64 "\","
           "\"errors\":\"%" PRIu64 "\",\"exhaustive\":%s,"
           "\"best_output_characters\":\"%" PRIu64 "\","
           "\"winner_count\":\"%" PRIu64 "\",\"first_winner\":[",
           length, WORKER_COUNT, searched - result->statically_pruned, search_space,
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
           "\",\"elapsed_cpu_seconds\":%.6f,\"elapsed_wall_seconds\":%.6f}\n",
           result->terminal_families, result->backtracked_regions, result->decision_points,
           result->max_decision_depth, result->cycle_comparisons,
           result->transition_work, elapsed_cpu_seconds, elapsed_wall_seconds);
}

int main(int argc, char **argv) {
    unsigned length = 0, threads = 0;
    if (!parse_args(argc, argv, &length, &threads)) {
        fprintf(stderr, "usage: %s --length 1..16 --threads 5\n", argv[0]);
        return 2;
    }

    uint16_t in_length_mask = (uint16_t)((UINT32_C(1) << length) - 1U);
    uint16_t padding_mask = (uint16_t)~in_length_mask;
    for (unsigned i = 0; i < WORKER_COUNT; ++i) worker_results[i].best = 1;
    /* Seed the ordered, nonzero first-cell assignments. Later work is split
       dynamically at unresolved reads, including decisions inside these roots. */
    for (unsigned first = 1; first < 16; ++first) {
        branch_state root = {0};
        root.machine.memory[0] = (uint8_t)first;
        root.resolved = (uint16_t)(padding_mask | UINT16_C(1));
        search_task task = { length, in_length_mask, first, UINT16_C(1), root };
        unsigned tail = (queue_head + queue_count) % QUEUE_CAPACITY;
        task_queue[tail] = task;
        ++queue_count;
    }

    pthread_t workers[WORKER_COUNT];
    struct timespec wall_start, wall_end;
    clock_gettime(CLOCK_MONOTONIC, &wall_start);
    clock_t cpu_start = clock();
    unsigned created = 0;
    for (; created < threads; ++created) {
        if (pthread_create(&workers[created], NULL, worker_main,
                           (void *)(uintptr_t)created) != 0) break;
    }
    if (created != threads) {
        pthread_mutex_lock(&queue_mutex);
        queue_done = true;
        pthread_cond_broadcast(&queue_changed);
        pthread_mutex_unlock(&queue_mutex);
        for (unsigned i = 0; i < created; ++i) pthread_join(workers[i], NULL);
        fputs("failed to create five search workers\n", stderr);
        return 2;
    }
    for (unsigned i = 0; i < threads; ++i) pthread_join(workers[i], NULL);
    clock_t cpu_end = clock();
    clock_gettime(CLOCK_MONOTONIC, &wall_end);

    search_result total = { .best = 1 };
    for (unsigned i = 0; i < threads; ++i) {
        search_result *r = &worker_results[i];
#define ADD(field) total.field += r->field
        ADD(halted); ADD(cycled); ADD(errors); ADD(statically_pruned);
        ADD(terminal_families); ADD(backtracked_regions); ADD(decision_points);
        ADD(cycle_comparisons); ADD(transition_work);
#undef ADD
        if (r->max_decision_depth > total.max_decision_depth)
            total.max_decision_depth = r->max_decision_depth;
        if (r->best > total.best) {
            total.best = r->best;
            total.winners = r->winners;
            total.first_winner = r->first_winner;
            total.have_first_winner = r->have_first_winner;
        } else if (r->best == total.best) {
            if (total.have_first_winner && r->have_first_winner)
                total.winners += r->winners;
            else if (r->have_first_winner) {
                total.winners += r->winners;
                total.first_winner = r->first_winner;
                total.have_first_winner = true;
            }
            if (r->have_first_winner && r->first_winner < total.first_winner)
                total.first_winner = r->first_winner;
        }
    }
    if (total.best == 1 && total.winners == 0) total.have_first_winner = false;
    double cpu_elapsed = (double)(cpu_end - cpu_start) / (double)CLOCKS_PER_SEC;
    double wall_elapsed = (double)(wall_end.tv_sec - wall_start.tv_sec) +
        (double)(wall_end.tv_nsec - wall_start.tv_nsec) / 1000000000.0;
    print_result(length, &total, cpu_elapsed, wall_elapsed);
    return 0;
}
