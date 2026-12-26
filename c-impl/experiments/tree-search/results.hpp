#ifndef I4917_TREE_RESULTS_HPP
#define I4917_TREE_RESULTS_HPP

// Fixed part of the experiment: what a search must report. Candidates may not change it.
// Cells are packed with cell i in bits 4i..4i+3; candidate IDs have cell 0 in the top nibble.

#include "candidate_range.hpp"

#include <array>
#include <cstdint>

namespace tree {

inline unsigned cell(uint64_t memory, unsigned index) { return (memory >> (4U * index)) & 15U; }

inline uint64_t reverse_nibbles(uint64_t v) {
    v = __builtin_bswap64(v);
    return ((v >> 4U) & 0x0f0f0f0f0f0f0f0fULL) | ((v & 0x0f0f0f0f0f0f0f0fULL) << 4U);
}

inline uint64_t mix(uint64_t v) {
    v = (v ^ (v >> 30U)) * 0xbf58476d1ce4e5b9ULL;
    v = (v ^ (v >> 27U)) * 0x94d049bb133111ebULL;
    return v ^ (v >> 31U);
}

struct Winners {
    uint64_t best = 0, count = 0, digest = 0; // digest: order-independent sum over IDs
    bool operator==(const Winners &o) const {
        return best == o.best && count == o.count && digest == o.digest;
    }
};

struct Results {
    uint64_t halted = 0, cycled = 0, pruned = 0, output_sum = 0, runs = 0;
    std::array<Winners, 17> winners{};

    bool operator==(const Results &o) const {
        return halted == o.halted && cycled == o.cycled && pruned == o.pruned &&
               output_sum == o.output_sum && winners == o.winners;
    }

    void record(uint64_t id, uint64_t output) {
        const uint32_t length = i4917_detail::effective_length(id);
        if (!i4917_detail::records_winner(length, output)) return;
        Winners &w = winners[length];
        if (output > w.best) w = {output, 0, 0};
        if (output == w.best) {
            ++w.count;
            w.digest += mix(id);
        }
    }

    // A finished family: `initial` holds the decided starting cells, `decided` says which.
    // Every combination of the other cells behaves identically.
    void family(uint64_t initial, uint16_t decided, bool halts, uint64_t output) {
        ++runs;
        const unsigned free = 16U - static_cast<unsigned>(__builtin_popcount(decided));
        const uint64_t all = free == 16U ? 0 : uint64_t{1} << (4U * free);
        uint64_t silent = 0;
        // Undecided cells are zero in `initial`, so they never look like 8, 11 or 12.
        if (i4917_detail::has_no_output_or_store(initial)) {
            silent = 1;
            for (unsigned i = 0; i < free; ++i) silent *= 13U;
        }
        pruned += silent;
        if (!halts) {
            cycled += all - silent;
            return;
        }
        halted += all - silent;
        output_sum += output * (all - silent);
        // Short programs need cells 6..15 to be zero.
        const bool may_be_short = (initial >> 24U) == 0;
        if (output <= 15 && !may_be_short) return;
        for (unsigned length = 1; length <= 16; ++length) {
            if (!i4917_detail::records_winner(length, output) || output < winners[length].best) continue;
            if (length < 16 && (initial >> (4U * length)) != 0) continue;
            const unsigned last = length - 1;
            if ((decided >> last & 1U) && cell(initial, last) == 0 && length > 1) continue;
            enumerate(initial, decided, 0, length, output);
        }
    }

private:
    void enumerate(uint64_t program, uint16_t decided, unsigned from, unsigned length, uint64_t output) {
        while (from < length && (decided >> from & 1U)) ++from;
        if (from >= length) {
            const uint64_t id = reverse_nibbles(program);
            if (!i4917_detail::has_no_output_or_store(id)) record(id, output);
            return;
        }
        for (uint64_t v = (from == length - 1 && length > 1) ? 1 : 0; v < 16; ++v)
            enumerate(program | v << (4U * from), decided, from + 1, length, output);
    }
};

} // namespace tree

#endif
