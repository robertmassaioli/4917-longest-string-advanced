#include "4917-client/campaign-api.hpp"
#include "4917/range_search.hpp"

#include <QCoreApplication>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>

#include <cassert>

using namespace i4917::client;
using namespace longest_string::v1;

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    assert(argc == 2);
    QFile file(QString::fromLocal8Bit(argv[1]));
    assert(file.open(QIODevice::ReadOnly));
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll());
    assert(document.isArray());
    const QJsonArray fixtures = document.array();
    assert(fixtures.size() == 3);

    for (const QJsonValue &fixtureValue : fixtures) {
        const QJsonObject fixture = fixtureValue.toObject();
        const QJsonObject expected = fixture.value(QStringLiteral("result")).toObject();
        const QString prefixText = fixture.value(QStringLiteral("prefix")).toString();
        bool prefixOkay = false;
        const uint32_t prefix = prefixText.toUInt(&prefixOkay, 16);
        assert(prefixOkay);

        AssignedCandidateRange assignment;
        assignment.set_job_id(expected.value(QStringLiteral("jobId")).toString().toStdString());
        assignment.set_campaign_id(expected.value(QStringLiteral("campaignId")).toString().toStdString());
        assignment.set_prefix(prefixText.toStdString());
        assignment.mutable_lease()->set_generation(expected.value(QStringLiteral("leaseGeneration")).toString().toULongLong());
        assignment.mutable_lease()->set_token("fixture-token");
        assignment.mutable_lease()->set_expires_at_ms(1'900'000'000'000ULL);
        const QJsonObject evaluator = expected.value(QStringLiteral("evaluator")).toObject();
        assignment.mutable_evaluator()->set_semantics_revision(evaluator.value(QStringLiteral("semanticsRevision")).toString().toStdString());
        assignment.mutable_evaluator()->set_build_id(evaluator.value(QStringLiteral("buildId")).toString().toStdString());

        i4917::RangeProgress progress;
        progress.range = {prefix, 0, i4917::kCandidateSuffixSize};
        progress.completedCandidates = i4917::kCandidateSuffixSize;
        progress.complete = true;
        const QJsonObject outcomes = expected.value(QStringLiteral("outcomes")).toObject();
        progress.outcomes.halted = outcomes.value(QStringLiteral("halted")).toString().toULongLong();
        progress.outcomes.cycled = outcomes.value(QStringLiteral("cycled")).toString().toULongLong();
        progress.outcomes.pruned = outcomes.value(QStringLiteral("pruned")).toString().toULongLong();
        progress.outcomes.errors = outcomes.value(QStringLiteral("errors")).toString().toULongLong();
        assert(progress.outcomes.halted + progress.outcomes.cycled + progress.outcomes.pruned +
               progress.outcomes.errors == i4917::kCandidateSuffixSize);

        const QJsonObject expectedBuckets = expected.value(QStringLiteral("winnersByLength")).toObject();
        for (auto it = expectedBuckets.begin(); it != expectedBuckets.end(); ++it) {
            i4917::WinnerBucket &bucket = progress.winnersByLength[static_cast<size_t>(it.key().toUInt())];
            const QJsonObject expectedBucket = it.value().toObject();
            bucket.bestScore = expectedBucket.value(QStringLiteral("bestScore")).toString().toULongLong();
            for (const QJsonValue &winner : expectedBucket.value(QStringLiteral("winners")).toArray())
                bucket.candidateIds.push_back(winner.toObject().value(QStringLiteral("id")).toString().toULongLong());
        }
        const CandidateRangeResult actual = canonicalRangeResult(assignment, progress);
        assert(actual.outcomes().halted() == progress.outcomes.halted);
        assert(actual.outcomes().cycled() == progress.outcomes.cycled);
        assert(actual.winners_by_length_size() == expectedBuckets.size());
        for (const LengthResult &bucket : actual.winners_by_length()) {
            const QJsonObject expectedBucket = expectedBuckets.value(QString::number(bucket.effective_program_length())).toObject();
            assert(QString::number(bucket.best_score()) == expectedBucket.value(QStringLiteral("bestScore")).toString());
            const QJsonArray expectedWinners = expectedBucket.value(QStringLiteral("winners")).toArray();
            assert(bucket.winners_size() == expectedWinners.size());
            for (int index = 0; index < expectedWinners.size(); ++index)
                assert(QString::number(bucket.winners(index).id()) ==
                       expectedWinners[index].toObject().value(QStringLiteral("id")).toString());
        }
    }
    return 0;
}
