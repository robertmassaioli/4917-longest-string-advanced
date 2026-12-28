#import <Foundation/Foundation.h>
#import <Metal/Metal.h>

#include "4917/machine.h"
#include "4917/metal_range_search.hpp"
#include "candidate_range.hpp"
#include "machine_internal.hpp"
#ifdef I4917_METAL_BACKEND_LIBRARY
#include "family_counter.hpp"
#include "metal_neighbour_search.hpp"
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <cinttypes>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <functional>
#include <mutex>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

constexpr uint32_t kChunkSize = 1048576;
constexpr uint32_t kHalted = 1;
constexpr uint32_t kCycled = 2;
constexpr uint32_t kStaticallyPruned = 3;

struct GpuResult {
    uint64_t steps;
    uint64_t output_characters;
    uint32_t status;
    uint32_t reserved;
};

struct GpuParameters {
    uint64_t base_id;
    uint64_t step_limit;
    uint32_t length;
    uint32_t count;
    uint32_t compact_results;
    uint32_t prune_single_output_cap;
    uint32_t lane_schedule;
    uint32_t exact_loops;
};

static_assert(sizeof(GpuResult) == 24, "MSL result layout must match host layout");
static_assert(sizeof(GpuParameters) == 40, "MSL parameter layout must match host layout");

NSString *shader_source() {
    return @R"METAL(
#include <metal_stdlib>
using namespace metal;

struct Result { ulong steps; ulong output_characters; uint status; uint reserved; };
struct Parameters { ulong base_id; ulong step_limit; uint length; uint count; uint compact_results; uint prune_single_output_cap; uint lane_schedule; uint exact_loops; };
struct MachineState { ulong memory; uchar r0; uchar r1; uchar pc; };

inline uchar read_cell(thread const MachineState &s, uchar address) {
    return uchar((s.memory >> (4ul * ulong(address))) & 15ul);
}

inline void write_cell(thread MachineState &s, uchar address, uchar value) {
    ulong shift = 4ul * ulong(address);
    ulong mask = 15ul << shift;
    s.memory = (s.memory & ~mask) | ((ulong(value) & 15ul) << shift);
}

inline bool same_state(thread const MachineState &a, thread const MachineState &b) {
    return a.memory == b.memory && a.r0 == b.r0 && a.r1 == b.r1 && a.pc == b.pc;
}

inline bool no_output_or_store(ulong memory) {
    ulong lane = 0x1111111111111111ul;
    ulong b0 = memory & lane;
    ulong b1 = (memory >> 1) & lane;
    ulong b2 = (memory >> 2) & lane;
    ulong b3 = (memory >> 3) & lane;
    ulong is8 = b3 & ~b2 & ~b1 & ~b0;
    ulong is11 = b3 & ~b2 & b1 & b0;
    ulong is12 = b3 & b2 & ~b1 & ~b0;
    return (is8 | is11 | is12) == 0ul;
}

inline ulong reverse_nibbles(ulong value) {
    value = ((value & 0x0f0f0f0f0f0f0f0ful) << 4) |
            ((value & 0xf0f0f0f0f0f0f0f0ul) >> 4);
    value = ((value & 0x00ff00ff00ff00fful) << 8) |
            ((value & 0xff00ff00ff00ff00ul) >> 8);
    value = ((value & 0x0000ffff0000fffful) << 16) |
            ((value & 0xffff0000ffff0000ul) >> 16);
    return (value << 32) | (value >> 32);
}

inline bool single_output_no_store(ulong memory) {
    uint outputs = 0u;
    for (uint i = 0; i < 16u; ++i) {
        const uchar value = uchar((memory >> (4ul * ulong(i))) & 15ul);
        if (value == 8u) ++outputs;
        if (value == 11u || value == 12u) return false;
    }
    return outputs == 1u;
}
inline bool execute(thread MachineState &s, thread ulong &output,
                    thread bool &overflow) {
    uchar op = read_cell(s, s.pc);
    uchar operand_pc = uchar((uint(s.pc) + 1u) & 15u);
    uchar after_operand = uchar((uint(s.pc) + 2u) & 15u);
    uchar operand = read_cell(s, operand_pc);
    uchar next = operand_pc;
    switch (op) {
    case 0: s.pc = next; return true;
    case 1: s.r0 = uchar((uint(s.r0) + uint(s.r1)) & 15u); s.pc = next; break;
    case 2: s.r0 = uchar((uint(s.r0) + 16u - uint(s.r1)) & 15u); s.pc = next; break;
    case 3: s.r0 = uchar((uint(s.r0) + 1u) & 15u); s.pc = next; break;
    case 4: s.r1 = uchar((uint(s.r1) + 1u) & 15u); s.pc = next; break;
    case 5: s.r0 = uchar((uint(s.r0) - 1u) & 15u); s.pc = next; break;
    case 6: s.r1 = uchar((uint(s.r1) - 1u) & 15u); s.pc = next; break;
    case 7: s.pc = next; break;
    case 8: {
        ulong amount = operand < 10 ? 1ul : 2ul;
        if (output > (~0ul) - amount) { overflow = true; output = ~0ul; }
        else output += amount;
        s.pc = after_operand;
        break;
    }
    case 9: s.r0 = read_cell(s, operand); s.pc = after_operand; break;
    case 10: s.r1 = read_cell(s, operand); s.pc = after_operand; break;
    case 11: write_cell(s, operand, s.r0); s.pc = after_operand; break;
    case 12: write_cell(s, operand, s.r1); s.pc = after_operand; break;
    case 13: s.pc = operand; break;
    case 14: s.pc = s.r0 == 0 ? operand : after_operand; break;
    case 15: s.pc = s.r0 != 0 ? operand : after_operand; break;
    }
    return false;
}

// Exact range mode has no step budget and never sends unfinished candidates
// back to the host. Return 1 for halt, 2 for output overflow, 0 otherwise.
inline uint advance_exact(thread MachineState &state, thread ulong &output,
                          thread bool &overflow_seen) {
    bool overflow = false;
    const bool halted = execute(state, output, overflow);
    overflow_seen = overflow_seen || overflow;
    if (halted) return overflow_seen ? 2u : 1u;
    return 0u;
}

// Compact mode is used only below 2^29 steps. Even if each instruction emits
// two characters, its output is at most 2^30 - 2 and fits the 30 payload bits
// left after the two status bits in the packed result.
inline bool execute_compact(thread MachineState &s, thread uint &output) {
    uchar op = read_cell(s, s.pc);
    uchar operand_pc = uchar((uint(s.pc) + 1u) & 15u);
    uchar after_operand = uchar((uint(s.pc) + 2u) & 15u);
    uchar operand = read_cell(s, operand_pc);
    uchar next = operand_pc;
    switch (op) {
    case 0: s.pc = next; return true;
    case 1: s.r0 = uchar((uint(s.r0) + uint(s.r1)) & 15u); s.pc = next; break;
    case 2: s.r0 = uchar((uint(s.r0) + 16u - uint(s.r1)) & 15u); s.pc = next; break;
    case 3: s.r0 = uchar((uint(s.r0) + 1u) & 15u); s.pc = next; break;
    case 4: s.r1 = uchar((uint(s.r1) + 1u) & 15u); s.pc = next; break;
    case 5: s.r0 = uchar((uint(s.r0) - 1u) & 15u); s.pc = next; break;
    case 6: s.r1 = uchar((uint(s.r1) - 1u) & 15u); s.pc = next; break;
    case 7: s.pc = next; break;
    case 8: output += operand < 10 ? 1u : 2u; s.pc = after_operand; break;
    case 9: s.r0 = read_cell(s, operand); s.pc = after_operand; break;
    case 10: s.r1 = read_cell(s, operand); s.pc = after_operand; break;
    case 11: write_cell(s, operand, s.r0); s.pc = after_operand; break;
    case 12: write_cell(s, operand, s.r1); s.pc = after_operand; break;
    case 13: s.pc = operand; break;
    case 14: s.pc = s.r0 == 0 ? operand : after_operand; break;
    case 15: s.pc = s.r0 != 0 ? operand : after_operand; break;
    }
    return false;
}

kernel void search_batch(device uchar *result_bytes [[buffer(0)]],
                         constant Parameters &params [[buffer(1)]],
                         uint tid [[thread_position_in_grid]]) {
    if (tid >= params.count) return;
    // Transpose a 16 x (count/16) tile: each consecutive group of lanes has
    // the same final program nibble. Results are scattered back to the
    // original contiguous slot so host accounting retains candidate order.
    const uint slot = params.lane_schedule != 0u
        ? (tid % 16u) * (params.count / 16u) + tid / 16u
        : tid;
    ulong encoded = params.base_id + ulong(slot);
    ulong memory = reverse_nibbles(encoded) >> (4u * (16u - params.length));
    if (no_output_or_store(memory)) {
        if (params.compact_results == 2u) {
            device ulong *packed = reinterpret_cast<device ulong *>(result_bytes);
            packed[slot] = 3ul;
        } else if (params.compact_results != 0) {
            device uint *packed = reinterpret_cast<device uint *>(result_bytes);
            packed[slot] = 3u;
        } else {
            device Result *results = reinterpret_cast<device Result *>(result_bytes);
            results[slot].steps = 0ul;
            results[slot].output_characters = 0ul;
            results[slot].status = 3u;
            results[slot].reserved = 0u;
        }
        return;
    }
    if (params.prune_single_output_cap != 0u && single_output_no_store(memory)) {
        if (params.compact_results == 2u) {
            device ulong *packed = reinterpret_cast<device ulong *>(result_bytes);
            packed[slot] = 3ul;
        } else if (params.compact_results != 0) {
            device uint *packed = reinterpret_cast<device uint *>(result_bytes);
            packed[slot] = 3u;
        } else {
            device Result *results = reinterpret_cast<device Result *>(result_bytes);
            results[slot].steps = 0ul;
            results[slot].output_characters = 0ul;
            results[slot].status = 3u;
            results[slot].reserved = 0u;
        }
        return;
    }
    MachineState state = {memory, 0, 0, 0};

    if (params.exact_loops != 0u) {
        // Every loop has to jump back or wrap, so only those steps are checked. The
        // newest saved state is refreshed after 1, 2, 4, ... of them, as in Brent's
        // method, and the two before it are kept as well.
        MachineState saved = state, older = state, oldest = state;
        ulong power = 1ul;
        ulong visits = 0ul;
        ulong rounds = 0ul;
        ulong output = 0ul;
        bool overflow_seen = false;
        uint status = 0u;
        while (true) {
            ++rounds;
            {
                const uchar before = state.pc;
                const uint terminal = advance_exact(state, output, overflow_seen);
                if (terminal != 0u) {
                    status = terminal == 1u ? 1u : 4u;
                    break;
                }
                if (state.pc <= before) {
                    if (same_state(state, saved) || same_state(state, older) || same_state(state, oldest)) {
                        status = 2u;
                        break;
                    }
                    if (++visits == power) {
                        oldest = older;
                        older = saved;
                        saved = state;
                        power *= 2ul;
                        visits = 0ul;
                    }
                }
            }
            {
                const uchar before = state.pc;
                const uint terminal = advance_exact(state, output, overflow_seen);
                if (terminal != 0u) {
                    status = terminal == 1u ? 1u : 4u;
                    break;
                }
                if (state.pc <= before) {
                    if (same_state(state, saved) || same_state(state, older) || same_state(state, oldest)) {
                        status = 2u;
                        break;
                    }
                    if (++visits == power) {
                        oldest = older;
                        older = saved;
                        saved = state;
                        power *= 2ul;
                        visits = 0ul;
                    }
                }
            }
        }
        device Result *results = reinterpret_cast<device Result *>(result_bytes);
        results[slot].steps = rounds;
        results[slot].output_characters = output;
        results[slot].status = status;
        results[slot].reserved = 0u;
        return;
    }

    if (params.compact_results != 0) {
        // Compact-result mode is selected only for budgets < 2^29, so these
        // iteration counters and Brent's power/distance remain in uint range.
        MachineState checkpoint = state;
        uint power = 1u;
        uint distance = 0u;
        uint steps = 0u;
        uint output = 0u;
        bool halted = false;
        bool cycled = false;
        while (ulong(steps) < params.step_limit) {
            halted = execute_compact(state, output);
            if (halted) { ++steps; break; }
            ++steps;
            ++distance;
            if (same_state(state, checkpoint)) { cycled = true; break; }
            if (distance == power) {
                checkpoint = state;
                power *= 2u;
                distance = 0u;
            }
        }
        const uint status = halted ? 1u : (cycled ? 2u : 0u);
        if (params.compact_results == 2u) {
            device ulong *packed = reinterpret_cast<device ulong *>(result_bytes);
            packed[slot] = (ulong(output) << 31) |
                           (ulong(steps) << 2) | ulong(status & 3u);
        } else {
            device uint *packed = reinterpret_cast<device uint *>(result_bytes);
            packed[slot] = (status & 3u) | (uint(output) << 2);
        }
    } else {
        MachineState checkpoint = state;
        ulong power = 1ul;
        ulong distance = 0ul;
        ulong output = 0ul;
        ulong steps = 0ul;
        bool halted = false;
        bool cycled = false;
        bool overflow = false;
        while (steps < params.step_limit) {
            halted = execute(state, output, overflow);
            if (halted) { ++steps; break; }
            if (overflow) { steps = params.step_limit; break; }
            ++steps;
            ++distance;
            if (same_state(state, checkpoint)) { cycled = true; break; }
            if (distance == power) {
                checkpoint = state;
                power = power <= (~0ul) / 2ul ? power * 2ul : ~0ul;
                distance = 0ul;
            }
        }
        const uint status = halted ? 1u : (cycled ? 2u : 0u);
        device Result *results = reinterpret_cast<device Result *>(result_bytes);
        results[slot].steps = steps;
        results[slot].output_characters = output;
        results[slot].status = status;
        results[slot].reserved = 0;
    }
}
)METAL";
}

struct Counts {
    uint64_t low = 0;
    bool two_to_64 = false;
    void increment() {
        if (low == UINT64_MAX) { low = 0; two_to_64 = true; }
        else if (!two_to_64) ++low;
    }
    void add(uint64_t amount) {
        if (two_to_64) return;
        if (amount > UINT64_MAX - low) two_to_64 = true;
        low += amount;
    }
    bool zero() const { return low == 0 && !two_to_64; }
    std::string string() const { return two_to_64 ? "18446744073709551616" : std::to_string(low); }
};

struct BatchSummary {
    uint64_t halted = 0;
    uint64_t cycled = 0;
    uint64_t errors = 0;
    uint64_t gpu_halted = 0;
    uint64_t gpu_cycled = 0;
    uint64_t cpu_fallback = 0;
    uint64_t statically_pruned = 0;
    uint64_t best = 0;
    uint64_t winners = 0;
    uint64_t first_index = UINT64_MAX;
    std::array<uint8_t, 16> first_program{};
    std::vector<uint64_t> best_indices;
};

struct CandidateSignature {
    uint64_t steps = 0;
    uint64_t output_characters = 0;
    uint32_t termination = 0;
    bool valid = false;
};

uint64_t power13(unsigned exponent) {
    uint64_t value = 1;
    while (exponent-- > 0) value *= 13;
    return value;
}

uint64_t power12(unsigned exponent) {
    uint64_t value = 1;
    while (exponent-- > 0) value *= 12;
    return value;
}

uint64_t static_suffix_values_less_than(uint64_t suffix, unsigned digits) {
    uint64_t less = 0;
    for (unsigned position = 0; position < digits; ++position) {
        const unsigned remaining = digits - position - 1;
        const unsigned digit = static_cast<unsigned>((suffix >> (4U * remaining)) & 15U);
        unsigned allowed_less = 0;
        for (unsigned value = 0; value < digit; ++value)
            if (value != 8U && value != 11U && value != 12U) ++allowed_less;
        less += static_cast<uint64_t>(allowed_less) * power13(remaining);
        if (digit == 8U || digit == 11U || digit == 12U) return less;
    }
    return less;
}

uint64_t single_output_suffix_values_less_than(uint64_t suffix, unsigned digits) {
    uint64_t less = 0;
    unsigned outputs_in_prefix = 0;
    for (unsigned position = 0; position < digits; ++position) {
        const unsigned remaining = digits - position - 1;
        const unsigned digit = static_cast<unsigned>((suffix >> (4U * remaining)) & 15U);
        for (unsigned value = 0; value < digit; ++value) {
            if (value == 11U || value == 12U) continue;
            const unsigned outputs = outputs_in_prefix + (value == 8U ? 1U : 0U);
            if (outputs > 1U) continue;
            if (outputs == 1U) less += power12(remaining);
            else if (remaining > 0)
                less += static_cast<uint64_t>(remaining) * power12(remaining - 1U);
        }
        if (digit == 11U || digit == 12U) return less;
        if (digit == 8U && ++outputs_in_prefix > 1U) return less;
    }
    return less;
}

uint64_t single_output_class_range_values(uint64_t prefix, uint64_t start,
                                         uint64_t count, unsigned wildcard_digits) {
    unsigned outputs_in_prefix = 0;
    for (uint64_t value = prefix; value != 0; value >>= 4U) {
        const unsigned nibble = static_cast<unsigned>(value & 15U);
        if (nibble == 11U || nibble == 12U) return 0;
        if (nibble == 8U && ++outputs_in_prefix > 1U) return 0;
    }
    const uint64_t block_size = uint64_t{1} << (4U * wildcard_digits);
    const uint64_t end = start + count;
    auto count_less = [&](uint64_t limit) {
        if (limit >= block_size) {
            return outputs_in_prefix == 1U
                ? power13(wildcard_digits)
                : (wildcard_digits == 0 ? 0 :
                   static_cast<uint64_t>(wildcard_digits) * power12(wildcard_digits - 1U));
        }
        if (outputs_in_prefix == 1U)
            return static_suffix_values_less_than(limit, wildcard_digits);
        if (wildcard_digits == 0) return uint64_t{0};
        return single_output_suffix_values_less_than(limit, wildcard_digits);
    };
    const uint64_t total_less_end = count_less(end);
    const uint64_t total_less_start = count_less(start);
    return total_less_end - total_less_start;
}

void write_candidate_record(std::ofstream &output, uint64_t candidate_id,
                            uint64_t length, uint64_t output_characters) {
    std::array<uint8_t, 16> program{};
    uint64_t encoded = candidate_id;
    for (uint64_t i = length; i > 0; --i) {
        program[static_cast<size_t>(i - 1)] = static_cast<uint8_t>(encoded & 15U);
        encoded >>= 4;
    }
    output << "{\"schema\":\"4917-metal-candidate-log-v1\",\"length\":" << length
           << ",\"candidate_id\":\"" << candidate_id
           << "\",\"output_characters\":\"" << output_characters
           << "\",\"program\":[";
    for (uint64_t i = 0; i < length; ++i)
        output << (i == 0 ? "" : ",") << static_cast<unsigned>(program[static_cast<size_t>(i)]);
    output << "]}\n";
}

std::string json_quote(const std::string &value) {
    std::string escaped = "\"";
    for (unsigned char ch : value) {
        switch (ch) {
        case '"': escaped += "\\\""; break;
        case '\\': escaped += "\\\\"; break;
        case '\b': escaped += "\\b"; break;
        case '\f': escaped += "\\f"; break;
        case '\n': escaped += "\\n"; break;
        case '\r': escaped += "\\r"; break;
        case '\t': escaped += "\\t"; break;
        default:
            if (ch < 0x20) {
                constexpr char hex[] = "0123456789abcdef";
                escaped += "\\u00";
                escaped += hex[ch >> 4];
                escaped += hex[ch & 0x0f];
            } else {
                escaped += static_cast<char>(ch);
            }
        }
    }
    escaped += '"';
    return escaped;
}

class WorkerPool {
public:
    explicit WorkerPool(unsigned count) {
        threads_.reserve(count);
        for (unsigned i = 0; i < count; ++i)
            threads_.emplace_back([this, i] { worker_loop(i); });
    }

    ~WorkerPool() {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            stopping_ = true;
            ++generation_;
        }
        ready_.notify_all();
        for (auto &thread : threads_) thread.join();
    }

    void run(std::function<void(unsigned)> task) {
        std::unique_lock<std::mutex> lock(mutex_);
        task_ = std::move(task);
        remaining_ = static_cast<unsigned>(threads_.size());
        ++generation_;
        ready_.notify_all();
        complete_.wait(lock, [this] { return remaining_ == 0; });
        task_ = {};
    }

private:
    void worker_loop(unsigned id) {
        uint64_t seen_generation = 0;
        for (;;) {
            std::function<void(unsigned)> task;
            {
                std::unique_lock<std::mutex> lock(mutex_);
                ready_.wait(lock, [this, &seen_generation] {
                    return stopping_ || generation_ != seen_generation;
                });
                if (stopping_) return;
                seen_generation = generation_;
                task = task_;
            }
            task(id);
            {
                std::lock_guard<std::mutex> lock(mutex_);
                if (--remaining_ == 0) complete_.notify_one();
            }
        }
    }

    std::mutex mutex_;
    std::condition_variable ready_;
    std::condition_variable complete_;
    std::vector<std::thread> threads_;
    std::function<void(unsigned)> task_;
    uint64_t generation_ = 0;
    unsigned remaining_ = 0;
    bool stopping_ = false;
};

bool parse_u64(const char *s, uint64_t &out) {
    const char *end = s + std::char_traits<char>::length(s);
    auto [ptr, ec] = std::from_chars(s, end, out);
    return ec == std::errc{} && ptr == end;
}

bool parse_program(const char *csv, std::array<uint8_t, 16> &program, uint64_t &length) {
    const std::string input(csv);
    size_t begin = 0;
    while (begin <= input.size()) {
        const size_t end = input.find(',', begin);
        const size_t stop = end == std::string::npos ? input.size() : end;
        uint64_t value = 0;
        if (length == 16 || stop == begin ||
            !parse_u64(input.substr(begin, stop - begin).c_str(), value) || value > 15) return false;
        program[static_cast<size_t>(length++)] = static_cast<uint8_t>(value);
        if (end == std::string::npos) break;
        begin = end + 1;
    }
    return length > 0;
}

const char *termination_name(i4917_termination termination) {
    switch (termination) {
    case I4917_HALTED: return "halted";
    case I4917_LIMIT_REACHED: return "step_limit";
    case I4917_CYCLE: return "cycle";
    default: return "error";
    }
}

void print_usage() {
    std::puts("Usage: 4917-metal-search --length N [--gpu-step-limit N] [--no-generalize] [--json]\n"
              "Exhaustively searches programs of 1-16 nibbles. GPU execution is bounded;\n"
              "every candidate not halted by the GPU budget is classified by the exact CPU runner.\n"
              "Repeat-signature cursor generalization is enabled by default. --no-generalize evaluates every\n"
              "candidate and enables provisional winner JSONL logging. Generalized mode omits winner JSONL records.\n"
              "Use --winners-jsonl only with --no-generalize.\n"
              "       4917-metal-search --program NIBBLES [--gpu-step-limit N] [--json]\n"
              "The --program form traces one candidate and is useful for checking edge cases.\n"
              "Default GPU budget: 256 instructions per candidate.");
}

id<MTLComputePipelineState> make_pipeline(id<MTLDevice> device, NSError **error) {
    id<MTLLibrary> library = [device newLibraryWithSource:shader_source() options:nil error:error];
    if (library == nil) return nil;
    id<MTLFunction> function = [library newFunctionWithName:@"search_batch"];
    if (function == nil) {
        if (error != nullptr) *error = [NSError errorWithDomain:@"4917-metal-search" code:1
            userInfo:@{NSLocalizedDescriptionKey: @"Metal kernel search_batch is missing"}];
        return nil;
    }
    return [device newComputePipelineStateWithFunction:function error:error];
}

bool run_batch(id<MTLDevice> device, id<MTLCommandQueue> queue,
               id<MTLComputePipelineState> pipeline, uint64_t base, uint32_t count,
               uint64_t length, uint64_t step_limit, bool compact_results,
               void *host_results) {
    @autoreleasepool {
    NSError *error = nil;
    const NSUInteger result_bytes = compact_results ? sizeof(uint32_t) * count
                                                    : sizeof(GpuResult) * count;
    id<MTLBuffer> result_buffer = [device newBufferWithLength:result_bytes
        options:MTLResourceStorageModeShared];
    if (result_buffer == nil) { std::fputs("Metal buffer allocation failed\n", stderr); return false; }
    GpuParameters params{base, step_limit, static_cast<uint32_t>(length), count,
                         compact_results ? 1U : 0U, 0U, 0U, 0U};
    id<MTLBuffer> parameter_buffer = [device newBufferWithBytes:&params length:sizeof(params)
        options:MTLResourceStorageModeShared];
    if (parameter_buffer == nil) {
        std::fputs("Metal parameter allocation failed\n", stderr);
        [result_buffer release];
        return false;
    }
    id<MTLCommandBuffer> command = [queue commandBuffer];
    id<MTLComputeCommandEncoder> encoder = [command computeCommandEncoder];
    [encoder setComputePipelineState:pipeline];
    [encoder setBuffer:result_buffer offset:0 atIndex:0];
    [encoder setBuffer:parameter_buffer offset:0 atIndex:1];
    const NSUInteger width = std::min<NSUInteger>(pipeline.maxTotalThreadsPerThreadgroup, 256);
    [encoder dispatchThreads:MTLSizeMake(count, 1, 1)
        threadsPerThreadgroup:MTLSizeMake(width, 1, 1)];
    [encoder endEncoding];
    [command commit];
    [command waitUntilCompleted];
    if (command.status == MTLCommandBufferStatusError) {
        error = command.error;
        const char *message = error.localizedDescription.UTF8String;
        std::fprintf(stderr, "Metal execution failed: %s\n", message == nullptr ? "unknown error" : message);
        [parameter_buffer release];
        [result_buffer release];
        return false;
    }
    std::memcpy(host_results, result_buffer.contents, result_bytes);
    [parameter_buffer release];
    [result_buffer release];
    return true;
    }
}

struct BatchSlot {
    id<MTLBuffer> result_buffer = nil;
    id<MTLBuffer> parameter_buffer = nil;
    id<MTLCommandBuffer> command = nil;
    uint64_t base = 0;
    uint32_t count = 0;
};

bool initialize_slot(id<MTLDevice> device, BatchSlot &slot,
                     uint32_t result_mode) {
    const NSUInteger bytes = result_mode == 2U ? sizeof(uint64_t) * kChunkSize
                            : result_mode == 1U ? sizeof(uint32_t) * kChunkSize
                                                : sizeof(GpuResult) * kChunkSize;
    slot.result_buffer = [device newBufferWithLength:bytes
        options:MTLResourceStorageModeShared];
    if (slot.result_buffer == nil) return false;
    GpuParameters empty{};
    slot.parameter_buffer = [device newBufferWithBytes:&empty length:sizeof(empty)
        options:MTLResourceStorageModeShared];
    return slot.parameter_buffer != nil;
}

bool submit_slot(id<MTLCommandQueue> queue, id<MTLComputePipelineState> pipeline,
                 BatchSlot &slot,
                 uint64_t base, uint32_t count, uint64_t length,
                 uint64_t step_limit, uint32_t result_mode, bool prune_single_output_cap,
                 bool exact_loops = false) {
    @autoreleasepool {
        const bool lane_schedule = count >= 256U && count % 256U == 0U;
        GpuParameters params{base, step_limit, static_cast<uint32_t>(length), count,
                             result_mode, prune_single_output_cap ? 1U : 0U,
                             lane_schedule ? 1U : 0U, exact_loops ? 1U : 0U};
        std::memcpy(slot.parameter_buffer.contents, &params, sizeof(params));
        id<MTLCommandBuffer> command = [[queue commandBuffer] retain];
        id<MTLComputeCommandEncoder> encoder = [command computeCommandEncoder];
        [encoder setComputePipelineState:pipeline];
        [encoder setBuffer:slot.result_buffer offset:0 atIndex:0];
        [encoder setBuffer:slot.parameter_buffer offset:0 atIndex:1];
        const NSUInteger width = std::min<NSUInteger>(pipeline.maxTotalThreadsPerThreadgroup, 256);
        [encoder dispatchThreads:MTLSizeMake(count, 1, 1)
            threadsPerThreadgroup:MTLSizeMake(width, 1, 1)];
        [encoder endEncoding];
        [command commit];
        slot.command = command;
        slot.base = base;
        slot.count = count;
        return true;
    }
}

bool wait_slot(BatchSlot &slot) {
    [slot.command waitUntilCompleted];
    const bool ok = slot.command.status != MTLCommandBufferStatusError;
    if (!ok) {
        const char *message = slot.command.error.localizedDescription.UTF8String;
        std::fprintf(stderr, "Metal execution failed: %s\n",
                     message == nullptr ? "unknown error" : message);
    }
    [slot.command release];
    slot.command = nil;
    return ok;
}

int run_one(const std::array<uint8_t, 16> &program, uint64_t length,
            uint64_t step_limit, bool json) {
    @autoreleasepool {
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        if (device == nil) { std::fputs("no Metal GPU is available\n", stderr); return 1; }
        NSError *error = nil;
        id<MTLComputePipelineState> pipeline = make_pipeline(device, &error);
        if (pipeline == nil) {
            const char *message = error.localizedDescription.UTF8String;
            std::fprintf(stderr, "could not compile Metal kernel: %s\n",
                         message == nullptr ? "unknown error" : message);
            return 1;
        }
        id<MTLCommandQueue> queue = [device newCommandQueue];
        if (queue == nil) { std::fputs("could not create Metal command queue\n", stderr); return 1; }
        uint64_t encoded = 0;
        for (uint64_t i = 0; i < length; ++i) encoded = (encoded << 4) | program[static_cast<size_t>(i)];
        GpuResult gpu{};
        if (!run_batch(device, queue, pipeline, encoded, 1, length, step_limit, false, &gpu)) return 1;
        i4917_termination termination;
        uint64_t steps;
        uint64_t output_characters;
        if (gpu.status == kHalted) {
            termination = I4917_HALTED;
            steps = gpu.steps;
            output_characters = gpu.output_characters;
        } else {
            i4917_state initial{};
            std::memcpy(initial.memory, program.data(), program.size());
            const i4917_run_result exact = i4917_run_until_halt_or_cycle(&initial);
            termination = exact.termination;
            steps = exact.steps;
            output_characters = exact.output_characters;
        }
        if (json) {
            std::printf("{\"schema\":\"4917-metal-run-v1\",\"termination\":\"%s\","
                        "\"steps\":\"%" PRIu64 "\",\"output_characters\":\"%" PRIu64 "\"}\n",
                        termination_name(termination), steps, output_characters);
        } else {
            std::printf("termination: %s\nsteps: %" PRIu64 "\noutput characters: %" PRIu64 "\n",
                        termination_name(termination), steps, output_characters);
        }
    }
    return 0;
}

int search(uint64_t length, uint64_t step_limit, bool json,
           const std::string &winner_jsonl_path, bool adaptive_generalization) {
    @autoreleasepool {
        const bool save_candidate_log = !winner_jsonl_path.empty();
        std::ofstream winner_output;
        if (save_candidate_log) {
            winner_output.open(winner_jsonl_path, std::ios::out | std::ios::trunc);
            if (!winner_output) {
                std::fprintf(stderr, "could not open winners JSONL file: %s\n",
                             winner_jsonl_path.c_str());
                return 1;
            }
        }
        // Streaming log retains only batch-local ties that could still meet
        // the monotonically increasing provisional score threshold.
        std::atomic<uint64_t> best_seen{10};
        std::atomic<uint64_t> provisional_records{0};
        std::mutex output_mutex;
        bool output_failed = false;
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        if (device == nil) { std::fputs("no Metal GPU is available\n", stderr); return 1; }
        NSError *error = nil;
        id<MTLComputePipelineState> pipeline = make_pipeline(device, &error);
        if (pipeline == nil) {
            const char *message = error.localizedDescription.UTF8String;
            std::fprintf(stderr, "could not compile Metal kernel: %s\n",
                         message == nullptr ? "unknown error" : message);
            return 1;
        }
        id<MTLCommandQueue> queue = [device newCommandQueue];
        if (queue == nil) { std::fputs("could not create Metal command queue\n", stderr); return 1; }

        const bool full_space = length == 16;
        const uint64_t total = full_space ? 0 : (uint64_t{1} << (4 * length));
        // IDs are lexicographic nibble vectors. Every program whose first
        // nibble is zero occupies this contiguous prefix and halts at once.
        const uint64_t skipped = uint64_t{1} << (4 * (length - 1));
        const uint64_t searched = full_space ? (uint64_t{15} << 60) : total - skipped;
        const uint64_t max_id = full_space ? UINT64_MAX : total - 1U;
        Counts halted, cycled, errors, winners, gpu_halted, gpu_cycled, cpu_fallback, statically_pruned;
        Counts generalized_candidates, simulated_representatives;
        // [8,0,...] emits one character and halts for every declared length.
        uint64_t best = 1;
        uint64_t first_winner_index = UINT64_MAX;
        std::array<uint8_t, 16> first{};
        const uint32_t result_mode = step_limit >= (uint64_t{1} << 29) ? 0U
            : adaptive_generalization ? 2U : 1U;
        const unsigned worker_count = std::min<unsigned>(
            8U, std::max(1U, std::thread::hardware_concurrency()));
        WorkerPool workers(worker_count);
        const auto started = std::chrono::steady_clock::now();
        bool have_previous_signature = false;
        bool trace_next = false;
        CandidateSignature previous_signature{};
        std::array<BatchSlot, 2> slots{};
        for (BatchSlot &slot : slots) {
            if (!initialize_slot(device, slot, result_mode)) {
                std::fputs("Metal buffer allocation failed\n", stderr);
                return 1;
            }
        }
        auto account_generalized_class = [&](uint64_t representative_id,
                                             const i4917_run_result &result,
                                             uint16_t accesses,
                                             uint64_t first_batch_capacity) -> uint64_t {
            unsigned wildcard_suffix = 0;
            for (uint64_t cell = length; cell > 0; --cell) {
                if ((accesses & (uint16_t{1} << (cell - 1U))) != 0) break;
                ++wildcard_suffix;
            }
            // The first program cell is always executed for every searched
            // candidate, so the suffix cannot cover all 16 nibbles.
            const uint64_t block_size = uint64_t{1} << (4U * wildcard_suffix);
            const uint64_t suffix = representative_id & (block_size - 1U);
            const uint64_t class_size = block_size - suffix;
            const uint64_t prefix = representative_id >> (4U * wildcard_suffix);
            uint64_t static_in_class = i4917_detail::has_no_output_or_store(prefix)
                ? power13(wildcard_suffix) -
                    static_suffix_values_less_than(suffix, wildcard_suffix)
                : 0;
            const uint64_t single_output_cap_count = single_output_class_range_values(
                prefix, suffix, class_size, wildcard_suffix);
            if (best > 512) {
                static_in_class += single_output_cap_count;
            } else if (result.termination == I4917_HALTED &&
                       result.output_characters > 512) {
                // The baseline kernel decides this prune once per batch.
                // The traced representative starts a batch here: its own
                // batch uses the old best, while later batches see the new
                // best established by this representative.
                const uint64_t first_batch = std::min(class_size, first_batch_capacity);
                const uint64_t not_yet_pruned = single_output_class_range_values(
                    prefix, suffix, first_batch, wildcard_suffix);
                static_in_class += single_output_cap_count - not_yet_pruned;
            }
            const uint64_t evaluated = class_size - static_in_class;
            generalized_candidates.add(class_size);
            statically_pruned.add(static_in_class);
            simulated_representatives.increment();
            if (result.termination == I4917_HALTED) {
                halted.add(evaluated);
                if (evaluated != 0 && result.output_characters > best) {
                    best = result.output_characters;
                    winners = Counts{evaluated, false};
                    first_winner_index = representative_id;
                    for (uint64_t j = length; j > 0; --j) {
                        first[static_cast<size_t>(j - 1U)] =
                            static_cast<uint8_t>(representative_id & 15U);
                        representative_id >>= 4U;
                    }
                } else if (evaluated != 0 && result.output_characters == best) {
                    if (winners.zero()) {
                        first_winner_index = representative_id;
                        for (uint64_t j = length; j > 0; --j) {
                            first[static_cast<size_t>(j - 1U)] =
                                static_cast<uint8_t>(representative_id & 15U);
                            representative_id >>= 4U;
                        }
                    }
                    winners.add(evaluated);
                }
            } else if (result.termination == I4917_CYCLE) {
                cycled.add(evaluated);
            } else {
                errors.add(evaluated);
            }
            return class_size;
        };
        auto process_slot = [&](BatchSlot &slot, uint32_t start_index = 0U) {
            if (!wait_slot(slot)) return false;
            const uint32_t count = slot.count;
            const uint64_t base = slot.base;
            const auto *compact = static_cast<const uint32_t *>(slot.result_buffer.contents);
            auto *compact_signatures =
                static_cast<uint64_t *>(slot.result_buffer.contents);
            const auto *results = static_cast<const GpuResult *>(slot.result_buffer.contents);
            std::array<BatchSummary, 8> summaries{};
            std::atomic<uint32_t> next_candidate{start_index};
            workers.run([&](unsigned worker) {
                BatchSummary &summary = summaries[worker];
                for (;;) {
                    const uint32_t begin = next_candidate.fetch_add(4096, std::memory_order_relaxed);
                    if (begin >= count) break;
                    const uint32_t end = std::min<uint32_t>(count, begin + 4096);
                    for (uint32_t i = begin; i < end; ++i) {
                    uint64_t output_characters;
                    bool did_halt;
                    const uint32_t gpu_status = result_mode == 2U
                        ? static_cast<uint32_t>(compact_signatures[i] & 3U)
                        : result_mode == 1U ? compact[i] & 3U : results[i].status;
                    const uint64_t gpu_output = result_mode == 2U
                        ? compact_signatures[i] >> 31
                        : result_mode == 1U ? static_cast<uint64_t>(compact[i] >> 2)
                                            : results[i].output_characters;
                    if (gpu_status == kStaticallyPruned) {
                        ++summary.statically_pruned;
                        continue;
                    } else if (gpu_status == kHalted) {
                        ++summary.gpu_halted;
                        output_characters = gpu_output;
                        did_halt = true;
                    } else if (gpu_status == kCycled) {
                        ++summary.cycled;
                        ++summary.gpu_cycled;
                        continue;
                    } else {
                        // Bounded GPU work never decides whether an unfinished
                        // candidate halts or cycles. Keep using exact CPU logic.
                        const i4917_run_result exact =
                            i4917_detail::run_search_aggregate_candidate(base + i, length);
                        ++summary.cpu_fallback;
                        output_characters = exact.output_characters;
                        did_halt = exact.termination == I4917_HALTED;
                        if (adaptive_generalization) {
                            const uint32_t signature_status = exact.termination == I4917_HALTED
                                ? kHalted : exact.termination == I4917_CYCLE ? kCycled : 0U;
                            compact_signatures[i] =
                                (exact.output_characters << 31) |
                                (exact.steps << 2) | uint64_t(signature_status);
                        }
                        if (exact.termination == I4917_CYCLE) ++summary.cycled;
                        else if (exact.termination != I4917_HALTED) ++summary.errors;
                    }
                    if (!did_halt) continue;
                    ++summary.halted;
                    if (summary.winners == 0 || output_characters > summary.best) {
                        summary.best = output_characters;
                        summary.winners = 1;
                        if (save_candidate_log) {
                            summary.best_indices.clear();
                            if (output_characters > 10)
                                summary.best_indices.push_back(base + i);
                        }
                        summary.first_index = base + i;
                        std::array<uint8_t, 16> program{};
                        uint64_t encoded = base + i;
                        for (uint64_t j = length; j > 0; --j) {
                            program[static_cast<size_t>(j - 1)] =
                                static_cast<uint8_t>(encoded & 15U);
                            encoded >>= 4;
                        }
                        summary.first_program = program;
                    } else if (output_characters == summary.best) {
                        ++summary.winners;
                        if (save_candidate_log && output_characters > 10)
                            summary.best_indices.push_back(base + i);
                        if (base + i < summary.first_index) {
                            summary.first_index = base + i;
                            std::array<uint8_t, 16> program{};
                            uint64_t encoded = base + i;
                            for (uint64_t j = length; j > 0; --j) {
                                program[static_cast<size_t>(j - 1)] =
                                    static_cast<uint8_t>(encoded & 15U);
                                encoded >>= 4;
                            }
                            summary.first_program = program;
                        }
                    }
                    }
                }
            });
            if (adaptive_generalization && !trace_next) {
                for (uint32_t i = start_index; i < count; ++i) {
                    const uint64_t packed_signature = compact_signatures[i];
                    const uint32_t signature_status =
                        static_cast<uint32_t>(packed_signature & 3U);
                    if (signature_status == kStaticallyPruned) {
                        have_previous_signature = false;
                        continue;
                    }
                    const CandidateSignature signature{
                        (packed_signature >> 2) & ((uint64_t{1} << 29) - 1U),
                        packed_signature >> 31, signature_status, true};
                    if (have_previous_signature &&
                        previous_signature.termination == signature.termination &&
                        previous_signature.steps == signature.steps &&
                        previous_signature.output_characters == signature.output_characters) {
                        trace_next = true;
                        have_previous_signature = false;
                        break;
                    }
                    previous_signature = signature;
                    have_previous_signature = true;
                }
                generalized_candidates.add(count - start_index);
                simulated_representatives.add(count - start_index);
            }
            uint64_t batch_best = 0;
            uint64_t batch_winner_count = 0;
            uint64_t batch_first_index = UINT64_MAX;
            std::array<uint8_t, 16> batch_first_program{};
            std::vector<uint64_t> batch_best_indices;
            for (const BatchSummary &summary : summaries) {
                halted.add(summary.halted);
                cycled.add(summary.cycled);
                errors.add(summary.errors);
                gpu_halted.add(summary.gpu_halted);
                gpu_cycled.add(summary.gpu_cycled);
                cpu_fallback.add(summary.cpu_fallback);
                statically_pruned.add(summary.statically_pruned);
                if (summary.winners == 0) continue;
                if (batch_winner_count == 0 || summary.best > batch_best) {
                    batch_best = summary.best;
                    batch_winner_count = summary.winners;
                    batch_first_index = summary.first_index;
                    batch_first_program = summary.first_program;
                    if (save_candidate_log)
                        batch_best_indices = summary.best_indices;
                } else if (summary.best == batch_best) {
                    batch_winner_count += summary.winners;
                    if (summary.first_index < batch_first_index) {
                        batch_first_index = summary.first_index;
                        batch_first_program = summary.first_program;
                    }
                    if (save_candidate_log)
                        batch_best_indices.insert(batch_best_indices.end(),
                                                  summary.best_indices.begin(),
                                                  summary.best_indices.end());
                }
            }
            if (batch_winner_count == 0) return true;

            if (save_candidate_log) {
                uint64_t seen = best_seen.load(std::memory_order_relaxed);
                while (batch_best > seen &&
                       !best_seen.compare_exchange_weak(
                           seen, batch_best, std::memory_order_relaxed)) {}
                if (batch_best > 10 &&
                    batch_best >= best_seen.load(std::memory_order_relaxed)) {
                    std::lock_guard<std::mutex> lock(output_mutex);
                    for (uint64_t candidate_id : batch_best_indices) {
                        write_candidate_record(winner_output, candidate_id, length, batch_best);
                        if (winner_output) ++provisional_records;
                        else output_failed = true;
                    }
                }
            }

            const bool new_global_best = batch_best > best;
            const bool ties_global_best = batch_best == best;
            if (new_global_best) {
                best = batch_best;
                winners = Counts{batch_winner_count, false};
                first_winner_index = batch_first_index;
                first = batch_first_program;
            } else if (ties_global_best) {
                if (winners.zero()) {
                    winners = Counts{batch_winner_count, false};
                    first_winner_index = batch_first_index;
                    first = batch_first_program;
                } else {
                    winners.add(batch_winner_count);
                }
                if (batch_first_index < first_winner_index) {
                    first_winner_index = batch_first_index;
                    first = batch_first_program;
                }
            }

            return !output_failed;
        };
        uint64_t base = skipped;
        bool finished = false;
        unsigned active_slot = 0;
        if (adaptive_generalization) {
            bool pending = false;
            unsigned pending_slot = 0;
            uint32_t pending_skip = 0;
            while (!finished) {
                if (trace_next) {
                    if (i4917_detail::has_no_output_or_store(base)) {
                        statically_pruned.increment();
                        generalized_candidates.increment();
                        if (base == max_id) {
                            if (pending && !wait_slot(slots[pending_slot])) return 1;
                            pending = false;
                            finished = true;
                            break;
                        }
                        ++base;
                        have_previous_signature = false;
                    } else {
                        uint16_t accesses = 0;
                        uint16_t output_operand_locations = 0;
                        const i4917_run_result traced =
                            i4917_detail::run_search_aggregate_candidate_with_accesses(
                                base, length, accesses, output_operand_locations);
                        const uint64_t first_batch_capacity = pending
                            ? slots[pending_slot].count - pending_skip
                            : std::min<uint64_t>(max_id - base + 1U, kChunkSize);
                        const uint64_t advance = account_generalized_class(
                            base, traced, accesses, first_batch_capacity);
                        trace_next = false;
                        have_previous_signature = false;
                        if (advance > max_id - base) {
                            if (pending && !wait_slot(slots[pending_slot])) return 1;
                            pending = false;
                            finished = true;
                            break;
                        }
                        base += advance;
                    }
                    if (pending) {
                        const BatchSlot &slot = slots[pending_slot];
                        const uint64_t last = slot.base + slot.count - 1U;
                        if (base > last) {
                            if (!wait_slot(slots[pending_slot])) return 1;
                            pending = false;
                            pending_skip = 0;
                        } else {
                            pending_skip = static_cast<uint32_t>(base - slot.base);
                        }
                    }
                    if (finished) break;
                    continue;
                }

                if (!pending) {
                    const uint64_t remaining = max_id - base + 1U;
                    const uint32_t count = static_cast<uint32_t>(
                        std::min<uint64_t>(remaining, kChunkSize));
                    pending_slot = active_slot;
                    pending_skip = 0;
                    if (!submit_slot(queue, pipeline, slots[pending_slot], base, count,
                                     length, step_limit, result_mode, best > 512)) return 1;
                    pending = true;
                    active_slot ^= 1U;
                }

                BatchSlot &current = slots[pending_slot];
                const unsigned completed_slot = pending_slot;
                const uint64_t last = current.base + current.count - 1U;
                const unsigned following_slot = pending_slot ^ 1U;
                bool prefetched = false;
                if (last != max_id) {
                    const uint64_t next_base = last + 1U;
                    const uint32_t next_count = static_cast<uint32_t>(
                        std::min<uint64_t>(max_id - next_base + 1U, kChunkSize));
                    if (!submit_slot(queue, pipeline, slots[following_slot], next_base,
                                     next_count, length, step_limit, result_mode,
                                     best > 512)) return 1;
                    prefetched = true;
                }
                if (!process_slot(current, pending_skip)) return 1;
                pending = false;
                pending_skip = 0;
                if (last == max_id) finished = true;
                else {
                    base = last + 1U;
                    if (prefetched) {
                        pending_slot = following_slot;
                        pending = true;
                        active_slot = completed_slot;
                    }
                }
            }
        } else {
            bool pending = false;
            while (!finished) {
                uint32_t count = kChunkSize;
                if (!full_space) {
                    const uint64_t remaining = total - base;
                    count = static_cast<uint32_t>(std::min<uint64_t>(remaining, kChunkSize));
                } else if (base > UINT64_MAX - (kChunkSize - 1U)) {
                    count = static_cast<uint32_t>(UINT64_MAX - base + 1U);
                }
                if (!submit_slot(queue, pipeline, slots[active_slot], base, count,
                                 length, step_limit, result_mode, best > 512)) return 1;
                if (pending && !process_slot(slots[active_slot ^ 1U])) return 1;
                pending = true;
                active_slot ^= 1U;
                const uint64_t last = base + count - 1U;
                if (full_space) {
                    if (last == UINT64_MAX) finished = true;
                    else base = last + 1U;
                } else if (last + 1U == total) finished = true;
                else base = last + 1U;
            }
            if (pending && !process_slot(slots[active_slot ^ 1U])) return 1;
        }
        if (save_candidate_log) {
            winner_output.flush();
            if (!winner_output || output_failed) {
                std::fprintf(stderr, "could not write provisional candidate log: %s\n",
                             winner_jsonl_path.c_str());
                return 1;
            }
        }
        for (BatchSlot &slot : slots) {
            [slot.result_buffer release];
            [slot.parameter_buffer release];
        }
        const double seconds = std::chrono::duration<double>(std::chrono::steady_clock::now() - started).count();
        const std::string candidate_count = std::to_string(searched - statically_pruned.low);
        const std::string search_space_count = full_space ? "18446744073709551616" : std::to_string(total);
        if (json) {
            std::printf("{\"schema\":\"4917-metal-search-v1\",\"length\":%" PRIu64
                        ",\"candidate_count\":\"%s\",\"search_space_count\":\"%s\","
                        "\"skipped_candidate_count\":\"%s\",\"statically_pruned\":\"%s\",\"halted\":\"%s\",\"cycled\":\"%s\","
                        "\"errors\":\"%s\",\"exhaustive\":%s,\"best_output_characters\":\"%" PRIu64
                        "\",\"winner_count\":\"%s\",\"first_winner\":[",
                        length, candidate_count.c_str(), search_space_count.c_str(),
                        std::to_string(skipped + statically_pruned.low).c_str(),
                        statically_pruned.string().c_str(), halted.string().c_str(), cycled.string().c_str(),
                        errors.string().c_str(), errors.zero() ? "true" : "false", best, winners.string().c_str());
            for (uint64_t i = 0; i < length; ++i)
                std::printf("%s%u", i ? "," : "", static_cast<unsigned>(first[static_cast<size_t>(i)]));
            std::printf("],\"gpu_halted\":\"%s\",\"gpu_cycled\":\"%s\","
                        "\"cpu_exact_fallback\":\"%s\",\"generalized_candidates\":\"%s\","
                        "\"simulated_representatives\":\"%s\",\"seconds\":%.6f",
                        gpu_halted.string().c_str(), gpu_cycled.string().c_str(),
                        cpu_fallback.string().c_str(), generalized_candidates.string().c_str(),
                        simulated_representatives.string().c_str(), seconds);
            if (save_candidate_log) {
                const std::string winners_file_json = json_quote(winner_jsonl_path);
                std::printf(",\"candidate_log_saved\":true,\"candidate_log_entries\":\"%" PRIu64
                            "\",\"candidate_log_file\":%s",
                            provisional_records.load(), winners_file_json.c_str());
            }
            std::puts("}");
        } else {
            std::printf("GPU: %s (%s)\nsearched candidates: %s\nsearch space: %s\n"
                        "skipped candidates: %" PRIu64 "\nstatically pruned: %s\nhalted: %s\ncycled: %s\nerrors: %s\n"
                        "exhaustive: %s\nbest output characters: %" PRIu64 "\nwinner count: %s\n"
                        "GPU halted: %s\nGPU cycled: %s\nCPU exact fallback: %s\nelapsed seconds: %.3f\n",
                        device.name.UTF8String, "Metal", candidate_count.c_str(), search_space_count.c_str(),
                        skipped + statically_pruned.low, statically_pruned.string().c_str(),
                        halted.string().c_str(), cycled.string().c_str(), errors.string().c_str(),
                        errors.zero() ? "yes" : "no", best, winners.string().c_str(),
                        gpu_halted.string().c_str(), gpu_cycled.string().c_str(),
                        cpu_fallback.string().c_str(), seconds);
            if (save_candidate_log)
                std::printf("provisional candidate records: %" PRIu64 "\nfile: %s\n",
                            provisional_records.load(), winner_jsonl_path.c_str());
        }
    }
    return 0;
}

} // namespace

#ifdef I4917_METAL_BACKEND_LIBRARY
namespace i4917 {
struct MetalRangeSearch::Impl {
    RangeProgress progress;
    id<MTLDevice> device = nil;
    id<MTLCommandQueue> queue = nil;
    id<MTLComputePipelineState> pipeline = nil;
    ::BatchSlot slot;
    std::string deviceName;
    std::unique_ptr<i4917_detail::MetalNeighbourSearch> neighbours;
    std::string neighbourProblem;
    uint64_t neighbourCandidates = 0;
    uint32_t jobBlocks = 1;
    bool checked = false;

    Impl(CandidateRange range, const MetalSearchOptions &options) {
        RangeSearch validation(range);
        progress = validation.progress();
        device = MTLCreateSystemDefaultDevice();
        if (device == nil) throw std::runtime_error("no Metal GPU is available");
        const char *name = device.name.UTF8String;
        deviceName = name == nullptr ? "Apple Metal device" : name;
        NSError *error = nil;
        pipeline = make_pipeline(device, &error);
        if (pipeline == nil) {
            const char *message = error.localizedDescription.UTF8String;
            throw std::runtime_error(message == nullptr ? "could not compile Metal kernel" : message);
        }
        queue = [device newCommandQueue];
        if (queue == nil) throw std::runtime_error("could not create Metal command queue");
        if (!initialize_slot(device, slot, 0U)) throw std::runtime_error("could not allocate Metal range buffers");
        if (!options.searchNeighbours) return;
        try { neighbours = std::make_unique<i4917_detail::MetalNeighbourSearch>(device, options); }
        catch (const std::exception &problem) { neighbourProblem = problem.what(); }
    }

    ~Impl() {
        if (slot.result_buffer) [slot.result_buffer release];
        if (slot.parameter_buffer) [slot.parameter_buffer release];
        if (pipeline) [pipeline release];
        if (queue) [queue release];
        if (device) [device release];
    }

    void advance(uint64_t budget) {
        if (budget == 0 || progress.complete) return;
        using i4917_detail::kNeighbourBlockSize;
        const uint64_t suffix = progress.range.suffixStart + progress.completedCandidates;
        const uint64_t left = std::min(budget, progress.range.suffixCount - progress.completedCandidates);
        const uint64_t toBoundary = kNeighbourBlockSize - suffix % kNeighbourBlockSize;
        if (!neighbours || toBoundary != kNeighbourBlockSize || left < kNeighbourBlockSize) {
            // Stop at the next whole block, so that the neighbour search can take over.
            searchEach(progress, std::min<uint64_t>({left, toBoundary, kChunkSize}));
        } else if (!checked) {
            checkNeighbours();
        } else {
            const auto began = std::chrono::steady_clock::now();
            const auto blocks = static_cast<uint32_t>(std::min<uint64_t>(left / kNeighbourBlockSize, jobBlocks));
            std::vector<i4917_detail::MetalNeighbourSearch::Group> groups;
            for (uint32_t done = 0; done < blocks;) {
                const uint32_t size = std::min(blocks - done, neighbours->groupBlocks());
                groups.push_back(group(id(suffix + done * kNeighbourBlockSize), size));
                done += size;
            }
            searchGroups(progress, groups);
            const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - began).count();
            // Short jobs keep the computer responsive, whatever the GPU's speed.
            if (ms > kTargetJobMs) jobBlocks = std::max(1U, static_cast<uint32_t>(blocks * kTargetJobMs / ms));
            else if (ms < kTargetJobMs / 2 && blocks == jobBlocks && neighbours)
                jobBlocks = std::min(neighbours->maxJobBlocks(), jobBlocks * 2);
        }
        progress.complete = progress.completedCandidates == progress.range.suffixCount;
    }

private:
    static constexpr double kTargetJobMs = 100;
    i4917_detail::FamilyCounter counter;

    uint64_t id(uint64_t suffix) const { return (static_cast<uint64_t>(progress.range.prefix) << 36U) + suffix; }

    static i4917_detail::MetalNeighbourSearch::Group group(uint64_t first, uint32_t blocks) {
        i4917_detail::MetalNeighbourSearch::Group made;
        made.first = first;
        made.blocks = blocks;
        return made;
    }

    // The first whole block is searched both ways, because GPUs and drivers that nobody
    // here can test might run the neighbour search wrongly.
    void checkNeighbours() {
        checked = true;
        RangeProgress each = progress, together = progress;
        searchEach(each, i4917_detail::kNeighbourBlockSize);
        std::vector groups{group(id(progress.range.suffixStart + progress.completedCandidates), 1)};
        searchGroups(together, groups);
        bool same = each.outcomes.halted == together.outcomes.halted && each.outcomes.cycled == together.outcomes.cycled &&
            each.outcomes.pruned == together.outcomes.pruned && each.outcomes.errors == together.outcomes.errors;
        // Only the prefix with zeros after it is shorter than seven cells. It is recorded
        // whatever its score, which the neighbour search does not do.
        for (uint32_t length = 7; length <= 16; ++length) {
            const WinnerBucket &a = each.winnersByLength[length], &b = together.winnersByLength[length];
            same = same && a.bestScore == b.bestScore && a.tiedPrograms == b.tiedPrograms && a.candidateIds == b.candidateIds;
        }
        progress = std::move(each);
        if (!same) giveUp("the neighbour search disagreed with the older one");
    }

    void giveUp(const std::string &problem) {
        neighbourProblem = problem;
        neighbours.reset();
    }

    // Searches groups in ID order, halving any that need more room than there is.
    void searchGroups(RangeProgress &into, std::vector<i4917_detail::MetalNeighbourSearch::Group> &groups) {
        using i4917_detail::kNeighbourBlockSize;
        if (neighbours) {
            std::array<uint64_t, 17> best{};
            for (uint32_t length = 1; length <= 16; ++length) best[length] = into.winnersByLength[length].bestScore;
            try { neighbours->run(queue, groups, best); }
            catch (const std::exception &problem) { giveUp(problem.what()); }
        }
        for (const auto &found : groups) {
            const uint64_t count = found.blocks * kNeighbourBlockSize;
            if (found.usable) {
                into.outcomes.pruned += found.outcomes[0];
                into.outcomes.halted += found.outcomes[1];
                into.outcomes.cycled += found.outcomes[2];
                into.outcomes.errors += found.outcomes[3];
                counter.start(into);
                for (const auto &record : found.records) {
                    const uint64_t first = found.first + (record.start >> 25U) * kNeighbourBlockSize;
                    const uint64_t cells = static_cast<uint64_t>(record.start & 0xfffffU) << 44U;
                    counter.winners(i4917_detail::reverse_cells(first) | cells,
                                    static_cast<uint16_t>(0x7ffU | (record.start >> 20U & 31U) << 11U), record.output);
                }
                counter.finish_block();
                into.completedCandidates += count;
                neighbourCandidates += count;
            } else if (found.overflowed && found.blocks > 1) {
                const uint32_t half = found.blocks / 2;
                for (const auto &part : {group(found.first, half),
                                         group(found.first + half * kNeighbourBlockSize, found.blocks - half)}) {
                    std::vector single{part};
                    searchGroups(into, single);
                }
            } else {
                for (uint32_t block = 0; block < found.blocks; ++block) searchEach(into, kNeighbourBlockSize);
            }
        }
    }

    // Runs up to one chunk of programs one by one.
    void searchEach(RangeProgress &into, uint64_t programs) {
        const auto count = static_cast<uint32_t>(programs);
        const uint64_t base = id(into.range.suffixStart + into.completedCandidates);
        if (!submit_slot(queue, pipeline, slot, base, count, 16, 0U, 0U, false, true) || !wait_slot(slot))
            throw std::runtime_error("Metal range dispatch failed");

        const auto *results = static_cast<const GpuResult *>(slot.result_buffer.contents);
        for (uint32_t i = 0; i < count; ++i) {
            const uint64_t candidateId = base + i;
            uint32_t termination = results[i].status;
            uint64_t outputCharacters = results[i].output_characters;
            if (termination == kStaticallyPruned) {
                ++into.outcomes.pruned;
                continue;
            }
            if (termination == kHalted) {
                ++into.outcomes.halted;
                const uint32_t length = i4917_detail::effective_length(candidateId);
                if (!i4917_detail::records_winner(length, outputCharacters)) continue;
                into.winnersByLength[length].add(outputCharacters, candidateId);
            } else if (termination == kCycled) ++into.outcomes.cycled;
            else ++into.outcomes.errors;
        }
        into.completedCandidates += count;
    }
};

MetalRangeSearch::MetalRangeSearch(std::unique_ptr<Impl> implementation)
    : implementation_(std::move(implementation)) {}
MetalRangeSearch::~MetalRangeSearch() = default;

std::unique_ptr<MetalRangeSearch> MetalRangeSearch::create(CandidateRange range, const MetalSearchOptions &options) {
    try { return std::unique_ptr<MetalRangeSearch>(new MetalRangeSearch(std::make_unique<Impl>(range, options))); }
    catch (const std::exception &) { return {}; }
}

std::unique_ptr<MetalRangeSearch> MetalRangeSearch::restore(const std::vector<uint8_t> &checkpoint,
                                                            const MetalSearchOptions &options) {
    try {
        RangeSearch restored = RangeSearch::restore(checkpoint);
        auto instance = create(restored.progress().range, options);
        if (!instance) return {};
        instance->implementation_->progress = restored.progress();
        return instance;
    } catch (const std::exception &) { return {}; }
}

const RangeProgress &MetalRangeSearch::progress() const noexcept { return implementation_->progress; }
std::string MetalRangeSearch::deviceName() const { return implementation_->deviceName; }
uint64_t MetalRangeSearch::neighbourCandidates() const noexcept { return implementation_->neighbourCandidates; }
const std::string &MetalRangeSearch::neighbourProblem() const noexcept { return implementation_->neighbourProblem; }
void MetalRangeSearch::advance(uint64_t budget) { implementation_->advance(budget); }
std::vector<uint8_t> MetalRangeSearch::checkpoint() const {
    return RangeSearch::fromProgress(implementation_->progress).checkpoint();
}
} // namespace i4917
#endif

#ifndef I4917_METAL_BACKEND_LIBRARY
int main(int argc, char **argv) {
    uint64_t length = 0;
    uint64_t step_limit = 256;
    bool json = false;
    bool has_program = false;
    bool has_length = false;
    bool generalize = true;
    bool no_generalize = false;
    bool explicit_winner_path = false;
    std::string winner_jsonl_path;
    std::array<uint8_t, 16> program{};
    for (int i = 1; i < argc; ++i) {
        if (std::strcmp(argv[i], "--help") == 0 || std::strcmp(argv[i], "-h") == 0) {
            print_usage(); return 0;
        } else if (std::strcmp(argv[i], "--json") == 0) json = true;
        else if (std::strcmp(argv[i], "--length") == 0 && i + 1 < argc) {
            if (!parse_u64(argv[++i], length)) { std::fputs("invalid --length\n", stderr); return 2; }
            has_length = true;
        } else if (std::strcmp(argv[i], "--gpu-step-limit") == 0 && i + 1 < argc) {
            if (!parse_u64(argv[++i], step_limit) || step_limit == 0) {
                std::fputs("--gpu-step-limit must be a positive integer\n", stderr); return 2;
            }
        } else if (std::strcmp(argv[i], "--program") == 0 && i + 1 < argc) {
            if (has_program || !parse_program(argv[++i], program, length)) {
                std::fputs("--program must contain 1-16 comma-separated nibbles from 0 through 15\n", stderr);
                return 2;
            }
            has_program = true;
        } else if (std::strcmp(argv[i], "--winners-jsonl") == 0 && i + 1 < argc) {
            winner_jsonl_path = argv[++i];
            explicit_winner_path = true;
            if (winner_jsonl_path.empty()) {
                std::fputs("--winners-jsonl requires a non-empty path\n", stderr);
                return 2;
            }
        } else if (std::strcmp(argv[i], "--generalize") == 0) {
            generalize = true;
        } else if (std::strcmp(argv[i], "--no-generalize") == 0) {
            no_generalize = true;
            generalize = false;
        } else { std::fprintf(stderr, "unknown or incomplete argument: %s\n", argv[i]); return 2; }
    }
    if (has_program) {
        if (has_length) { std::fputs("use either --program or --length, not both\n", stderr); return 2; }
        if (!winner_jsonl_path.empty()) {
            std::fputs("--winners-jsonl is only valid with --length\n", stderr);
            return 2;
        }
        return run_one(program, length, step_limit, json);
    }
    if (length < 1 || length > 16) { std::fputs("--length must be from 1 through 16\n", stderr); return 2; }
    if (generalize && no_generalize) {
        std::fputs("--generalize and --no-generalize are mutually exclusive\n", stderr);
        return 2;
    }
    if (generalize && explicit_winner_path) {
        std::fputs("--winners-jsonl requires standard search because generalized families are not individual records\n", stderr);
        return 2;
    }
    if (!generalize && winner_jsonl_path.empty()) {
        winner_jsonl_path = "metal-search-length-" + std::to_string(length) +
                            "-provisional-winners.jsonl";
    }
    return search(length, step_limit, json, winner_jsonl_path, generalize);
}
#endif
