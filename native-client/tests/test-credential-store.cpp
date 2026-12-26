#include "4917-client/credential-store.hpp"
#include "4917-client/campaign-api.hpp"
#include "4917-client/agent-ipc.hpp"
#include "4917-client/solver-backend.hpp"
#include "runs.pb.h"

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QTemporaryDir>
#include <QStandardPaths>

#include <cassert>

// Last, because its macros can break the headers above.
#ifdef Q_OS_WIN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

// The file's access list as text, such as "D:P(A;;FA;;;S-1-5-21-...)".
static QString accessList(const QString &path) {
    const std::wstring native = QDir::toNativeSeparators(path).toStdWString();
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    LPWSTR text = nullptr;
    if (GetNamedSecurityInfoW(native.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                              nullptr, nullptr, nullptr, nullptr, &descriptor) != ERROR_SUCCESS) return {};
    QString result;
    if (ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1,
                                                             DACL_SECURITY_INFORMATION, &text, nullptr)) {
        result = QString::fromWCharArray(text);
        LocalFree(text);
    }
    LocalFree(descriptor);
    return result;
}
#endif

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("4917-tests"));
    QCoreApplication::setApplicationName(QStringLiteral("native-client"));
    QTemporaryDir temporary;
    assert(temporary.isValid());
    qputenv("XDG_CONFIG_HOME", temporary.path().toUtf8());
    QStandardPaths::setTestModeEnabled(true);

    i4917::client::CredentialStore store;
    const i4917::client::StoredCredential original{QStringLiteral("secret-refresh-token"),
      QStringLiteral("account-123"), QStringLiteral("device-456")};
    QString error;
    assert(store.save(original, &error));
#ifdef Q_OS_WIN
    // Qt only approximates permissions on Windows, so check the real access
    // list: nothing inherited, and full access for exactly one user.
    const QString access = accessList(store.path());
    assert(access.startsWith(QStringLiteral("D:P")));
    assert(access.count(QLatin1Char('(')) == 1);
    assert(access.contains(QStringLiteral("(A;;FA;;;")));
#else
    const QFileDevice::Permissions permission = QFileInfo(store.path()).permissions();
    assert((permission & (QFileDevice::ReadGroup | QFileDevice::WriteGroup | QFileDevice::ExeGroup |
                          QFileDevice::ReadOther | QFileDevice::WriteOther | QFileDevice::ExeOther)) == 0);
#endif

    i4917::client::StoredCredential restored;
    assert(store.load(&restored, &error));
    assert(restored.refreshToken == original.refreshToken);
    assert(restored.accountId == original.accountId);
    assert(restored.deviceId == original.deviceId);
    assert(store.remove(&error));
    assert(!QFileInfo::exists(store.path()));

    using namespace longest_string::v1;
    AssignedCandidateRange assignment;
    assignment.set_campaign_id("longest-program-search-v1");
    assignment.set_job_id("job-fixture");
    assignment.set_prefix("0000000");
    assignment.mutable_lease()->set_generation(3);
    EvaluatorIdentity *evaluator = assignment.mutable_evaluator();
    evaluator->set_semantics_revision("machine-1");
    evaluator->set_build_id("fixture-build");
    i4917::RangeProgress progress;
    progress.range = {0, 0, i4917::kCandidateSuffixSize};
    progress.completedCandidates = 4;
    progress.outcomes.halted = 2;
    progress.outcomes.cycled = 1;
    progress.outcomes.pruned = 1;
    progress.winnersByLength[8].bestScore = 19;
    progress.winnersByLength[8].candidateIds = {0x100000000ULL, 0x200000000ULL};
    const CandidateRangeResult canonical = i4917::client::canonicalRangeResult(assignment, progress);
    assert(canonical.job_id() == "job-fixture");
    assert(canonical.campaign_id() == "longest-program-search-v1");
    assert(canonical.lease_generation() == 3);
    assert(canonical.outcomes().halted() == 2 && canonical.outcomes().cycled() == 1 && canonical.outcomes().pruned() == 1);
    assert(canonical.winners_by_length_size() == 1);
    assert(canonical.winners_by_length(0).effective_program_length() == 8);
    assert(canonical.winners_by_length(0).best_score() == 19);
    assert(canonical.winners_by_length(0).winners_size() == 2);
    assert(canonical.winners_by_length(0).tied_programs() == 0);
    i4917::RangeProgress tied = progress;
    tied.outcomes.halted = 5000;
    tied.winnersByLength[8].tiedPrograms = 5000;
    tied.winnersByLength[8].candidateIds.assign(i4917::kMaxListedWinners, 0x100000000ULL);
    const CandidateRangeResult capped = i4917::client::canonicalRangeResult(assignment, tied);
    assert(capped.winners_by_length(0).winners_size() == 1000);
    assert(capped.winners_by_length(0).tied_programs() == 5000);
    assert(!i4917::client::agentSocketName().isEmpty());

    i4917::client::CppCpuBackend backend({0x07654321U, 0, 128});
    assert(backend.name() == QStringLiteral("C++ CPU"));
    backend.advance(23);
    const auto checkpoint = backend.checkpoint();
    auto resumed = i4917::client::CppCpuBackend::restore(checkpoint);
    assert(resumed->progress().completedCandidates == 23);
    assert(resumed->checkpoint() == checkpoint);
    resumed->advance(105);
    assert(resumed->progress().complete);
    assert(resumed->progress().completedCandidates == 128);
    return 0;
}
