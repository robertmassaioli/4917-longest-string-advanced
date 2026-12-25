#include "4917-client/campaign-api.hpp"

#include "runs.pb.h"

#include <QCoreApplication>
#include <QEventLoop>
#include <QHostAddress>
#include <QTcpServer>
#include <QTcpSocket>
#include <QTimer>

#include <cassert>

using namespace i4917::client;
using namespace longest_string::v1;

namespace {
QByteArray responseBytes(const google::protobuf::MessageLite &message) {
    std::string serialized;
    assert(message.SerializeToString(&serialized));
    return QByteArray::fromStdString(serialized);
}

void sendHttp(QTcpSocket *socket, const QByteArray &body) {
    const QByteArray header = QByteArray("HTTP/1.1 200 OK\r\nContent-Type: application/protobuf\r\nContent-Length: ") +
        QByteArray::number(body.size()) + "\r\nConnection: close\r\n\r\n";
    socket->write(header + body);
    socket->disconnectFromHost();
}
}

// Header names ignore case, and Qt versions differ in the case they send.
static bool sendsAccessToken(const QByteArray &request, const QByteArray &token) {
    return request.contains("\r\nAuthorization: Bearer " + token) || request.contains("\r\nauthorization: Bearer " + token);
}

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    QTcpServer server;
    assert(server.listen(QHostAddress::LocalHost, 0));
    i4917::client::EvaluatorIdentity identity;
    identity.semanticsRevision = QStringLiteral("machine-1");
    identity.buildId = QStringLiteral("fixture-build");

    AssignedCandidateRange assignment;
    assignment.set_campaign_id("longest-program-search-v1");
    assignment.set_job_id("job-fixture");
    assignment.set_prefix("0000000");
    assignment.mutable_lease()->set_generation(7);
    assignment.mutable_lease()->set_token("lease-secret");
    assignment.mutable_lease()->set_expires_at_ms(1'900'000'000'000ULL);
    assignment.mutable_evaluator()->set_semantics_revision("machine-1");
    assignment.mutable_evaluator()->set_build_id("fixture-build");
    LeaseCandidateRangesResponse leaseResponse;
    leaseResponse.set_outcome(LEASE_OUTCOME_LEASED);
    *leaseResponse.add_assignments() = assignment;

    SubmissionReceipt receipt;
    receipt.set_submission_id("submission-fixture");
    receipt.set_job_id("job-fixture");
    receipt.set_state(SUBMISSION_STATE_RECEIVED);
    receipt.set_validation(SUBMISSION_VALIDATION_PENDING);
    receipt.set_received_at_ms(1'800'000'000'000ULL);
    SubmitCandidateRangeBatchResponse submitResponse;
    auto *outcome = submitResponse.add_outcomes();
    outcome->set_submission_id("submission-fixture");
    outcome->set_status(BATCH_SUBMISSION_STATUS_ACCEPTED);
    *outcome->mutable_receipt() = receipt;

    int requestCount = 0;
    QObject::connect(&server, &QTcpServer::newConnection, &app, [&] {
        QTcpSocket *socket = server.nextPendingConnection();
        auto *requestBuffer = new QByteArray;
        QObject::connect(socket, &QTcpSocket::readyRead, &app, [&, socket, requestBuffer] {
            *requestBuffer += socket->readAll();
            const qsizetype headerEnd = requestBuffer->indexOf("\r\n\r\n");
            if (headerEnd < 0) return;
            const QByteArray header = requestBuffer->first(headerEnd);
            const qsizetype contentLengthHeader = header.toLower().indexOf("content-length: ");
            if (contentLengthHeader < 0) return;
            const qsizetype contentLengthStart = contentLengthHeader + qsizetype(sizeof("content-length: ") - 1);
            const qsizetype contentLengthEnd = header.indexOf("\r\n", contentLengthStart);
            bool lengthOk = false;
            const int contentLength = header.mid(contentLengthStart, contentLengthEnd - contentLengthStart).trimmed().toInt(&lengthOk);
            if (!lengthOk || requestBuffer->size() < headerEnd + 4 + contentLength) return;
            const QByteArray request = *requestBuffer;
            assert(sendsAccessToken(request, "test-access"));
            ++requestCount;
            if (request.startsWith("POST /api/v1/campaigns/longest-program-search-v1/leases"))
                sendHttp(socket, responseBytes(leaseResponse));
            else {
                assert(request.startsWith("POST /api/v1/campaigns/longest-program-search-v1/results:batch"));
                sendHttp(socket, responseBytes(submitResponse));
            }
        });
        QObject::connect(socket, &QTcpSocket::disconnected, socket, [socket, requestBuffer] { delete requestBuffer; socket->deleteLater(); });
    });

    QUrl base(QStringLiteral("http://127.0.0.1:%1").arg(server.serverPort()));
    CampaignApiClient client(base);
    QByteArray assignmentBytes;
    QByteArray receiptBytes;
    QEventLoop loop;
    QTimer timeout; timeout.setSingleShot(true);
    QObject::connect(&timeout, &QTimer::timeout, &loop, &QEventLoop::quit);
    QObject::connect(&client, &CampaignApiClient::assignmentReceived, &app, [&](const QByteArray &bytes) {
        assignmentBytes = bytes;
        CandidateRangeResult result;
        result.set_job_id("job-fixture");
        result.set_campaign_id("longest-program-search-v1");
        result.set_lease_generation(7);
        *result.mutable_evaluator() = assignment.evaluator();
        std::string serialized;
        assert(result.SerializeToString(&serialized));
        client.submitResult(QStringLiteral("test-access"), bytes, QByteArray::fromStdString(serialized), QStringLiteral("submission-fixture"));
    });
    QObject::connect(&client, &CampaignApiClient::resultReceived, &app, [&](const QByteArray &bytes) { receiptBytes = bytes; loop.quit(); });
    QObject::connect(&client, &CampaignApiClient::requestFailed, &app, [&](const QString &, int) { loop.quit(); });
    client.requestLease(QStringLiteral("test-access"), QStringLiteral("longest-program-search-v1"), QStringLiteral("request-fixture"), identity);
    timeout.start(5000);
    loop.exec();
    assert(!assignmentBytes.isEmpty());
    assert(!receiptBytes.isEmpty());
    assert(requestCount == 2);
    SubmissionReceipt decodedReceipt;
    assert(decodedReceipt.ParseFromArray(receiptBytes.constData(), static_cast<int>(receiptBytes.size())));
    assert(decodedReceipt.submission_id() == "submission-fixture");
    assert(decodedReceipt.state() == SUBMISSION_STATE_RECEIVED);
    return 0;
}
