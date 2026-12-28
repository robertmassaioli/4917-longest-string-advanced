#ifndef I4917_FAMILY_COUNTER_HPP
#define I4917_FAMILY_COUNTER_HPP

#include "4917/range_search.hpp"
#include "candidate_range.hpp"
#include "tree_search.hpp"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>

#if defined(_MSC_VER)
#define I4917_NOINLINE __declspec(noinline)
#else
#define I4917_NOINLINE __attribute__((noinline))
#endif

namespace i4917_detail {

constexpr uint64_t block_size(unsigned freeCells) { return uint64_t{1} << (4U * freeCells); }

// Adds each family of programs that the tree search reports to the range's totals.
class FamilyCounter {
public:
    void start(i4917::RangeProgress &progress) {
        progress_ = &progress;
        note_winners();
    }

    void family(uint64_t initial, uint16_t decided, bool halts, uint64_t output) {
        unsigned freeCells = 0;
        for (uint32_t open = static_cast<uint32_t>(~decided) & 0xffffU; open != 0; open &= open - 1U)
            ++freeCells;
        // Undecided cells are zero in `initial`, so they do not look like a print or
        // a store. Of their 16 values, 13 do not.
        uint64_t pruned = 0;
        if (has_no_output_or_store(initial)) {
            pruned = 1;
            for (unsigned i = 0; i < freeCells; ++i) pruned *= 13U;
        }
        const uint64_t run = block_size(freeCells) - pruned;
        progress_->outcomes.pruned += pruned;
        (halts ? progress_->outcomes.halted : progress_->outcomes.cycled) += run;
        if (halts && run != 0) winners(initial, decided, output);
    }

    // Records a family of halted programs without counting it in the outcomes.
    void winners(uint64_t initial, uint16_t decided, uint64_t output) {
        for (uint32_t length = 1; length <= 16; ++length) {
            if (!records_winner(length, output) || output < progress_->winnersByLength[length].bestScore)
                continue;
            // A program of this length has a digit in its last cell and zeros after it.
            if (length < 16 && initial >> (4U * length) != 0) continue;
            const unsigned last = length - 1U;
            if (length > 1 && (decided >> last & 1U) != 0 && cell_value(initial, last) == 0)
                continue;
            add_winners(initial, decided, length, output);
        }
    }

    // A block visits its programs out of order, but winners are listed by ID.
    void finish_block() {
        for (uint32_t length = 1; length <= 16; ++length) sort_and_trim(length);
        note_winners();
    }

private:
    void note_winners() {
        for (uint32_t length = 1; length <= 16; ++length) {
            best_[length] = progress_->winnersByLength[length].bestScore;
            count_[length] = progress_->winnersByLength[length].candidateIds.size();
        }
    }

    // Winners found by earlier blocks. They are in order and lower than any in this one.
    size_t earlier(uint32_t length) const {
        return progress_->winnersByLength[length].bestScore == best_[length] ? count_[length] : 0;
    }

    void sort_and_trim(uint32_t length) {
        std::vector<uint64_t> &ids = progress_->winnersByLength[length].candidateIds;
        if (ids.size() == earlier(length)) return;
        std::sort(ids.begin() + static_cast<std::ptrdiff_t>(earlier(length)), ids.end());
        if (ids.size() > i4917::kMaxListedWinners) ids.resize(i4917::kMaxListedWinners);
    }

    // How many programs in the family have this length and were run, if any can have it.
    static uint64_t members(uint64_t initial, uint16_t decided, uint32_t length) {
        const unsigned last = length - 1U;
        uint64_t all = 1, silent = has_no_output_or_store(initial) ? 1 : 0;
        for (unsigned cell = 0; cell < last; ++cell)
            if ((decided >> cell & 1U) == 0) {
                all *= 16U;
                silent *= 13U;
            }
        if ((decided >> last & 1U) == 0) {
            const uint64_t zero = length > 1 ? 1 : 0; // the last cell cannot be zero
            all *= 16U - zero;
            silent *= 13U - zero;
        }
        return all - silent;
    }

    // Winners are rare, so this stays out of the search loop.
    I4917_NOINLINE void add_winners(uint64_t initial, uint16_t decided, uint32_t length, uint64_t output) {
        const uint64_t count = members(initial, decided, length);
        if (count == 0) return;
        i4917::WinnerBucket &bucket = progress_->winnersByLength[length];
        if (output > bucket.bestScore) {
            bucket.bestScore = output;
            bucket.tiedPrograms = 0;
            bucket.candidateIds.clear();
        }
        bucket.tiedPrograms += count;
        // Any ID from this block would come after a list that is already full.
        if (earlier(length) >= i4917::kMaxListedWinners) return;
        list_members(initial, decided, 0, length, bucket.candidateIds,
                     bucket.candidateIds.size() + i4917::kMaxListedWinners);
        if (bucket.candidateIds.size() > 8 * i4917::kMaxListedWinners) sort_and_trim(length);
    }

    // Lists members in ID order until the list reaches the limit.
    static void list_members(uint64_t program, uint16_t decided, unsigned from, uint32_t length,
                             std::vector<uint64_t> &ids, size_t limit) {
        while (from < length && (decided >> from & 1U) != 0) ++from;
        if (from < length) {
            for (uint64_t value = from + 1U == length && length > 1 ? 1 : 0; value < 16 && ids.size() < limit;
                 ++value)
                list_members(program | value << (4U * from), decided, from + 1U, length, ids, limit);
            return;
        }
        if (!has_no_output_or_store(program)) ids.push_back(reverse_cells(program));
    }

    i4917::RangeProgress *progress_ = nullptr;
    std::array<uint64_t, 17> best_{};
    std::array<size_t, 17> count_{};
};

} // namespace i4917_detail

#endif
