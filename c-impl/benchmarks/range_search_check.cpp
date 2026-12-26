// Compares RangeSearch with running every program on its own, over random parts of
// ranges the server would hand out. Every total and winner must match.
// Build with -DI4917_BUILD_BENCHMARKS=ON, then run
//   4917-range-search-check [BUDGET PARTS PROGRAMS SEED THREADS]
#include "4917/range_search.hpp"
#include "candidate_range.hpp"
#include "machine_internal.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <random>
#include <thread>
#include <vector>

using namespace i4917_detail;

static void one_by_one(const i4917::CandidateRange &range, i4917::RangeProgress &r) {
    for (uint64_t i = 0; i < range.suffixCount; ++i) {
        const uint64_t id = (uint64_t{range.prefix} << 36U) | (range.suffixStart + i);
        if (has_no_output_or_store(id)) { ++r.outcomes.pruned; continue; }
        const i4917_run_result run = run_search_aggregate_candidate(id, 16);
        if (run.termination != I4917_HALTED) { ++r.outcomes.cycled; continue; }
        ++r.outcomes.halted;
        const uint32_t length = effective_length(id);
        auto &bucket = r.winnersByLength[length];
        if (!records_winner(length, run.output_characters) || run.output_characters < bucket.bestScore) continue;
        if (run.output_characters > bucket.bestScore) {
            bucket.bestScore = run.output_characters;
            bucket.candidateIds.clear();
        }
        bucket.candidateIds.push_back(id);
    }
}

int main(int argc, char **argv) {
    const auto argument = [&](int i, uint64_t fallback) {
        return argc > i ? strtoull(argv[i], nullptr, 10) : fallback;
    };
    const uint64_t budget = argument(1, 65536), programs = argument(3, 1U << 22U);
    const size_t parts = argument(2, 128);
    std::mt19937_64 random(argument(4, 777));
    std::vector<i4917::CandidateRange> ranges;
    while (ranges.size() < parts) {
        const uint64_t id = random();
        uint16_t accessed = 0, printed = 0;
        run_search_aggregate_candidate_with_accesses(id >> 36U << 36U, 16, accessed, printed);
        const uint64_t start = (id & (i4917::kCandidateSuffixSize - 1)) / programs * programs;
        if ((accessed & 0xff80U) != 0 && start + programs <= i4917::kCandidateSuffixSize)
            ranges.push_back({static_cast<uint32_t>(id >> 36U), start, programs});
    }
    std::vector<double> before(parts), now(parts), slowest(parts);
    std::atomic<size_t> next{0}, wrong{0};
    std::vector<std::thread> threads;
    for (uint64_t t = 0; t < argument(5, 6); ++t) threads.emplace_back([&] {
        using Clock = std::chrono::steady_clock;
        const auto seconds = [](Clock::time_point from) {
            return std::chrono::duration<double>(Clock::now() - from).count();
        };
        for (size_t k; (k = next++) < parts;) {
            i4917::RangeProgress expected;
            auto start = Clock::now();
            one_by_one(ranges[k], expected);
            before[k] = seconds(start);
            i4917::RangeSearch search(ranges[k]);
            start = Clock::now();
            while (!search.progress().complete) {
                const auto step = Clock::now();
                search.advance(budget);
                slowest[k] = std::max(slowest[k], seconds(step));
            }
            now[k] = seconds(start);
            const i4917::RangeProgress &actual = search.progress();
            bool same = actual.outcomes.halted == expected.outcomes.halted &&
                        actual.outcomes.cycled == expected.outcomes.cycled &&
                        actual.outcomes.pruned == expected.outcomes.pruned && actual.outcomes.errors == 0;
            for (uint32_t length = 1; length <= 16; ++length) {
                const auto &a = actual.winnersByLength[length], &b = expected.winnersByLength[length];
                same = same && a.bestScore == b.bestScore && a.candidateIds == b.candidateIds;
            }
            if (!same) {
                ++wrong;
                printf("MISMATCH prefix %07x start %llu\n", ranges[k].prefix,
                       static_cast<unsigned long long>(ranges[k].suffixStart));
            }
        }
    });
    for (auto &thread : threads) thread.join();
    double total_before = 0, total_now = 0, worst = 1e9, longest = 0;
    for (size_t k = 0; k < parts; ++k) {
        total_before += before[k];
        total_now += now[k];
        worst = std::min(worst, before[k] / now[k]);
        longest = std::max(longest, slowest[k]);
    }
    printf("budget %llu: %.2fx faster (%.1fs, now %.1fs) | slowest part %.2fx | longest call %.0f ms | mismatches %zu of %zu\n",
           static_cast<unsigned long long>(budget), total_before / total_now, total_before, total_now, worst,
           longest * 1000, wrong.load(), parts);
    return wrong != 0;
}
