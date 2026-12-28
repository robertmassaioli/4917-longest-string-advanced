// Compares the native client's Metal search with and without the neighbour search, and
// checks every total, tie count and listed winner. Reads starting IDs from stdin.
//   evaluate BLOCKS REPEATS OLD_BATCH [groupBlocks forks pending records]
// OLD_BATCH is the older search's step, or 0 to time only the new one. The rejected shader
// variants are in this file's history, at the commit named in the campaign report.
#include "4917/metal_range_search.hpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

struct Run { double ms = 0, longest = 0; uint64_t together = 0; std::string problem; i4917::RangeProgress progress; };

static Run search(i4917::CandidateRange range, uint64_t batch, const i4917::MetalSearchOptions &options) {
    using clock = std::chrono::steady_clock;
    const auto ms = [](auto from) { return std::chrono::duration<double, std::milli>(clock::now() - from).count(); };
    auto metal = i4917::MetalRangeSearch::create(range, options);
    if (!metal) { std::puts("Metal is unavailable"); std::exit(1); }
    Run run;
    const auto began = clock::now();
    while (!metal->progress().complete) {
        const auto job = clock::now();
        metal->advance(batch);
        run.longest = std::max(run.longest, ms(job));
        metal->checkpoint(); // the client saves after every step
    }
    run.ms = ms(began);
    run.together = metal->neighbourCandidates();
    run.problem = metal->neighbourProblem();
    run.progress = metal->progress();
    return run;
}

static bool same(const i4917::RangeProgress &a, const i4917::RangeProgress &b) {
    bool equal = a.outcomes.halted == b.outcomes.halted && a.outcomes.cycled == b.outcomes.cycled &&
        a.outcomes.pruned == b.outcomes.pruned && a.outcomes.errors == b.outcomes.errors;
    for (int n = 1; n <= 16; ++n) {
        const auto &x = a.winnersByLength[n], &y = b.winnersByLength[n];
        equal = equal && x.bestScore == y.bestScore && x.tiedPrograms == y.tiedPrograms && x.candidateIds == y.candidateIds;
    }
    return equal;
}

int main(int argc, char **argv) {
    const uint64_t count = std::strtoull(argv[1], nullptr, 10) << 20U;
    const int repeats = std::atoi(argv[2]);
    const uint64_t oldBatch = std::strtoull(argv[3], nullptr, 10);
    i4917::MetalSearchOptions fresh, older;
    older.searchNeighbours = false;
    uint32_t *queue[] = {&fresh.queues.groupBlocks, &fresh.queues.forks, &fresh.queues.pending, &fresh.queues.records};
    for (int i = 4; i < argc && i < 8; ++i) *queue[i - 4] = static_cast<uint32_t>(std::strtoul(argv[i], nullptr, 10));
    std::vector<uint64_t> starts;
    for (std::string line; std::cin >> line;) starts.push_back(std::strtoull(line.c_str(), nullptr, 0));
    std::vector<double> before(starts.size()), after(starts.size());
    double longest = 0;
    uint64_t together = 0;
    int wrong = 0;
    for (int r = 0; r < repeats; ++r)
        for (size_t i = 0; i < starts.size(); ++i) {
            const i4917::CandidateRange range{static_cast<uint32_t>(starts[i] >> 36U), starts[i] & (i4917::kCandidateSuffixSize - 1), count};
            Run old, now;
            const auto runOld = [&] { if (oldBatch) old = search(range, oldBatch, older); };
            if ((i + static_cast<size_t>(r)) % 2) runOld();
            now = search(range, i4917::kCandidateSuffixSize, fresh);
            if ((i + static_cast<size_t>(r)) % 2 == 0) runOld();
            before[i] += old.ms / repeats; after[i] += now.ms / repeats;
            longest = std::max(longest, now.longest); together += now.together;
            if (!now.problem.empty()) std::printf("PROBLEM %s\n", now.problem.c_str());
            if (oldBatch && !same(old.progress, now.progress)) { ++wrong; std::printf("DIFFERENT at %016llx\n", starts[i]); }
            if (starts.size() == 1) {
                const auto &p = now.progress;
                std::printf("halted %llu cycled %llu pruned %llu errors %llu\n", p.outcomes.halted, p.outcomes.cycled, p.outcomes.pruned, p.outcomes.errors);
                for (int n = 1; n <= 16; ++n) if (const auto &w = p.winnersByLength[n]; w.tiedPrograms) {
                    uint64_t sum = 0;
                    for (uint64_t id : w.candidateIds) sum += id;
                    std::printf("  length %d: %llu, %llu tied, %zu listed, ID sum %llu\n", n, w.bestScore, w.tiedPrograms, w.candidateIds.size(), sum);
                }
            }
        }
    double totalBefore = 0, totalAfter = 0;
    std::vector<double> gains;
    for (size_t i = 0; i < starts.size(); ++i) { totalBefore += before[i]; totalAfter += after[i]; gains.push_back(before[i] / after[i]); }
    std::sort(gains.begin(), gains.end());
    const double programs = static_cast<double>(count) * static_cast<double>(starts.size());
    std::printf("%zu places: %.0f -> %.0f M/s, %.2fx (%.2f-%.2f, median %.2f); %.1f%% together, longest job %.0f ms, %d different\n",
        starts.size(), programs / totalBefore / 1000, programs / totalAfter / 1000, totalBefore / totalAfter, gains.front(), gains.back(),
        gains[gains.size() / 2], 100.0 * static_cast<double>(together) / programs / repeats, longest, wrong);
    return wrong != 0;
}
