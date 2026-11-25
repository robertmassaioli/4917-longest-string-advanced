#include "4917/machine.h"
#include "machine_internal.hpp"

#include <array>
#include <cassert>
#include <cstdint>
#include <cstdio>

static void compare(const std::array<uint8_t, I4917_MEMORY_SIZE> &memory) {
    i4917_state initial{};
    for (size_t i = 0; i < memory.size(); ++i)
        initial.memory[i] = memory[i];

    const i4917_run_result expected = i4917_run_until_halt_or_cycle(&initial);
    const i4917_run_result actual = i4917_detail::run_search_aggregate_program(memory);
    assert(actual.termination == expected.termination);
    if (expected.termination == I4917_HALTED) {
        assert(actual.steps == expected.steps);
        assert(actual.output_characters == expected.output_characters);
        assert(actual.final_state.r0 == expected.final_state.r0);
        assert(actual.final_state.r1 == expected.final_state.r1);
        assert(actual.final_state.pc == expected.final_state.pc);
        for (size_t i = 0; i < memory.size(); ++i)
            assert(actual.final_state.memory[i] == expected.final_state.memory[i]);
    }
}

static void compare_candidate(uint64_t id, uint64_t length,
                              const std::array<uint8_t, I4917_MEMORY_SIZE> &memory) {
    i4917_state initial{};
    for (size_t i = 0; i < memory.size(); ++i)
        initial.memory[i] = memory[i];
    const i4917_run_result expected = i4917_run_until_halt_or_cycle(&initial);
    const i4917_run_result actual = i4917_detail::run_search_aggregate_candidate(id, length);
    assert(actual.termination == expected.termination);
    if (expected.termination == I4917_HALTED)
        assert(actual.output_characters == expected.output_characters);
}

static void compare_brent(const std::array<uint8_t, I4917_MEMORY_SIZE> &memory) {
    i4917_state initial{};
    for (size_t i = 0; i < memory.size(); ++i)
        initial.memory[i] = memory[i];
    const i4917_run_result expected = i4917_run_until_halt_or_cycle(&initial);
    const i4917_run_result actual = i4917_detail::run_search_program(memory);
    assert(actual.termination == expected.termination);
    assert(actual.steps == expected.steps);
    assert(actual.output_characters == expected.output_characters);
    assert(actual.final_state.r0 == expected.final_state.r0);
    assert(actual.final_state.r1 == expected.final_state.r1);
    assert(actual.final_state.pc == expected.final_state.pc);
    for (size_t i = 0; i < memory.size(); ++i)
        assert(actual.final_state.memory[i] == expected.final_state.memory[i]);
}

int main() {
    // Exercise the specialized reset transition for every opcode and operand.
    for (uint8_t opcode = 0; opcode < 16; ++opcode) {
        for (uint8_t operand = 0; operand < 16; ++operand) {
            std::array<uint8_t, I4917_MEMORY_SIZE> memory{};
            memory[operand] = static_cast<uint8_t>((opcode + operand) & 15U);
            memory[0] = opcode;
            memory[1] = operand;
            compare_brent(memory);
        }
    }

    // Exhaustive short domains cover each opcode, wrapped operands, and stores.
    for (uint32_t length = 1; length <= 4; ++length) {
        const uint32_t total = uint32_t{1} << (4U * length);
        for (uint32_t id = 0; id < total; ++id) {
            uint32_t encoded = id;
            std::array<uint8_t, I4917_MEMORY_SIZE> memory{};
            for (uint32_t cell = length; cell > 0; --cell) {
                memory[cell - 1] = static_cast<uint8_t>(encoded & 15U);
                encoded >>= 4U;
            }
            compare(memory);
            compare_candidate(id, length, memory);
        }
    }

    // Positional basis vectors expose nibble-order mistakes, including the
    // endpoints where the padding shift is 60 bits and zero bits respectively.
    for (uint32_t length : {1U, 16U}) {
        for (uint32_t position = 0; position < length; ++position) {
            for (uint32_t nibble = 1; nibble < 16; ++nibble) {
                const uint32_t shift = 4U * (length - position - 1U);
                const uint64_t id = uint64_t{nibble} << shift;
                std::array<uint8_t, I4917_MEMORY_SIZE> memory{};
                memory[position] = static_cast<uint8_t>(nibble);
                compare_candidate(id, length, memory);
            }
        }
    }

    // Randomized candidate IDs exercise all supported widths, especially the
    // full-width case where every bit of the ID is significant.
    uint64_t candidate_random = 0x4917d00d5eedULL;
    for (uint32_t sample = 0; sample < 20000; ++sample) {
        candidate_random = candidate_random * 6364136223846793005ULL + 1ULL;
        const uint32_t length = 1U + static_cast<uint32_t>(candidate_random % 16U);
        const uint64_t id = length == 16U ? candidate_random :
            candidate_random & ((uint64_t{1} << (4U * length)) - 1U);
        uint64_t encoded = id;
        std::array<uint8_t, I4917_MEMORY_SIZE> memory{};
        for (uint32_t cell = length; cell > 0; --cell) {
            memory[cell - 1U] = static_cast<uint8_t>(encoded & 15U);
            encoded >>= 4U;
        }
        compare_candidate(id, length, memory);
    }

    // Exercise arbitrary full-memory programs, including self-modifying code.
    uint32_t random = 0x4917U;
    for (uint32_t sample = 0; sample < 10000; ++sample) {
        std::array<uint8_t, I4917_MEMORY_SIZE> memory{};
        for (uint8_t &cell : memory) {
            random = random * 1664525U + 1013904223U;
            cell = static_cast<uint8_t>((random >> 28U) & 15U);
        }
        compare(memory);
    }

    std::puts("search aggregate runner matches exact runner");
    return 0;
}
