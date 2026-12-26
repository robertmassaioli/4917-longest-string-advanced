#include "4917-client/campaign-api.hpp"

#include "transport.pb.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QFile>
#include <QJsonDocument>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QUuid>

namespace i4917::client {
using namespace longest_string::v1;

QString actualBinaryBuildId() {
    QFile binary(QCoreApplication::applicationFilePath());
    if (!binary.open(QIODevice::ReadOnly)) return {};
    return QString::fromLatin1(QCryptographicHash::hash(binary.readAll(), QCryptographicHash::Sha256).toHex());
}

EvaluatorIdentity currentEvaluatorIdentity() {
    return {QStringLiteral(I4917_SEMANTICS_REVISION), actualBinaryBuildId()};
}

CampaignApiClient::CampaignApiClient(QUrl serverBaseUrl, QObject *parent)
    : QObject(parent), baseUrl_(std::move(serverBaseUrl)) {}

QUrl CampaignApiClient::endpoint(const QString &path) const {
    QUrl url = baseUrl_;
    QString basePath = url.path();
    if (!basePath.endsWith(QLatin1Char('/'))) basePath += QLatin1Char('/');
    url.setPath(basePath + path);
    return url;
}

void CampaignApiClient::requestLease(const QString &accessToken, const QString &campaignId,
                                     const QString &requestId, const EvaluatorIdentity &identity) {
    LeaseCandidateRangesRequest requestBody;
    requestBody.set_request_id(requestId.toStdString());
    requestBody.set_requested_ranges(1);
    auto *supported = requestBody.add_supported_evaluators();
    supported->set_semantics_revision(identity.semanticsRevision.toStdString());
    supported->set_build_id(identity.buildId.toStdString());
    std::string encoded;
    if (!requestBody.SerializeToString(&encoded)) { emit requestFailed(QStringLiteral("Could not encode lease request."), 0); return; }

    QNetworkRequest request(endpoint(QStringLiteral("api/v1/campaigns/%1/leases").arg(QString::fromUtf8(QUrl::toPercentEncoding(campaignId)))));
    request.setRawHeader("Accept", "application/protobuf");
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/protobuf"));
    request.setRawHeader("Authorization", QByteArray("Bearer ") + accessToken.toUtf8());
    QNetworkReply *reply = network_.post(request, QByteArray::fromStdString(encoded));
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray body = reply->readAll();
        if (status < 200 || status >= 300) { handleFailure(reply); reply->deleteLater(); return; }
        reply->deleteLater();
        LeaseCandidateRangesResponse response;
        if (!response.ParseFromArray(body.constData(), static_cast<int>(body.size()))) { emit requestFailed(QStringLiteral("Server returned an invalid lease response."), status); return; }
        if (response.outcome() == LEASE_OUTCOME_LEASED && response.assignments_size() > 0) {
            std::string serialized;
            if (!response.assignments(0).SerializeToString(&serialized)) { emit requestFailed(QStringLiteral("Could not decode assignment."), status); return; }
            emit assignmentReceived(QByteArray::fromStdString(serialized));
        } else if (response.outcome() == LEASE_OUTCOME_EXHAUSTED) emit campaignExhausted();
        else if (response.outcome() == LEASE_OUTCOME_WAITING) emit waitingForWork();
        else emit requestFailed(QStringLiteral("Server returned an invalid lease outcome."), status);
    });
}

void CampaignApiClient::submitResult(const QString &accessToken, const QByteArray &assignmentBytes,
                                     const QByteArray &resultBytes, const QString &submissionId) {
    AssignedCandidateRange assignment;
    CandidateRangeResult result;
    if (!assignment.ParseFromArray(assignmentBytes.constData(), static_cast<int>(assignmentBytes.size())) ||
        !result.ParseFromArray(resultBytes.constData(), static_cast<int>(resultBytes.size()))) {
        emit requestFailed(QStringLiteral("Local assignment or result data is invalid."), 0); return;
    }
    SubmitCandidateRangeBatchRequest requestBody;
    SubmitCandidateRangeRequest *submission = requestBody.add_submissions();
    submission->set_submission_id(submissionId.toStdString());
    *submission->mutable_assignment() = assignment;
    *submission->mutable_result() = result;
    std::string encoded;
    if (!requestBody.SerializeToString(&encoded)) { emit requestFailed(QStringLiteral("Could not encode result submission."), 0); return; }
    QNetworkRequest request(endpoint(QStringLiteral("api/v1/campaigns/%1/results:batch").arg(QString::fromUtf8(QUrl::toPercentEncoding(QString::fromStdString(assignment.campaign_id()))))));
    request.setRawHeader("Accept", "application/protobuf");
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/protobuf"));
    request.setRawHeader("Authorization", QByteArray("Bearer ") + accessToken.toUtf8());
    QNetworkReply *reply = network_.post(request, QByteArray::fromStdString(encoded));
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray body = reply->readAll();
        if (status < 200 || status >= 300) { handleFailure(reply); reply->deleteLater(); return; }
        reply->deleteLater();
        SubmitCandidateRangeBatchResponse response;
        if (!response.ParseFromArray(body.constData(), static_cast<int>(body.size())) || response.outcomes_size() != 1) {
            emit requestFailed(QStringLiteral("Server returned an invalid result response."), status); return;
        }
        if (response.outcomes(0).status() != BATCH_SUBMISSION_STATUS_ACCEPTED &&
            response.outcomes(0).status() != BATCH_SUBMISSION_STATUS_ALREADY_RECORDED) {
            emit requestFailed(QStringLiteral("Server rejected this result (%1). Add the original details and inspect the lease state.")
              .arg(QString::fromStdString(response.outcomes(0).error_code())), status); return;
        }
        std::string receipt;
        if (!response.outcomes(0).receipt().SerializeToString(&receipt)) { emit requestFailed(QStringLiteral("Could not decode server receipt."), status); return; }
        emit resultReceived(QByteArray::fromStdString(receipt));
    });
}

void CampaignApiClient::handleFailure(QNetworkReply *reply) {
    const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    const QByteArray body = reply->readAll();
    ApiError error;
    const QString message = error.ParseFromArray(body.constData(), static_cast<int>(body.size()))
      ? QString::fromStdString(error.message()) : reply->errorString();
    emit requestFailed(message, status);
}

CandidateRangeResult canonicalRangeResult(const AssignedCandidateRange &assignment, const i4917::RangeProgress &progress) {
    CandidateRangeResult result;
    result.set_job_id(assignment.job_id());
    result.set_campaign_id(assignment.campaign_id());
    result.set_lease_generation(assignment.lease().generation());
    *result.mutable_evaluator() = assignment.evaluator();
    auto *outcomes = result.mutable_outcomes();
    outcomes->set_halted(progress.outcomes.halted);
    outcomes->set_cycled(progress.outcomes.cycled);
    outcomes->set_pruned(progress.outcomes.pruned);
    outcomes->set_errors(progress.outcomes.errors);
    for (uint32_t length = 1; length <= 16; ++length) {
        const auto &bucket = progress.winnersByLength[length];
        if (bucket.candidateIds.empty()) continue;
        auto *lengthResult = result.add_winners_by_length();
        lengthResult->set_effective_program_length(length);
        lengthResult->set_best_score(bucket.bestScore);
        if (bucket.tiedPrograms > bucket.candidateIds.size()) lengthResult->set_tied_programs(bucket.tiedPrograms);
        for (uint64_t candidateId : bucket.candidateIds) lengthResult->add_winners()->set_id(candidateId);
    }
    return result;
}
} // namespace i4917::client
