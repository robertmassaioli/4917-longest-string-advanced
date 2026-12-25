#ifndef I4917_MACHINE_H
#define I4917_MACHINE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define I4917_MEMORY_SIZE 16

typedef struct {
    uint8_t memory[I4917_MEMORY_SIZE];
    uint8_t r0, r1, pc;
    uint64_t output_characters;
} i4917_state;

typedef struct {
    bool emitted;
    uint8_t value;
    bool halted;
} i4917_event;

typedef enum { I4917_OK = 0, I4917_OVERFLOW, I4917_INVALID_STATE } i4917_error;
typedef enum { I4917_HALTED, I4917_LIMIT_REACHED, I4917_CYCLE, I4917_RUN_ERROR } i4917_termination;

typedef struct {
    i4917_state final_state;
    uint64_t steps;
    uint64_t output_characters;
    i4917_termination termination;
} i4917_run_result;

/* A resumable canonical search evaluation. The opaque object owns its exact
   cycle-detector checkpoints and must be released with i4917_resume_destroy. */
typedef struct i4917_resumable i4917_resumable;
typedef enum {
    I4917_RESUME_HALTED = 0,
    I4917_RESUME_CYCLED,
    I4917_RESUME_PENDING,
    I4917_RESUME_ERROR
} i4917_resume_status;
typedef struct {
    i4917_resume_status status;
    i4917_run_result result;
} i4917_resume_result;

bool i4917_state_valid(const i4917_state *state);
void i4917_init(i4917_state *state, const uint8_t *program, size_t length);
i4917_error i4917_step(i4917_state *state, i4917_event *event);
i4917_run_result i4917_run_bounded(const i4917_state *initial, uint64_t limit);
i4917_run_result i4917_run_until_halt_or_cycle(const i4917_state *initial);
i4917_resumable *i4917_resume_create(const uint8_t *program, size_t length);
i4917_resumable *i4917_resume_create_from_state(const i4917_state *initial);
i4917_resume_result i4917_resume_advance(i4917_resumable *evaluation, uint64_t instruction_budget);
void i4917_resume_advance_flat(i4917_resumable *evaluation, uint32_t instruction_budget,
                               uint32_t output[6]);
size_t i4917_resume_checkpoint_size(const i4917_resumable *evaluation);
bool i4917_resume_checkpoint_write(const i4917_resumable *evaluation, uint8_t *buffer,
                                   size_t buffer_size);
i4917_resumable *i4917_resume_checkpoint_restore(const uint8_t *buffer, size_t buffer_size);
void i4917_resume_destroy(i4917_resumable *evaluation);

/* Search a bounded candidate-ID range (length 1-6) using the exact aggregate
   search evaluator. output[0..9] are: IDs visited, statically pruned, halted,
   cycled, errors, best score low/high words, winner count, first winner ID,
   and a reserved zero word. */
bool i4917_search_range(uint32_t length, uint32_t start_id, uint32_t count, uint32_t output[10]);

/* Evaluate an arbitrary batch of candidate IDs (length 1-8) with the exact
   aggregate search evaluator. IDs must belong to the nonzero-leading search
   domain for their length. output[0..9] use the same layout as search_range. */
bool i4917_search_ids(uint32_t length, const uint32_t *candidate_ids, uint32_t count,
                      uint32_t output[10]);

/* Versioned browser-facing evaluation with conservative access masks.
   output[0..10]: ABI version, termination, steps low/high, output characters
   low/high, accessed-memory mask, final R0, final R1, final PC, cells used
   exclusively as OUTPUT values. */
bool i4917_evaluate_candidate_with_accesses(uint32_t length, uint32_t id_low, uint32_t id_high,
                                            uint32_t output[11]);

/* For each memory cell, the values it can start with while the candidate keeps
   the same termination and output-character count. Bit V of output[cell] means
   value V is allowed; the original value always is. Any combination of allowed
   values may be used together. The emitted text and step count may change. */
bool i4917_candidate_cell_choices(uint32_t length, uint32_t id_low, uint32_t id_high,
                                  uint32_t output[16]);

/* Execute one instruction with i4917_step. state[0..18] is the memory, R0, R1
   and PC, updated in place. output[0..3]: whether a value was emitted, that
   value, its output characters, and whether the program halted. */
bool i4917_step_flat(uint8_t state[19], uint8_t output[4]);

#ifdef __cplusplus
}
#endif

#endif
