#ifndef I4917_CANDIDATE_RANGE_HPP
#define I4917_CANDIDATE_RANGE_HPP

#include "4917/machine.h"

#include <array>
#include <cstdint>

namespace i4917_detail {

// The exclusive endpoint 2^64 is represented as a separate flag because it
// cannot be stored in uint64_t. It is valid only for the length-16 domain.
struct CandidateEndpoint {
    uint64_t value;
    bool is_domain_end;
};

inline bool candidate_length_valid(uint64_t length) {
    return length >= 1 && length <= I4917_MEMORY_SIZE;
}

inline bool candidate_id_valid(uint64_t candidate_id, uint64_t length) {
    if (!candidate_length_valid(length)) return false;
    return length == I4917_MEMORY_SIZE ||
           candidate_id < (uint64_t{1} << (4U * static_cast<uint32_t>(length)));
}

inline bool candidate_range_valid(uint64_t length, uint64_t start,
                                  CandidateEndpoint end) {
    if (!candidate_length_valid(length)) return false;
    if (end.is_domain_end) return length == I4917_MEMORY_SIZE;
    if (end.value <= start) return false;
    if (length == I4917_MEMORY_SIZE) return true;
    const uint64_t limit = uint64_t{1} << (4U * static_cast<uint32_t>(length));
    return end.value <= limit;
}

inline bool decode_candidate_id(uint64_t candidate_id, uint64_t length,
                                std::array<uint8_t, I4917_MEMORY_SIZE> &program) {
    if (!candidate_id_valid(candidate_id, length)) return false;
    program.fill(0);
    for (uint64_t position = 0; position < length; ++position) {
        const uint32_t shift = 4U * static_cast<uint32_t>(length - position - 1U);
        program[static_cast<size_t>(position)] =
            static_cast<uint8_t>((candidate_id >> shift) & 15U);
    }
    return true;
}

inline uint64_t encode_candidate_id(
    const std::array<uint8_t, I4917_MEMORY_SIZE> &program, uint64_t length) {
    if (!candidate_length_valid(length)) return 0;
    uint64_t candidate_id = 0;
    for (uint64_t position = 0; position < length; ++position) {
        candidate_id = (candidate_id << 4U) |
            static_cast<uint64_t>(program[static_cast<size_t>(position)] & 15U);
    }
    return candidate_id;
}

} // namespace i4917_detail

#endif
