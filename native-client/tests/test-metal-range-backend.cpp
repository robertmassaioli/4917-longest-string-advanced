#include "4917-client/solver-backend.hpp"
#include "4917/metal_range_search.hpp"

#include <algorithm>
#include <cassert>
#include <cstdint>
#include <memory>
#include <vector>

namespace {
void assertSameWinners(const i4917::RangeProgress &left, const i4917::RangeProgress &right) {
    for (uint32_t length = 1; length <= 16; ++length) {
        assert(left.winnersByLength[length].bestScore == right.winnersByLength[length].bestScore);
        assert(left.winnersByLength[length].candidateIds == right.winnersByLength[length].candidateIds);
    }
}
}

int main() {
    const i4917::CandidateRange range{0x0888888U, 0, 2048};
    auto metal = i4917::MetalRangeSearch::create(range);
    if (!metal) return 77; // Metal is unavailable in this environment.
    auto selected = i4917::client::createNativeSolver(range);
    assert(selected && selected->name() == QStringLiteral("Metal GPU"));

    metal->advance(701);
    assert(metal->progress().completedCandidates == 701);
    auto checkpoint = metal->checkpoint();
    metal = i4917::MetalRangeSearch::restore(checkpoint);
    assert(metal);
    assert(metal->progress().completedCandidates == 701);

    while (!metal->progress().complete) metal->advance(389);

    i4917::RangeSearch reference(range);
    reference.advance(range.suffixCount);
    const auto &actual = metal->progress();
    const auto &expected = reference.progress();
    assert(actual.complete && expected.complete);
    assert(actual.completedCandidates == range.suffixCount);
    assert(actual.outcomes.halted + actual.outcomes.cycled + actual.outcomes.pruned + actual.outcomes.errors == range.suffixCount);
    assert(expected.outcomes.halted + expected.outcomes.cycled + expected.outcomes.pruned + expected.outcomes.errors == range.suffixCount);
    assert(actual.outcomes.errors == 0);
    assertSameWinners(actual, expected);

    auto restored = i4917::MetalRangeSearch::restore(metal->checkpoint());
    assert(restored && restored->progress().complete);
    assert(restored->progress().outcomes.halted == actual.outcomes.halted);
    assert(restored->progress().outcomes.cycled == actual.outcomes.cycled);
    assert(restored->progress().outcomes.pruned == actual.outcomes.pruned);
    assertSameWinners(restored->progress(), actual);
    auto nativeRestored = i4917::client::restoreNativeSolver(metal->checkpoint());
    assert(nativeRestored && nativeRestored->name() == QStringLiteral("Metal GPU"));

    // This candidate jumps from cell 0 back to itself. A reachable output
    // opcode elsewhere prevents static pruning, so the GPU must classify the
    // actual cycle without returning to the host for exact completion.
    const i4917::CandidateRange cycleRange{0x0D080000U, 0, 1};
    auto cycleMetal = i4917::MetalRangeSearch::create(cycleRange);
    assert(cycleMetal);
    cycleMetal->advance(1);
    i4917::RangeSearch cycleReference(cycleRange);
    cycleReference.advance(1);
    assert(cycleMetal->progress().complete);
    assert(cycleMetal->progress().outcomes.cycled == 1);
    assert(cycleMetal->progress().outcomes.errors == 0);
    assertSameWinners(cycleMetal->progress(), cycleReference.progress());

    // These known length-11 winners share a score and sit in this slice. It
    // ensures that backend parity covers a non-empty tied winner bucket.
    constexpr uint64_t tiedStart = 0x28af00000ULL;
    constexpr uint64_t tiedCount = 0x1000001ULL;
    const i4917::CandidateRange tiedRange{0x1111114U, tiedStart, tiedCount};
    auto tiedMetal = i4917::MetalRangeSearch::create(tiedRange);
    assert(tiedMetal);
    while (!tiedMetal->progress().complete) tiedMetal->advance(tiedCount);
    i4917::RangeSearch tiedReference(tiedRange);
    tiedReference.advance(tiedCount);
    assertSameWinners(tiedMetal->progress(), tiedReference.progress());
    const auto &lengthEleven = tiedMetal->progress().winnersByLength[11];
    assert(lengthEleven.bestScore == 54);
    assert(lengthEleven.candidateIds.size() >= 2);
    assert(std::binary_search(lengthEleven.candidateIds.begin(), lengthEleven.candidateIds.end(), 1'172'812'605'615ULL << 20U));
    assert(std::binary_search(lengthEleven.candidateIds.begin(), lengthEleven.candidateIds.end(), 1'172'812'605'631ULL << 20U));
    return 0;
}
