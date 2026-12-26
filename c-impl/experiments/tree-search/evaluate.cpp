// Fixed evaluator. Compares tree_search.hpp with today's search on random blocks.
// Usage: evaluate FIXED_CELLS BLOCKS SEED [THREADS]
// Blocks come from ranges the server would hand out. Every total and winner must match.
#include "machine_internal.hpp"
#include "tree_search.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <random>
#include <thread>
#include <vector>

using namespace i4917_detail;

static void today(uint64_t first, uint64_t count, tree::Results &r) {
    for (uint64_t i = 0; i < count; ++i) {
        const uint64_t id = first + i;
        if (has_no_output_or_store(id)) {
            ++r.pruned;
            continue;
        }
        ++r.runs;
        const i4917_run_result run = run_search_aggregate_candidate(id, 16);
        if (run.termination != I4917_HALTED) {
            ++r.cycled;
            continue;
        }
        ++r.halted;
        r.output_sum += run.output_characters;
        r.record(id, run.output_characters);
    }
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    const unsigned fixed = static_cast<unsigned>(atoi(argv[1]));
    const size_t blocks = static_cast<size_t>(atoi(argv[2]));
    std::mt19937_64 random(strtoull(argv[3], nullptr, 10));
    const int threads = argc > 4 ? atoi(argv[4]) : 8;
    if (fixed < 7 || fixed > 15) return 2;
    const uint64_t size = uint64_t{1} << (64U - 4U * fixed);
    std::vector<uint64_t> firsts;
    while (firsts.size() < blocks) {
        const uint64_t id = random();
        uint16_t accessed = 0, printed = 0;
        run_search_aggregate_candidate_with_accesses(id >> 36U << 36U, 16, accessed, printed);
        if (accessed & 0xff80U) firsts.push_back(id & ~(size - 1));
    }
    struct Row { double old_seconds = 0, new_seconds = 0; tree::Results a, b; };
    std::vector<Row> rows(blocks);
    std::atomic<size_t> next{0};
    std::vector<std::thread> pool;
    for (int t = 0; t < threads; ++t) pool.emplace_back([&] {
        using Clock = std::chrono::steady_clock;
        for (size_t k; (k = next++) < blocks;) {
            Row row;
            const auto t0 = Clock::now();
            today(firsts[k], size, row.a);
            const auto t1 = Clock::now();
            tree::search_block(firsts[k], fixed, row.b);
            const auto t2 = Clock::now();
            row.old_seconds = std::chrono::duration<double>(t1 - t0).count();
            row.new_seconds = std::chrono::duration<double>(t2 - t1).count();
            rows[k] = row;
        }
    });
    for (auto &t : pool) t.join();
    double old_total = 0, new_total = 0;
    size_t wrong = 0;
    uint64_t runs = 0, winners = 0;
    std::vector<double> gains;
    for (size_t k = 0; k < blocks; ++k) {
        const Row &r = rows[k];
        old_total += r.old_seconds;
        new_total += r.new_seconds;
        runs += r.b.runs;
        for (const auto &w : r.b.winners) winners += w.count;
        gains.push_back(r.old_seconds / r.new_seconds);
        if (!(r.a == r.b) || r.b.halted + r.b.cycled + r.b.pruned != size) {
            ++wrong;
            printf("MISMATCH block %016llx\n", static_cast<unsigned long long>(firsts[k]));
        }
    }
    std::sort(gains.begin(), gains.end());
    printf("score %.2fx | today %.1fs new %.2fs | mismatches %zu/%zu | worst block %.2fx, 5th pct %.2fx, median %.1fx | runs %.2f%% | winners %llu\n",
           old_total / new_total, old_total, new_total, wrong, blocks, gains[0], gains[blocks / 20],
           gains[blocks / 2], 100.0 * static_cast<double>(runs) / (static_cast<double>(size) * static_cast<double>(blocks)),
           static_cast<unsigned long long>(winners));
    return wrong != 0;
}
