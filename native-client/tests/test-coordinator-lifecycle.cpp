#include "4917-client/coordinator.hpp"
#include "4917-client/credential-store.hpp"
#include "runs.pb.h"

#include <QCoreApplication>
#include <QDir>
#include <QEventLoop>
#include <QHostAddress>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QTcpServer>
#include <QTcpSocket>
#include <QTimer>
#include <QUuid>

#include <cassert>
#include <memory>
#include <cstring>

using namespace i4917::client;
using namespace longest_string::v1;

namespace {
QByteArray protobuf(const google::protobuf::MessageLite &message) {
    std::string encoded;
    assert(message.SerializeToString(&encoded));
    return QByteArray::fromStdString(encoded);
}

void respond(QTcpSocket *socket, int status, const QByteArray &contentType, const QByteArray &body) {
    const QByteArray reason = status == 204 ? "No Content" : status == 200 ? "OK" : "Bad Request";
    socket->write("HTTP/1.1 " + QByteArray::number(status) + " " + reason + "\r\nContent-Type: " + contentType +
                  "\r\nContent-Length: " + QByteArray::number(body.size()) + "\r\nConnection: close\r\n\r\n" + body);
    socket->disconnectFromHost();
}

class InstantBackend final : public SolverBackend {
public:
    explicit InstantBackend(i4917::CandidateRange range) { progress_.range = range; }
    QString name() const override { return QStringLiteral("Lifecycle fixture"); }
    const i4917::RangeProgress &progress() const override { return progress_; }
    void advance(uint64_t) override {
        progress_.completedCandidates = progress_.range.suffixCount;
        progress_.outcomes.halted = progress_.range.suffixCount;
        progress_.complete = true;
    }
    std::vector<uint8_t> checkpoint() const override { return {0x49, 0x31}; }
private:
    i4917::RangeProgress progress_;
};

class MemoryCoordinatorStore final : public CoordinatorStore {
public:
    explicit MemoryCoordinatorStore(std::function<qint64()> clock) : clock_(std::move(clock)) {}
    bool open(QString *) override { return true; }
    bool save(const QString &accountId, const QString &campaignId, const QString &requestId,
              const QString &jobId, qint64 expiresAt, const QByteArray &assignment,
              const QByteArray &checkpoint, const QByteArray &result,
              const QString &submissionId, const QString &phase, qint64 startedAt) override {
        Q_UNUSED(accountId); Q_UNUSED(campaignId);
        work_ = {requestId, jobId, submissionId, phase, expiresAt, startedAt ? startedAt : work_.startedAt,
                 assignment, checkpoint, result};
        assert(clock_() > 0);
        found_ = true;
        return true;
    }
    bool load(const QString &, const QString &, CoordinatorWork *work, bool *found, QString *) override {
        *found = found_;
        if (found_) *work = work_;
        return true;
    }
    bool recordReceipt(const QString &, const QString &, const QString &jobId,
                       const QString &, const QByteArray &receipt) override {
        receiptJob_ = jobId; receipt_ = receipt; found_ = false; return true;
    }
    bool latestReceipt(const QString &, const QString &, QString *jobId, QByteArray *receipt) override {
        if (receipt_.isEmpty()) return false;
        *jobId = receiptJob_; *receipt = receipt_; return true;
    }
    bool clear(const QString &, const QString &) override { found_ = false; return true; }
private:
    std::function<qint64()> clock_;
    CoordinatorWork work_;
    QString receiptJob_;
    QByteArray receipt_;
    bool found_ = false;
};
}

// Header names ignore case, and Qt versions differ in the case they send.
static bool sendsAccessToken(const QByteArray &request, const QByteArray &token) {
    return request.contains("\r\nAuthorization: Bearer " + token) || request.contains("\r\nauthorization: Bearer " + token);
}

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    const QString scenario = argc > 1 ? QString::fromLocal8Bit(argv[1]) : QStringLiteral("retry");
    const bool expiredLease = scenario == QStringLiteral("expired-lease");
    const bool rejectResult = scenario == QStringLiteral("reject-result");
    const qint64 fixedNow = QDateTime::currentMSecsSinceEpoch();
    QCoreApplication::setOrganizationName(QStringLiteral("4917-lifecycle-%1").arg(QUuid::createUuid().toString(QUuid::WithoutBraces)));
    QCoreApplication::setApplicationName(QStringLiteral("native-lifecycle"));
    QStandardPaths::setTestModeEnabled(true);
    QTemporaryDir temporary;
    assert(temporary.isValid());
    qputenv("XDG_CONFIG_HOME", temporary.path().toUtf8());
    qputenv("XDG_DATA_HOME", temporary.path().toUtf8());

    QString error;
    CredentialStore credentials;
    assert(credentials.save({QStringLiteral("fixture-refresh"), QStringLiteral("fixture-account"),
                             QStringLiteral("fixture-device")}, &error));

    QTcpServer server;
    assert(server.listen(QHostAddress::LocalHost, 0));
    const i4917::client::EvaluatorIdentity identity = currentEvaluatorIdentity();
    assert(!identity.buildId.isEmpty());
    int leaseRequests = 0;
    int resultRequests = 0;
    QString firstSubmissionId;
    QObject::connect(&server, &QTcpServer::newConnection, &app, [&] {
        QTcpSocket *socket = server.nextPendingConnection();
        auto *buffer = new QByteArray;
        QObject::connect(socket, &QTcpSocket::readyRead, &app, [&, socket, buffer] {
            *buffer += socket->readAll();
            const qsizetype headerEnd = buffer->indexOf("\r\n\r\n");
            if (headerEnd < 0) return;
            const QByteArray headers = buffer->first(headerEnd);
            const qsizetype contentLengthIndex = headers.toLower().indexOf("content-length: ");
            if (contentLengthIndex < 0) return;
            const qsizetype valueStart = contentLengthIndex + qsizetype(sizeof("content-length: ") - 1);
            const qsizetype valueEnd = headers.indexOf("\r\n", valueStart);
            bool lengthOkay = false;
            const int contentLength = headers.mid(valueStart, valueEnd - valueStart).trimmed().toInt(&lengthOkay);
            if (!lengthOkay || buffer->size() < headerEnd + 4 + contentLength) return;
            const QByteArray request = *buffer;
            const QByteArray requestLine = headers.first(headers.indexOf("\r\n"));
            if (requestLine.startsWith("POST /api/native/device-token ")) {
                const QJsonObject token{{QStringLiteral("accessToken"), QStringLiteral("fixture-access")},
                    {QStringLiteral("refreshToken"), QStringLiteral("fixture-refresh-rotated")},
                    {QStringLiteral("expiresIn"), 3600}, {QStringLiteral("accountId"), QStringLiteral("fixture-account")},
                    {QStringLiteral("deviceId"), QStringLiteral("fixture-device")}};
                respond(socket, 200, "application/json", QJsonDocument(token).toJson(QJsonDocument::Compact));
            } else if (requestLine.startsWith("POST /api/v1/campaigns/longest-program-search-v1/leases ")) {
                ++leaseRequests;
                assert(sendsAccessToken(headers, "fixture-access"));
                AssignedCandidateRange assignment;
                assignment.set_campaign_id("longest-program-search-v1"); assignment.set_job_id("fixture-job");
                assignment.set_prefix("0123456"); assignment.mutable_lease()->set_generation(8);
                assignment.mutable_lease()->set_token("fixture-lease");
                assignment.mutable_lease()->set_expires_at_ms(static_cast<uint64_t>(fixedNow + (expiredLease ? -1 : 60 * 60 * 1000)));
                assignment.mutable_evaluator()->set_semantics_revision(identity.semanticsRevision.toStdString());
                assignment.mutable_evaluator()->set_build_id(identity.buildId.toStdString());
                LeaseCandidateRangesResponse response;
                response.set_outcome(LEASE_OUTCOME_LEASED); *response.add_assignments() = assignment;
                respond(socket, 200, "application/protobuf", protobuf(response));
            } else if (requestLine.startsWith("POST /api/v1/campaigns/longest-program-search-v1/results:batch ")) {
                ++resultRequests;
                assert(sendsAccessToken(headers, "fixture-access"));
                SubmitCandidateRangeBatchRequest submitted;
                const QByteArray body = request.mid(headerEnd + 4, contentLength);
                assert(submitted.ParseFromArray(body.constData(), static_cast<int>(body.size())));
                assert(submitted.submissions_size() == 1);
                const auto &entry = submitted.submissions(0);
                assert(entry.assignment().job_id() == "fixture-job");
                assert(entry.result().outcomes().halted() == i4917::kCandidateSuffixSize);
                assert(entry.result().outcomes().errors() == 0);
                if (resultRequests == 1) firstSubmissionId = QString::fromStdString(entry.submission_id());
                else assert(QString::fromStdString(entry.submission_id()) == firstSubmissionId);
                if (rejectResult) {
                    respond(socket, 422, "text/plain", "permanent fixture rejection");
                    return;
                }
                if (resultRequests == 1) {
                    firstSubmissionId = QString::fromStdString(entry.submission_id());
                    respond(socket, 503, "text/plain", "temporary fixture outage");
                    return;
                }
                SubmissionReceipt receipt;
                receipt.set_submission_id(entry.submission_id()); receipt.set_job_id("fixture-job");
                receipt.set_state(SUBMISSION_STATE_RECEIVED); receipt.set_validation(SUBMISSION_VALIDATION_PENDING);
                receipt.set_received_at_ms(static_cast<uint64_t>(QDateTime::currentMSecsSinceEpoch()));
                SubmitCandidateRangeBatchResponse response;
                auto *outcome = response.add_outcomes(); outcome->set_submission_id(entry.submission_id());
                outcome->set_status(BATCH_SUBMISSION_STATUS_ACCEPTED); *outcome->mutable_receipt() = receipt;
                respond(socket, 200, "application/protobuf", protobuf(response));
            } else respond(socket, 404, "text/plain", "unexpected request");
        });
        QObject::connect(socket, &QTcpSocket::disconnected, socket, [socket, buffer] { delete buffer; socket->deleteLater(); });
    });

    auto battery = std::make_shared<bool>(true);
    CoordinatorDependencies dependencies;
    dependencies.createSolver = [](i4917::CandidateRange range) { return std::make_unique<InstantBackend>(range); };
    dependencies.restoreSolver = [](const std::vector<uint8_t> &) -> std::unique_ptr<SolverBackend> { return {}; };
    dependencies.nowMs = [fixedNow] { return fixedNow; };
    dependencies.createStore = [](std::function<qint64()> clock) {
        return std::make_unique<MemoryCoordinatorStore>(std::move(clock));
    };
    dependencies.isOnBatteryPower = [battery] { return *battery; };
    CampaignCoordinator coordinator(QUrl(QStringLiteral("http://127.0.0.1:%1").arg(server.serverPort())), nullptr,
                                    std::move(dependencies));
    bool received = false;
    bool failed = false;
    QEventLoop loop;
    QTimer timeout; timeout.setSingleShot(true);
    QObject::connect(&timeout, &QTimer::timeout, &loop, &QEventLoop::quit);
    QObject::connect(&coordinator, &CampaignCoordinator::statusChanged, &app, [&](const QJsonObject &status) {
        if (status.value(QStringLiteral("state")).toString() == QStringLiteral("received")) {
            received = !status.value(QStringLiteral("lastReceipt")).toString().isEmpty();
            coordinator.pause();
            loop.quit();
        } else if (status.value(QStringLiteral("state")).toString() == QStringLiteral("error")) {
            failed = true;
            loop.quit();
        }
    });
    assert(coordinator.start(&error));
    coordinator.setPauseOnBattery(true);
    coordinator.resume();
    assert(coordinator.status().value(QStringLiteral("state")).toString() == QStringLiteral("battery-paused"));
    assert(leaseRequests == 0);
    *battery = false;
    coordinator.setReducedResourceMode(true);
    assert(coordinator.status().value(QStringLiteral("reducedResourceMode")).toBool());
    coordinator.setReducedResourceMode(false);
    timeout.start(10'000);
    loop.exec();
    assert(leaseRequests == 1);
    if (expiredLease) {
        assert(failed && !received);
        assert(resultRequests == 0);
        assert(coordinator.status().value(QStringLiteral("detail")).toString().contains(QStringLiteral("expired")));
    } else if (rejectResult) {
        assert(failed && !received);
        assert(resultRequests == 1);
        assert(!firstSubmissionId.isEmpty());
    } else {
        assert(received);
        assert(resultRequests == 2);
    }
    credentials.remove();
    QDir(QStandardPaths::writableLocation(QStandardPaths::AppLocalDataLocation)).removeRecursively();
    QDir(QStandardPaths::writableLocation(QStandardPaths::AppConfigLocation)).removeRecursively();
    return 0;
}
