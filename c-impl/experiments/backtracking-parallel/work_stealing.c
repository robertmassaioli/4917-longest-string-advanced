#include "4917/machine.h"

#include <inttypes.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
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

typedef struct {
    branch_state state;
    uint64_t original_values;
    uint16_t assigned;
} branch_task;

typedef struct {
    branch_task *items;
    size_t head;
    size_t size;
    size_t capacity;
    pthread_mutex_t mutex;
} task_deque;

typedef struct {
    task_deque deque;
    search_result result;
    unsigned index;
} worker_context;

static worker_context workers[WORKER_COUNT];
static _Atomic uint64_t outstanding_tasks;
static _Atomic bool allocation_failed;
static _Thread_local search_result *active_result;
static unsigned search_length;
static uint16_t search_mask;

static void close_branch(unsigned length, uint16_t in_length_mask,
                         uint64_t original_values, uint16_t assigned,
                         branch_state state, i4917_termination termination,
                         search_result *result);
static i4917_termination overflow_termination(branch_state start,
                                               search_result *result);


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

static bool deque_resize(task_deque *deque, size_t capacity) {
    branch_task *items = (branch_task *)malloc(capacity * sizeof(*items));
    if (items == NULL) return false;
    for (size_t i = 0; i < deque->size; ++i)
        items[i] = deque->items[(deque->head + i) % deque->capacity];
    free(deque->items);
    deque->items = items;
    deque->head = 0;
    deque->capacity = capacity;
    return true;
}

static bool deque_push(task_deque *deque, branch_task task) {
    pthread_mutex_lock(&deque->mutex);
    if (deque->size == deque->capacity) {
        size_t next = deque->capacity == 0 ? 64U : deque->capacity * 2U;
        if (next < deque->capacity || !deque_resize(deque, next)) {
            pthread_mutex_unlock(&deque->mutex);
            atomic_store_explicit(&allocation_failed, true, memory_order_relaxed);
            return false;
        }
    }
    size_t tail = (deque->head + deque->size) % deque->capacity;
    deque->items[tail] = task;
    ++deque->size;
    pthread_mutex_unlock(&deque->mutex);
    return true;
}

/* Owners pop the newest task; thieves take the oldest task. */
static bool deque_pop(task_deque *deque, bool steal, branch_task *task) {
    pthread_mutex_lock(&deque->mutex);
    if (deque->size == 0) {
        pthread_mutex_unlock(&deque->mutex);
        return false;
    }
    if (steal) {
        *task = deque->items[deque->head];
        deque->head = (deque->head + 1U) % deque->capacity;
    } else {
        size_t tail = (deque->head + deque->size - 1U) % deque->capacity;
        *task = deque->items[tail];
    }
    --deque->size;
    pthread_mutex_unlock(&deque->mutex);
    return true;
}

static bool take_task(worker_context *worker, branch_task *task) {
    if (deque_pop(&worker->deque, false, task)) return true;
    for (unsigned offset = 1; offset < WORKER_COUNT; ++offset) {
        unsigned peer = (worker->index + offset) % WORKER_COUNT;
        if (deque_pop(&workers[peer].deque, true, task)) return true;
    }
    return false;
}

static void process_task(branch_task task, worker_context *worker,
                         unsigned length, uint16_t in_length_mask) {
    search_result *result = &worker->result;
    uint64_t original_values = task.original_values;
    uint16_t assigned = task.assigned;
    branch_state branch_start = task.state;

    /* Each task starts at a complete branch point and gets a fresh Brent
       checkpoint. A decision follows value zero locally and puts the other
       fifteen complete subtrees on this worker's deque. */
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
                uint16_t bit = (uint16_t)(UINT16_C(1) << missing);
                for (unsigned value = 1; value < 16U; ++value) {
                    branch_task sibling;
                    sibling.state = state;
                    sibling.state.machine.memory[missing] = (uint8_t)value;
                    sibling.state.resolved = (uint16_t)(sibling.state.resolved | bit);
                    sibling.original_values = original_values |
                        ((uint64_t)value << (4U * missing));
                    sibling.assigned = (uint16_t)(assigned | bit);
                    if (deque_push(&worker->deque, sibling))
                        atomic_fetch_add_explicit(&outstanding_tasks, 1, memory_order_relaxed);
                    ++result->backtracked_regions;
                }
                branch_start = state;
                branch_start.machine.memory[missing] = 0;
                branch_start.resolved = (uint16_t)(branch_start.resolved | bit);
                original_values |= (uint64_t)0 << (4U * missing);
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
        return;
    }
}

static void *worker_main(void *argument) {
    worker_context *worker = (worker_context *)argument;
    active_result = &worker->result;
    for (;;) {
        branch_task task;
        if (take_task(worker, &task)) {
            process_task(task, worker, search_length, search_mask);
            atomic_fetch_sub_explicit(&outstanding_tasks, 1, memory_order_release);
            continue;
        }
        if (atomic_load_explicit(&outstanding_tasks, memory_order_acquire) == 0) break;
        sched_yield();
    }
    return NULL;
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

static bool parse_options(int argc, char **argv, unsigned *length, unsigned *threads) {
    bool have_length = false, have_threads = false;
    for (int i = 1; i < argc; i += 2) {
        if (i + 1 >= argc) return false;
        char *end = NULL;
        unsigned long parsed = strtoul(argv[i + 1], &end, 10);
        if (argv[i + 1][0] == '\0' || *end != '\0') return false;
        if (strcmp(argv[i], "--length") == 0 && !have_length &&
            parsed >= 1 && parsed <= I4917_MEMORY_SIZE) {
            *length = (unsigned)parsed;
            have_length = true;
        } else if (strcmp(argv[i], "--threads") == 0 && !have_threads &&
                   parsed == WORKER_COUNT) {
            *threads = (unsigned)parsed;
            have_threads = true;
        } else return false;
    }
    return have_length && have_threads;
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
           "\"algorithm\":\"work-stealing-backtracking-v1\",\"length\":%u,\"threads\":5,"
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
    unsigned length = 0, threads = 0;
    if (!parse_options(argc, argv, &length, &threads)) {
        fprintf(stderr, "usage: %s --length 1..16 --threads 5\n", argv[0]);
        return 2;
    }
    (void)threads;

    search_length = length;
    search_mask = (uint16_t)((UINT32_C(1) << length) - 1U);
    const uint16_t padding_mask = (uint16_t)~search_mask;
    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        workers[i].index = i;
        workers[i].result.best = 1;
        if (pthread_mutex_init(&workers[i].deque.mutex, NULL) != 0) return 3;
    }
    for (unsigned first = 1; first < 16; ++first) {
        branch_task root;
        memset(&root, 0, sizeof(root));
        root.state.machine.memory[0] = (uint8_t)first;
        root.state.resolved = (uint16_t)(padding_mask | UINT16_C(1));
        root.original_values = first;
        root.assigned = UINT16_C(1);
        if (!deque_push(&workers[(first - 1U) % WORKER_COUNT].deque, root)) return 3;
        atomic_fetch_add_explicit(&outstanding_tasks, 1, memory_order_relaxed);
    }
    pthread_t threads_handle[WORKER_COUNT];
    clock_t started = clock();
    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        if (pthread_create(&threads_handle[i], NULL, worker_main, &workers[i]) != 0) return 3;
    }
    for (unsigned i = 0; i < WORKER_COUNT; ++i) pthread_join(threads_handle[i], NULL);

    search_result total = {0};
    total.best = 1;
    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        search_result *r = &workers[i].result;
        total.halted += r->halted; total.cycled += r->cycled; total.errors += r->errors;
        total.statically_pruned += r->statically_pruned;
        total.terminal_families += r->terminal_families;
        total.backtracked_regions += r->backtracked_regions;
        total.decision_points += r->decision_points;
        total.cycle_comparisons += r->cycle_comparisons;
        total.transition_work += r->transition_work;
        if (r->max_decision_depth > total.max_decision_depth)
            total.max_decision_depth = r->max_decision_depth;
        if (r->best > total.best) {
            total.best = r->best;
            total.winners = r->winners;
            total.first_winner = r->first_winner;
            total.have_first_winner = r->have_first_winner;
        } else if (r->best == total.best) {
            total.winners += r->winners;
            if (r->have_first_winner &&
                (!total.have_first_winner || r->first_winner < total.first_winner)) {
                total.first_winner = r->first_winner;
                total.have_first_winner = true;
            }
        }
    }
    double elapsed = (double)(clock() - started) / (double)CLOCKS_PER_SEC;
    print_result(length, &total, elapsed);
    for (unsigned i = 0; i < WORKER_COUNT; ++i) {
        pthread_mutex_destroy(&workers[i].deque.mutex);
        free(workers[i].deque.items);
    }
    return atomic_load(&allocation_failed) ? 4 : 0;
}
