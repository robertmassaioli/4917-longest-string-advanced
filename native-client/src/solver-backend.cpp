#include "4917-client/solver-backend.hpp"

#ifdef I4917_HAS_METAL_BACKEND
#include "4917/metal_range_search.hpp"
#endif

namespace i4917::client {
namespace {

#ifdef I4917_HAS_METAL_BACKEND
class MetalBackend final : public SolverBackend {
public:
    explicit MetalBackend(std::unique_ptr<i4917::MetalRangeSearch> session) : session_(std::move(session)) {}
    QString name() const override { return QStringLiteral("Metal GPU"); }
    QString hardwareDescription() const override { return QString::fromStdString(session_->deviceName()); }
    // The search picks a job that takes about 0.1 seconds or less. This is only the most it may take.
    uint64_t preferredBatchSize() const override { return uint64_t{1} << 25U; }
    const i4917::RangeProgress &progress() const override { return session_->progress(); }
    void advance(uint64_t budget) override { session_->advance(budget); }
    std::vector<uint8_t> checkpoint() const override { return session_->checkpoint(); }

private:
    std::unique_ptr<i4917::MetalRangeSearch> session_;
};
#endif

} // namespace

CppCpuBackend::CppCpuBackend(i4917::CandidateRange range) : search_(range) {}

std::unique_ptr<CppCpuBackend> CppCpuBackend::restore(const std::vector<uint8_t> &checkpoint) {
    return std::unique_ptr<CppCpuBackend>(new CppCpuBackend(i4917::RangeSearch::restore(checkpoint)));
}

std::unique_ptr<SolverBackend> createNativeSolver(i4917::CandidateRange range) {
#ifdef I4917_HAS_METAL_BACKEND
    if (auto metal = i4917::MetalRangeSearch::create(range)) {
        return std::make_unique<MetalBackend>(std::move(metal));
    }
#endif
    return std::make_unique<CppCpuBackend>(range);
}

std::unique_ptr<SolverBackend> restoreNativeSolver(const std::vector<uint8_t> &checkpoint) {
#ifdef I4917_HAS_METAL_BACKEND
    if (auto metal = i4917::MetalRangeSearch::restore(checkpoint)) {
        return std::make_unique<MetalBackend>(std::move(metal));
    }
#endif
    return CppCpuBackend::restore(checkpoint);
}

} // namespace i4917::client
