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

struct WinnerBucket {
    uint64_t bestScore = 0;
    std::vector<uint64_t> candidateIds;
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
 * outcome totals, and complete current winner tie sets.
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

#endif
