#ifndef I4917_METAL_RANGE_SEARCH_HPP
#define I4917_METAL_RANGE_SEARCH_HPP

#include "4917/range_search.hpp"

#include <memory>
#include <string>
#include <vector>

namespace i4917 {

/** Incremental Apple Metal evaluator for one server-shaped candidate range. */
class MetalRangeSearch {
public:
    static std::unique_ptr<MetalRangeSearch> create(CandidateRange range, uint64_t stepLimit = 256);
    static std::unique_ptr<MetalRangeSearch> restore(const std::vector<uint8_t> &checkpoint);
    ~MetalRangeSearch();

    MetalRangeSearch(const MetalRangeSearch &) = delete;
    MetalRangeSearch &operator=(const MetalRangeSearch &) = delete;

    const RangeProgress &progress() const noexcept;
    std::string deviceName() const;
    void advance(uint64_t candidateBudget);
    std::vector<uint8_t> checkpoint() const;

private:
    struct Impl;
    explicit MetalRangeSearch(std::unique_ptr<Impl> implementation);
    std::unique_ptr<Impl> implementation_;
};

} // namespace i4917

#endif
