#pragma once

#include "4917/range_search.hpp"

#include <QString>

#include <memory>
#include <vector>

namespace i4917::client {

class SolverBackend {
public:
    virtual ~SolverBackend() = default;
    virtual QString name() const = 0;
    virtual QString hardwareDescription() const { return {}; }
    virtual uint64_t preferredBatchSize() const { return 2'000; }
    virtual const i4917::RangeProgress &progress() const = 0;
    virtual void advance(uint64_t candidateBudget) = 0;
    virtual std::vector<uint8_t> checkpoint() const = 0;
};

class CppCpuBackend final : public SolverBackend {
public:
    explicit CppCpuBackend(i4917::CandidateRange range);
    static std::unique_ptr<CppCpuBackend> restore(const std::vector<uint8_t> &checkpoint);

    QString name() const override { return QStringLiteral("C++ CPU"); }
    // Bigger batches share more work, and this one still takes only milliseconds.
    uint64_t preferredBatchSize() const override { return 65'536; }
    const i4917::RangeProgress &progress() const override { return search_.progress(); }
    void advance(uint64_t candidateBudget) override { search_.advance(candidateBudget); }
    std::vector<uint8_t> checkpoint() const override { return search_.checkpoint(); }

private:
    explicit CppCpuBackend(i4917::RangeSearch search) : search_(std::move(search)) {}
    i4917::RangeSearch search_;
};

std::unique_ptr<SolverBackend> createNativeSolver(i4917::CandidateRange range);
std::unique_ptr<SolverBackend> restoreNativeSolver(const std::vector<uint8_t> &checkpoint);

} // namespace i4917::client
