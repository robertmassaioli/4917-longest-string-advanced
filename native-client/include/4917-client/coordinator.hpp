#pragma once

#include "4917-client/campaign-api.hpp"
#include "4917-client/native-auth-session.hpp"
#include "4917-client/solver-backend.hpp"

#include <QJsonObject>
#include <QDateTime>
#include <QElapsedTimer>
#include <QObject>
#include <QTimer>

#include <memory>
#include <functional>
#include <vector>

namespace i4917::client {

struct CoordinatorWork {
    QString requestId, jobId, submissionId, phase;
    qint64 expiresAt = 0, startedAt = 0;
    QByteArray assignment, checkpoint, result;
};

class CoordinatorStore {
public:
    virtual ~CoordinatorStore() = default;
    virtual bool open(QString *error) = 0;
    virtual bool save(const QString &accountId, const QString &campaignId, const QString &requestId,
                      const QString &jobId, qint64 expiresAt, const QByteArray &assignment,
                      const QByteArray &checkpoint, const QByteArray &result,
                      const QString &submissionId, const QString &phase, qint64 startedAt) = 0;
    virtual bool load(const QString &accountId, const QString &campaignId, CoordinatorWork *work,
                      bool *found, QString *error = nullptr) = 0;
    virtual bool recordReceipt(const QString &accountId, const QString &campaignId, const QString &jobId,
                               const QString &submissionId, const QByteArray &receipt) = 0;
    virtual bool latestReceipt(const QString &accountId, const QString &campaignId,
                               QString *jobId, QByteArray *receipt) = 0;
    virtual bool clear(const QString &accountId, const QString &campaignId) = 0;
};

struct CoordinatorDependencies {
    std::function<std::unique_ptr<SolverBackend>(i4917::CandidateRange)> createSolver;
    std::function<std::unique_ptr<SolverBackend>(const std::vector<uint8_t> &)> restoreSolver;
    std::function<CampaignApiClient *(QUrl, QObject *)> createApiClient;
    std::function<std::unique_ptr<CoordinatorStore>(std::function<qint64()>)> createStore;
    std::function<qint64()> nowMs;
    std::function<bool()> isOnBatteryPower;
};

class CampaignCoordinator : public QObject {
    Q_OBJECT
public:
    explicit CampaignCoordinator(QUrl serverBaseUrl, QObject *parent = nullptr,
                                 CoordinatorDependencies dependencies = {});
    ~CampaignCoordinator() override;

    bool start(QString *error = nullptr);
    void pause();
    void resume();
    void stop();
    void setPauseOnBattery(bool enabled);
    void setReducedResourceMode(bool enabled);
    QJsonObject status() const;

signals:
    void statusChanged(const QJsonObject &status);

private:
    void requestAccessToken();
    qint64 nowMs() const;
    void leaseOrResume();
    void onAssignment(const QByteArray &serializedAssignment);
    void solveChunk();
    void prepareSubmission();
    void submitOutbox();
    void updateStatus(QString state, QString detail = {});
    bool persistCheckpoint();
    bool restoreCheckpoint(QString *error);
    void clearAssignment(bool removeStoredWork = true);

    QUrl serverBaseUrl_;
    NativeAuthSession auth_;
    CampaignApiClient *api_ = nullptr;
    QTimer solverTimer_;
    QTimer retryTimer_;
    QTimer refreshTimer_;
    QTimer batteryTimer_;
    std::unique_ptr<CoordinatorStore> store_;
    QString campaignId_ = QStringLiteral("longest-program-search-v1");
    QString accountId_;
    QString accessToken_;
    QString state_ = QStringLiteral("stopped");
    QString detail_;
    QString currentPrefix_;
    QString requestId_;
    QString activeJobId_;
    QString submissionId_;
    QString evaluatorBuildId_;
    QString lastReceipt_;
    QByteArray assignmentBytes_;
    QByteArray resultBytes_;
    QDateTime leaseExpiresAt_;
    QDateTime startedAt_;
    QElapsedTimer progressClock_;
    std::unique_ptr<SolverBackend> solver_;
    qint64 lastProgressMs_ = 0;
    uint64_t lastProgressCandidates_ = 0;
    double candidatesPerSecond_ = 0.0;
    bool running_ = false;
    CoordinatorDependencies dependencies_;
    bool pauseOnBattery_ = false;
    bool reducedResourceMode_ = false;
    bool pausedByBattery_ = false;
};

} // namespace i4917::client
