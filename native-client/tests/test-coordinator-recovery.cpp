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
#include <algorithm>
#include <cstring>

using namespace i4917::client;
using namespace longest_string::v1;

namespace {
QByteArray protobuf(const google::protobuf::MessageLite &message) {
    std::string encoded;
    assert(message.SerializeToString(&encoded));
    return QByteArray::fromStdString(encoded);
}

void respond(QTcpSocket *socket, const QByteArray &contentType, const QByteArray &body) {
    socket->write("HTTP/1.1 200 OK\r\nContent-Type: " + contentType + "\r\nContent-Length: " +
                  QByteArray::number(body.size()) + "\r\nConnection: close\r\n\r\n" + body);
    socket->disconnectFromHost();
}

class PartialBackend final : public SolverBackend {
public:
    explicit PartialBackend(i4917::CandidateRange range, uint64_t completed = 0) {
        progress_.range = range;
        progress_.completedCandidates = completed;
        progress_.outcomes.halted = completed;
    }
    QString name() const override { return QStringLiteral("Recovery fixture"); }
    const i4917::RangeProgress &progress() const override { return progress_; }
    void advance(uint64_t budget) override {
        const uint64_t count = std::min<uint64_t>(budget, progress_.range.suffixCount - progress_.completedCandidates);
        progress_.completedCandidates += count;
        progress_.outcomes.halted += count;
    }
    std::vector<uint8_t> checkpoint() const override {
        std::vector<uint8_t> encoded(sizeof(progress_.completedCandidates));
        std::memcpy(encoded.data(), &progress_.completedCandidates, encoded.size());
        return encoded;
    }
private:
    i4917::RangeProgress progress_;
};

CoordinatorDependencies dependencies() {
    CoordinatorDependencies result;
    result.createSolver = [](i4917::CandidateRange range) { return std::make_unique<PartialBackend>(range); };
    result.restoreSolver = [](const std::vector<uint8_t> &checkpoint) -> std::unique_ptr<SolverBackend> {
        if (checkpoint.size() != sizeof(uint64_t)) return {};
        uint64_t completed = 0;
        std::memcpy(&completed, checkpoint.data(), sizeof(completed));
        return std::make_unique<PartialBackend>(i4917::CandidateRange{0x0123456U, 0, i4917::kCandidateSuffixSize}, completed);
    };
    return result;
}
}

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("4917-recovery-%1").arg(QUuid::createUuid().toString(QUuid::WithoutBraces)));
    QCoreApplication::setApplicationName(QStringLiteral("native-recovery"));
    QStandardPaths::setTestModeEnabled(true);
    QTemporaryDir temporary;
    assert(temporary.isValid());
    qputenv("XDG_CONFIG_HOME", temporary.path().toUtf8());
    qputenv("XDG_DATA_HOME", temporary.path().toUtf8());
    CredentialStore credentials;
    QString error;
    assert(credentials.save({QStringLiteral("refresh"), QStringLiteral("recovery-account"),
                             QStringLiteral("recovery-device")}, &error));

    QTcpServer server;
    assert(server.listen(QHostAddress::LocalHost, 0));
    const auto identity = currentEvaluatorIdentity();
    int leaseRequests = 0;
    QString activeAccount = QStringLiteral("recovery-account");
    QString activeDevice = QStringLiteral("recovery-device");
    QObject::connect(&server, &QTcpServer::newConnection, &app, [&] {
        QTcpSocket *socket = server.nextPendingConnection();
        auto *buffer = new QByteArray;
        QObject::connect(socket, &QTcpSocket::readyRead, &app, [&, socket, buffer] {
            *buffer += socket->readAll();
            const qsizetype headerEnd = buffer->indexOf("\r\n\r\n");
            if (headerEnd < 0) return;
            const QByteArray headers = buffer->first(headerEnd);
            const qsizetype lengthAt = headers.toLower().indexOf("content-length: ");
            if (lengthAt < 0) return;
            const qsizetype valueStart = lengthAt + qsizetype(sizeof("content-length: ") - 1);
            const qsizetype valueEnd = headers.indexOf("\r\n", valueStart);
            bool validLength = false;
            const int contentLength = headers.mid(valueStart, valueEnd - valueStart).trimmed().toInt(&validLength);
            if (!validLength || buffer->size() < headerEnd + 4 + contentLength) return;
            const QByteArray requestLine = headers.first(headers.indexOf("\r\n"));
            if (requestLine.startsWith("POST /api/native/device-token ")) {
                const QJsonObject token{{QStringLiteral("accessToken"), QStringLiteral("recovery-access")},
                    {QStringLiteral("refreshToken"), QStringLiteral("recovery-refresh-rotated")},
                    {QStringLiteral("expiresIn"), 3600}, {QStringLiteral("accountId"), activeAccount},
                    {QStringLiteral("deviceId"), activeDevice}};
                respond(socket, "application/json", QJsonDocument(token).toJson(QJsonDocument::Compact));
            } else if (requestLine.startsWith("POST /api/v1/campaigns/longest-program-search-v1/leases ")) {
                ++leaseRequests;
                AssignedCandidateRange assignment;
                assignment.set_campaign_id("longest-program-search-v1");
                assignment.set_job_id(leaseRequests == 1 ? "recovery-job" : "second-account-job");
                assignment.set_prefix(leaseRequests == 1 ? "0123456" : "7654321");
                assignment.mutable_lease()->set_generation(4);
                assignment.mutable_lease()->set_token("recovery-lease");
                assignment.mutable_lease()->set_expires_at_ms(static_cast<uint64_t>(QDateTime::currentMSecsSinceEpoch() + 60 * 60 * 1000));
                assignment.mutable_evaluator()->set_semantics_revision(identity.semanticsRevision.toStdString());
                assignment.mutable_evaluator()->set_build_id(identity.buildId.toStdString());
                LeaseCandidateRangesResponse response;
                response.set_outcome(LEASE_OUTCOME_LEASED); *response.add_assignments() = assignment;
                respond(socket, "application/protobuf", protobuf(response));
            } else respond(socket, "text/plain", "unexpected request");
        });
        QObject::connect(socket, &QTcpSocket::disconnected, socket, [socket, buffer] { delete buffer; socket->deleteLater(); });
    });

    uint64_t firstProgress = 0;
    {
        CampaignCoordinator first(QUrl(QStringLiteral("http://127.0.0.1:%1").arg(server.serverPort())), nullptr, dependencies());
        QEventLoop loop;
        QTimer timeout; timeout.setSingleShot(true);
        QObject::connect(&timeout, &QTimer::timeout, &loop, &QEventLoop::quit);
        QObject::connect(&first, &CampaignCoordinator::statusChanged, &app, [&](const QJsonObject &status) {
            if (status.value(QStringLiteral("state")).toString() != QStringLiteral("searching")) return;
            firstProgress = status.value(QStringLiteral("completedCandidates")).toString().toULongLong();
            if (firstProgress > 0) { first.pause(); loop.quit(); }
        });
        assert(first.start(&error)); first.resume(); timeout.start(5000); loop.exec();
        assert(firstProgress > 0);
        assert(first.status().value(QStringLiteral("completedCandidates")).toString().toULongLong() == firstProgress);
    }

    {
        CampaignCoordinator restarted(QUrl(QStringLiteral("http://127.0.0.1:%1").arg(server.serverPort())), nullptr, dependencies());
        assert(restarted.start(&error));
        assert(restarted.status().value(QStringLiteral("completedCandidates")).toString().toULongLong() == firstProgress);
        QEventLoop loop;
        QTimer timeout; timeout.setSingleShot(true);
        QObject::connect(&timeout, &QTimer::timeout, &loop, &QEventLoop::quit);
        QObject::connect(&restarted, &CampaignCoordinator::statusChanged, &app, [&](const QJsonObject &status) {
            if (status.value(QStringLiteral("state")).toString() == QStringLiteral("searching")) {
                restarted.pause(); loop.quit();
            }
        });
        restarted.resume(); timeout.start(5000); loop.exec();
        assert(restarted.status().value(QStringLiteral("completedCandidates")).toString().toULongLong() == firstProgress);
    }
    assert(leaseRequests == 1);

    // Switching accounts must not restore the previous account's checkpoint.
    // Then switching back proves the original account's saved progress survived.
    const StoredCredential firstAccount{QStringLiteral("account-one-refresh"), QStringLiteral("recovery-account"),
                                        QStringLiteral("recovery-device")};
    const StoredCredential secondAccount{QStringLiteral("account-two-refresh"), QStringLiteral("second-account"),
                                         QStringLiteral("second-device")};
    assert(credentials.save(secondAccount, &error));
    activeAccount = secondAccount.accountId;
    activeDevice = secondAccount.deviceId;
    uint64_t secondAccountProgress = 0;
    {
        CampaignCoordinator otherAccount(QUrl(QStringLiteral("http://127.0.0.1:%1").arg(server.serverPort())),
                                         nullptr, dependencies());
        assert(otherAccount.start(&error));
        assert(otherAccount.status().value(QStringLiteral("completedCandidates")).toString().toULongLong() == 0);
        QEventLoop loop;
        QTimer timeout; timeout.setSingleShot(true);
        QObject::connect(&timeout, &QTimer::timeout, &loop, &QEventLoop::quit);
        QObject::connect(&otherAccount, &CampaignCoordinator::statusChanged, &app, [&](const QJsonObject &status) {
            if (status.value(QStringLiteral("state")).toString() != QStringLiteral("searching")) return;
            secondAccountProgress = status.value(QStringLiteral("completedCandidates")).toString().toULongLong();
            if (status.value(QStringLiteral("prefix")).toString() == QStringLiteral("7654321") && secondAccountProgress > 0) {
                otherAccount.pause();
                loop.quit();
            }
        });
        otherAccount.resume();
        timeout.start(5000);
        loop.exec();
        assert(otherAccount.status().value(QStringLiteral("prefix")).toString() == QStringLiteral("7654321"));
        assert(secondAccountProgress > 0);
    }
    assert(leaseRequests == 2);

    assert(credentials.save(firstAccount, &error));
    activeAccount = firstAccount.accountId;
    activeDevice = firstAccount.deviceId;
    {
        CampaignCoordinator originalAccount(QUrl(QStringLiteral("http://127.0.0.1:%1").arg(server.serverPort())),
                                            nullptr, dependencies());
        assert(originalAccount.start(&error));
        assert(originalAccount.status().value(QStringLiteral("completedCandidates")).toString().toULongLong() == firstProgress);
        assert(originalAccount.status().value(QStringLiteral("prefix")).toString() == QStringLiteral("0123456"));
    }
    credentials.remove();
    QDir(QStandardPaths::writableLocation(QStandardPaths::AppLocalDataLocation)).removeRecursively();
    QDir(QStandardPaths::writableLocation(QStandardPaths::AppConfigLocation)).removeRecursively();
    return 0;
}
