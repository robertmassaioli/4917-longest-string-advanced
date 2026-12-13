#define main prefix_r2_combined_cli_main
#include "prefix_r2_combined.c"
#undef main

#include <assert.h>

static search_result run_with_cell_one_unassigned(const uint8_t *program, unsigned length) {
    search_result result = {0};
    branch_state start = {0};
    const uint16_t in_length_mask =
        (uint16_t)((UINT32_C(1) << length) - 1U);
    const uint16_t missing_bit = UINT16_C(1) << 1U;
    const uint16_t assigned = (uint16_t)(in_length_mask & (uint16_t)~missing_bit);
    const uint16_t padding = (uint16_t)~in_length_mask;
    uint64_t original_values = 0;

    for (unsigned cell = 0; cell < length; ++cell) {
        start.machine.memory[cell] = program[cell];
        if (cell != 1U)
            original_values |= (uint64_t)program[cell] << (4U * cell);
    }
    start.resolved = (uint16_t)(assigned | padding);
    result.best = 0;
    active_result = &result;
    uint8_t prefix[I4917_MEMORY_SIZE] = {program[0]};
    search_branch(length, in_length_mask, original_values, assigned, start,
                  &result, false, prefix, 1U);
    return result;
}

static void test_conditional_operand_is_deferred(void) {
    branch_state state = {0};
    uint8_t missing = 0;
    state.machine.memory[0] = 15U;
    state.resolved = (uint16_t)(UINT16_C(1) | (uint16_t)~UINT16_C(3));
    state.machine.r0 = 0U;
    assert(!next_unresolved_read(&state, &missing));
    state.machine.r0 = 1U;
    assert(next_unresolved_read(&state, &missing) && missing == 1U);

    state.machine.memory[0] = 14U;
    state.machine.r0 = 0U;
    assert(next_unresolved_read(&state, &missing) && missing == 1U);
    state.machine.r0 = 1U;
    assert(!next_unresolved_read(&state, &missing));
}

static void test_deferred_operand_then_later_load(void) {
    /* JNZ at cell zero is untaken. LOAD at cell two later reads cell one,
       which is the final original assignment and triggers 13-value pruning. */
    const uint8_t program[5] = {15U, 0U, 9U, 1U, 0U};
    search_result result = run_with_cell_one_unassigned(program, 5U);
    assert(result.statically_pruned == 13U);
    assert(result.halted == 3U);
    assert(result.cycled == 0U && result.errors == 0U);
    assert(result.best == 0U && result.winners == 3U);
    assert(result.have_first_winner);
    assert(result.first_winner == UINT64_C(0xF8910));
}

static void test_deferred_operand_then_store_overwrite(void) {
    /* JNZ is untaken; STORE then resolves and overwrites cell one without
       assigning its original nibble. The 16 original programs still count. */
    const uint8_t program[5] = {15U, 0U, 11U, 1U, 0U};
    search_result result = run_with_cell_one_unassigned(program, 5U);
    assert(result.statically_pruned == 0U);
    assert(result.halted == 16U);
    assert(result.cycled == 0U && result.errors == 0U);
}

int main(void) {
    test_conditional_operand_is_deferred();
    test_deferred_operand_then_later_load();
    test_deferred_operand_then_store_overwrite();
    puts("combined prefix replay fixtures passed");
    return 0;
}
