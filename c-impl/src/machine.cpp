#include "4917/machine.h"
#include "candidate_range.hpp"
#include "machine_internal.hpp"

#include <algorithm>
#include <cstring>
#include <tuple>
#include <unordered_set>
#include <vector>

struct i4917_resume_key {
    std::array<uint8_t, I4917_MEMORY_SIZE> memory{};
    uint8_t r0 = 0;
    uint8_t r1 = 0;
    uint8_t pc = 0;

    friend bool operator==(const i4917_resume_key &a, const i4917_resume_key &b) {
        return a.memory == b.memory && a.r0 == b.r0 && a.r1 == b.r1 && a.pc == b.pc;
    }
    friend bool operator<(const i4917_resume_key &a, const i4917_resume_key &b) {
        return std::tie(a.memory, a.r0, a.r1, a.pc) < std::tie(b.memory, b.r0, b.r1, b.pc);
    }
};

struct i4917_resume_key_hash {
    size_t operator()(const i4917_resume_key &key) const noexcept {
        uint64_t hash = 1469598103934665603ULL;
        const auto add = [&hash](uint8_t byte) {
            hash ^= byte;
            hash *= 1099511628211ULL;
        };
        for (uint8_t byte : key.memory) add(byte);
        add(key.r0);
        add(key.r1);
        add(key.pc);
        return static_cast<size_t>(hash);
    }
};

struct i4917_resumable {
    i4917_state state{};
    uint64_t steps = 0;
    uint64_t initial_output = 0;
    bool done = false;
    i4917_resume_status terminal = I4917_RESUME_PENDING;
    i4917_run_result final{};
    std::unordered_set<i4917_resume_key, i4917_resume_key_hash> visited;
};

bool i4917_state_valid(const i4917_state *s) {
    if (s == NULL || s->r0 > 15 || s->r1 > 15 || s->pc > 15)
        return false;
    for (size_t i = 0; i < I4917_MEMORY_SIZE; ++i)
        if (s->memory[i] > 15)
            return false;
    return true;
}

void i4917_init(i4917_state *s, const uint8_t *program, size_t length) {
    memset(s, 0, sizeof(*s));
    if (length > I4917_MEMORY_SIZE)
        length = I4917_MEMORY_SIZE;
    if (program != NULL && length != 0)
        memcpy(s->memory, program, length);
}

i4917_error i4917_step(i4917_state *s, i4917_event *event) {
    if (!i4917_state_valid(s) || event == NULL)
        return I4917_INVALID_STATE;
    *event = {};
    const uint8_t pc = s->pc;
    const uint8_t op = s->memory[pc];
    const uint8_t operand_pc = (uint8_t)((pc + 1u) & 15u);
    const uint8_t after_operand = (uint8_t)((pc + 2u) & 15u);
    const uint8_t operand = s->memory[operand_pc];
    const uint8_t target = s->memory[operand];
    const uint8_t next = (uint8_t)((pc + 1u) & 15u);
    switch (op) {
    case 0:
        s->pc = next;
        event->halted = true;
        break;
    case 1:
        s->r0 = (uint8_t)((s->r0 + s->r1) & 15u);
        s->pc = next;
        break;
    case 2:
        s->r0 = (uint8_t)((s->r0 + 16u - s->r1) & 15u);
        s->pc = next;
        break;
    case 3:
        s->r0 = (uint8_t)((s->r0 + 1u) & 15u);
        s->pc = next;
        break;
    case 4:
        s->r1 = (uint8_t)((s->r1 + 1u) & 15u);
        s->pc = next;
        break;
    case 5:
        s->r0 = (uint8_t)((s->r0 - 1u) & 15u);
        s->pc = next;
        break;
    case 6:
        s->r1 = (uint8_t)((s->r1 - 1u) & 15u);
        s->pc = next;
        break;
    case 7:
        s->pc = next;
        break;
    case 8:
        if (s->output_characters > UINT64_MAX - (operand < 10 ? 1u : 2u))
            return I4917_OVERFLOW;
        s->output_characters += operand < 10 ? 1u : 2u;
        s->pc = after_operand;
        event->emitted = true;
        event->value = operand;
        break;
    case 9:
        s->r0 = target;
        s->pc = after_operand;
        break;
    case 10:
        s->r1 = target;
        s->pc = after_operand;
        break;
    case 11:
        s->memory[operand] = s->r0;
        s->pc = after_operand;
        break;
    case 12:
        s->memory[operand] = s->r1;
        s->pc = after_operand;
        break;
    case 13:
        s->pc = operand;
        break;
    case 14:
        s->pc = s->r0 == 0 ? operand : after_operand;
        break;
    case 15:
        s->pc = s->r0 != 0 ? operand : after_operand;
        break;
    default:
        return I4917_INVALID_STATE;
    }
    return I4917_OK;
}

static bool same_execution(const i4917_state *a, const i4917_state *b) {
    return a->r0 == b->r0 && a->r1 == b->r1 && a->pc == b->pc &&
           std::memcmp(a->memory, b->memory, I4917_MEMORY_SIZE) == 0;
}

static i4917_run_result result(i4917_state s, uint64_t steps, uint64_t start_output,
                               i4917_termination why) {
    i4917_run_result r = {s, steps, s.output_characters - start_output, why};
    return r;
}

static i4917_resume_key resumable_key(const i4917_state &s) {
    i4917_resume_key key{};
    std::copy(std::begin(s.memory), std::end(s.memory), key.memory.begin());
    key.r0 = s.r0;
    key.r1 = s.r1;
    key.pc = s.pc;
    return key;
}


i4917_run_result i4917_run_bounded(const i4917_state *initial, uint64_t limit) {
    if (initial == NULL) {
        i4917_state empty{};
        return result(empty, 0, 0, I4917_RUN_ERROR);
    }
    i4917_state s = *initial;
    const uint64_t initial_output = s.output_characters;
    if (!i4917_state_valid(&s))
        return result(s, 0, initial_output, I4917_RUN_ERROR);
    uint8_t r0 = 0, r1 = 0, pc = 0;
    uint64_t output = 0;
    uint64_t steps = 0;
    while (steps < limit) {
        const uint8_t op = s.memory[pc];
        const uint8_t operand_pc = static_cast<uint8_t>((pc + 1U) & 15U);
        const uint8_t after_operand = static_cast<uint8_t>((pc + 2U) & 15U);
        const uint8_t operand = s.memory[operand_pc];
        const uint8_t next = operand_pc;
        bool halted = false;
        switch (op) {
        case 0: pc = next; halted = true; break;
        case 1: r0 = static_cast<uint8_t>((r0 + r1) & 15U); pc = next; break;
        case 2: r0 = static_cast<uint8_t>((r0 + 16U - r1) & 15U); pc = next; break;
        case 3: r0 = static_cast<uint8_t>((r0 + 1U) & 15U); pc = next; break;
        case 4: r1 = static_cast<uint8_t>((r1 + 1U) & 15U); pc = next; break;
        case 5: r0 = static_cast<uint8_t>((r0 - 1U) & 15U); pc = next; break;
        case 6: r1 = static_cast<uint8_t>((r1 - 1U) & 15U); pc = next; break;
        case 7: pc = next; break;
        case 8: {
            const uint64_t amount = operand < 10 ? 1U : 2U;
            if (output > UINT64_MAX - amount) {
                s.r0 = r0; s.r1 = r1; s.pc = pc; s.output_characters = output;
                return result(s, steps, 0, I4917_RUN_ERROR);
            }
            output += amount; pc = after_operand; break;
        }
        case 9: r0 = s.memory[operand]; pc = after_operand; break;
        case 10: r1 = s.memory[operand]; pc = after_operand; break;
        case 11: s.memory[operand] = r0; pc = after_operand; break;
        case 12: s.memory[operand] = r1; pc = after_operand; break;
        case 13: pc = operand; break;
        case 14: pc = r0 == 0 ? operand : after_operand; break;
        case 15: pc = r0 != 0 ? operand : after_operand; break;
        default:
            s.r0 = r0; s.r1 = r1; s.pc = pc; s.output_characters = output;
            return result(s, steps, 0, I4917_RUN_ERROR);
        }
        ++steps;
        if (halted) {
            s.r0 = r0; s.r1 = r1; s.pc = pc; s.output_characters = output;
            return result(s, steps, 0, I4917_HALTED);
        }
    }
    s.r0 = r0; s.r1 = r1; s.pc = pc; s.output_characters = output;
    return result(s, steps, 0, I4917_LIMIT_REACHED);
}

/* Detector states ignore output: speculative steps must not overflow before
   the actual execution does. Public stepping still validates every state. */
static void advance_execution(i4917_state *s) {
    const uint8_t pc = s->pc;
    const uint8_t next = static_cast<uint8_t>((pc + 1U) & 15U);
    const uint8_t after_operand = static_cast<uint8_t>((pc + 2U) & 15U);
    switch (s->memory[pc]) {
    case 0: s->pc = next; break;
    case 1: s->r0 = static_cast<uint8_t>((s->r0 + s->r1) & 15U); s->pc = next; break;
    case 2: s->r0 = static_cast<uint8_t>((s->r0 + 16U - s->r1) & 15U); s->pc = next; break;
    case 3: s->r0 = static_cast<uint8_t>((s->r0 + 1U) & 15U); s->pc = next; break;
    case 4: s->r1 = static_cast<uint8_t>((s->r1 + 1U) & 15U); s->pc = next; break;
    case 5: s->r0 = static_cast<uint8_t>((s->r0 - 1U) & 15U); s->pc = next; break;
    case 6: s->r1 = static_cast<uint8_t>((s->r1 - 1U) & 15U); s->pc = next; break;
    case 7: s->pc = next; break;
    case 8: s->pc = after_operand; break;
    case 9: s->r0 = s->memory[s->memory[next]]; s->pc = after_operand; break;
    case 10: s->r1 = s->memory[s->memory[next]]; s->pc = after_operand; break;
    case 11: s->memory[s->memory[next]] = s->r0; s->pc = after_operand; break;
    case 12: s->memory[s->memory[next]] = s->r1; s->pc = after_operand; break;
    case 13: s->pc = s->memory[next]; break;
    case 14: s->pc = s->r0 == 0 ? s->memory[next] : after_operand; break;
    case 15: s->pc = s->r0 != 0 ? s->memory[next] : after_operand; break;
    }
}

static i4917_run_result replay_execution(const i4917_state &initial, uint64_t limit,
                                        i4917_termination termination) {
    i4917_state s = initial;
    for (uint64_t n = 0; n < limit; ++n) {
        i4917_event event;
        if (i4917_step(&s, &event) != I4917_OK)
            return result(s, n, 0, I4917_RUN_ERROR);
        if (event.halted)
            return result(s, n + 1, 0, I4917_HALTED);
    }
    return result(s, limit, 0, termination);
}

/* Strictly increasing PCs cannot revisit an execution state. Count this
   prefix directly, then use constant-space Floyd detection if control goes
   backwards or wraps. Replay restores the first-repeat output semantics. */
static i4917_run_result run_initialized(i4917_state start) {
    i4917_state probe = start;
    for (uint64_t n = 0;; ++n) {
        const uint8_t old_pc = probe.pc;
        i4917_event event;
        if (i4917_step(&probe, &event) != I4917_OK)
            return result(probe, n, 0, I4917_RUN_ERROR);
        if (event.halted)
            return result(probe, n + 1, 0, I4917_HALTED);
        if (probe.pc <= old_pc)
            break;
    }

    i4917_state tortoise = start;
    i4917_state hare = start;
    uint64_t rounds = 0;
    do {
        advance_execution(&tortoise);
        advance_execution(&hare);
        advance_execution(&hare);
        if (++rounds == UINT64_MAX)
            return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
    } while (!same_execution(&tortoise, &hare));

    uint64_t prefix = 0;
    tortoise = start;
    while (!same_execution(&tortoise, &hare)) {
        advance_execution(&tortoise);
        advance_execution(&hare);
        if (++prefix == UINT64_MAX)
            return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
    }
    uint64_t period = 1;
    advance_execution(&hare);
    while (!same_execution(&tortoise, &hare)) {
        if (period == UINT64_MAX)
            return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
        ++period;
        advance_execution(&hare);
    }
    if (prefix > UINT64_MAX - period)
        return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
    return replay_execution(start, prefix + period, I4917_CYCLE);
}

/* Search-only variant: Brent finds the cycle length with fewer state
   transitions than Floyd. The final replay keeps the public first-repeat
   output semantics exactly. */
static i4917_run_result run_search_initialized_brent(i4917_state start) {
    i4917_state probe = start;
    for (uint64_t n = 0;; ++n) {
        const uint8_t old_pc = probe.pc;
        i4917_event event;
        if (i4917_step(&probe, &event) != I4917_OK)
            return result(probe, n, 0, I4917_RUN_ERROR);
        if (event.halted)
            return result(probe, n + 1, 0, I4917_HALTED);
        if (probe.pc <= old_pc)
            break;
    }

    i4917_state tortoise = start;
    i4917_state hare = start;
    advance_execution(&hare);
    uint64_t power = 1;
    uint64_t period = 1;
    while (!same_execution(&tortoise, &hare)) {
        if (power == period) {
            tortoise = hare;
            if (power > UINT64_MAX / 2)
                return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
            power *= 2;
            period = 0;
        }
        advance_execution(&hare);
        if (period == UINT64_MAX)
            return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
        ++period;
    }

    uint64_t prefix = 0;
    tortoise = start;
    hare = start;
    for (uint64_t n = 0; n < period; ++n)
        advance_execution(&hare);
    while (!same_execution(&tortoise, &hare)) {
        advance_execution(&tortoise);
        advance_execution(&hare);
        if (prefix == UINT64_MAX)
            return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
        ++prefix;
    }
    if (prefix > UINT64_MAX - period)
        return replay_execution(start, UINT64_MAX, I4917_RUN_ERROR);
    return replay_execution(start, prefix + period, I4917_CYCLE);
}

struct PackedSearchState {
    uint64_t memory;
    uint8_t r0;
    uint8_t r1;
    uint8_t pc;
};

static uint8_t packed_cell(const PackedSearchState &state, uint8_t address) {
    return static_cast<uint8_t>((state.memory >> (4U * address)) & 15U);
}

static void packed_write(PackedSearchState &state, uint8_t address, uint8_t value) {
    const uint32_t shift = 4U * address;
    const uint64_t mask = uint64_t{15} << shift;
    state.memory = (state.memory & ~mask) | (static_cast<uint64_t>(value & 15U) << shift);
}

static bool same_packed_execution(const PackedSearchState &left,
                                  const PackedSearchState &right) {
    return left.memory == right.memory && left.r0 == right.r0 &&
           left.r1 == right.r1 && left.pc == right.pc;
}

static i4917_state unpack_packed_state(const PackedSearchState &packed, uint64_t output) {
    i4917_state state{};
    for (uint8_t cell = 0; cell < I4917_MEMORY_SIZE; ++cell)
        state.memory[cell] = packed_cell(packed, cell);
    state.r0 = packed.r0;
    state.r1 = packed.r1;
    state.pc = packed.pc;
    state.output_characters = output;
    return state;
}

static i4917_run_result packed_result(const PackedSearchState &state, uint64_t output,
                                      uint64_t steps, i4917_termination termination) {
    return result(unpack_packed_state(state, output), steps, 0, termination);
}

static void mark_non_output_locations(uint16_t locations, uint16_t &non_output,
                                      uint16_t *output_operands) {
    non_output = static_cast<uint16_t>(non_output | locations);
    if (output_operands != nullptr)
        *output_operands = static_cast<uint16_t>(*output_operands & ~locations);
}

static i4917_run_result run_search_initialized_packed_aggregate(
    uint64_t memory, uint16_t *accessed_locations = nullptr,
    uint16_t *output_operand_locations = nullptr) {
    const PackedSearchState start{memory, 0, 0, 0};
    PackedSearchState tortoise = start;
    PackedSearchState hare = start;
    PackedSearchState overflow_state{};
    uint64_t output = 0;
    uint64_t overflow_output = 0;
    uint64_t steps = 0;
    uint64_t overflow_steps = 0;
    uint64_t power = 1;
    uint64_t distance = 0;
    bool output_overflow = false;
    bool confirming_cycle_footprint = false;
    PackedSearchState cycle_start{};
    if (accessed_locations != nullptr)
        *accessed_locations = 0;
    if (output_operand_locations != nullptr)
        *output_operand_locations = 0;
    uint16_t non_output_locations = 0;

    for (;;) {
        const uint8_t pc = hare.pc;
        const uint8_t op = packed_cell(hare, pc);
        const uint8_t operand_pc = static_cast<uint8_t>((pc + 1U) & 15U);
        const uint8_t after_operand = static_cast<uint8_t>((pc + 2U) & 15U);
        const uint8_t operand = packed_cell(hare, operand_pc);
        if (accessed_locations != nullptr)
            *accessed_locations = static_cast<uint16_t>(
                *accessed_locations | (uint16_t{1} << pc));
        mark_non_output_locations(static_cast<uint16_t>(uint16_t{1} << pc),
                                  non_output_locations, output_operand_locations);
        if (op == 0) {
            if (output_overflow)
                return packed_result(overflow_state, overflow_output,
                                     overflow_steps, I4917_RUN_ERROR);
            hare.pc = operand_pc;
            return packed_result(hare, output, steps + 1, I4917_HALTED);
        }

        switch (op) {
        case 1: hare.r0 = static_cast<uint8_t>((hare.r0 + hare.r1) & 15U); hare.pc = operand_pc; break;
        case 2: hare.r0 = static_cast<uint8_t>((hare.r0 + 16U - hare.r1) & 15U); hare.pc = operand_pc; break;
        case 3: hare.r0 = static_cast<uint8_t>((hare.r0 + 1U) & 15U); hare.pc = operand_pc; break;
        case 4: hare.r1 = static_cast<uint8_t>((hare.r1 + 1U) & 15U); hare.pc = operand_pc; break;
        case 5: hare.r0 = static_cast<uint8_t>((hare.r0 - 1U) & 15U); hare.pc = operand_pc; break;
        case 6: hare.r1 = static_cast<uint8_t>((hare.r1 - 1U) & 15U); hare.pc = operand_pc; break;
        case 7: hare.pc = operand_pc; break;
        case 8: {
            if (accessed_locations != nullptr)
                *accessed_locations = static_cast<uint16_t>(
                    *accessed_locations | (uint16_t{1} << operand_pc));
            if (output_operand_locations != nullptr &&
                (non_output_locations & (uint16_t{1} << operand_pc)) == 0)
                *output_operand_locations = static_cast<uint16_t>(
                    *output_operand_locations | (uint16_t{1} << operand_pc));
            const uint64_t amount = operand < 10U ? 1U : 2U;
            if (!output_overflow && output > UINT64_MAX - amount) {
                output_overflow = true;
                overflow_state = hare;
                overflow_output = output;
                overflow_steps = steps;
            } else if (!output_overflow) {
                output += amount;
            }
            hare.pc = after_operand;
            break;
        }
        case 9:
        case 10: {
            const uint16_t used = static_cast<uint16_t>((uint16_t{1} << operand_pc) |
                                                        (uint16_t{1} << operand));
            if (accessed_locations != nullptr)
                *accessed_locations = static_cast<uint16_t>(*accessed_locations | used);
            mark_non_output_locations(used, non_output_locations, output_operand_locations);
            const uint8_t value = packed_cell(hare, operand);
            if (op == 9) hare.r0 = value;
            else hare.r1 = value;
            hare.pc = after_operand;
            break;
        }
        case 11:
        case 12: {
            const uint16_t used = static_cast<uint16_t>((uint16_t{1} << operand_pc) |
                                                        (uint16_t{1} << operand));
            if (accessed_locations != nullptr)
                *accessed_locations = static_cast<uint16_t>(*accessed_locations | used);
            mark_non_output_locations(used, non_output_locations, output_operand_locations);
            packed_write(hare, operand, op == 11 ? hare.r0 : hare.r1);
            hare.pc = after_operand;
            break;
        }
        case 13:
        case 14:
        case 15:
            if (accessed_locations != nullptr)
                *accessed_locations = static_cast<uint16_t>(
                    *accessed_locations | (uint16_t{1} << operand_pc));
            mark_non_output_locations(static_cast<uint16_t>(uint16_t{1} << operand_pc),
                                      non_output_locations, output_operand_locations);
            if (op == 13) hare.pc = operand;
            else if (op == 14) hare.pc = hare.r0 == 0 ? operand : after_operand;
            else hare.pc = hare.r0 != 0 ? operand : after_operand;
            break;
        default:
            if (accessed_locations != nullptr)
                *accessed_locations = UINT16_MAX;
            if (output_operand_locations != nullptr)
                *output_operand_locations = 0;
            return packed_result(hare, output, steps, I4917_RUN_ERROR);
        }

        if (steps == UINT64_MAX) {
            if (accessed_locations != nullptr)
                *accessed_locations = UINT16_MAX;
            if (output_operand_locations != nullptr)
                *output_operand_locations = 0;
            return run_search_initialized_brent(unpack_packed_state(start, 0));
        }
        ++steps;
        ++distance;

        if (confirming_cycle_footprint) {
            if (same_packed_execution(cycle_start, hare))
                return packed_result(hare, 0, steps, I4917_CYCLE);
            continue;
        }

        if (same_packed_execution(tortoise, hare)) {
            if (steps <= UINT64_MAX / 2U) {
                if (accessed_locations == nullptr) {
                    return packed_result(hare, 0, steps, I4917_CYCLE);
                }
                cycle_start = hare;
                confirming_cycle_footprint = true;
                continue;
            }
            if (accessed_locations != nullptr)
                *accessed_locations = UINT16_MAX;
            if (output_operand_locations != nullptr)
                *output_operand_locations = 0;
            return run_search_initialized_brent(unpack_packed_state(start, 0));
        }

        if (distance == power) {
            tortoise = hare;
            if (power > UINT64_MAX / 2U) {
                if (accessed_locations != nullptr)
                    *accessed_locations = UINT16_MAX;
            if (output_operand_locations != nullptr)
                *output_operand_locations = 0;
                return run_search_initialized_brent(unpack_packed_state(start, 0));
            }
            power *= 2U;
            distance = 0;
        }
    }
}

i4917_run_result i4917_run_until_halt_or_cycle(const i4917_state *initial) {
    if (initial == NULL) {
        i4917_state empty{};
        return result(empty, 0, 0, I4917_RUN_ERROR);
    }
    i4917_state start = *initial;
    if (!i4917_state_valid(&start))
        return result(start, 0, start.output_characters, I4917_RUN_ERROR);
    start.r0 = start.r1 = start.pc = 0;
    start.output_characters = 0;
    return run_initialized(start);
}

i4917_run_result i4917_detail::run_search_program(
    const std::array<uint8_t, I4917_MEMORY_SIZE> &program) {
    i4917_state start{};
    std::memcpy(start.memory, program.data(), I4917_MEMORY_SIZE);
    return run_search_initialized_brent(start);
}

i4917_run_result i4917_detail::run_search_aggregate_program(
    const std::array<uint8_t, I4917_MEMORY_SIZE> &program) {
    uint64_t memory = 0;
    for (uint8_t cell = 0; cell < I4917_MEMORY_SIZE; ++cell)
        memory |= static_cast<uint64_t>(program[cell] & 15U) << (4U * cell);
    return run_search_initialized_packed_aggregate(memory);
}

i4917_run_result i4917_detail::run_search_aggregate_candidate(
    uint64_t candidate_id, uint64_t length) {
    std::array<uint8_t, I4917_MEMORY_SIZE> program{};
    if (!candidate_id_valid(candidate_id, length) ||
        !decode_candidate_id(candidate_id, length, program)) {
        i4917_state empty{};
        return result(empty, 0, 0, I4917_RUN_ERROR);
    }
    return run_search_aggregate_program(program);
}

i4917_run_result i4917_detail::run_search_aggregate_candidate_with_accesses(
    uint64_t candidate_id, uint64_t length, uint16_t &accessed_locations,
    uint16_t &output_operand_locations) {
    std::array<uint8_t, I4917_MEMORY_SIZE> program{};
    if (!candidate_id_valid(candidate_id, length) ||
        !decode_candidate_id(candidate_id, length, program)) {
        i4917_state empty{};
        accessed_locations = UINT16_MAX;
        output_operand_locations = 0;
        return result(empty, 0, 0, I4917_RUN_ERROR);
    }
    uint64_t memory = 0;
    for (uint8_t cell = 0; cell < I4917_MEMORY_SIZE; ++cell)
        memory |= static_cast<uint64_t>(program[cell]) << (4U * cell);
    return run_search_initialized_packed_aggregate(memory, &accessed_locations,
                                                   &output_operand_locations);
}

extern "C" bool i4917_evaluate_candidate_with_accesses(
    uint32_t length, uint32_t id_low, uint32_t id_high, uint32_t output[11]) {
    if (output == nullptr) return false;
    std::fill(output, output + 11, 0U);
    if (length < 1U || length > I4917_MEMORY_SIZE) return false;

    const uint64_t candidate_id = (static_cast<uint64_t>(id_high) << 32U) | id_low;
    if (!i4917_detail::candidate_id_valid(candidate_id, length)) return false;

    uint16_t accessed_locations = 0;
    uint16_t output_operand_locations = 0;
    const i4917_run_result result = i4917_detail::run_search_aggregate_candidate_with_accesses(
        candidate_id, length, accessed_locations, output_operand_locations);
    output[0] = 1U;
    output[1] = static_cast<uint32_t>(result.termination);
    output[2] = static_cast<uint32_t>(result.steps);
    output[3] = static_cast<uint32_t>(result.steps >> 32U);
    output[4] = static_cast<uint32_t>(result.output_characters);
    output[5] = static_cast<uint32_t>(result.output_characters >> 32U);
    output[6] = accessed_locations;
    output[7] = result.final_state.r0;
    output[8] = result.final_state.r1;
    output[9] = result.final_state.pc;
    output[10] = output_operand_locations;
    return true;
}

namespace {

constexpr uint16_t cell_bit(uint8_t cell) {
    return static_cast<uint16_t>(uint16_t{1} << cell);
}

// How an execution used the values that its cells and registers held.
struct InitialValueUse {
    uint16_t fetched = 0;   // initial value executed as an opcode
    uint16_t printed = 0;   // initial value printed by OUTPUT
    uint16_t read = 0;      // initial value read as any other operand
    uint16_t loaded_r0 = 0; // initial value loaded into R0
    uint16_t loaded_r1 = 0; // initial value loaded into R1
    bool r0_used = false;   // R0 reached a store or a conditional jump
    bool r1_used = false;   // likewise R1, directly or after being added to R0
};

InitialValueUse trace_initial_value_use(i4917_state state, uint64_t steps) {
    InitialValueUse use;
    uint16_t overwritten = 0;
    bool r0_includes_r1 = false;
    for (uint64_t n = 0; n < steps; ++n) {
        const uint8_t op = state.memory[state.pc];
        const uint8_t operand_cell = static_cast<uint8_t>((state.pc + 1U) & 15U);
        const uint8_t operand = state.memory[operand_cell];
        const uint16_t original = static_cast<uint16_t>(~overwritten);
        use.fetched = static_cast<uint16_t>(use.fetched | (cell_bit(state.pc) & original));
        const uint16_t operand_read = static_cast<uint16_t>(cell_bit(operand_cell) & original);
        if (op == 8U)
            use.printed = static_cast<uint16_t>(use.printed | operand_read);
        else if (op > 8U)
            use.read = static_cast<uint16_t>(use.read | operand_read);
        const uint16_t target = static_cast<uint16_t>(cell_bit(operand) & original);
        if (op == 1U || op == 2U) {
            r0_includes_r1 = true;
        } else if (op == 9U) {
            use.loaded_r0 = static_cast<uint16_t>(use.loaded_r0 | target);
            r0_includes_r1 = false;
        } else if (op == 10U) {
            use.loaded_r1 = static_cast<uint16_t>(use.loaded_r1 | target);
        } else if (op == 12U) {
            use.r1_used = true;
        } else if (op == 11U || op == 14U || op == 15U) {
            use.r0_used = true;
            use.r1_used = use.r1_used || r0_includes_r1;
        }
        if (op == 11U || op == 12U)
            overwritten = static_cast<uint16_t>(overwritten | cell_bit(operand));
        i4917_event event;
        state.output_characters = 0;
        if (i4917_step(&state, &event) != I4917_OK || event.halted)
            break;
    }
    return use;
}

// Opcodes that can replace op without changing instruction boundaries, memory,
// output or any register that is used. ADD and SUB read R1 but write only R0.
uint32_t silent_replacements(uint8_t op, bool r0_used, bool r1_used) {
    constexpr uint32_t kWritesR0 = 1U << 1U | 1U << 2U | 1U << 3U | 1U << 5U;
    constexpr uint32_t kWritesR1 = 1U << 4U | 1U << 6U;
    uint32_t one_cell = 1U << 7U;
    uint32_t two_cells = 0;
    if (!r0_used) {
        one_cell |= kWritesR0;
        two_cells |= 1U << 9U;
    }
    if (!r1_used) {
        one_cell |= kWritesR1;
        two_cells |= 1U << 10U;
    }
    const uint32_t self = 1U << op;
    if ((one_cell & self) != 0U) return one_cell;
    if ((two_cells & self) != 0U) return two_cells;
    return self;
}

} // namespace

extern "C" bool i4917_candidate_cell_choices(uint32_t length, uint32_t id_low, uint32_t id_high,
                                             uint32_t output[16]) {
    if (output == nullptr) return false;
    std::fill(output, output + I4917_MEMORY_SIZE, 0U);
    if (length < 1U || length > I4917_MEMORY_SIZE) return false;
    const uint64_t candidate_id = (static_cast<uint64_t>(id_high) << 32U) | id_low;
    std::array<uint8_t, I4917_MEMORY_SIZE> program{};
    if (!i4917_detail::candidate_id_valid(candidate_id, length) ||
        !i4917_detail::decode_candidate_id(candidate_id, length, program))
        return false;

    uint16_t accessed = 0;
    uint16_t output_only = 0;
    // The traced form is needed because it follows a cycle for two laps.
    const i4917_run_result run = i4917_detail::run_search_aggregate_candidate_with_accesses(
        candidate_id, length, accessed, output_only);
    for (uint8_t cell = 0; cell < I4917_MEMORY_SIZE; ++cell)
        output[cell] = 1U << program[cell];
    if (run.termination != I4917_HALTED && run.termination != I4917_CYCLE)
        return true;

    // For a cycle, the traced form goes round once more after it finds the repeat,
    // so these steps cover two laps. One is not enough: R1 can be added to R0 late
    // in the first lap and used early in the second. The rule is proved in
    // formalisation/Formalisation/CellChoices.lean.
    i4917_state state;
    i4917_init(&state, program.data(), program.size());
    const InitialValueUse use = trace_initial_value_use(state, run.steps);
    const uint16_t read_as_data = static_cast<uint16_t>(
        use.read | (use.r0_used ? use.loaded_r0 : 0U) | (use.r1_used ? use.loaded_r1 : 0U));
    for (uint8_t cell = 0; cell < I4917_MEMORY_SIZE; ++cell) {
        const uint16_t bit = cell_bit(cell);
        const bool fetched = (use.fetched & bit) != 0U;
        const bool printed = (use.printed & bit) != 0U;
        if ((read_as_data & bit) != 0U || (fetched && printed))
            continue;
        if (fetched)
            output[cell] = silent_replacements(program[cell], use.r0_used, use.r1_used);
        else if (printed)
            output[cell] = program[cell] < 10U ? 0x03ffU : 0xfc00U;
        else
            output[cell] = 0xffffU;
    }
    return true;
}

bool i4917_step_flat(uint8_t state[19], uint8_t output[4]) {
    if (state == nullptr || output == nullptr) return false;
    i4917_state machine{};
    std::copy(state, state + I4917_MEMORY_SIZE, machine.memory);
    machine.r0 = state[16];
    machine.r1 = state[17];
    machine.pc = state[18];
    i4917_event event;
    if (i4917_step(&machine, &event) != I4917_OK) return false;
    std::copy(machine.memory, machine.memory + I4917_MEMORY_SIZE, state);
    state[16] = machine.r0;
    state[17] = machine.r1;
    state[18] = machine.pc;
    output[0] = event.emitted ? 1U : 0U;
    output[1] = event.value;
    output[2] = static_cast<uint8_t>(machine.output_characters);
    output[3] = event.halted ? 1U : 0U;
    return true;
}

i4917_resumable *i4917_resume_create(const uint8_t *program, size_t length) {
    if (length == 0 || length > I4917_MEMORY_SIZE || program == nullptr)
        return nullptr;
    auto *evaluation = new i4917_resumable{};
    i4917_init(&evaluation->state, program, length);
    evaluation->visited.insert(resumable_key(evaluation->state));
    return evaluation;
}

i4917_resumable *i4917_resume_create_from_state(const i4917_state *initial) {
    if (!i4917_state_valid(initial)) return nullptr;
    auto *evaluation = new i4917_resumable{};
    evaluation->state = *initial;
    evaluation->initial_output = initial->output_characters;
    evaluation->visited.insert(resumable_key(evaluation->state));
    return evaluation;
}

i4917_resume_result i4917_resume_advance(i4917_resumable *evaluation,
                                         uint64_t instruction_budget) {
    i4917_state empty{};
    if (evaluation == nullptr) {
        return {I4917_RESUME_ERROR, result(empty, 0, 0, I4917_RUN_ERROR)};
    }
    if (!evaluation->done) {
        for (uint64_t n = 0; n < instruction_budget; ++n) {
            if (evaluation->steps == UINT64_MAX) {
                evaluation->done = true;
                evaluation->terminal = I4917_RESUME_ERROR;
                evaluation->final = result(evaluation->state, evaluation->steps,
                                           evaluation->initial_output, I4917_RUN_ERROR);
                break;
            }
            i4917_event event{};
            const i4917_error error = i4917_step(&evaluation->state, &event);
            if (error != I4917_OK) {
                evaluation->done = true;
                evaluation->terminal = I4917_RESUME_ERROR;
                evaluation->final = result(evaluation->state, evaluation->steps,
                                           evaluation->initial_output, I4917_RUN_ERROR);
                break;
            }
            ++evaluation->steps;
            if (event.halted) {
                evaluation->done = true;
                evaluation->terminal = I4917_RESUME_HALTED;
                evaluation->final = result(evaluation->state, evaluation->steps,
                                           evaluation->initial_output, I4917_HALTED);
                break;
            }
            if (!evaluation->visited.insert(resumable_key(evaluation->state)).second) {
                evaluation->done = true;
                evaluation->terminal = I4917_RESUME_CYCLED;
                evaluation->final = result(evaluation->state, evaluation->steps,
                                           evaluation->initial_output, I4917_CYCLE);
                break;
            }
        }
    }
    if (evaluation->done)
        return {evaluation->terminal, evaluation->final};
    return {I4917_RESUME_PENDING,
            result(evaluation->state, evaluation->steps, evaluation->initial_output,
                   I4917_LIMIT_REACHED)};
}

void i4917_resume_destroy(i4917_resumable *evaluation) { delete evaluation; }

bool i4917_search_range(uint32_t length, uint32_t start_id, uint32_t count,
                       uint32_t output[10]) {
    if (output == nullptr || length == 0 || length > 6)
        return false;
    const uint32_t domain_size = uint32_t{1} << (4U * length);
    const uint32_t first_nonzero = uint32_t{1} << (4U * (length - 1U));
    if (start_id < first_nonzero || start_id > domain_size || count > domain_size - start_id)
        return false;

    uint32_t statically_pruned = 0;
    uint32_t halted = 0;
    uint32_t cycled = 0;
    uint32_t errors = 0;
    uint64_t best = 1;
    uint32_t winners = 0;
    uint32_t first_winner = 0;
    for (uint32_t offset = 0; offset < count; ++offset) {
        const uint32_t id = start_id + offset;
        bool can_output = false;
        for (uint32_t i = 0; i < length; ++i) {
            const unsigned shift = 4U * (length - 1U - i);
            const uint32_t op = (id >> shift) & 15U;
            can_output = can_output || op == 8U || op == 11U || op == 12U;
        }
        if (!can_output) {
            ++statically_pruned;
            continue;
        }

        const i4917_run_result result = i4917_detail::run_search_aggregate_candidate(id, length);
        if (result.termination == I4917_HALTED) {
            ++halted;
            if (result.output_characters > best) {
                best = result.output_characters;
                winners = 1;
                first_winner = id;
            } else if (result.output_characters == best) {
                if (winners == 0)
                    first_winner = id;
                ++winners;
            }
        } else if (result.termination == I4917_CYCLE) {
            ++cycled;
        } else {
            ++errors;
        }
    }
    output[0] = count;
    output[1] = statically_pruned;
    output[2] = halted;
    output[3] = cycled;
    output[4] = errors;
    output[5] = static_cast<uint32_t>(best);
    output[6] = static_cast<uint32_t>(best >> 32U);
    output[7] = winners;
    output[8] = first_winner;
    output[9] = 0;
    return true;
}

bool i4917_search_ids(uint32_t length, const uint32_t *candidate_ids,
                      uint32_t count, uint32_t output[10]) {
    if (output == nullptr || length == 0 || length > 8 ||
        (candidate_ids == nullptr && count != 0))
        return false;

    const uint64_t domain_size = uint64_t{1} << (4U * length);
    const uint32_t first_nonzero = uint32_t{1} << (4U * (length - 1U));
    for (uint32_t i = 0; i < count; ++i) {
        const uint64_t id = candidate_ids[i];
        if (id < first_nonzero || id >= domain_size)
            return false;
    }

    uint32_t statically_pruned = 0;
    uint32_t halted = 0;
    uint32_t cycled = 0;
    uint32_t errors = 0;
    uint64_t best = 1;
    uint32_t winners = 0;
    uint32_t first_winner = 0;
    for (uint32_t i = 0; i < count; ++i) {
        const uint32_t id = candidate_ids[i];
        bool can_output = false;
        for (uint32_t cell = 0; cell < length; ++cell) {
            const unsigned shift = 4U * (length - 1U - cell);
            const uint32_t op = (id >> shift) & 15U;
            can_output = can_output || op == 8U || op == 11U || op == 12U;
        }
        if (!can_output) {
            ++statically_pruned;
            continue;
        }

        const i4917_run_result result = i4917_detail::run_search_aggregate_candidate(id, length);
        if (result.termination == I4917_HALTED) {
            ++halted;
            if (result.output_characters > best) {
                best = result.output_characters;
                winners = 1;
                first_winner = id;
            } else if (result.output_characters == best) {
                if (winners == 0 || id < first_winner)
                    first_winner = id;
                ++winners;
            }
        } else if (result.termination == I4917_CYCLE) {
            ++cycled;
        } else {
            ++errors;
        }
    }
    output[0] = count;
    output[1] = statically_pruned;
    output[2] = halted;
    output[3] = cycled;
    output[4] = errors;
    output[5] = static_cast<uint32_t>(best);
    output[6] = static_cast<uint32_t>(best >> 32U);
    output[7] = winners;
    output[8] = first_winner;
    output[9] = 0;
    return true;
}

void i4917_resume_advance_flat(i4917_resumable *evaluation, uint32_t instruction_budget,
                              uint32_t output[6]) {
    if (output == nullptr) return;
    const i4917_resume_result advanced =
        i4917_resume_advance(evaluation, instruction_budget);
    output[0] = static_cast<uint32_t>(advanced.status);
    output[1] = static_cast<uint32_t>(advanced.result.steps);
    output[2] = static_cast<uint32_t>(advanced.result.steps >> 32U);
    output[3] = static_cast<uint32_t>(advanced.result.output_characters);
    output[4] = static_cast<uint32_t>(advanced.result.output_characters >> 32U);
    output[5] = static_cast<uint32_t>(advanced.result.termination);
}

namespace {
constexpr uint8_t kResumeMagic[8] = {'4', '9', '1', '7', 'R', 'S', 'M', '1'};
constexpr size_t kResumeHeaderSize = 67;
constexpr size_t kResumeKeySize = I4917_MEMORY_SIZE + 3;

void write_u32(uint8_t *&cursor, uint32_t value) {
    for (uint32_t i = 0; i < 4; ++i) *cursor++ = static_cast<uint8_t>(value >> (8U * i));
}
void write_u64(uint8_t *&cursor, uint64_t value) {
    for (uint32_t i = 0; i < 8; ++i) *cursor++ = static_cast<uint8_t>(value >> (8U * i));
}
bool read_u32(const uint8_t *&cursor, const uint8_t *end, uint32_t &value) {
    if (static_cast<size_t>(end - cursor) < 4) return false;
    value = 0;
    for (uint32_t i = 0; i < 4; ++i) value |= uint32_t(*cursor++) << (8U * i);
    return true;
}
bool read_u64(const uint8_t *&cursor, const uint8_t *end, uint64_t &value) {
    if (static_cast<size_t>(end - cursor) < 8) return false;
    value = 0;
    for (uint32_t i = 0; i < 8; ++i) value |= uint64_t(*cursor++) << (8U * i);
    return true;
}
bool valid_resume_key(const i4917_resume_key &key) {
    for (size_t i = 0; i < I4917_MEMORY_SIZE; ++i)
        if (key.memory[i] > 15) return false;
    return key.r0 <= 15 && key.r1 <= 15 && key.pc <= 15;
}
} // namespace

size_t i4917_resume_checkpoint_size(const i4917_resumable *evaluation) {
    if (evaluation == nullptr || evaluation->visited.size() >
        (SIZE_MAX - kResumeHeaderSize) / kResumeKeySize) return 0;
    return kResumeHeaderSize + evaluation->visited.size() * kResumeKeySize;
}

bool i4917_resume_checkpoint_write(const i4917_resumable *evaluation,
                                   uint8_t *buffer, size_t buffer_size) {
    const size_t required = i4917_resume_checkpoint_size(evaluation);
    if (required == 0 || buffer == nullptr || buffer_size < required) return false;
    uint8_t *cursor = buffer;
    std::memcpy(cursor, kResumeMagic, sizeof(kResumeMagic));
    cursor += sizeof(kResumeMagic);
    write_u32(cursor, 1);
    write_u32(cursor, static_cast<uint32_t>(evaluation->done ? evaluation->terminal : I4917_RESUME_PENDING));
    std::memcpy(cursor, evaluation->state.memory, I4917_MEMORY_SIZE);
    cursor += I4917_MEMORY_SIZE;
    *cursor++ = evaluation->state.r0;
    *cursor++ = evaluation->state.r1;
    *cursor++ = evaluation->state.pc;
    write_u64(cursor, evaluation->state.output_characters);
    write_u64(cursor, evaluation->steps);
    write_u64(cursor, evaluation->initial_output);
    write_u64(cursor, static_cast<uint64_t>(evaluation->visited.size()));

    std::vector<i4917_resume_key> ordered(evaluation->visited.begin(), evaluation->visited.end());
    std::sort(ordered.begin(), ordered.end());
    for (const auto &key : ordered) {
        std::memcpy(cursor, key.memory.data(), key.memory.size());
        cursor += key.memory.size();
        *cursor++ = key.r0;
        *cursor++ = key.r1;
        *cursor++ = key.pc;
    }
    return static_cast<size_t>(cursor - buffer) == required;
}

i4917_resumable *i4917_resume_checkpoint_restore(const uint8_t *buffer,
                                                 size_t buffer_size) {
    if (buffer == nullptr || buffer_size < kResumeHeaderSize ||
        std::memcmp(buffer, kResumeMagic, sizeof(kResumeMagic)) != 0) return nullptr;
    const uint8_t *cursor = buffer + sizeof(kResumeMagic);
    const uint8_t *end = buffer + buffer_size;
    uint32_t version = 0, status = 0;
    if (!read_u32(cursor, end, version) || version != 1 || !read_u32(cursor, end, status) ||
        status > static_cast<uint32_t>(I4917_RESUME_ERROR)) return nullptr;

    i4917_state state{};
    if (static_cast<size_t>(end - cursor) < I4917_MEMORY_SIZE + 3) return nullptr;
    std::memcpy(state.memory, cursor, I4917_MEMORY_SIZE);
    cursor += I4917_MEMORY_SIZE;
    state.r0 = *cursor++;
    state.r1 = *cursor++;
    state.pc = *cursor++;
    uint64_t steps = 0, initial_output = 0, visited_count = 0;
    if (!read_u64(cursor, end, state.output_characters) || !read_u64(cursor, end, steps) ||
        !read_u64(cursor, end, initial_output) || !read_u64(cursor, end, visited_count) ||
        !i4917_state_valid(&state) || initial_output > state.output_characters ||
        visited_count == 0 || visited_count > (SIZE_MAX - kResumeHeaderSize) / kResumeKeySize ||
        buffer_size != kResumeHeaderSize + static_cast<size_t>(visited_count) * kResumeKeySize) {
        return nullptr;
    }

    auto *evaluation = new i4917_resumable{};
    evaluation->state = state;
    evaluation->steps = steps;
    evaluation->initial_output = initial_output;
    evaluation->done = status != I4917_RESUME_PENDING;
    evaluation->terminal = static_cast<i4917_resume_status>(status);
    const i4917_termination termination = status == I4917_RESUME_HALTED ? I4917_HALTED :
        status == I4917_RESUME_CYCLED ? I4917_CYCLE : I4917_RUN_ERROR;
    if (evaluation->done)
        evaluation->final = result(state, steps, initial_output, termination);

    while (visited_count-- > 0) {
        i4917_resume_key key{};
        std::memcpy(key.memory.data(), cursor, key.memory.size());
        cursor += key.memory.size();
        key.r0 = *cursor++;
        key.r1 = *cursor++;
        key.pc = *cursor++;
        if (!valid_resume_key(key) || !evaluation->visited.insert(key).second) {
            delete evaluation;
            return nullptr;
        }
    }
    return evaluation;
}
