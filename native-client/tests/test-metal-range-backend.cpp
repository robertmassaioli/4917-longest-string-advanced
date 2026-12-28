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
        assert(left.winnersByLength[length].tiedPrograms == right.winnersByLength[length].tiedPrograms);
        assert(left.winnersByLength[length].candidateIds == right.winnersByLength[length].candidateIds);
    }
}

// Searches a range in steps of `budget`, saving and restoring after every `restoreEvery`.
std::unique_ptr<i4917::MetalRangeSearch> searchAll(const i4917::CandidateRange &range,
        const i4917::MetalSearchOptions &options, uint64_t budget = i4917::kCandidateSuffixSize, int restoreEvery = 0) {
    auto metal = i4917::MetalRangeSearch::create(range, options);
    assert(metal);
    for (int step = 1; !metal->progress().complete; ++step) {
        const uint64_t before = metal->progress().completedCandidates;
        metal->advance(budget);
        const uint64_t done = metal->progress().completedCandidates - before;
        assert(done > 0 && done <= budget);
        const auto saved = metal->checkpoint(); // throws unless everything so far is exact
        if (restoreEvery != 0 && step % restoreEvery == 0) metal = i4917::MetalRangeSearch::restore(saved, options);
        assert(metal);
    }
    return metal;
}

void assertSameResults(const i4917::RangeProgress &left, const i4917::RangeProgress &right) {
    assert(left.outcomes.halted == right.outcomes.halted && left.outcomes.cycled == right.outcomes.cycled);
    assert(left.outcomes.pruned == right.outcomes.pruned && left.outcomes.errors == right.outcomes.errors);
    assertSameWinners(left, right);
}

// The neighbour search against the search that runs every program on its own.
void checkNeighbourSearch() {
    constexpr uint64_t block = uint64_t{1} << 20U;
    i4917::MetalSearchOptions each;
    each.searchNeighbours = false;
    const auto compare = [&](const i4917::CandidateRange &range, const i4917::MetalSearchOptions &options,
                             uint64_t together, uint64_t budget = i4917::kCandidateSuffixSize, int restoreEvery = 0) {
        const auto expected = searchAll(range, each);
        assert(expected->neighbourCandidates() == 0);
        const auto actual = searchAll(range, options, budget, restoreEvery);
        assertSameResults(actual->progress(), expected->progress());
        assert(actual->neighbourProblem().empty());
        if (restoreEvery == 0) assert(actual->neighbourCandidates() == together);
    };
    const i4917::MetalSearchOptions usual;
    // Partial blocks at both ends, and an ID that crosses 2^32 between two blocks. The
    // first whole block is searched both ways.
    compare({0xac4dfb4U, 0xffd00000ULL + 12345, 9 * block}, usual, 8 * block);
    // Steps that end inside a block, and restarts from there and from between jobs.
    compare({0x6daeed6U, 77, 6 * block}, usual, 0, block + 999, 1);
    compare({0x6daeed6U, 0, 12 * block}, usual, 0, 3 * block, 2);
    // Ties, a prefix that ends in zeros, and programs shorter than their prefix.
    compare({0x18ae41fU, 0, 20 * block}, usual, 20 * block);
    compare({0xac4dfb0U, 0, 40 * block}, usual, 40 * block);
    compare({0x8100000U, 0, 4 * block}, usual, 4 * block);
    compare({0x0fffffffU, i4917::kCandidateSuffixSize - 5 * block, 5 * block}, usual, 5 * block);
    // The queues for computers with little memory.
    i4917::MetalSearchOptions options;
    options.queues = {1, 1U << 16U, 1U << 20U, 1U << 16U};
    compare({0x6daeed6U, 0, 8 * block}, options, 8 * block);
    // Queues, then winner lists, that are too small for a whole group.
    options.queues = {16, 1U << 16U, 1U << 18U, 1U << 18U};
    compare({0x6daeed6U, 0, 40 * block}, options, 40 * block);
    options.queues = {16, 1U << 20U, 3U << 20U, 2};
    compare({0x18ae41fU, 0, 24 * block}, options, 24 * block);
    // Too small for even one block, so the older search does all the work.
    options.queues = {4, 16, 16, 16};
    compare({0xac4dfb4U, 0, 3 * block}, options, 0);
    // Refused by the GPU, so the older search does all the work and says why.
    options.queues = {16, UINT32_MAX, UINT32_MAX, UINT32_MAX};
    const i4917::CandidateRange refused{0xac4dfb4U, 0, 2 * block};
    const auto older = searchAll(refused, options);
    assert(older->neighbourCandidates() == 0 && !older->neighbourProblem().empty());
    assertSameResults(older->progress(), searchAll(refused, each)->progress());
}

// The two searches must agree on the winners and on how every program counted.
void assertMatchesCpu(const i4917::CandidateRange &range, bool expectPruned) {
    auto metal = i4917::MetalRangeSearch::create(range);
    assert(metal);
    while (!metal->progress().complete) metal->advance(range.suffixCount);
    metal = i4917::MetalRangeSearch::restore(metal->checkpoint());
    assert(metal);
    i4917::RangeSearch cpu(range);
    cpu.advance(range.suffixCount);
    const auto &left = metal->progress().outcomes;
    const auto &right = cpu.progress().outcomes;
    assert(left.halted == right.halted && left.cycled == right.cycled);
    assert(left.pruned == right.pruned && left.errors == right.errors);
    assert((left.pruned != 0) == expectPruned);
    assertSameWinners(metal->progress(), cpu.progress());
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

    constexpr uint64_t suffixSize = i4917::kCandidateSuffixSize;
    assertMatchesCpu({0xdeadbeeU, 0, 100000}, false);
    assertMatchesCpu({0x1234567U, 0, 100000}, true);
    assertMatchesCpu({0x3e1f5a9U, 0, 100000}, true);
    assertMatchesCpu({0x0fffffffU, suffixSize - 100000, 100000}, true);
    // Nearly every program here ties, far more than are listed.
    assertMatchesCpu({0x18ae41fU, 0, 200000}, false);
    // The first program here is `8 1`, which is recorded despite its low score.
    assertMatchesCpu({0x8100000U, 0, 100000}, false);
    auto shortProgram = i4917::MetalRangeSearch::create({0x8100000U, 0, 1});
    assert(shortProgram);
    shortProgram->advance(1);
    assert(shortProgram->progress().winnersByLength[2].candidateIds.size() == 1);
    checkNeighbourSearch();
    return 0;
}
