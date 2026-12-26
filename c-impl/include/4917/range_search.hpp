#ifndef I4917_RANGE_SEARCH_HPP
#define I4917_RANGE_SEARCH_HPP

#include <array>
#include <cstdint>
#include <vector>

namespace i4917 {

constexpr uint32_t kCandidatePrefixCount = 7;
constexpr uint32_t kCandidateSuffixBits = 36;
constexpr uint64_t kCandidateSuffixSize = uint64_t{1} << kCandidateSuffixBits;

struct CandidateRange {
    uint32_t prefix = 0;
    uint64_t suffixStart = 0;
    uint64_t suffixCount = 0;
};

struct RangeOutcomes {
    uint64_t halted = 0;
    uint64_t cycled = 0;
    uint64_t pruned = 0;
    uint64_t errors = 0;
};

// Programs that never read their last cells can tie in their hundreds of millions, so
// only the lowest IDs are listed. Every search then lists the same ones.
constexpr uint64_t kMaxListedWinners = 1000;

struct WinnerBucket {
    uint64_t bestScore = 0;
    uint64_t tiedPrograms = 0;          // every program with the best score
    std::vector<uint64_t> candidateIds; // the lowest kMaxListedWinners of them, in order

    // Adds one winner. Call it in ID order.
    void add(uint64_t score, uint64_t candidateId) {
        if (score < bestScore) return;
        if (score > bestScore) {
            bestScore = score;
            tiedPrograms = 0;
            candidateIds.clear();
        }
        ++tiedPrograms;
        if (candidateIds.size() < kMaxListedWinners) candidateIds.push_back(candidateId);
    }
};

struct RangeProgress {
    CandidateRange range;
    uint64_t completedCandidates = 0;
    RangeOutcomes outcomes;
    std::array<WinnerBucket, 17> winnersByLength;
    bool complete = false;
};

/**
 * Exact, resumable evaluation of one assigned 7-nibble prefix interval.
 * `advance` completes at most the requested number of candidates and may be
 * called repeatedly. Checkpoints are versioned and include the cursor,
 * outcome totals, and the current winners with a count of every tie.
 */
class RangeSearch {
public:
    explicit RangeSearch(CandidateRange range);

    static RangeSearch restore(const std::vector<uint8_t> &checkpoint);
    static RangeSearch fromProgress(RangeProgress progress);

    const RangeProgress &progress() const noexcept { return progress_; }
    void advance(uint64_t candidateBudget);
    std::vector<uint8_t> checkpoint() const;

private:
    RangeSearch(RangeProgress progress, int) : progress_(std::move(progress)) {}
    RangeProgress progress_;
};

} // namespace i4917

/* RangeSearch for JavaScript, which cannot pass 64-bit integers to WASM. Each
   one crosses as its low then its high 32-bit word. */
extern "C" {

/* Returns null when the range does not fit in one seven-nibble prefix. */
i4917::RangeSearch *i4917_range_create(uint32_t prefix, uint32_t start_low, uint32_t start_high,
                                       uint32_t count_low, uint32_t count_high);

/* Searches up to candidate_budget more programs. True once the range is done. */
bool i4917_range_advance(i4917::RangeSearch *search, uint32_t candidate_budget);

/* output: completed, halted, cycled, pruned and errors, two words each. */
void i4917_range_progress(const i4917::RangeSearch *search, uint32_t output[10]);

/* output: the best score, two words, the number of listed winners, then the number of
   tied programs, two words. Returns the listed IDs as 64-bit integers, which stay valid
   until the next advance. */
const uint64_t *i4917_range_winners(const i4917::RangeSearch *search, uint32_t length,
                                    uint32_t output[5]);

void i4917_range_destroy(i4917::RangeSearch *search);
}

#endif
