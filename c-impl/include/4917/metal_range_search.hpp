#ifndef I4917_METAL_RANGE_SEARCH_HPP
#define I4917_METAL_RANGE_SEARCH_HPP

#include "4917/range_search.hpp"

#include <map>
#include <memory>
#include <string>
#include <vector>

namespace i4917 {

/** Settings for tests and measurements. Volunteers' searches use the defaults. */
struct MetalSearchOptions {
    bool searchNeighbours = true; // false runs every program on its own
    struct {
        uint32_t groupBlocks = 0, forks = 0, pending = 0, records = 0;
    } queues; // no blocks picks the largest that fit
    std::map<std::string, std::string> shaderMacros;
};

/** Incremental Apple Metal evaluator for one server-shaped candidate range. */
class MetalRangeSearch {
public:
    static std::unique_ptr<MetalRangeSearch> create(CandidateRange range, const MetalSearchOptions &options = {});
    static std::unique_ptr<MetalRangeSearch> restore(const std::vector<uint8_t> &checkpoint,
                                                     const MetalSearchOptions &options = {});
    ~MetalRangeSearch();

    MetalRangeSearch(const MetalRangeSearch &) = delete;
    MetalRangeSearch &operator=(const MetalRangeSearch &) = delete;

    const RangeProgress &progress() const noexcept;
    std::string deviceName() const;
    /** Searches one GPU job's worth of programs, at most `candidateBudget`. */
    void advance(uint64_t candidateBudget);
    /** How many programs were searched together with their neighbours. */
    uint64_t neighbourCandidates() const noexcept;
    /** Why the neighbour search was given up, or empty. */
    const std::string &neighbourProblem() const noexcept;
    std::vector<uint8_t> checkpoint() const;

private:
    struct Impl;
    explicit MetalRangeSearch(std::unique_ptr<Impl> implementation);
    std::unique_ptr<Impl> implementation_;
};

} // namespace i4917

#endif
