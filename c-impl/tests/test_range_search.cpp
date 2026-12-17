#include "4917/range_search.hpp"

#include <cassert>
#include <cstdint>
#include <stdexcept>
#include <vector>

int main() {
    using i4917::CandidateRange;
    using i4917::RangeSearch;
    constexpr uint64_t suffixSize = i4917::kCandidateSuffixSize;

    // The prefix and suffix are kept separate so the last range can end at
    // 2^64 without wrapping its exclusive endpoint.
    bool invalidRejected = false;
    try { RangeSearch invalid({0x10000000U, 0, 1}); }
    catch (const std::range_error &) { invalidRejected = true; }
    assert(invalidRejected);

    invalidRejected = false;
    try { RangeSearch invalid({0, suffixSize, 1}); }
    catch (const std::range_error &) { invalidRejected = true; }
    assert(invalidRejected);

    RangeSearch first({0, 0, 4});
    first.advance(2);
    assert(first.progress().completedCandidates == 2);
    assert(first.progress().outcomes.halted == 2);
    assert(!first.progress().complete);

    const std::vector<uint8_t> saved = first.checkpoint();
    RangeSearch resumed = RangeSearch::restore(saved);
    resumed.advance(100);
    assert(resumed.progress().complete);
    assert(resumed.progress().range.prefix == 0);
    assert(resumed.progress().completedCandidates == 4);
    assert(resumed.progress().outcomes.halted == 4);
    assert(resumed.progress().outcomes.cycled == 0);
    assert(resumed.progress().outcomes.pruned == 0);
    assert(resumed.progress().outcomes.errors == 0);
    for (uint32_t length = 1; length <= 16; ++length)
        assert(resumed.progress().winnersByLength[length].candidateIds.empty());

    RangeSearch last({0x0fffffffU, suffixSize - 1, 1});
    const uint64_t expectedMaxId = UINT64_MAX;
    last.advance(1);
    assert(last.progress().complete);
    assert(last.progress().outcomes.cycled == 1);
    assert(last.progress().outcomes.halted == 0);
    const auto lastRestored = RangeSearch::restore(last.checkpoint());
    assert(lastRestored.progress().range.prefix == 0x0fffffffU);
    assert(lastRestored.progress().range.suffixStart == suffixSize - 1);
    assert(expectedMaxId == ((static_cast<uint64_t>(lastRestored.progress().range.prefix) << 36U) |
                             lastRestored.progress().range.suffixStart));

    auto corrupt = saved;
    corrupt[0] ^= 0xffU;
    invalidRejected = false;
    try { (void)RangeSearch::restore(corrupt); }
    catch (const std::range_error &) { invalidRejected = true; }
    assert(invalidRejected);

    return 0;
}
