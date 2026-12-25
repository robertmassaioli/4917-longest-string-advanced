#include "4917/machine.h"
#include "machine_internal.hpp"

#include <CLI/CLI.hpp>

#include <algorithm>
#include <array>
#include <charconv>
#include <cinttypes>
#include <cstdio>
#include <cstring>
#include <new>
#include <random>
#include <string>
#include <string_view>
#include <vector>

namespace {

struct SearchCount {
    uint64_t low = 0;
    bool is_two_to_64 = false;

    void increment() {
        if (low == UINT64_MAX) {
            low = 0;
            is_two_to_64 = true;
        } else if (!is_two_to_64) {
            ++low;
        }
    }

    void add(uint64_t amount) {
        if (is_two_to_64) return;
        if (amount > UINT64_MAX - low) is_two_to_64 = true;
        low += amount;
    }

    bool is_zero() const { return low == 0 && !is_two_to_64; }

    std::string text() const {
        return is_two_to_64 ? "18446744073709551616" : std::to_string(low);
    }
};

// Test all sixteen nibbles in parallel. A qualifying program contains no
// OUTPUT (8) or STORE (11, 12) opcode anywhere in its initial memory.
bool has_no_output_or_store(uint64_t candidate_id) {
    constexpr uint64_t lane = UINT64_C(0x1111111111111111);
    const uint64_t b0 = candidate_id & lane;
    const uint64_t b1 = (candidate_id >> 1) & lane;
    const uint64_t b2 = (candidate_id >> 2) & lane;
    const uint64_t b3 = (candidate_id >> 3) & lane;
    const uint64_t is_8 = b3 & ~b2 & ~b1 & ~b0;
    const uint64_t is_11 = b3 & ~b2 & b1 & b0;
    const uint64_t is_12 = b3 & b2 & ~b1 & ~b0;
    return (is_8 | is_11 | is_12) == 0;
}

bool number(std::string_view text, uint64_t &value) {
    if (text.empty())
        return false;
    uint64_t parsed = 0;
    const auto [end, error] = std::from_chars(text.data(), text.data() + text.size(), parsed);
    if (error != std::errc{} || end != text.data() + text.size())
        return false;
    value = parsed;
    return true;
}

bool parse_csv(std::string_view csv, std::array<uint8_t, 16> &values, size_t &length) {
    if (csv.empty())
        return false;
    size_t count = 0;
    size_t begin = 0;
    while (begin <= csv.size()) {
        const size_t comma = csv.find(',', begin);
        const size_t end = comma == std::string_view::npos ? csv.size() : comma;
        uint64_t value = 0;
        if (count == values.size() || !number(csv.substr(begin, end - begin), value) || value > 15)
            return false;
        values[count++] = static_cast<uint8_t>(value);
        if (comma == std::string_view::npos)
            break;
        begin = comma + 1;
    }
    length = count;
    return count != 0;
}

const char *term(i4917_termination termination) {
    switch (termination) {
    case I4917_HALTED:
        return "halted";
    case I4917_LIMIT_REACHED:
        return "step_limit";
    case I4917_CYCLE:
        return "cycle";
    default:
        return "error";
    }
}

void state_json(const i4917_state &state) {
    std::printf("\"memory\":[");
    for (size_t i = 0; i < I4917_MEMORY_SIZE; ++i)
        std::printf("%s%u", i ? "," : "", static_cast<unsigned>(state.memory[i]));
    std::printf("],\"r0\":%u,\"r1\":%u,\"pc\":%u,\"output_characters\":\"%" PRIu64 "\"",
                static_cast<unsigned>(state.r0), static_cast<unsigned>(state.r1),
                static_cast<unsigned>(state.pc), state.output_characters);
}

int run_cmd(const std::string &csv, uint64_t limit, bool json) {
    std::array<uint8_t, I4917_MEMORY_SIZE> program{};
    size_t length = 0;
    if (!parse_csv(csv, program, length)) {
        std::fputs("invalid program: expected 1-16 comma-separated values from 0 through 15\n", stderr);
        return 2;
    }
    i4917_state state;
    i4917_init(&state, program.data(), length);
    std::vector<uint8_t> output;
    i4917_termination termination = I4917_LIMIT_REACHED;
    uint64_t steps = 0;
    for (; steps < limit; ++steps) {
        i4917_event event{};
        if (i4917_step(&state, &event) != I4917_OK) {
            termination = I4917_RUN_ERROR;
            break;
        }
        if (event.emitted) {
            try {
                output.push_back(event.value);
            } catch (const std::bad_alloc &) {
                termination = I4917_RUN_ERROR;
                break;
            }
        }
        if (event.halted) {
            ++steps;
            termination = I4917_HALTED;
            break;
        }
    }
    if (json) {
        std::printf("{\"schema\":\"4917-run-v1\",\"termination\":\"%s\",\"steps\":\"%" PRIu64
                    "\",\"output_values\":[", term(termination), steps);
        for (size_t i = 0; i < output.size(); ++i)
            std::printf("%s%u", i ? "," : "", static_cast<unsigned>(output[i]));
        std::printf("],");
        state_json(state);
        std::puts("}");
    } else {
        std::printf("termination: %s after %" PRIu64 " steps\noutput values:", term(termination), steps);
        for (uint8_t value : output)
            std::printf(" %u", static_cast<unsigned>(value));
        std::printf("\noutput characters: %" PRIu64 "\n", state.output_characters);
    }
    return termination == I4917_RUN_ERROR ? 1 : 0;
}

const char *mnemonic(uint8_t op) {
    static constexpr std::array<const char *, 16> kNames{
        "HALT", "ADD R0, R1", "SUB R0, R1", "INC R0", "INC R1", "DEC R0", "DEC R1", "NOP",
        "OUTPUT", "LOAD R0", "LOAD R1", "STORE R0", "STORE R1", "JMP", "JZ", "JNZ"};
    return kNames[op & 15U];
}

// Stream every executed instruction. Without a limit, stop at HALT or when the
// machine state (memory, registers and PC) first repeats.
int trace_cmd(const std::string &csv, bool limited, uint64_t limit, bool json) {
    std::array<uint8_t, I4917_MEMORY_SIZE> program{};
    size_t length = 0;
    if (!parse_csv(csv, program, length)) {
        std::fputs("invalid program: expected 1-16 comma-separated values from 0 through 15\n", stderr);
        return 2;
    }
    i4917_state state;
    i4917_init(&state, program.data(), length);
    i4917_termination termination = I4917_LIMIT_REACHED;
    if (!limited) {
        const i4917_run_result run = i4917_run_until_halt_or_cycle(&state);
        limit = run.steps;
        termination = run.termination;
    }
    uint64_t steps = 0;
    while (steps < limit) {
        const i4917_state before = state;
        i4917_event event{};
        if (i4917_step(&state, &event) != I4917_OK) {
            termination = I4917_RUN_ERROR;
            break;
        }
        ++steps;
        const uint8_t op = before.memory[before.pc];
        const unsigned operand = before.memory[(before.pc + 1U) & 15U];
        if (json) {
            std::printf("{\"schema\":\"4917-trace-v1\",\"step\":\"%" PRIu64
                        "\",\"address\":%u,\"opcode\":%u,\"instruction\":\"%s\",\"operand\":",
                        steps, static_cast<unsigned>(before.pc), static_cast<unsigned>(op), mnemonic(op));
            if (op >= 8U) std::printf("%u", operand);
            else std::fputs("null", stdout);
            std::fputs(",\"event_value\":", stdout);
            if (event.emitted) std::printf("%u", static_cast<unsigned>(event.value));
            else std::fputs("null", stdout);
            std::fputs(",", stdout);
            state_json(state);
            std::puts("}");
        } else {
            std::printf("%" PRIu64 ": [%u] %s", steps, static_cast<unsigned>(before.pc), mnemonic(op));
            if (op >= 8U) std::printf(" %u", operand);
            std::printf("; R0 %u->%u R1 %u->%u PC %u->%u; output characters %" PRIu64,
                        static_cast<unsigned>(before.r0), static_cast<unsigned>(state.r0),
                        static_cast<unsigned>(before.r1), static_cast<unsigned>(state.r1),
                        static_cast<unsigned>(before.pc), static_cast<unsigned>(state.pc),
                        state.output_characters);
            for (unsigned cell = 0; cell < I4917_MEMORY_SIZE; ++cell)
                if (before.memory[cell] != state.memory[cell])
                    std::printf("; memory[%u] %u->%u", cell, static_cast<unsigned>(before.memory[cell]),
                                static_cast<unsigned>(state.memory[cell]));
            std::puts("");
        }
        if (event.halted) {
            termination = I4917_HALTED;
            break;
        }
    }
    if (json)
        std::printf("{\"schema\":\"4917-trace-end-v1\",\"termination\":\"%s\",\"steps\":\"%" PRIu64
                    "\",\"output_characters\":\"%" PRIu64 "\"}\n",
                    term(termination), steps, state.output_characters);
    else
        std::printf("termination: %s after %" PRIu64 " steps; output characters: %" PRIu64 "\n",
                    term(termination), steps, state.output_characters);
    return termination == I4917_RUN_ERROR ? 1 : 0;
}

int step_cmd(const std::string &csv, uint64_t r0, uint64_t r1, uint64_t pc,
             uint64_t output_characters, bool json) {
    std::array<uint8_t, I4917_MEMORY_SIZE> memory{};
    size_t length = 0;
    if (!parse_csv(csv, memory, length) || length != I4917_MEMORY_SIZE || r0 > 15 || r1 > 15 || pc > 15) {
        std::fputs("invalid state: memory must contain 16 nibbles and registers/PC must be 0 through 15\n",
                   stderr);
        return 2;
    }
    i4917_state state;
    i4917_init(&state, memory.data(), length);
    state.r0 = static_cast<uint8_t>(r0);
    state.r1 = static_cast<uint8_t>(r1);
    state.pc = static_cast<uint8_t>(pc);
    state.output_characters = output_characters;
    i4917_event event{};
    if (i4917_step(&state, &event) != I4917_OK) {
        std::fputs("step failed\n", stderr);
        return 1;
    }
    if (json) {
        std::printf("{\"schema\":\"4917-step-v1\",\"event_value\":");
        if (event.emitted)
            std::printf("%u", static_cast<unsigned>(event.value));
        else
            std::fputs("null", stdout);
        std::printf(",\"halted\":%s,", event.halted ? "true" : "false");
        state_json(state);
        std::puts("}");
    } else {
        std::printf("event: %s", event.emitted ? "output" : "none");
        if (event.emitted)
            std::printf(" %u", static_cast<unsigned>(event.value));
        std::printf("\nhalted: %s\n", event.halted ? "yes" : "no");
    }
    return 0;
}

int search_cmd(uint64_t length, bool json) {
    if (length < 1 || length > I4917_MEMORY_SIZE) {
        std::fprintf(stderr, "search length must be from 1 through %u\n",
                     static_cast<unsigned>(I4917_MEMORY_SIZE));
        return 2;
    }
    const bool full_space = length == I4917_MEMORY_SIZE;
    const uint64_t total = full_space ? 0 : (uint64_t{1} << (4 * length));
    // A zero first opcode halts immediately with output zero. Those IDs form
    // one contiguous prefix of the lexicographic candidate space.
    const uint64_t skipped = uint64_t{1} << (4 * (length - 1));
    const uint64_t searched = full_space ? (uint64_t{15} << 60) : total - skipped;
    SearchCount halted, cycled, errors, winners, statically_pruned;
    // [8,0,...] emits one character and then halts for every declared length.
    // This positive lower bound makes score-zero classes noncompetitive.
    uint64_t best = 1;
    std::array<uint8_t, I4917_MEMORY_SIZE> first{};
    for (uint64_t id = skipped; full_space || id < total;) {
        if (has_no_output_or_store(id)) {
            statically_pruned.increment();
            if (full_space && id == UINT64_MAX)
                break;
            ++id;
            continue;
        }
        const i4917_run_result result = i4917_detail::run_search_aggregate_candidate(id, length);
        if (result.termination == I4917_HALTED) {
            halted.increment();
            if (result.output_characters > best) {
                best = result.output_characters;
                winners = SearchCount{1, false};
                uint64_t encoded = id;
                std::array<uint8_t, I4917_MEMORY_SIZE> program{};
                for (uint64_t i = length; i > 0; --i) {
                    program[static_cast<size_t>(i - 1)] = static_cast<uint8_t>(encoded & 15U);
                    encoded >>= 4;
                }
                first = program;
            } else if (result.output_characters == best) {
                if (winners.is_zero()) {
                    winners = SearchCount{1, false};
                    uint64_t encoded = id;
                    for (uint64_t i = length; i > 0; --i) {
                        first[static_cast<size_t>(i - 1)] = static_cast<uint8_t>(encoded & 15U);
                        encoded >>= 4;
                    }
                } else {
                    winners.increment();
                }
            }
        } else if (result.termination == I4917_CYCLE) {
            cycled.increment();
        } else {
            errors.increment();
        }
        if (full_space && id == UINT64_MAX)
            break;
        ++id;
    }
    const uint64_t static_count = statically_pruned.low;
    const std::string candidate_count = std::to_string(searched - static_count);
    const std::string search_space_count = full_space ? "18446744073709551616" : std::to_string(total);
    const std::string halted_text = halted.text();
    const std::string cycled_text = cycled.text();
    const std::string errors_text = errors.text();
    const std::string winners_text = winners.text();
    if (json) {
        std::printf("{\"schema\":\"4917-search-v2\",\"length\":%" PRIu64
                    ",\"candidate_count\":\"%s\",\"search_space_count\":\"%s\","
                    "\"skipped_candidate_count\":\"%s\",\"statically_pruned\":\"%s\",\"halted\":\"%s"
                    "\",\"cycled\":\"%s\",\"errors\":\"%s\",\"exhaustive\":%s,"
                    "\"best_output_characters\":\"%" PRIu64 "\",\"winner_count\":\"%s"
                    "\",\"first_winner\":[",
                    length, candidate_count.c_str(), search_space_count.c_str(),
                    std::to_string(skipped + static_count).c_str(),
                    std::to_string(static_count).c_str(), halted_text.c_str(), cycled_text.c_str(),
                    errors_text.c_str(), errors.is_zero() ? "true" : "false", best, winners_text.c_str());
        for (uint64_t i = 0; i < length; ++i)
            std::printf("%s%u", i ? "," : "", static_cast<unsigned>(first[static_cast<size_t>(i)]));
        std::puts("]}");
    } else {
        std::printf("searched candidates: %s\nsearch space: %s\nskipped candidates: %" PRIu64
                    "\nstatically pruned (score zero): %" PRIu64
                    "\nhalted: %s\ncycled: %s"
                    "\nerrors: %s\nexhaustive: %s\nbest output characters: %" PRIu64
                    "\nwinner count: %s\n",
                    candidate_count.c_str(), search_space_count.c_str(), skipped + static_count, static_count,
                    halted_text.c_str(), cycled_text.c_str(), errors_text.c_str(),
                    errors.is_zero() ? "yes" : "no", best, winners_text.c_str());
    }
    return 0;
}

struct SearchRegion {
    uint16_t fixed_cells;
    uint64_t values;
};

static uint64_t region_representative_id(const SearchRegion &region, uint64_t length) {
    uint64_t id = 0;
    for (uint64_t cell = 0; cell < length; ++cell)
        id = (id << 4U) | ((region.values >> (4U * cell)) & 15U);
    return id;
}

static uint64_t pow16(unsigned exponent) {
    return uint64_t{1} << (4U * exponent);
}

static uint64_t pow13(unsigned exponent) {
    uint64_t value = 1;
    while (exponent-- > 0)
        value *= 13U;
    return value;
}

static bool is_output_or_store_nibble(uint64_t nibble) {
    return nibble == 8U || nibble == 11U || nibble == 12U;
}

static uint64_t static_suffix_values_less_than(uint64_t suffix, unsigned digits) {
    uint64_t less = 0;
    for (unsigned position = 0; position < digits; ++position) {
        const unsigned remaining = digits - position - 1U;
        const unsigned shift = 4U * remaining;
        const unsigned digit = static_cast<unsigned>((suffix >> shift) & 15U);
        unsigned allowed_less = 0;
        for (unsigned value = 0; value < digit; ++value)
            if (!is_output_or_store_nibble(value))
                ++allowed_less;
        less += static_cast<uint64_t>(allowed_less) * pow13(remaining);
        if (is_output_or_store_nibble(digit))
            return less;
    }
    return less;
}

int generalized_search_cmd(uint64_t length, bool json) {
    if (length < 1 || length > I4917_MEMORY_SIZE) {
        std::fprintf(stderr, "search length must be from 1 through %u\n",
                     static_cast<unsigned>(I4917_MEMORY_SIZE));
        return 2;
    }

    SearchCount halted, cycled, errors, winners, statically_pruned;
    uint64_t best = 1;
    uint64_t first_id = 0;
    bool have_first = false;
    uint64_t simulated_representatives = 0;
    uint64_t generalized_candidates = 0;
    const uint64_t total = length == I4917_MEMORY_SIZE
        ? 0 : (uint64_t{1} << (4U * static_cast<uint32_t>(length)));
    const uint64_t skipped = pow16(static_cast<unsigned>(length - 1U));
    const uint16_t in_length = static_cast<uint16_t>((uint32_t{1} << length) - 1U);

    // Cell zero is the most significant search digit and cannot be zero.
    // Each region fixes some nibbles and leaves the rest free. For a traced
    // representative, its accessed free cells are fixed to the representative
    // values; the complement is a proven equivalent class. Sibling regions
    // partition the remainder without overlap.
    std::vector<SearchRegion> pending;
    pending.reserve(15);
    for (uint64_t first = 1; first < 16; ++first)
        pending.push_back(SearchRegion{1U, first});

    while (!pending.empty()) {
        SearchRegion region = pending.back();
        pending.pop_back();
        const uint16_t free_cells = static_cast<uint16_t>(in_length & ~region.fixed_cells);
        const uint64_t representative_id = region_representative_id(region, length);
        uint16_t accesses = 0;
        uint16_t output_operand_locations = 0;
        const i4917_run_result result =
            i4917_detail::run_search_aggregate_candidate_with_accesses(
                representative_id, length, accesses, output_operand_locations);
        ++simulated_representatives;

        const uint16_t newly_fixed = static_cast<uint16_t>(free_cells & accesses);
        const unsigned class_free_count = static_cast<unsigned>(__builtin_popcount(
            static_cast<unsigned>(free_cells & ~newly_fixed)));
        const uint64_t class_size = pow16(class_free_count);
        const SearchRegion equivalent{
            static_cast<uint16_t>(region.fixed_cells | newly_fixed),
            region.values};

        // The representative has zero in every previously free cell. Split
        // the non-equivalent remainder by the first touched cell that differs.
        uint16_t earlier_touched = 0;
        for (uint64_t cell = 1; cell < length; ++cell) {
            const uint16_t bit = static_cast<uint16_t>(uint16_t{1} << cell);
            if ((newly_fixed & bit) == 0)
                continue;
            for (uint64_t value = 1; value < 16; ++value) {
                SearchRegion child{
                    static_cast<uint16_t>(region.fixed_cells | earlier_touched | bit),
                    region.values | (value << (4U * cell))};
                pending.push_back(child);
            }
            earlier_touched = static_cast<uint16_t>(earlier_touched | bit);
        }

        const uint64_t class_id = region_representative_id(equivalent, length);
        const bool contains_static_opcode = !has_no_output_or_store(class_id);
        const uint64_t pruned_in_class = contains_static_opcode
            ? 0 : pow13(class_free_count);
        statically_pruned.add(pruned_in_class);
        generalized_candidates += class_size;

        if (result.termination == I4917_HALTED) {
            halted.add(class_size - pruned_in_class);
            if (result.output_characters > best) {
                best = result.output_characters;
                winners = SearchCount{};
                winners.add(class_size - pruned_in_class);
                first_id = class_id;
                have_first = true;
            } else if (result.output_characters == best && class_size > pruned_in_class) {
                winners.add(class_size - pruned_in_class);
                if (!have_first || class_id < first_id) {
                    first_id = class_id;
                    have_first = true;
                }
            }
        } else if (result.termination == I4917_CYCLE) {
            cycled.add(class_size - pruned_in_class);
        } else {
            errors.add(class_size - pruned_in_class);
        }
    }

    const uint64_t searched = length == I4917_MEMORY_SIZE
        ? (uint64_t{15} << 60U) : total - skipped;
    const std::string candidate_count = std::to_string(searched - statically_pruned.low);
    const std::string search_space_count = length == I4917_MEMORY_SIZE
        ? "18446744073709551616" : std::to_string(total);
    const std::string halted_text = halted.text();
    const std::string cycled_text = cycled.text();
    const std::string errors_text = errors.text();
    const std::string winners_text = winners.text();
    if (json) {
        std::printf("{\"schema\":\"4917-search-v2\",\"length\":%" PRIu64
                    ",\"candidate_count\":\"%s\",\"search_space_count\":\"%s\","
                    "\"skipped_candidate_count\":\"%s\",\"statically_pruned\":\"%s\","
                    "\"halted\":\"%s\",\"cycled\":\"%s\",\"errors\":\"%s\","
                    "\"exhaustive\":%s,\"best_output_characters\":\"%" PRIu64
                    "\",\"winner_count\":\"%s\",\"first_winner\":[",
                    length, candidate_count.c_str(), search_space_count.c_str(),
                    std::to_string(skipped + statically_pruned.low).c_str(),
                    std::to_string(statically_pruned.low).c_str(), halted_text.c_str(),
                    cycled_text.c_str(), errors_text.c_str(),
                    errors.is_zero() ? "true" : "false", best, winners_text.c_str());
        for (uint64_t cell = 0; cell < length; ++cell) {
            const unsigned nibble = have_first
                ? static_cast<unsigned>((first_id >> (4U * (length - cell - 1U))) & 15U)
                : 0U;
            std::printf("%s%u", cell ? "," : "", nibble);
        }
        std::printf("],\"simulated_representatives\":\"%" PRIu64
                    "\",\"generalized_candidates\":\"%" PRIu64 "\"}\n",
                    simulated_representatives, generalized_candidates);
    } else {
        std::printf("searched candidates: %s\nsearch space: %s\nskipped candidates: %" PRIu64
                    "\nstatically pruned (score zero): %" PRIu64
                    "\nhalted: %s\ncycled: %s\nerrors: %s\nexhaustive: %s\n"
                    "best output characters: %" PRIu64 "\nwinner count: %s\n"
                    "simulated representatives: %" PRIu64 "\ngeneralized candidates: %" PRIu64 "\n",
                    candidate_count.c_str(), search_space_count.c_str(),
                    skipped + statically_pruned.low, statically_pruned.low,
                    halted_text.c_str(), cycled_text.c_str(), errors_text.c_str(),
                    errors.is_zero() ? "yes" : "no", best, winners_text.c_str(),
                    simulated_representatives, generalized_candidates);
    }
    return 0;
}

int repeat_trigger_search_cmd(uint64_t length, bool json) {
    if (length < 1 || length > I4917_MEMORY_SIZE) {
        std::fprintf(stderr, "search length must be from 1 through %u\n", static_cast<unsigned>(I4917_MEMORY_SIZE));
        return 2;
    }
    const bool full = length == I4917_MEMORY_SIZE;
    const uint64_t total = full ? 0 : pow16(static_cast<unsigned>(length));
    const uint64_t skipped = pow16(static_cast<unsigned>(length - 1U));
    const uint64_t searched = full ? (uint64_t{15} << 60U) : total - skipped;
    SearchCount halted, cycled, errors, winners, pruned;
    uint64_t best = 1, first_id = 0;
    bool have_first = false, have_previous = false, trace_next = false;
    i4917_run_result previous{};
    uint64_t id = skipped, reps = 0, covered = 0;
    const uint64_t max_id = full ? UINT64_MAX : total - 1U;
    while (id <= max_id) {
        if (has_no_output_or_store(id)) {
            pruned.increment();
            ++covered;
            have_previous = false;
            if (id == UINT64_MAX) break;
            ++id;
            continue;
        }
        uint64_t amount = 1, advance = 1;
        uint16_t accesses = 0;
        uint16_t output_operand_locations = 0;
        i4917_run_result result;
        const bool tracked = trace_next;
        if (tracked) {
            result = i4917_detail::run_search_aggregate_candidate_with_accesses(
                id, length, accesses, output_operand_locations);
            ++reps;
            unsigned wild = 0;
            for (uint64_t cell = length; cell > 0; --cell) {
                if (accesses & (uint16_t{1} << (cell - 1U))) break;
                ++wild;
            }
            const uint64_t block = pow16(wild), suffix = id & (block - 1U);
            advance = block - suffix;
            amount = advance;
            const uint64_t prefix = id >> (4U * wild);
            const bool prefix_output = !has_no_output_or_store(prefix);
            const uint64_t static_amount = prefix_output ? 0 :
                pow13(wild) - static_suffix_values_less_than(suffix, wild);
            pruned.add(static_amount);
            amount -= static_amount;
            covered += block - suffix;
            trace_next = false;
            have_previous = false;
        } else {
            result = i4917_detail::run_search_aggregate_candidate(id, length);
            ++reps;
            ++covered;
            if (have_previous && previous.termination == result.termination &&
                previous.output_characters == result.output_characters && previous.steps == result.steps)
                trace_next = true;
            previous = result;
            have_previous = true;
        }
        if (result.termination == I4917_HALTED) {
            halted.add(amount);
            if (amount && result.output_characters > best) {
                best = result.output_characters; winners = SearchCount{}; winners.add(amount); first_id = id; have_first = true;
            } else if (amount && result.output_characters == best) {
                if (winners.is_zero()) { first_id = id; have_first = true; }
                winners.add(amount);
            }
        } else if (result.termination == I4917_CYCLE) cycled.add(amount);
        else errors.add(amount);
        if (id > max_id - (advance - 1U)) break;
        id += advance;
    }
    const std::string candidate_count = std::to_string(searched - pruned.low);
    const std::string search_space = full ? "18446744073709551616" : std::to_string(total);
    if (json) {
        std::printf("{\"schema\":\"4917-search-v2\",\"length\":%" PRIu64
                    ",\"candidate_count\":\"%s\",\"search_space_count\":\"%s\",\"skipped_candidate_count\":\"%s\",\"statically_pruned\":\"%s\",\"halted\":\"%s\",\"cycled\":\"%s\",\"errors\":\"%s\",\"exhaustive\":%s,\"best_output_characters\":\"%" PRIu64 "\",\"winner_count\":\"%s\",\"first_winner\":[",
                    length, candidate_count.c_str(), search_space.c_str(), std::to_string(skipped + pruned.low).c_str(), pruned.text().c_str(), halted.text().c_str(), cycled.text().c_str(), errors.text().c_str(), errors.is_zero()?"true":"false", best, winners.text().c_str());
        for (uint64_t c=0;c<length;++c) std::printf("%s%u",c?",":"", have_first?unsigned((first_id>>(4U*(length-c-1U)))&15U):0U);
        std::printf("],\"simulated_representatives\":\"%" PRIu64 "\",\"generalized_candidates\":\"%" PRIu64 "\"}\n", reps, covered);
    } else std::printf("searched candidates: %s\n", candidate_count.c_str());
    return 0;
}

int generalized_cursor_search_cmd(uint64_t length, bool json, bool early_stop_trigger = false,
                                  bool break_even_trigger = false) {
    if (length < 1 || length > I4917_MEMORY_SIZE) {
        std::fprintf(stderr, "search length must be from 1 through %u\n",
                     static_cast<unsigned>(I4917_MEMORY_SIZE));
        return 2;
    }

    SearchCount halted, cycled, errors, winners, statically_pruned;
    uint64_t best = 1;
    uint64_t first_id = 0;
    bool have_first = false;
    uint64_t simulated_representatives = 0;
    uint64_t generalized_candidates = 0;
    const bool full_space = length == I4917_MEMORY_SIZE;
    const uint64_t total = full_space ? 0 : pow16(static_cast<unsigned>(length));
    const uint64_t skipped = pow16(static_cast<unsigned>(length - 1U));
    const uint16_t in_length = static_cast<uint16_t>((uint32_t{1} << length) - 1U);
    uint64_t id = skipped;
    uint64_t fast_since_probe = 0;

    // Process numeric ID ranges in ascending, non-overlapping order. A trace
    // can certify a suffix wildcard only when every cell in that suffix is
    // untouched. We account for the remaining suffix interval, then carry into
    // the first fixed cell to its left and zero the suffix for the next range.
    while (full_space || id < total) {
        uint16_t accesses = in_length;
        uint16_t output_operand_locations = 0;
        i4917_run_result result;
        bool probe = false;
        if (!early_stop_trigger && !break_even_trigger) {
            result = i4917_detail::run_search_aggregate_candidate_with_accesses(
                id, length, accesses, output_operand_locations);
            ++simulated_representatives;
        } else if (early_stop_trigger) {
            result = i4917_detail::run_search_aggregate_candidate(id, length);
            ++simulated_representatives;
            // The hint only chooses whether to pay for a trace. It never
            // prunes a candidate. Short lengths use a floor of two steps.
            const uint64_t trigger_steps = std::max<uint64_t>(2U, length / 3U);
            if (result.termination == I4917_HALTED && result.steps <= trigger_steps) {
                result = i4917_detail::run_search_aggregate_candidate_with_accesses(
                    id, length, accesses, output_operand_locations);
                ++simulated_representatives;
            }
        } else {
            probe = fast_since_probe >= 256U;
            result = probe
                ? i4917_detail::run_search_aggregate_candidate_with_accesses(
                      id, length, accesses, output_operand_locations)
                : i4917_detail::run_search_aggregate_candidate(id, length);
            if (probe)
                fast_since_probe = 0;
            else
                ++fast_since_probe;
            ++simulated_representatives;
        }

        unsigned wildcard_suffix = 0;
        for (uint64_t cell = length; cell > 0; --cell) {
            const uint16_t bit = static_cast<uint16_t>(uint16_t{1} << (cell - 1U));
            if ((accesses & bit) != 0)
                break;
            ++wildcard_suffix;
        }
        const uint64_t block_size = pow16(wildcard_suffix);
        const uint64_t suffix = id & (block_size - 1U);
        uint64_t class_size = block_size - suffix;
        // Spend tracking cost only when the certified suffix covers at least
        // four IDs. Otherwise count this probe once and resume fast runs.
        if (break_even_trigger && probe && class_size < 4U) {
            wildcard_suffix = 0;
            class_size = 1;
        }
        const uint64_t prefix = id >> (4U * wildcard_suffix);
        const unsigned prefix_digits = static_cast<unsigned>(length - wildcard_suffix);
        const bool prefix_has_output_or_store = !has_no_output_or_store(prefix);
        const uint64_t static_in_class = prefix_has_output_or_store
            ? 0
            : pow13(wildcard_suffix) -
                static_suffix_values_less_than(suffix, wildcard_suffix);
        const uint64_t evaluated_in_class = class_size - static_in_class;

        statically_pruned.add(static_in_class);
        generalized_candidates += class_size;

        if (result.termination == I4917_HALTED) {
            halted.add(evaluated_in_class);
            if (evaluated_in_class != 0 && result.output_characters > best) {
                best = result.output_characters;
                winners = SearchCount{};
                winners.add(evaluated_in_class);
                first_id = id;
                have_first = true;
            } else if (evaluated_in_class != 0 && result.output_characters == best) {
                if (winners.is_zero()) {
                    first_id = id;
                    have_first = true;
                }
                winners.add(evaluated_in_class);
            }
        } else if (result.termination == I4917_CYCLE) {
            cycled.add(evaluated_in_class);
        } else {
            errors.add(evaluated_in_class);
        }

        const uint64_t prefix_limit = prefix_digits == I4917_MEMORY_SIZE
            ? 0 : pow16(prefix_digits);
        const bool last_prefix = prefix_digits == I4917_MEMORY_SIZE
            ? prefix == UINT64_MAX
            : prefix + 1U == prefix_limit;
        if (last_prefix)
            break;
        id = (prefix + 1U) << (4U * wildcard_suffix);
    }

    const uint64_t searched = full_space
        ? (uint64_t{15} << 60U) : total - skipped;
    const std::string candidate_count = std::to_string(searched - statically_pruned.low);
    const std::string search_space_count = full_space
        ? "18446744073709551616" : std::to_string(total);
    const std::string halted_text = halted.text();
    const std::string cycled_text = cycled.text();
    const std::string errors_text = errors.text();
    const std::string winners_text = winners.text();
    if (json) {
        std::printf("{\"schema\":\"4917-search-v2\",\"length\":%" PRIu64
                    ",\"candidate_count\":\"%s\",\"search_space_count\":\"%s\","
                    "\"skipped_candidate_count\":\"%s\",\"statically_pruned\":\"%s\","
                    "\"halted\":\"%s\",\"cycled\":\"%s\",\"errors\":\"%s\","
                    "\"exhaustive\":%s,\"best_output_characters\":\"%" PRIu64
                    "\",\"winner_count\":\"%s\",\"first_winner\":[",
                    length, candidate_count.c_str(), search_space_count.c_str(),
                    std::to_string(skipped + statically_pruned.low).c_str(),
                    std::to_string(statically_pruned.low).c_str(), halted_text.c_str(),
                    cycled_text.c_str(), errors_text.c_str(), errors.is_zero() ? "true" : "false",
                    best, winners_text.c_str());
        for (uint64_t cell = 0; cell < length; ++cell) {
            const unsigned nibble = have_first
                ? static_cast<unsigned>((first_id >> (4U * (length - cell - 1U))) & 15U)
                : 0U;
            std::printf("%s%u", cell ? "," : "", nibble);
        }
        std::printf("],\"simulated_representatives\":\"%" PRIu64
                    "\",\"generalized_candidates\":\"%" PRIu64 "\"}\n",
                    simulated_representatives, generalized_candidates);
    } else {
        std::printf("searched candidates: %s\nsearch space: %s\nskipped candidates: %" PRIu64
                    "\nstatically pruned (score zero): %" PRIu64
                    "\nhalted: %s\ncycled: %s\nerrors: %s\nexhaustive: %s\n"
                    "best output characters: %" PRIu64 "\nwinner count: %s\n"
                    "simulated representatives: %" PRIu64 "\ngeneralized candidates: %" PRIu64 "\n",
                    candidate_count.c_str(), search_space_count.c_str(),
                    skipped + statically_pruned.low, statically_pruned.low,
                    halted_text.c_str(), cycled_text.c_str(), errors_text.c_str(),
                    errors.is_zero() ? "yes" : "no", best, winners_text.c_str(),
                    simulated_representatives, generalized_candidates);
    }
    return 0;
}

void program_json(const std::array<uint8_t, I4917_MEMORY_SIZE> &program, size_t length) {
    std::printf("[");
    for (size_t i = 0; i < length; ++i)
        std::printf("%s%u", i ? "," : "", static_cast<unsigned>(program[i]));
    std::printf("]");
}

int dataset_cmd(uint64_t length, uint64_t count, uint64_t max_steps,
                const std::string &strategy, const std::string &initial_program,
                uint64_t seed) {
    if (length < 1 || length > I4917_MEMORY_SIZE) {
        std::fprintf(stderr, "dataset length must be from 1 through %u\n",
                     static_cast<unsigned>(I4917_MEMORY_SIZE));
        return 2;
    }
    if (strategy != "random" && strategy != "mutate" && strategy != "template") {
        std::fputs("dataset strategy must be 'random', 'mutate', or 'template'\n", stderr);
        return 2;
    }
    if (strategy == "template" && length < 10) {
        std::fputs("template strategy supports declared lengths 10 through 16\n", stderr);
        return 2;
    }
    if (strategy != "mutate" && !initial_program.empty()) {
        std::fputs("dataset --program is only valid with --strategy mutate\n", stderr);
        return 2;
    }

    std::array<uint8_t, I4917_MEMORY_SIZE> incumbent{};
    if (strategy == "mutate") {
        size_t initial_length = 0;
        if (!parse_csv(initial_program, incumbent, initial_length) || initial_length != length) {
            std::fputs("mutate strategy requires --program with exactly --length nibbles\n", stderr);
            return 2;
        }
    }

    std::mt19937_64 random(seed);
    std::uniform_int_distribution<unsigned> nibble(0, 15);
    std::uniform_int_distribution<size_t> position(0, static_cast<size_t>(length - 1));
    uint64_t incumbent_score = 0;
    bool have_halted_incumbent = false;

    for (uint64_t sample = 0; sample < count; ++sample) {
        std::array<uint8_t, I4917_MEMORY_SIZE> candidate{};
        if (strategy == "random") {
            for (size_t i = 0; i < length; ++i)
                candidate[i] = static_cast<uint8_t>(nibble(random));
        } else if (strategy == "template") {
            // The length-16 staged counter from explainers/length-16.md. Cells
            // 2 and 15 are exposed as template parameters; all execution is
            // still evaluated by the direct simulator below.
            constexpr std::array<uint8_t, I4917_MEMORY_SIZE> staged_counter = {
                1, 8, 15, 14, 4, 2, 4, 15, 0, 9, 2, 5, 11, 2, 14, 2};
            candidate = staged_counter;
            candidate[2] = static_cast<uint8_t>(nibble(random));
            candidate[15] = static_cast<uint8_t>(nibble(random));
        } else if (sample == 0) {
            candidate = incumbent;
        } else {
            candidate = incumbent;
            const size_t changed = position(random);
            uint8_t value = static_cast<uint8_t>(nibble(random));
            if (value == candidate[changed])
                value = static_cast<uint8_t>((value + 1U) & 15U);
            candidate[changed] = value;
        }

        i4917_state initial;
        i4917_init(&initial, candidate.data(), static_cast<size_t>(length));
        const i4917_run_result result = i4917_run_bounded(&initial, max_steps);
        const bool halted = result.termination == I4917_HALTED;
        const char *status = halted ? "halted" :
                             result.termination == I4917_LIMIT_REACHED ? "unresolved" :
                             result.termination == I4917_CYCLE ? "cycle" : "error";
        if (strategy == "mutate" && halted &&
            (!have_halted_incumbent || result.output_characters > incumbent_score)) {
            incumbent = candidate;
            incumbent_score = result.output_characters;
            have_halted_incumbent = true;
        }

        std::printf("{\"schema\":\"4917-dataset-v1\",\"sample\":\"%" PRIu64
                    "\",\"length\":%" PRIu64 ",\"program\":",
                    sample, length);
        program_json(candidate, static_cast<size_t>(length));
        std::printf(",\"strategy\":\"%s\",\"seed\":\"%" PRIu64
                    "\",\"max_steps\":\"%" PRIu64
                    "\",\"status\":\"%s\",\"output_characters\":",
                    strategy.c_str(), seed, max_steps, status);
        if (halted)
            std::printf("\"%" PRIu64 "\"", result.output_characters);
        else
            std::printf("null");
        std::printf(",\"observed_output_characters\":\"%" PRIu64
                    "\",\"steps\":\"%" PRIu64 "\"}\n",
                    result.output_characters, result.steps);
        if (result.termination == I4917_RUN_ERROR)
            return 1;
    }
    return 0;
}

void command_usage(const char *command) {
    std::fprintf(stderr, "Usage: 4917-cpp %s [OPTIONS]\n", command);
}

bool read_number(const std::string &text, const char *command, const char *option, uint64_t &value) {
    if (number(text, value))
        return true;
    command_usage(command);
    std::fprintf(stderr, "invalid nonnegative decimal value for %s: '%s'\n", option, text.c_str());
    return false;
}

} // namespace

int main(int argc, char **argv) {
    CLI::App app{"4917 microprocessor program runner and search tool"};
    app.require_subcommand(1);

    std::string program;
    std::string memory;
    std::string length_text;
    bool generalize = false;
    bool generalize_cursor = false;
    bool no_generalize = false;
    bool cursor_trigger_repeat = false;
    bool cursor_trigger_early_stop = false;
    bool cursor_break_even = false;
    std::string max_steps_text = "10000";
    std::string dataset_length_text, dataset_count_text = "1000", dataset_max_steps_text = "1000000";
    std::string strategy = "random", dataset_program;
    std::string seed_text = "1";
    std::string r0_text = "0", r1_text = "0", pc_text = "0", output_text = "0";
    bool json = false;

    CLI::App *run = app.add_subcommand("run", "Execute a program");
    run->add_option("--program", program, "Program values (1-16 nibbles)")
        ->required()->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    run->add_option("--max-steps", max_steps_text, "Stop after at most N instructions")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    run->add_flag("--json", json, "Write machine-readable JSON")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);

    CLI::App *trace = app.add_subcommand("trace", "Show every instruction a program executes");
    trace->add_option("--program", program, "Program values (1-16 nibbles)")
        ->required()->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    CLI::Option *trace_limit = trace->add_option(
        "--max-steps", max_steps_text, "Stop after at most N instructions (default: HALT or a repeated state)")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    trace->add_flag("--json", json, "Write one JSON object per instruction")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);

    CLI::App *search = app.add_subcommand(
        "search", "Exhaustively search programs of a given length (repeat-triggered generalization by default)");
    search->add_option("--length", length_text, "Program length (1-16)")
        ->required()->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    search->add_flag("--json", json, "Write machine-readable JSON")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    search->add_flag("--generalize", generalize,
                     "Skip execution-equivalent program families using traced memory accesses")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    search->add_flag("--generalize-cursor", generalize_cursor,
                     "Skip contiguous wildcard suffixes with a monotone search cursor")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    search->add_flag("--no-generalize", no_generalize,
                     "Disable the default repeat-signature trigger and evaluate every candidate")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    search->add_flag("--cursor-trigger-repeat", cursor_trigger_repeat,
                     "Start cursor generalization after adjacent candidates share a result signature")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    search->add_flag("--cursor-trigger-early-stop", cursor_trigger_early_stop,
                     "Use a short-halt hint before tracing cursor intervals (threshold max(2, length/3))")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    search->add_flag("--cursor-trigger-break-even", cursor_break_even,
                     "Probe periodically and aggregate certified suffixes of at least four IDs")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);

    CLI::App *dataset = app.add_subcommand("dataset", "Generate directly evaluated candidate labels as JSONL");
    dataset->add_option("--length", dataset_length_text, "Declared program length (1-16)")
        ->required()->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    dataset->add_option("--count", dataset_count_text, "Number of candidates to evaluate")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    dataset->add_option("--strategy", strategy, "Candidate source: random, mutate, or template")
        ->check(CLI::IsMember({"random", "mutate", "template"}))->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    dataset->add_option("--program", dataset_program, "Mutation seed program (required for mutate)")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    dataset->add_option("--seed", seed_text, "Deterministic random seed")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    dataset->add_option("--max-steps", dataset_max_steps_text, "Per-candidate execution budget")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);

    CLI::App *step = app.add_subcommand("step", "Execute one instruction from a supplied state");
    step->add_option("--memory", memory, "Exactly 16 memory nibbles")
        ->required()->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    step->add_option("--r0", r0_text, "Initial r0 value (0-15)")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    step->add_option("--r1", r1_text, "Initial r1 value (0-15)")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    step->add_option("--pc", pc_text, "Initial program counter (0-15)")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    step->add_option("--output-characters", output_text, "Initial output-character count")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);
    step->add_flag("--json", json, "Write machine-readable JSON")
        ->multi_option_policy(CLI::MultiOptionPolicy::Throw);

    if (argc > 1 && std::strcmp(argv[1], "--help") != 0 && std::strcmp(argv[1], "-h") != 0 &&
        std::strcmp(argv[1], "run") != 0 && std::strcmp(argv[1], "trace") != 0 &&
        std::strcmp(argv[1], "search") != 0 &&
        std::strcmp(argv[1], "step") != 0 && std::strcmp(argv[1], "dataset") != 0) {
        std::fprintf(stderr, "4917-cpp: unknown command '%s'\nUsage: 4917-cpp <command> [OPTIONS]\n",
                     argv[1]);
        return 2;
    }

    try {
        app.parse(argc, argv);
    } catch (const CLI::ParseError &error) {
        if (error.get_name() == "CallForHelp")
            return app.exit(error);
        std::fprintf(stderr, "Usage: 4917-cpp %s [OPTIONS]\nError: %s\n",
                     argc > 1 ? argv[1] : "<command>", error.what());
        return 2;
    }

    uint64_t limit = 10000;
    if (run->parsed()) {
        if (!read_number(max_steps_text, "run", "--max-steps", limit))
            return 2;
    }
    if (dataset->parsed()) {
        uint64_t length = 0, count = 0, dataset_max_steps = 0, seed = 0;
        if (!read_number(dataset_length_text, "dataset", "--length", length) ||
            !read_number(dataset_count_text, "dataset", "--count", count) ||
            !read_number(dataset_max_steps_text, "dataset", "--max-steps", dataset_max_steps) ||
            !read_number(seed_text, "dataset", "--seed", seed))
            return 2;
        return dataset_cmd(length, count, dataset_max_steps, strategy, dataset_program, seed);
    }
    if (trace->parsed()) {
        if (!read_number(max_steps_text, "trace", "--max-steps", limit))
            return 2;
        return trace_cmd(program, trace_limit->count() > 0, limit, json);
    }
    if (run->parsed())
        return run_cmd(program, limit, json);
    if (search->parsed()) {
        uint64_t length = 0;
        if (!read_number(length_text, "search", "--length", length))
            return 2;
        if (length < 1 || length > I4917_MEMORY_SIZE) {
            command_usage("search");
            std::fprintf(stderr, "search length must be from 1 through %u (got '%s')\n",
                         static_cast<unsigned>(I4917_MEMORY_SIZE), length_text.c_str());
            return 2;
        }
        const unsigned generalization_modes = static_cast<unsigned>(generalize) +
            static_cast<unsigned>(generalize_cursor) +
            static_cast<unsigned>(no_generalize) +
            static_cast<unsigned>(cursor_trigger_repeat) +
            static_cast<unsigned>(cursor_trigger_early_stop) +
            static_cast<unsigned>(cursor_break_even);
        if (generalization_modes > 1U) {
            std::fputs("search generalization options are mutually exclusive\n", stderr);
            return 2;
        }
        if (no_generalize)
            return search_cmd(length, json);
        if (cursor_trigger_repeat)
            return repeat_trigger_search_cmd(length, json);
        if (cursor_trigger_early_stop)
            return generalized_cursor_search_cmd(length, json, true);
        if (cursor_break_even)
            return generalized_cursor_search_cmd(length, json, false, true);
        if (generalize_cursor)
            return generalized_cursor_search_cmd(length, json);
        if (generalize)
            return generalized_search_cmd(length, json);
        return repeat_trigger_search_cmd(length, json);
    }

    uint64_t r0 = 0, r1 = 0, pc = 0, output_characters = 0;
    if (!read_number(r0_text, "step", "--r0", r0) || !read_number(r1_text, "step", "--r1", r1) ||
        !read_number(pc_text, "step", "--pc", pc) ||
        !read_number(output_text, "step", "--output-characters", output_characters))
        return 2;
    if (r0 > 15 || r1 > 15 || pc > 15) {
        const char *option = r0 > 15 ? "--r0" : r1 > 15 ? "--r1" : "--pc";
        command_usage("step");
        std::fprintf(stderr, "%s must be from 0 through 15\n", option);
        return 2;
    }
    return step_cmd(memory, r0, r1, pc, output_characters, json);
}
