#pragma once

#include "4917/range_search.hpp"
#include "runs.pb.h"

#include <QObject>
#include <QNetworkAccessManager>
#include <QUrl>

namespace i4917::client {

struct EvaluatorIdentity {
    QString semanticsRevision;
    QString buildId;
};

QString actualBinaryBuildId();
EvaluatorIdentity currentEvaluatorIdentity();

class CampaignApiClient : public QObject {
    Q_OBJECT
public:
    explicit CampaignApiClient(QUrl serverBaseUrl, QObject *parent = nullptr);
    virtual void requestLease(const QString &accessToken, const QString &campaignId,
                              const QString &requestId, const EvaluatorIdentity &identity);
    virtual void submitResult(const QString &accessToken, const QByteArray &assignment,
                              const QByteArray &result, const QString &submissionId);

signals:
    void assignmentReceived(const QByteArray &serializedAssignment);
    void waitingForWork();
    void campaignExhausted();
    void resultReceived(const QByteArray &serializedReceipt);
    void requestFailed(const QString &message, int statusCode);

private:
    QUrl endpoint(const QString &path) const;
    void handleFailure(QNetworkReply *reply);
    QUrl baseUrl_;
    QNetworkAccessManager network_;
};

longest_string::v1::CandidateRangeResult canonicalRangeResult(
    const longest_string::v1::AssignedCandidateRange &assignment,
    const i4917::RangeProgress &progress);

} // namespace i4917::client
