// Every combination i4917_candidate_cell_choices allows must keep the original
// termination and output-character count. Check that by running them.
#include "4917/machine.h"
#include "candidate_range.hpp"
#include "machine_internal.hpp"

#include <array>
#include <cinttypes>
#include <cstdio>
#include <random>

namespace {

using Program = std::array<uint8_t, I4917_MEMORY_SIZE>;
using Choices = std::array<uint32_t, I4917_MEMORY_SIZE>;

unsigned failures = 0;

i4917_run_result run(const Program &program) {
    i4917_state state;
    i4917_init(&state, program.data(), program.size());
    return i4917_run_until_halt_or_cycle(&state);
}

bool choices(uint64_t id, uint32_t length, Choices &allowed) {
    return i4917_candidate_cell_choices(length, static_cast<uint32_t>(id),
                                        static_cast<uint32_t>(id >> 32U), allowed.data());
}

void expect_same(const Program &original, const i4917_run_result &expected, const Program &variant) {
    const i4917_run_result actual = run(variant);
    if (actual.termination == expected.termination &&
        (expected.termination != I4917_HALTED ||
         actual.output_characters == expected.output_characters))
        return;
    if (++failures > 10U) return;
    std::fputs("variant differs:", stderr);
    for (size_t cell = 0; cell < original.size(); ++cell)
        std::fprintf(stderr, " %u/%u", static_cast<unsigned>(original[cell]),
                     static_cast<unsigned>(variant[cell]));
    std::fputs("\n", stderr);
}

void check(uint64_t id, uint32_t length, std::mt19937_64 &random, unsigned joint_variants) {
    Program program{};
    Choices allowed{};
    if (!i4917_detail::decode_candidate_id(id, length, program) || !choices(id, length, allowed)) {
        ++failures;
        return;
    }
    const i4917_run_result expected = run(program);
    for (size_t cell = 0; cell < program.size(); ++cell) {
        if ((allowed[cell] & (1U << program[cell])) == 0U) ++failures;
        for (uint8_t value = 0; value < 16U; ++value) {
            if (value == program[cell] || (allowed[cell] & (1U << value)) == 0U) continue;
            Program variant = program;
            variant[cell] = value;
            expect_same(program, expected, variant);
        }
    }
    for (unsigned n = 0; n < joint_variants; ++n) {
        Program variant{};
        for (size_t cell = 0; cell < program.size(); ++cell) {
            do variant[cell] = static_cast<uint8_t>(random() & 15U);
            while ((allowed[cell] & (1U << variant[cell])) == 0U);
        }
        expect_same(program, expected, variant);
    }
}

void expect_choices(const Program &program, size_t cell, uint32_t mask, const char *why) {
    uint64_t id = 0;
    for (const uint8_t value : program) id = id << 4U | value;
    Choices allowed{};
    if (!choices(id, I4917_MEMORY_SIZE, allowed) || allowed[cell] != mask) {
        std::fprintf(stderr, "%s: cell %zu allowed 0x%04x, expected 0x%04x\n", why, cell,
                     static_cast<unsigned>(allowed[cell]), static_cast<unsigned>(mask));
        ++failures;
    }
}

} // namespace

int main() {
    expect_choices({3, 8, 1, 0}, 0, 0x00fe, "unused register operation");
    expect_choices({3, 8, 1, 0}, 2, 0x03ff, "single-character output");
    expect_choices({3, 8, 1, 0}, 9, 0xffff, "cell never read");
    expect_choices({3, 15, 4, 0, 0}, 0, 1U << 3U, "R0 decides a jump");
    expect_choices({4, 1, 11, 5, 0}, 0, 1U << 4U, "R1 is stored after being added to R0");
    expect_choices({4, 11, 9, 0}, 0, 0x00d0, "only R1 is unused");
    expect_choices({11, 5, 0, 0, 0, 7}, 5, 0xffff, "cell overwritten before it is read");
    expect_choices({9, 3, 8, 0, 15}, 3, 1U, "output cell also loaded into a used register");
    expect_choices({1, 9, 4, 8, 0, 0}, 4, 0x03ff, "output cell also loaded into an unused register");
    expect_choices({9, 0, 8, 12, 0}, 0, 0x0600, "opcode loaded only into an unused register");

    // R1 is added to R0 late in the first lap and decides a jump early in the second.
    expect_choices({7, 7, 7, 7, 7, 7, 7, 15, 12, 1, 13, 7, 0}, 0, 1U << 7U, "R1 used on the second lap");

    std::mt19937_64 random(0x4917);
    for (uint32_t length = 1; length <= 4U; ++length)
        for (uint64_t id = 0; id < uint64_t{1} << (4U * length); ++id)
            check(id, length, random, 2);
    for (uint32_t length = 5; length <= 16U; ++length)
        for (unsigned sample = 0; sample < 8000U; ++sample)
            check(random() >> (64U - 4U * length), length, random, 4);

    if (failures != 0U) {
        std::fprintf(stderr, "%u cell-choice checks failed\n", failures);
        return 1;
    }
    std::puts("4917 cell-choice checks passed");
    return 0;
}
