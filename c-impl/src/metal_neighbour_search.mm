#include "metal_neighbour_search.hpp"

#include <algorithm>
#include <cstring>
#include <stdexcept>
#include <string>

namespace {

// Step limits grow fourfold each wave, so this many outlast any program seen.
constexpr uint32_t kWaves = 24;
// A waiting program keeps its score in 19 bits, so this score or more may be too low.
constexpr uint32_t kScoreLimit = 0x7ffff;
constexpr uint32_t kItemBytes = 20;

struct Parameters {
    uint32_t first_lo, first_hi, roots;
    uint32_t fork_capacity, pending_capacity, record_capacity;
    uint32_t best[16];
};

struct Summary {
    uint32_t outcomes[4];
    uint32_t best[16];
    uint32_t left, overflow, waves, items, records;
};

NSString *shader_source() {
    return @R"METAL(
#include <metal_stdlib>
using namespace metal;

// Searches blocks of neighbouring programs as a tree, breadth first. A cell stays
// undecided until it is first read; the program then waits in `forks` and the next wave
// runs its 16 children. A program that outlasts its step limit waits in `pending`, so
// long programs are regrouped together instead of holding up short ones.
//
// This is web/browser/solver-search-neighbours.wgsl for Metal. It also reports winners,
// so each item remembers which programs it stands for. The ideas are proved in
// formalisation/Formalisation/TreeSearch.lean.
//
// Undecided cells hold zero, so only a zero needs checking. Memory has cell i in bits
// 4i..4i+3.
struct Item {
    uint lo, hi;  // memory
    uint cells;   // known cells (0..15), cells that could be the last non-zero one (16..31)
    uint machine; // r0, r1, pc (0..11), output (12..30), no 8, B or C among the decided starting cells (31)
    uint start;   // starting cells 11..15 (0..19), which of them are decided (20..24), block (25..31)
};
struct Record { uint start, output; };
struct Parameters {
    uint first_lo, first_hi, roots;
    uint fork_capacity, pending_capacity, record_capacity;
    uint best[16];
};
struct Info { uint forks, pending, wave, overflow; };
struct Summary {
    atomic_uint outcomes[4]; // pruned, halted, looping, errors
    atomic_uint best[16];
    atomic_uint left, overflow, waves, items, records;
};

#ifndef FIRST_LIMIT
#define FIRST_LIMIT 64u // must be even: two steps are run per pass
#endif
#ifndef GROUP
#define GROUP 256u
#endif

inline uint cell(uint lo, uint hi, uint at) { return (select(lo, hi, at >= 8u) >> ((at & 7u) * 4u)) & 15u; }
inline uint reverse_nibbles(uint v) {
    const uint b = ((v >> 4u) & 0x0f0f0f0fu) | ((v & 0x0f0f0f0fu) << 4u);
    return (b >> 24u) | ((b >> 8u) & 0xff00u) | ((b << 8u) & 0xff0000u) | (b << 24u);
}
inline bool is_loud(uint v) { return v == 8u || v == 11u || v == 12u; }
inline void add(device atomic_uint &to, uint value) { atomic_fetch_add_explicit(&to, value, memory_order_relaxed); }
inline void raise(device atomic_uint &to, uint value) { atomic_fetch_max_explicit(&to, value, memory_order_relaxed); }
inline uint read(device atomic_uint &from) { return atomic_load_explicit(&from, memory_order_relaxed); }

// The undecided cell that the next instruction needs. Only called when there is one.
inline uint needed(uint lo, uint hi, uint known, uint pc) {
    if (((known >> pc) & 1u) == 0u) return pc;
    const uint operand = (pc + 1u) & 15u;
    if (((known >> operand) & 1u) == 0u) return operand;
    return cell(lo, hi, operand);
}

// True when nothing reachable can halt, needs an undecided cell to know where it goes,
// or stores to a cell that is run or that holds a jump or store target.
inline bool never_halts(uint lo, uint hi, uint known, uint pc) {
    uint seen = 0u, written = 0u, control = 0u, todo = 1u << pc;
    while (todo != 0u) {
        const uint at = ctz(todo);
        const uint op = cell(lo, hi, at);
        if (op == 0u) return false;
        const uint operand = (at + 1u) & 15u;
        seen |= 1u << at;
        control |= 1u << at;
        uint next = 1u << select((at + 2u) & 15u, operand, op < 8u);
        if (op >= 11u) {
            if (((known >> operand) & 1u) == 0u) return false;
            control |= 1u << operand;
            const uint goal = 1u << cell(lo, hi, operand);
            if (op <= 12u) written |= goal;
            else if (op == 13u) next = goal;
            else next |= goal;
        }
        if ((written & control) != 0u) return false;
        todo = (todo | next) & ~seen;
    }
    return true;
}

// One item for each block of 2^20 programs.
kernel void seed(device Item *pending_out [[buffer(3)]], device atomic_uint *queued [[buffer(4)]],
                 device Info &info [[buffer(5)]], constant Parameters &p [[buffer(7)]]) {
    for (uint i = 0u; i < p.roots; ++i) {
        const uint first = p.first_lo + (i << 20u);
        const uint lo = reverse_nibbles(p.first_hi + (first < p.first_lo ? 1u : 0u));
        const uint hi = reverse_nibbles(first) & 0xfffu;
        uint last = 0u;
        if (hi != 0u) last = 8u + (31u - clz(hi)) / 4u;
        else if (lo != 0u) last = (31u - clz(lo)) / 4u;
        uint silent = 1u;
        for (uint c = 0u; c < 11u; ++c) if (is_loud(cell(lo, hi, c))) silent = 0u;
        pending_out[i] = {lo, hi, 0x7ffu | ((0xf800u | (1u << last)) << 16u), silent << 31u, i << 25u};
    }
    atomic_store_explicit(&queued[0], 0u, memory_order_relaxed);
    atomic_store_explicit(&queued[1], p.roots, memory_order_relaxed);
    info.wave = 0u;
    info.overflow = 0u;
}

// Sets up the next wave from what the last one queued.
kernel void prepare(device atomic_uint *queued [[buffer(4)]], device Info &info [[buffer(5)]],
                    device Summary &summary [[buffer(6)]], constant Parameters &p [[buffer(7)]],
                    device uint *dispatch [[buffer(9)]]) {
    const uint forks = read(queued[0]), pending = read(queued[1]);
    if (forks > p.fork_capacity || pending > p.pending_capacity || read(summary.records) > p.record_capacity)
        info.overflow = 1u;
    const bool stop = info.overflow != 0u; // the caller will split this group
    info.forks = stop ? 0u : forks;
    info.pending = stop ? 0u : pending;
    const uint items = info.forks * 16u + info.pending;
    if (items != 0u) info.wave += 1u;
    dispatch[0] = (items + GROUP - 1u) / GROUP;
    dispatch[1] = 1u;
    dispatch[2] = 1u;
    atomic_store_explicit(&queued[0], 0u, memory_order_relaxed);
    atomic_store_explicit(&queued[1], 0u, memory_order_relaxed);
    atomic_store_explicit(&summary.left, items, memory_order_relaxed);
    atomic_store_explicit(&summary.overflow, info.overflow, memory_order_relaxed);
    atomic_store_explicit(&summary.waves, info.wave, memory_order_relaxed);
    add(summary.items, items);
}

// Runs one instruction. Sets `end`: 0 halted, 1 loops, 2 needs an undecided cell, 3 out
// of steps, 4 running. `before` is kept so that an unfinished instruction can start again.
#define STEP \
    { \
        ++steps; \
        const uint op = cell(lo, hi, pc); \
        if (op == 0u) { end = ((known >> pc) & 1u) != 0u ? 0u : 2u; break; } \
        const uint before = pc, operand = (pc + 1u) & 15u; \
        if (op < 8u) { \
            r0 = (r0 + select(0u, r1, op == 1u) + select(0u, 16u - r1, op == 2u) + select(0u, 1u, op == 3u) + select(0u, 15u, op == 5u)) & 15u; \
            r1 = (r1 + select(0u, 1u, op == 4u) + select(0u, 15u, op == 6u)) & 15u; \
            pc = operand; \
        } else { \
            const uint x = cell(lo, hi, operand); \
            if (x == 0u && ((known >> operand) & 1u) == 0u) { end = 2u; break; } \
            const uint after = (pc + 2u) & 15u; \
            pc = after; \
            switch (op) { \
            case 8u: output += x < 10u ? 1u : 2u; break; \
            case 9u: case 10u: { \
                const uint v = cell(lo, hi, x); \
                if (v == 0u && ((known >> x) & 1u) == 0u) { pc = before; end = 2u; } \
                else if (op == 9u) r0 = v; \
                else r1 = v; \
                break; \
            } \
            case 11u: case 12u: { \
                const uint shift = (x & 7u) * 4u; \
                const uint value = (op == 11u ? r0 : r1) << shift; \
                if (x < 8u) lo = (lo & ~(15u << shift)) | value; else hi = (hi & ~(15u << shift)) | value; \
                known |= 1u << x; \
                break; \
            } \
            case 13u: pc = x; break; \
            case 14u: pc = r0 == 0u ? x : after; break; \
            default: pc = r0 != 0u ? x : after; break; \
            } \
            if (end == 2u) break; \
        } \
        if (pc <= before) { \
            const uint4 now = uint4(lo, hi, known, (r0 << 8u) | (r1 << 4u) | pc); \
            if (all(now == a) || all(now == b) || all(now == c)) { end = 1u; break; } \
            if (++visits == power) { c = b; b = a; a = now; power *= 2u; visits = 0u; } \
        } \
    }

kernel void wave(device const Item *forks_in [[buffer(0)]], device const Item *pending_in [[buffer(1)]],
                 device Item *forks_out [[buffer(2)]], device Item *pending_out [[buffer(3)]],
                 device atomic_uint *queued [[buffer(4)]], device const Info &info [[buffer(5)]],
                 device Summary &summary [[buffer(6)]], constant Parameters &p [[buffer(7)]],
                 device Record *records [[buffer(8)]], threadgroup atomic_uint *tally [[threadgroup(0)]],
                 uint index [[thread_position_in_grid]], uint lane [[thread_index_in_threadgroup]]) {
    if (lane < 20u) atomic_store_explicit(&tally[lane], 0u, memory_order_relaxed);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    const uint children = info.forks * 16u;
    if (index < children + info.pending) {
        const bool is_child = index < children;
        const Item item = is_child ? forks_in[index >> 4u] : pending_in[index - children];
        const uint limit = is_child ? FIRST_LIMIT : FIRST_LIMIT << min((info.wave - 1u) * 2u, 20u);
        uint lo = item.lo, hi = item.hi, known = item.cells & 0xffffu, ends = item.cells >> 16u;
        uint r0 = item.machine & 15u, r1 = (item.machine >> 4u) & 15u, pc = (item.machine >> 8u) & 15u;
        uint output = (item.machine >> 12u) & 0x7ffffu, silent = item.machine >> 31u, start = item.start;
        uint end = 4u;
        if (is_child) {
            const uint value = index & 15u, at = needed(lo, hi, known, pc);
            if (at < 8u) lo |= value << (at * 4u); else hi |= value << ((at - 8u) * 4u);
            known |= 1u << at;
            start |= (value << ((at - 11u) * 4u)) | (1u << (at + 9u));
            if (value == 0u) ends &= ~(1u << at); else ends &= ~((1u << at) - 1u);
            if (is_loud(value)) silent = 0u;
        }
        if (never_halts(lo, hi, known, pc)) end = 1u;
        uint4 a = uint4(lo, hi, known, (r0 << 8u) | (r1 << 4u) | pc), b = a, c = a;
        uint power = 1u, visits = 0u, steps = 0u;
        while (end == 4u) {
            if (steps == limit) { end = 3u; break; }
            STEP
            STEP
        }
        if (end >= 2u) {
            const Item saved = {lo, hi, known | (ends << 16u),
                r0 | (r1 << 4u) | (pc << 8u) | (min(output, 0x7ffffu) << 12u) | (silent << 31u), start};
            const bool fork = end == 2u;
            const uint slot = atomic_fetch_add_explicit(&queued[fork ? 0 : 1], 1u, memory_order_relaxed);
            if (fork) { if (slot < p.fork_capacity) forks_out[slot] = saved; }
            else if (slot < p.pending_capacity) pending_out[slot] = saved;
        } else {
            // Of an undecided cell's 16 values, 13 do not print or store.
            const uint free = 5u - popcount((start >> 20u) & 31u);
            uint pruned = 0u;
            if (silent != 0u) {
                pruned = 1u;
                for (uint i = 0u; i < free; ++i) pruned *= 13u;
                atomic_fetch_add_explicit(&tally[0], pruned, memory_order_relaxed);
            }
            atomic_fetch_add_explicit(&tally[1u + end], (1u << (4u * free)) - pruned, memory_order_relaxed);
            if (end == 0u && output != 0u) {
                bool wins = false;
                for (; ends != 0u; ends &= ends - 1u) {
                    const uint length = ctz(ends);
                    if (output < p.best[length] || output < read(summary.best[length])) continue;
                    wins = true;
                    raise(summary.best[length], output);
                }
                if (wins) {
                    const uint slot = atomic_fetch_add_explicit(&summary.records, 1u, memory_order_relaxed);
                    if (slot < p.record_capacity) records[slot] = {start, output};
                }
            }
        }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (lane < 4u) {
        const uint value = atomic_load_explicit(&tally[lane], memory_order_relaxed);
        if (value != 0u) add(summary.outcomes[lane], value);
    }
}
)METAL";
}

std::string describe(NSError *error, const char *fallback) {
    const char *message = error.localizedDescription.UTF8String;
    return message == nullptr ? fallback : message;
}

id<MTLComputePipelineState> make_kernel(id<MTLDevice> device, id<MTLLibrary> library, NSString *name) {
    id<MTLFunction> function = [library newFunctionWithName:name];
    if (function == nil) throw std::runtime_error("the neighbour search shader is incomplete");
    NSError *error = nil;
    id<MTLComputePipelineState> pipeline = [device newComputePipelineStateWithFunction:function error:&error];
    [function release];
    if (pipeline == nil) throw std::runtime_error(describe(error, "could not prepare the neighbour search"));
    return pipeline;
}

} // namespace

namespace i4917_detail {

MetalNeighbourSearch::MetalNeighbourSearch(id<MTLDevice> device, const i4917::MetalSearchOptions &options) {
    @autoreleasepool {
        try {
            NSError *error = nil;
            MTLCompileOptions *compile = [[[MTLCompileOptions alloc] init] autorelease];
            NSMutableDictionary *macros = [NSMutableDictionary dictionary];
            for (const auto &[name, value] : options.shaderMacros)
                macros[[NSString stringWithUTF8String:name.c_str()]] = [NSString stringWithUTF8String:value.c_str()];
            compile.preprocessorMacros = macros;
            id<MTLLibrary> library = [[device newLibraryWithSource:shader_source() options:compile error:&error] autorelease];
            if (library == nil) throw std::runtime_error(describe(error, "could not compile the neighbour search"));
            seed_ = make_kernel(device, library, @"seed");
            prepare_ = make_kernel(device, library, @"prepare");
            wave_ = make_kernel(device, library, @"wave");
            if (options.queues.groupBlocks != 0) {
                if (!allocate(device, options.queues.groupBlocks, options.queues.forks, options.queues.pending,
                              options.queues.records))
                    throw std::runtime_error("could not allocate the neighbour search queues");
            // One block can never overflow the smaller queues.
            } else if (!allocate(device, 16, 1U << 20U, 3U << 20U, 1U << 18U) &&
                       !allocate(device, 1, 1U << 16U, 1U << 20U, 1U << 16U)) {
                throw std::runtime_error("could not allocate the neighbour search queues");
            }
        } catch (...) {
            release();
            throw;
        }
    }
}

MetalNeighbourSearch::~MetalNeighbourSearch() { release(); }

bool MetalNeighbourSearch::allocate(id<MTLDevice> device, uint32_t groupBlocks, uint32_t forks, uint32_t pending,
                                    uint32_t records) {
    bool made = true;
    const auto buffer = [&](size_t bytes, MTLResourceOptions storage) {
        id<MTLBuffer> result = made ? [device newBufferWithLength:bytes options:storage] : nil;
        if (result == nil) made = false;
        return result;
    };
    for (int side = 0; side < 2; ++side) {
        forks_[side] = buffer(size_t{forks} * kItemBytes, MTLResourceStorageModePrivate);
        pending_[side] = buffer(size_t{pending} * kItemBytes, MTLResourceStorageModePrivate);
    }
    queued_ = buffer(8, MTLResourceStorageModePrivate);
    info_ = buffer(16, MTLResourceStorageModePrivate);
    dispatch_ = buffer(12, MTLResourceStorageModePrivate);
    for (uint32_t slot = 0; slot < kGroupsPerJob; ++slot) {
        summary_[slot] = buffer(sizeof(Summary), MTLResourceStorageModeShared);
        records_[slot] = buffer(size_t{records} * sizeof(Record), MTLResourceStorageModeShared);
    }
    if (!made) {
        id<MTLComputePipelineState> kernels[] = {seed_, prepare_, wave_};
        seed_ = prepare_ = wave_ = nil;
        release();
        seed_ = kernels[0]; prepare_ = kernels[1]; wave_ = kernels[2];
        return false;
    }
    groupBlocks_ = groupBlocks;
    forkCapacity_ = forks;
    pendingCapacity_ = pending;
    recordCapacity_ = records;
    return true;
}

void MetalNeighbourSearch::release() {
    for (id<MTLBuffer> *buffer : {&forks_[0], &forks_[1], &pending_[0], &pending_[1], &queued_, &info_, &dispatch_}) {
        [*buffer release];
        *buffer = nil;
    }
    for (uint32_t slot = 0; slot < kGroupsPerJob; ++slot) {
        [summary_[slot] release];
        [records_[slot] release];
        summary_[slot] = records_[slot] = nil;
    }
    for (id<MTLComputePipelineState> *kernel : {&seed_, &prepare_, &wave_}) {
        [*kernel release];
        *kernel = nil;
    }
}

void MetalNeighbourSearch::run(id<MTLCommandQueue> queue, std::vector<Group> &groups,
                               const std::array<uint64_t, 17> &best) {
    @autoreleasepool {
        id<MTLCommandBuffer> command = [queue commandBuffer];
        id<MTLComputeCommandEncoder> encoder = [command computeCommandEncoder];
        [encoder setThreadgroupMemoryLength:80 atIndex:0];
        const MTLSize one = MTLSizeMake(1, 1, 1), width = MTLSizeMake(256, 1, 1);
        for (size_t slot = 0; slot < groups.size(); ++slot) {
            Parameters parameters{static_cast<uint32_t>(groups[slot].first), static_cast<uint32_t>(groups[slot].first >> 32U),
                                  groups[slot].blocks, forkCapacity_, pendingCapacity_, recordCapacity_, {}};
            for (uint32_t length = 1; length <= 16; ++length)
                parameters.best[length - 1] = static_cast<uint32_t>(
                    std::min<uint64_t>(UINT32_MAX, std::max<uint64_t>(length < 7 ? 1 : 16, best[length])));
            std::memset(summary_[slot].contents, 0, sizeof(Summary));
            [encoder setBuffer:queued_ offset:0 atIndex:4];
            [encoder setBuffer:info_ offset:0 atIndex:5];
            [encoder setBuffer:summary_[slot] offset:0 atIndex:6];
            [encoder setBytes:&parameters length:sizeof(parameters) atIndex:7];
            [encoder setBuffer:records_[slot] offset:0 atIndex:8];
            [encoder setBuffer:dispatch_ offset:0 atIndex:9];
            [encoder setBuffer:pending_[0] offset:0 atIndex:3];
            [encoder setComputePipelineState:seed_];
            [encoder dispatchThreadgroups:one threadsPerThreadgroup:one];
            [encoder setComputePipelineState:prepare_];
            [encoder dispatchThreadgroups:one threadsPerThreadgroup:one];
            for (uint32_t n = 0; n < kWaves; ++n) {
                // Wave n reads side n % 2 and fills the other.
                const uint32_t from = n % 2, to = 1 - from;
                [encoder setBuffer:forks_[from] offset:0 atIndex:0];
                [encoder setBuffer:pending_[from] offset:0 atIndex:1];
                [encoder setBuffer:forks_[to] offset:0 atIndex:2];
                [encoder setBuffer:pending_[to] offset:0 atIndex:3];
                [encoder setComputePipelineState:wave_];
                [encoder dispatchThreadgroupsWithIndirectBuffer:dispatch_ indirectBufferOffset:0
                                           threadsPerThreadgroup:width];
                [encoder setComputePipelineState:prepare_];
                [encoder dispatchThreadgroups:one threadsPerThreadgroup:one];
            }
        }
        [encoder endEncoding];
        [command commit];
        [command waitUntilCompleted];
        if (command.status == MTLCommandBufferStatusError)
            throw std::runtime_error(describe(command.error, "the neighbour search failed on the GPU"));
        for (size_t slot = 0; slot < groups.size(); ++slot) {
            Group &group = groups[slot];
            Summary summary;
            std::memcpy(&summary, summary_[slot].contents, sizeof(summary));
            group.overflowed = summary.overflow != 0;
            if (group.overflowed) continue;
            uint64_t counted = 0;
            for (size_t i = 0; i < 4; ++i) counted += group.outcomes[i] = summary.outcomes[i];
            group.usable = summary.left == 0 && counted == group.blocks * kNeighbourBlockSize &&
                *std::max_element(summary.best, summary.best + 16) < kScoreLimit;
            const auto *records = static_cast<const Record *>(records_[slot].contents);
            group.records.assign(records, records + summary.records);
        }
    }
}

} // namespace i4917_detail
