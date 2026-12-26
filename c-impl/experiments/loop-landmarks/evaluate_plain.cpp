// Compares landmark loop detection with today's one-program search on random blocks.
// Usage: evaluate_plain BLOCKS SEED THREADS. Blocks hold 2^20 programs and are chosen
// the same way as in ../tree-search/evaluate.cpp. All searches run in turn in one thread.
#include "../tree-search/results.hpp"
#include "plain_search.hpp"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <random>
#include <thread>
#include <vector>

using namespace i4917_detail;
constexpr uint64_t kSize = 1U << 20U;
constexpr int kSearches = 7;
static const char *const kNames[kSearches] = {"today", "control: every step", "one landmark",
    "10 landmarks by address", "table of 64", "table of 256", "table of 1024"};

template <class Run> static double time_block(uint64_t first, tree::Results &r, Run run) {
    const auto start = std::chrono::steady_clock::now();
    for (uint64_t id = first; id < first + kSize; ++id) {
        if (has_no_output_or_store(id)) { ++r.pruned; continue; }
        const landmarks::Outcome o = run(id);
        if (!o.halted) { ++r.cycled; continue; }
        ++r.halted;
        r.output_sum += o.output;
        r.record(id, o.output);
    }
    return std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    const size_t blocks = static_cast<size_t>(atoi(argv[1]));
    std::mt19937_64 random(strtoull(argv[2], nullptr, 10));
    std::vector<uint64_t> firsts;
    while (firsts.size() < blocks) {
        const uint64_t id = random();
        uint16_t accessed = 0, printed = 0;
        run_search_aggregate_candidate_with_accesses(id >> 36U << 36U, 16, accessed, printed);
        if (accessed & 0xff80U) firsts.push_back(id & ~(kSize - 1));
    }
    std::vector<std::array<double, kSearches>> seconds(blocks);
    std::vector<std::array<bool, kSearches>> right(blocks);
    std::atomic<size_t> next{0};
    std::vector<std::thread> pool;
    for (int t = 0; t < atoi(argv[3]); ++t) pool.emplace_back([&] {
        struct All {
            landmarks::OneLandmark one;
            landmarks::LandmarkPerAddress<10> ten;
            landmarks::LandmarkTable<64> t64;
            landmarks::LandmarkTable<256> t256;
            landmarks::LandmarkTable<1024> t1024;
        };
        auto all = std::make_unique<All>();
        for (size_t k; (k = next++) < blocks;) {
            tree::Results r[kSearches];
            const uint64_t first = firsts[k];
            auto landmark = [&](int i, auto &detector) {
                seconds[k][i] = time_block(first, r[i], [&](uint64_t id) {
                    return landmarks::run(tree::reverse_nibbles(id), detector); });
            };
            seconds[k][0] = time_block(first, r[0], [](uint64_t id) {
                const i4917_run_result o = run_search_aggregate_candidate(id, 16);
                return landmarks::Outcome{o.termination == I4917_HALTED, o.output_characters, o.steps}; });
            seconds[k][1] = time_block(first, r[1], [&](uint64_t id) {
                return landmarks::run<true>(tree::reverse_nibbles(id), all->one); });
            landmark(2, all->one);
            landmark(3, all->ten);
            landmark(4, all->t64);
            landmark(5, all->t256);
            landmark(6, all->t1024);
            for (int i = 0; i < kSearches; ++i) right[k][i] = r[i] == r[0] && r[i].halted + r[i].cycled + r[i].pruned == kSize;
        }
    });
    for (auto &t : pool) t.join();
    double total[kSearches] = {};
    int wrong = 0;
    for (int i = 0; i < kSearches; ++i) {
        size_t bad = 0;
        double worst = 1e9;
        for (size_t k = 0; k < blocks; ++k) {
            total[i] += seconds[k][i];
            bad += !right[k][i];
            worst = std::min(worst, seconds[k][0] / seconds[k][i]);
        }
        wrong += bad != 0;
        printf("%-26s %7.2fs  %.2fx  worst block %.2fx  mismatches %zu/%zu\n", kNames[i], total[i], total[0] / total[i], worst, bad, blocks);
    }
    return wrong != 0;
}
