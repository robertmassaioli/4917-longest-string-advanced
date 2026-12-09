#include "4917/machine.h"
#include "candidate_range.hpp"
#include "machine_internal.hpp"

#include <array>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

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

static void compare_resumable(const std::array<uint8_t, I4917_MEMORY_SIZE> &memory,
                             uint64_t budget) {
    i4917_state initial{};
    for (size_t i = 0; i < memory.size(); ++i) initial.memory[i] = memory[i];
    const i4917_run_result expected = i4917_run_until_halt_or_cycle(&initial);
    i4917_resumable *evaluation = i4917_resume_create(memory.data(), memory.size());
    assert(evaluation != nullptr);
    i4917_resume_result actual{};
    bool checkpointed = false;
    do {
        actual = i4917_resume_advance(evaluation, budget);
        if (actual.status == I4917_RESUME_PENDING) {
            assert(actual.result.termination == I4917_LIMIT_REACHED);
            assert(actual.result.termination != I4917_CYCLE);
            if (!checkpointed) {
                const size_t size = i4917_resume_checkpoint_size(evaluation);
                assert(size > 0);
                std::vector<uint8_t> bytes(size);
                assert(i4917_resume_checkpoint_write(evaluation, bytes.data(), bytes.size()));
                assert(i4917_resume_checkpoint_restore(bytes.data(), bytes.size() - 1) == nullptr);
                i4917_resumable *restored =
                    i4917_resume_checkpoint_restore(bytes.data(), bytes.size());
                assert(restored != nullptr);
                i4917_resume_destroy(evaluation);
                evaluation = restored;
                checkpointed = true;
            }
        }
    } while (actual.status == I4917_RESUME_PENDING);
    const i4917_resume_status expected_status = expected.termination == I4917_HALTED
        ? I4917_RESUME_HALTED : expected.termination == I4917_CYCLE
        ? I4917_RESUME_CYCLED : I4917_RESUME_ERROR;
    assert(actual.status == expected_status);
    assert(actual.result.termination == expected.termination);
    assert(actual.result.steps == expected.steps);
    assert(actual.result.output_characters == expected.output_characters);
    assert(actual.result.final_state.r0 == expected.final_state.r0);
    assert(actual.result.final_state.r1 == expected.final_state.r1);
    assert(actual.result.final_state.pc == expected.final_state.pc);
    assert(actual.result.final_state.output_characters == expected.final_state.output_characters);
    assert(std::memcmp(actual.result.final_state.memory, expected.final_state.memory,
                       I4917_MEMORY_SIZE) == 0);
    i4917_resume_destroy(evaluation);
}

int main() {
    // The browser range ABI must match direct aggregate evaluation and retain
    // the same static-pruning and winner-count semantics as the CLI search.
    for (uint32_t length = 1; length <= 3; ++length) {
        const uint32_t domain = uint32_t{1} << (4U * length);
        const uint32_t first_nonzero = uint32_t{1} << (4U * (length - 1U));
        uint32_t output[10]{};
        assert(i4917_search_range(length, first_nonzero, domain - first_nonzero, output));
        uint32_t pruned = 0, halted = 0, cycled = 0, errors = 0, winners = 0;
        uint64_t best = 1;
        uint32_t first_winner = 0;
        for (uint32_t id = first_nonzero; id < domain; ++id) {
            std::array<uint8_t, I4917_MEMORY_SIZE> program{};
            assert(i4917_detail::decode_candidate_id(id, length, program));
            bool has_output_or_store = false;
            for (uint32_t i = 0; i < length; ++i)
                has_output_or_store = has_output_or_store || program[i] == 8 ||
                    program[i] == 11 || program[i] == 12;
            if (!has_output_or_store) { ++pruned; continue; }
            const auto result = i4917_detail::run_search_aggregate_program(program);
            if (result.termination == I4917_HALTED) {
                ++halted;
                if (result.output_characters > best) {
                    best = result.output_characters; winners = 1; first_winner = id;
                } else if (result.output_characters == best) {
                    if (winners == 0) first_winner = id;
                    ++winners;
                }
            } else if (result.termination == I4917_CYCLE) ++cycled;
            else ++errors;
        }
        assert(output[0] == domain - first_nonzero);
        assert(output[1] == pruned && output[2] == halted && output[3] == cycled &&
               output[4] == errors);
        assert(((uint64_t{output[6]} << 32U) | output[5]) == best);
        assert(output[7] == winners && output[8] == first_winner);
    }

    // Arbitrary-ID batches preserve exact aggregation even when input order is
    // scrambled, winners repeat, and a length-eight ID uses all 32 unsigned bits.
    {
        const uint32_t ids[] = {0x80000020U, 0x10000000U, 0x80000000U,
                                0x80000000U, 0xd0000000U, 0xffffffffU};
        uint32_t output[10]{};
        assert(i4917_search_ids(8, ids, 6, output));
        uint32_t pruned = 0, halted = 0, cycled = 0, errors = 0, winners = 0;
        uint64_t best = 1;
        uint32_t first_winner = 0;
        for (const uint32_t id : ids) {
            bool can_output = false;
            for (uint32_t i = 0; i < 8; ++i) {
                const uint32_t opcode = (id >> (4U * (7U - i))) & 15U;
                can_output = can_output || opcode == 8U || opcode == 11U || opcode == 12U;
            }
            if (!can_output) { ++pruned; continue; }
            const auto result = i4917_detail::run_search_aggregate_candidate(id, 8);
            if (result.termination == I4917_HALTED) {
                ++halted;
                if (result.output_characters > best) {
                    best = result.output_characters;
                    winners = 1;
                    first_winner = id;
                } else if (result.output_characters == best) {
                    if (winners == 0 || id < first_winner) first_winner = id;
                    ++winners;
                }
            } else if (result.termination == I4917_CYCLE) ++cycled;
            else ++errors;
        }
        assert(output[0] == 6 && output[1] == pruned && output[2] == halted &&
               output[3] == cycled && output[4] == errors);
        assert(((uint64_t{output[6]} << 32U) | output[5]) == best);
        assert(output[7] == winners && output[8] == first_winner);

        const uint32_t zero_leading = 0x0fffffffU;
        assert(!i4917_search_ids(8, &zero_leading, 1, output));
        assert(!i4917_search_ids(8, nullptr, 1, output));
        assert(i4917_search_ids(8, nullptr, 0, output));
        assert(output[0] == 0 && output[1] == 0 && output[2] == 0 &&
               output[3] == 0 && output[4] == 0 && output[5] == 1 &&
               output[6] == 0 && output[7] == 0 && output[8] == 0);
    }

    {
        using i4917_detail::CandidateEndpoint;
        assert(i4917_detail::candidate_range_valid(16, UINT64_MAX,
                                                   CandidateEndpoint{0, true}));
        assert(!i4917_detail::candidate_range_valid(15, 0, CandidateEndpoint{0, true}));
        assert(i4917_detail::candidate_range_valid(15, (uint64_t{1} << 60U) - 1U,
                                                   CandidateEndpoint{uint64_t{1} << 60U, false}));
        assert(!i4917_detail::candidate_range_valid(15, 0,
                                                    CandidateEndpoint{(uint64_t{1} << 60U) + 1U, false}));
        assert(!i4917_detail::candidate_range_valid(16, 2, CandidateEndpoint{2, false}));
        for (uint64_t length = 1; length <= 16; ++length) {
            const uint64_t id = length == 16 ? UINT64_MAX :
                (uint64_t{1} << (4U * static_cast<uint32_t>(length))) - 1U;
            std::array<uint8_t, I4917_MEMORY_SIZE> decoded{};
            assert(i4917_detail::decode_candidate_id(id, length, decoded));
            assert(i4917_detail::encode_candidate_id(decoded, length) == id);
            for (uint64_t i = length; i < I4917_MEMORY_SIZE; ++i) assert(decoded[i] == 0);
        }
    }

    {
        i4917_state invalid{};
        invalid.r0 = 16;
        assert(i4917_resume_create_from_state(&invalid) == nullptr);
        const uint8_t halt_program[] = {0};
        assert(i4917_resume_create(halt_program, 0) == nullptr);
        assert(i4917_resume_create(nullptr, 17) == nullptr);

        // Pending reports the actual partial score while remaining explicitly
        // unresolved; it is not represented as a cycle or a zero-score halt.
        const uint8_t output_then_loop[] = {8, 1, 13, 0};
        i4917_resumable *partial = i4917_resume_create(output_then_loop, sizeof(output_then_loop));
        assert(partial != nullptr);
        i4917_resume_result first = i4917_resume_advance(partial, 1);
        assert(first.status == I4917_RESUME_PENDING);
        assert(first.result.termination == I4917_LIMIT_REACHED);
        assert(first.result.output_characters == 1);
        i4917_resume_destroy(partial);

        // Output overflow keeps the failing instruction uncommitted and is an
        // error, never a cycle classification.
        i4917_state near_overflow{};
        near_overflow.memory[0] = 8;
        near_overflow.memory[1] = 15;
        near_overflow.output_characters = UINT64_MAX;
        i4917_resumable *overflow = i4917_resume_create_from_state(&near_overflow);
        assert(overflow != nullptr);
        i4917_resume_result failed = i4917_resume_advance(overflow, 8);
        assert(failed.status == I4917_RESUME_ERROR);
        assert(failed.result.termination == I4917_RUN_ERROR);
        assert(failed.result.steps == 0);
        i4917_resume_destroy(overflow);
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
            compare_resumable(memory, 1);
            compare_resumable(memory, 2);
            compare_resumable(memory, 7);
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

    // These hand-picked programs cover output before a cycle, direct halt,
    // backward control flow, wrapped operands, and a self-modifying store.
    for (const auto &program : {
             std::array<uint8_t, 16>{0},
             std::array<uint8_t, 16>{8, 1, 13, 0},
             std::array<uint8_t, 16>{13, 0},
             std::array<uint8_t, 16>{11, 4, 13, 4, 8, 15, 0},
             std::array<uint8_t, 16>{0, 0, 0, 0, 0, 0, 0, 0,
                                    0, 0, 0, 0, 0, 0, 0, 8}}) {
        for (uint64_t budget : {1ULL, 3ULL, 32ULL}) compare_resumable(program, budget);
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
