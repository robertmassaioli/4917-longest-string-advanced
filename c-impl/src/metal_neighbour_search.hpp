#ifndef I4917_METAL_NEIGHBOUR_SEARCH_HPP
#define I4917_METAL_NEIGHBOUR_SEARCH_HPP

#import <Metal/Metal.h>

#include "4917/metal_range_search.hpp"

#include <array>
#include <cstdint>
#include <vector>

namespace i4917_detail {

constexpr uint64_t kNeighbourBlockSize = uint64_t{1} << 20U;

/**
 * Searches whole blocks of 2^20 neighbouring programs as a tree on the GPU. The winners
 * come straight from the tree, as families of programs that behave alike.
 */
class MetalNeighbourSearch {
public:
    // A family that halted. `start` holds its cells 11 to 15 (0..19), which of them are
    // decided (20..24) and its block within the group (25..31).
    struct Record {
        uint32_t start;
        uint32_t output;
    };
    struct Group {
        uint64_t first = 0; // ID of its first program
        uint32_t blocks = 0;
        std::array<uint64_t, 4> outcomes{}; // pruned, halted, looping, errors
        std::vector<Record> records;
        bool overflowed = false; // a queue filled up; nothing else here is usable
        bool usable = false;     // everything was counted and no score was cut short
    };

    static constexpr uint32_t kGroupsPerJob = 2;

    // Throws when the GPU refuses the shader or the queues.
    MetalNeighbourSearch(id<MTLDevice> device, const i4917::MetalSearchOptions &options);
    ~MetalNeighbourSearch();
    MetalNeighbourSearch(const MetalNeighbourSearch &) = delete;
    MetalNeighbourSearch &operator=(const MetalNeighbourSearch &) = delete;

    uint32_t groupBlocks() const { return groupBlocks_; }
    uint32_t maxJobBlocks() const { return groupBlocks_ * kGroupsPerJob; }

    // Runs up to kGroupsPerJob groups in one GPU job. Families scoring below `best`,
    // the best score so far for each length, are left out.
    void run(id<MTLCommandQueue> queue, std::vector<Group> &groups, const std::array<uint64_t, 17> &best);

private:
    bool allocate(id<MTLDevice> device, uint32_t groupBlocks, uint32_t forks, uint32_t pending, uint32_t records);
    void release();

    id<MTLComputePipelineState> seed_ = nil, prepare_ = nil, wave_ = nil;
    id<MTLBuffer> forks_[2] = {nil, nil}, pending_[2] = {nil, nil};
    id<MTLBuffer> queued_ = nil, info_ = nil, dispatch_ = nil;
    id<MTLBuffer> summary_[kGroupsPerJob] = {}, records_[kGroupsPerJob] = {};
    unsigned long group_ = 256;
    uint32_t groupBlocks_ = 0, forkCapacity_ = 0, pendingCapacity_ = 0, recordCapacity_ = 0;
};

} // namespace i4917_detail

#endif
