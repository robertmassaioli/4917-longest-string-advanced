#include "4917/range_search.hpp"

#include "candidate_range.hpp"
#include "family_counter.hpp"
#include "tree_search.hpp"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <utility>

namespace i4917 {
namespace {

using i4917_detail::block_size;
using i4917_detail::effective_length;
using i4917_detail::FamilyCounter;
using i4917_detail::records_winner;

constexpr std::array<uint8_t, 8> kMagic{'4', '9', '1', '7', 'R', 'N', 'G', 0};
// Version 1 listed every tied program and had no count of them.
constexpr uint32_t kCheckpointVersion = 2;
constexpr size_t kMaxCheckpointBytes = 64U * 1024U * 1024U;

uint64_t candidate_id(const CandidateRange &range, uint64_t suffixOffset) {
    return (static_cast<uint64_t>(range.prefix) << kCandidateSuffixBits) | suffixOffset;
}

void append_u32(std::vector<uint8_t> &out, uint32_t value) {
    for (unsigned i = 0; i < 4; ++i) out.push_back(static_cast<uint8_t>(value >> (8U * i)));
}
void append_u64(std::vector<uint8_t> &out, uint64_t value) {
    for (unsigned i = 0; i < 8; ++i) out.push_back(static_cast<uint8_t>(value >> (8U * i)));
}

class Reader {
public:
    explicit Reader(const std::vector<uint8_t> &bytes) : bytes_(bytes) {
        if (bytes.size() > kMaxCheckpointBytes) throw std::range_error("range checkpoint is too large");
    }
    void expect(const std::array<uint8_t, 8> &expected) {
        for (uint8_t byte : expected) if (u8() != byte) throw std::range_error("invalid range checkpoint magic");
    }
    uint8_t u8() {
        require(1);
        return bytes_[cursor_++];
    }
    uint32_t u32() {
        uint32_t value = 0;
        for (unsigned i = 0; i < 4; ++i) value |= static_cast<uint32_t>(u8()) << (8U * i);
        return value;
    }
    uint64_t u64() {
        uint64_t value = 0;
        for (unsigned i = 0; i < 8; ++i) value |= static_cast<uint64_t>(u8()) << (8U * i);
        return value;
    }
    bool finished() const noexcept { return cursor_ == bytes_.size(); }
private:
    void require(size_t count) const {
        if (count > bytes_.size() - cursor_) throw std::range_error("truncated range checkpoint");
    }
    const std::vector<uint8_t> &bytes_;
    size_t cursor_ = 0;
};

bool range_valid(const CandidateRange &range) {
    return range.prefix <= 0x0fffffffU && range.suffixStart <= kCandidateSuffixSize &&
           range.suffixCount <= kCandidateSuffixSize - range.suffixStart;
}

void validate_progress(const RangeProgress &progress) {
    const auto &range = progress.range;
    if (!range_valid(range) || progress.completedCandidates > range.suffixCount)
        throw std::range_error("invalid range checkpoint bounds");
    if (progress.complete != (progress.completedCandidates == range.suffixCount))
        throw std::range_error("range checkpoint completion flag does not match its cursor");
    uint64_t accounted = 0;
    for (uint64_t count : {progress.outcomes.halted, progress.outcomes.cycled,
                           progress.outcomes.pruned, progress.outcomes.errors}) {
        if (count > progress.completedCandidates - accounted)
            throw std::range_error("range checkpoint outcome totals exceed its cursor");
        accounted += count;
    }
    if (accounted != progress.completedCandidates)
        throw std::range_error("range checkpoint outcome totals do not match its cursor");
    for (uint32_t length = 1; length <= 16; ++length) {
        const auto &bucket = progress.winnersByLength[length];
        uint64_t previous = 0;
        bool first = true;
        if (!bucket.candidateIds.empty() && !records_winner(length, bucket.bestScore))
            throw std::range_error("range checkpoint contains an ineligible winner bucket");
        const size_t listed = bucket.candidateIds.size();
        if (listed > kMaxListedWinners || bucket.tiedPrograms < listed ||
            (bucket.tiedPrograms > listed && listed != kMaxListedWinners) ||
            bucket.tiedPrograms > progress.outcomes.halted)
            throw std::range_error("range checkpoint contains an invalid tie count");
        for (uint64_t id : bucket.candidateIds) {
            const uint64_t start = candidate_id(range, range.suffixStart);
            if (id < start || id - start >= range.suffixCount || effective_length(id) != length ||
                (!first && id <= previous))
                throw std::range_error("range checkpoint contains an invalid winner ID");
            previous = id;
            first = false;
        }
    }
}

// Larger blocks gain nothing, and a block cannot be interrupted.
constexpr unsigned kMaxBlockCells = 5;

} // namespace

RangeSearch::RangeSearch(CandidateRange range) {
    if (!range_valid(range))
        throw std::range_error("candidate range must fit one seven-nibble prefix");
    progress_.range = range;
    progress_.complete = range.suffixCount == 0;
}

void RangeSearch::advance(uint64_t candidateBudget) {
    if (candidateBudget == 0 || progress_.complete) return;
    uint64_t remaining = std::min(candidateBudget,
                                  progress_.range.suffixCount - progress_.completedCandidates);
    static thread_local FamilyCounter counter;
    static thread_local i4917_detail::TreeSearch<FamilyCounter> search(counter);
    counter.start(progress_);
    while (remaining != 0) {
        // Take the largest aligned block that fits, so that the cursor stays a single
        // number and a checkpoint means what it always has.
        const uint64_t suffix = progress_.range.suffixStart + progress_.completedCandidates;
        unsigned freeCells = 0;
        while (freeCells < kMaxBlockCells && (suffix & (block_size(freeCells + 1) - 1)) == 0 &&
               block_size(freeCells + 1) <= remaining)
            ++freeCells;
        search.block(candidate_id(progress_.range, suffix), 16U - freeCells);
        counter.finish_block();
        progress_.completedCandidates += block_size(freeCells);
        remaining -= block_size(freeCells);
    }
    progress_.complete = progress_.completedCandidates == progress_.range.suffixCount;
}

std::vector<uint8_t> RangeSearch::checkpoint() const {
    validate_progress(progress_);
    std::vector<uint8_t> bytes;
    bytes.reserve(128);
    bytes.insert(bytes.end(), kMagic.begin(), kMagic.end());
    append_u32(bytes, kCheckpointVersion);
    append_u32(bytes, progress_.range.prefix);
    append_u64(bytes, progress_.range.suffixStart);
    append_u64(bytes, progress_.range.suffixCount);
    append_u64(bytes, progress_.completedCandidates);
    append_u64(bytes, progress_.outcomes.halted);
    append_u64(bytes, progress_.outcomes.cycled);
    append_u64(bytes, progress_.outcomes.pruned);
    append_u64(bytes, progress_.outcomes.errors);
    bytes.push_back(progress_.complete ? 1U : 0U);
    for (uint32_t length = 1; length <= 16; ++length) {
        const WinnerBucket &bucket = progress_.winnersByLength[length];
        append_u64(bytes, bucket.bestScore);
        append_u64(bytes, bucket.tiedPrograms);
        append_u64(bytes, static_cast<uint64_t>(bucket.candidateIds.size()));
        for (uint64_t id : bucket.candidateIds) append_u64(bytes, id);
        if (bytes.size() > kMaxCheckpointBytes) throw std::range_error("range checkpoint exceeds size limit");
    }
    return bytes;
}

RangeSearch RangeSearch::restore(const std::vector<uint8_t> &checkpointBytes) {
    Reader reader(checkpointBytes);
    reader.expect(kMagic);
    const uint32_t version = reader.u32();
    if (version != 1 && version != kCheckpointVersion) throw std::range_error("unsupported range checkpoint version");
    RangeProgress progress;
    progress.range.prefix = reader.u32();
    progress.range.suffixStart = reader.u64();
    progress.range.suffixCount = reader.u64();
    progress.completedCandidates = reader.u64();
    progress.outcomes.halted = reader.u64();
    progress.outcomes.cycled = reader.u64();
    progress.outcomes.pruned = reader.u64();
    progress.outcomes.errors = reader.u64();
    const uint8_t complete = reader.u8();
    if (complete > 1U) throw std::range_error("invalid range checkpoint completion flag");
    progress.complete = complete == 1U;
    for (uint32_t length = 1; length <= 16; ++length) {
        WinnerBucket &bucket = progress.winnersByLength[length];
        bucket.bestScore = reader.u64();
        if (version != 1) bucket.tiedPrograms = reader.u64();
        const uint64_t winnerCount = reader.u64();
        const uint64_t remainingBytes = checkpointBytes.size();
        if (winnerCount > (remainingBytes / sizeof(uint64_t)))
            throw std::range_error("invalid range checkpoint winner count");
        bucket.candidateIds.reserve(static_cast<size_t>(winnerCount));
        for (uint64_t i = 0; i < winnerCount; ++i) bucket.candidateIds.push_back(reader.u64());
        if (version == 1) {
            bucket.tiedPrograms = winnerCount;
            if (winnerCount > kMaxListedWinners) bucket.candidateIds.resize(kMaxListedWinners);
            bucket.candidateIds.shrink_to_fit();
        }
    }
    if (!reader.finished()) throw std::range_error("unexpected trailing bytes in range checkpoint");
    validate_progress(progress);
    return RangeSearch(std::move(progress), 0);
}

RangeSearch RangeSearch::fromProgress(RangeProgress progress) {
    validate_progress(progress);
    return RangeSearch(std::move(progress), 0);
}

} // namespace i4917

namespace {
uint64_t join_words(uint32_t low, uint32_t high) {
    return (static_cast<uint64_t>(high) << 32U) | low;
}
void split_words(uint64_t value, uint32_t *output) {
    output[0] = static_cast<uint32_t>(value);
    output[1] = static_cast<uint32_t>(value >> 32U);
}
} // namespace

i4917::RangeSearch *i4917_range_create(uint32_t prefix, uint32_t start_low, uint32_t start_high,
                                       uint32_t count_low, uint32_t count_high) {
    const i4917::CandidateRange range{prefix, join_words(start_low, start_high),
                                      join_words(count_low, count_high)};
    // Checked here because the WASM build cannot catch the constructor's error.
    return i4917::range_valid(range) ? new i4917::RangeSearch(range) : nullptr;
}

bool i4917_range_advance(i4917::RangeSearch *search, uint32_t candidate_budget) {
    search->advance(candidate_budget);
    return search->progress().complete;
}

void i4917_range_progress(const i4917::RangeSearch *search, uint32_t output[10]) {
    const i4917::RangeProgress &progress = search->progress();
    split_words(progress.completedCandidates, output);
    split_words(progress.outcomes.halted, output + 2);
    split_words(progress.outcomes.cycled, output + 4);
    split_words(progress.outcomes.pruned, output + 6);
    split_words(progress.outcomes.errors, output + 8);
}

const uint64_t *i4917_range_winners(const i4917::RangeSearch *search, uint32_t length,
                                    uint32_t output[5]) {
    const i4917::WinnerBucket &bucket = search->progress().winnersByLength.at(length);
    split_words(bucket.bestScore, output);
    output[2] = static_cast<uint32_t>(bucket.candidateIds.size());
    split_words(bucket.tiedPrograms, output + 3);
    return bucket.candidateIds.data();
}

void i4917_range_destroy(i4917::RangeSearch *search) { delete search; }
