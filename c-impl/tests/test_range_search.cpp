#include "4917/machine.h"
#include "4917/range_search.hpp"

#include <cassert>
#include <cstdint>
#include <stdexcept>
#include <vector>

// Runs every candidate with the general-purpose evaluator, which shares no code
// with the packed search loop, and counts it by the documented rules.
static i4917::RangeProgress reference(const i4917::CandidateRange &range) {
    i4917::RangeProgress expected;
    for (uint64_t offset = 0; offset < range.suffixCount; ++offset) {
        const uint64_t id = (uint64_t{range.prefix} << 36U) | (range.suffixStart + offset);
        i4917_state state{};
        uint32_t length = 1;
        bool canPrint = false;
        for (uint32_t cell = 0; cell < 16; ++cell) {
            const uint8_t value = static_cast<uint8_t>((id >> (4U * (15U - cell))) & 15U);
            state.memory[cell] = value;
            if (value != 0) length = cell + 1;
            canPrint = canPrint || value == 8 || value == 11 || value == 12;
        }
        if (!canPrint) { ++expected.outcomes.pruned; continue; }
        const i4917_run_result result = i4917_run_until_halt_or_cycle(&state);
        if (result.termination == I4917_CYCLE) { ++expected.outcomes.cycled; continue; }
        assert(result.termination == I4917_HALTED);
        ++expected.outcomes.halted;
        if (length >= 7 && result.output_characters <= 15) continue;
        auto &bucket = expected.winnersByLength[length];
        if (result.output_characters > bucket.bestScore) {
            bucket.candidateIds.clear();
            bucket.tiedPrograms = 0;
        }
        if (result.output_characters >= bucket.bestScore) {
            bucket.bestScore = result.output_characters;
            if (++bucket.tiedPrograms <= 1000) bucket.candidateIds.push_back(id);
        }
    }
    return expected;
}

static void compareWithReference(const i4917::CandidateRange &range, uint64_t budget) {
    i4917::RangeSearch search(range);
    // Save and restore halfway, so the checkpoint has to accept every winner.
    search.advance(range.suffixCount / 2);
    search = i4917::RangeSearch::restore(search.checkpoint());
    while (!search.progress().complete) search.advance(budget);
    search = i4917::RangeSearch::restore(search.checkpoint());
    const i4917::RangeProgress expected = reference(range);
    const i4917::RangeProgress &actual = search.progress();
    assert(actual.completedCandidates == range.suffixCount);
    assert(actual.outcomes.halted == expected.outcomes.halted);
    assert(actual.outcomes.cycled == expected.outcomes.cycled);
    assert(actual.outcomes.pruned == expected.outcomes.pruned);
    assert(actual.outcomes.errors == 0);
    for (uint32_t length = 1; length <= 16; ++length) {
        assert(actual.winnersByLength[length].bestScore == expected.winnersByLength[length].bestScore);
        assert(actual.winnersByLength[length].tiedPrograms == expected.winnersByLength[length].tiedPrograms);
        assert(actual.winnersByLength[length].candidateIds == expected.winnersByLength[length].candidateIds);
    }
}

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
    assert(first.progress().outcomes.pruned == 2);
    assert(!first.progress().complete);

    const std::vector<uint8_t> saved = first.checkpoint();
    RangeSearch resumed = RangeSearch::restore(saved);
    resumed.advance(100);
    assert(resumed.progress().complete);
    assert(resumed.progress().range.prefix == 0);
    assert(resumed.progress().completedCandidates == 4);
    assert(resumed.progress().outcomes.halted == 0);
    assert(resumed.progress().outcomes.cycled == 0);
    assert(resumed.progress().outcomes.pruned == 4);
    assert(resumed.progress().outcomes.errors == 0);
    for (uint32_t length = 1; length <= 16; ++length)
        assert(resumed.progress().winnersByLength[length].candidateIds.empty());

    RangeSearch last({0x0fffffffU, suffixSize - 1, 1});
    const uint64_t expectedMaxId = UINT64_MAX;
    last.advance(1);
    assert(last.progress().complete);
    assert(last.progress().outcomes.pruned == 1);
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

    // Ranges with and without programs that can never print, one that starts
    // with the program `8 1`, one that starts with a short program scoring
    // nothing, both ends of the ID space, and a single program.
    for (const CandidateRange &range : {
             CandidateRange{0xdeadbeeU, 0, 20000}, CandidateRange{0x1234567U, 0, 20000},
             CandidateRange{0x3e1f5a9U, 5000000000ULL, 20000}, CandidateRange{0x8100000U, 0, 20000},
             CandidateRange{0x0800000U, 0, 20000}, CandidateRange{0, 0, 20000},
             CandidateRange{0x0fffffffU, suffixSize - 20000, 20000},
             CandidateRange{0x8100000U, 0, 1}})
        compareWithReference(range, 701);

    // Whole blocks, blocks cut short at either end, and one program at a time. The
    // search shares work inside a block, so each budget takes a different path.
    for (const uint64_t budget : {uint64_t{1}, uint64_t{4096}, uint64_t{65536}, uint64_t{1} << 40U}) {
        compareWithReference({0x18fe424U, 5000003ULL, budget == 1 ? 3000U : 70001U}, budget);
        compareWithReference({0x6473f16U, 65536U * 7U, budget == 1 ? 3000U : 65536U}, budget);
    }

    // A prefix that halts before reading anything else, so 65,536 programs are one
    // family. Each member that cannot print still counts as pruned.
    compareWithReference({0x7000000U, 0, 65536}, 65536);
    // The best length-7 program never reads its last seven cells, so all 65,536
    // members score 172 and win at their own lengths. Only 1,000 of each are listed.
    for (const uint64_t budget : {uint64_t{65536}, uint64_t{4096}, uint64_t{701}})
        compareWithReference({0x18ae41fU, 0, 200000}, budget);
    i4917::RangeSearch family({0x18ae41fU, 0, 65536});
    family.advance(65536);
    assert(family.progress().winnersByLength[7].candidateIds.size() == 1);
    assert(family.progress().winnersByLength[16].bestScore == 172);
    assert(family.progress().winnersByLength[16].tiedPrograms == 65536 - 4096);
    assert(family.progress().winnersByLength[16].candidateIds.size() == i4917::kMaxListedWinners);

    // 268 million ties, which once took gigabytes.
    i4917::RangeSearch huge({0x18ae41fU, 0, uint64_t{1} << 28U});
    huge.advance(uint64_t{1} << 28U);
    assert(huge.progress().winnersByLength[16].tiedPrograms == (uint64_t{1} << 28U) - (uint64_t{1} << 24U));
    assert(huge.checkpoint().size() < 200000);

    // A checkpoint from before the limit: no tie counts, and every tie listed.
    const auto writeOld = [](const i4917::RangeProgress &progress, const std::vector<uint64_t> &ids) {
        std::vector<uint8_t> bytes{'4', '9', '1', '7', 'R', 'N', 'G', 0};
        const auto put = [&bytes](uint64_t value, int size) {
            for (int i = 0; i < size; ++i) bytes.push_back(static_cast<uint8_t>(value >> (8 * i)));
        };
        put(1, 4);
        put(progress.range.prefix, 4);
        for (const uint64_t value : {progress.range.suffixStart, progress.range.suffixCount,
                                     progress.completedCandidates, progress.outcomes.halted,
                                     progress.outcomes.cycled, progress.outcomes.pruned, progress.outcomes.errors})
            put(value, 8);
        put(progress.complete ? 1 : 0, 1);
        for (uint32_t length = 1; length <= 16; ++length) {
            put(length == 16 ? 172 : 0, 8);
            put(length == 16 ? ids.size() : 0, 8);
            if (length == 16)
                for (const uint64_t id : ids) put(id, 8);
        }
        return bytes;
    };
    std::vector<uint64_t> everyTie;
    for (uint64_t offset = 0; offset < 65536; ++offset)
        if ((offset & 15U) != 0) everyTie.push_back(0x18ae41f000000000ULL | offset);
    const RangeSearch old = RangeSearch::restore(writeOld(family.progress(), everyTie));
    assert(old.progress().winnersByLength[16].tiedPrograms == everyTie.size());
    assert(old.progress().winnersByLength[16].candidateIds == family.progress().winnersByLength[16].candidateIds);

    // A length-2 program is recorded, even though it prints one character.
    RangeSearch shortProgram({0x8100000U, 0, 1});
    shortProgram.advance(1);
    assert(shortProgram.progress().winnersByLength[2].bestScore == 1);
    assert(shortProgram.progress().winnersByLength[2].candidateIds ==
           std::vector<uint64_t>{0x8100000000000000ULL});

    return 0;
}
