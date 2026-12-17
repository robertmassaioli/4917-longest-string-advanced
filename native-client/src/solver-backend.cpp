#include "4917-client/solver-backend.hpp"

namespace i4917::client {

CppCpuBackend::CppCpuBackend(i4917::CandidateRange range) : search_(range) {}

std::unique_ptr<CppCpuBackend> CppCpuBackend::restore(const std::vector<uint8_t> &checkpoint) {
    return std::unique_ptr<CppCpuBackend>(new CppCpuBackend(i4917::RangeSearch::restore(checkpoint)));
}

std::unique_ptr<SolverBackend> createNativeSolver(i4917::CandidateRange range) {
    return std::make_unique<CppCpuBackend>(range);
}

} // namespace i4917::client
