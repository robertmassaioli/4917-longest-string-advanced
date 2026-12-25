#include "4917-client/coordinator.hpp"

#include "runs.pb.h"
#include "4917-client/system-power.hpp"

#include <QDir>
#include <QFile>
#include <QFileDevice>
#include <QStandardPaths>
#include <QSettings>
#include <QTimeZone>
#include <QUuid>

#include <sqlite3.h>
#include <algorithm>
#include <cstring>
#include <exception>
#include <limits>
#include <vector>

namespace i4917::client {
using namespace longest_string::v1;

namespace {
void bindText(sqlite3_stmt *statement, int index, const QString &value) {
    const QByteArray bytes = value.toUtf8();
    sqlite3_bind_text(statement, index, bytes.constData(), static_cast<int>(bytes.size()), SQLITE_TRANSIENT);
}
void bindBlob(sqlite3_stmt *statement, int index, const QByteArray &value) {
    if (value.isEmpty()) sqlite3_bind_null(statement, index);
    else sqlite3_bind_blob(statement, index, value.constData(), static_cast<int>(value.size()), SQLITE_TRANSIENT);
}
}

namespace {
class SqliteCoordinatorStore final : public CoordinatorStore {
public:
    sqlite3 *db = nullptr;
    QString path;
    std::function<qint64()> nowMs;
    explicit SqliteCoordinatorStore(std::function<qint64()> clock) : nowMs(std::move(clock)) {}
    ~SqliteCoordinatorStore() override { if (db) sqlite3_close(db); }

    bool open(QString *error) override {
        const QString directory = QStandardPaths::writableLocation(QStandardPaths::AppLocalDataLocation);
        if (!QDir().mkpath(directory) || !QFile::setPermissions(directory,
          QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner)) {
            if (error) *error = QStringLiteral("Could not create a private native work directory.");
            return false;
        }
        path = QDir(directory).filePath(QStringLiteral("coordinator.sqlite"));
        if (sqlite3_open_v2(path.toUtf8().constData(), &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nullptr) != SQLITE_OK) {
            if (error) *error = db ? QString::fromUtf8(sqlite3_errmsg(db)) : QStringLiteral("Could not open coordinator database.");
            return false;
        }
        sqlite3_exec(db, "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;", nullptr, nullptr, nullptr);
        QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner);
        const char *schema = "CREATE TABLE IF NOT EXISTS campaign_work (account_id TEXT NOT NULL,campaign_id TEXT NOT NULL,"
          "request_id TEXT NOT NULL DEFAULT '',job_id TEXT NOT NULL DEFAULT '',lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,"
          "assignment BLOB,checkpoint BLOB,result BLOB,submission_id TEXT NOT NULL DEFAULT '',phase TEXT NOT NULL,"
          "started_at_ms INTEGER NOT NULL DEFAULT 0,updated_at_ms INTEGER NOT NULL,PRIMARY KEY(account_id,campaign_id));"
          "CREATE TABLE IF NOT EXISTS campaign_receipts (account_id TEXT NOT NULL,campaign_id TEXT NOT NULL,job_id TEXT NOT NULL,"
          "submission_id TEXT NOT NULL,receipt BLOB NOT NULL,received_at_ms INTEGER NOT NULL,PRIMARY KEY(account_id,submission_id));";
        if (sqlite3_exec(db, schema, nullptr, nullptr, nullptr) != SQLITE_OK) {
            if (error) *error = QString::fromUtf8(sqlite3_errmsg(db)); return false;
        }
        // Existing local databases are migrated in place from early client builds.
        sqlite3_exec(db, "ALTER TABLE campaign_work ADD COLUMN started_at_ms INTEGER NOT NULL DEFAULT 0", nullptr, nullptr, nullptr);
        return true;
    }

    bool save(const QString &accountId, const QString &campaignId, const QString &requestId,
              const QString &jobId, qint64 expiresAt, const QByteArray &assignment,
              const QByteArray &checkpoint, const QByteArray &result,
              const QString &submissionId, const QString &phase, qint64 startedAt) override {
        static constexpr const char *sql = "INSERT INTO campaign_work(account_id,campaign_id,request_id,job_id,lease_expires_at_ms,assignment,checkpoint,result,submission_id,phase,started_at_ms,updated_at_ms)"
          "VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,campaign_id) DO UPDATE SET request_id=excluded.request_id,job_id=excluded.job_id,"
          "lease_expires_at_ms=excluded.lease_expires_at_ms,assignment=excluded.assignment,checkpoint=excluded.checkpoint,result=excluded.result,"
          "submission_id=excluded.submission_id,phase=excluded.phase,started_at_ms=CASE WHEN excluded.started_at_ms=0 THEN campaign_work.started_at_ms ELSE excluded.started_at_ms END,updated_at_ms=excluded.updated_at_ms";
        sqlite3_stmt *statement = nullptr;
        if (sqlite3_prepare_v2(db, sql, -1, &statement, nullptr) != SQLITE_OK) return false;
        i4917::client::bindText(statement, 1, accountId); i4917::client::bindText(statement, 2, campaignId); i4917::client::bindText(statement, 3, requestId); i4917::client::bindText(statement, 4, jobId);
        sqlite3_bind_int64(statement, 5, expiresAt); i4917::client::bindBlob(statement, 6, assignment); i4917::client::bindBlob(statement, 7, checkpoint); i4917::client::bindBlob(statement, 8, result);
        i4917::client::bindText(statement, 9, submissionId); i4917::client::bindText(statement, 10, phase); sqlite3_bind_int64(statement, 11, startedAt); sqlite3_bind_int64(statement, 12, nowMs());
        const bool okay = sqlite3_step(statement) == SQLITE_DONE;
        sqlite3_finalize(statement);
        return okay;
    }

    bool load(const QString &accountId, const QString &campaignId, CoordinatorWork *work, bool *found, QString *error = nullptr) override {
        sqlite3_stmt *statement = nullptr;
        if (sqlite3_prepare_v2(db, "SELECT request_id,job_id,submission_id,phase,lease_expires_at_ms,assignment,checkpoint,result,started_at_ms FROM campaign_work WHERE account_id=? AND campaign_id=?", -1, &statement, nullptr) != SQLITE_OK) {
            if (error) *error = QString::fromUtf8(sqlite3_errmsg(db));
            return false;
        }
        const QByteArray a = accountId.toUtf8(), c = campaignId.toUtf8();
        sqlite3_bind_text(statement, 1, a.constData(), static_cast<int>(a.size()), SQLITE_TRANSIENT); sqlite3_bind_text(statement, 2, c.constData(), static_cast<int>(c.size()), SQLITE_TRANSIENT);
        const int step = sqlite3_step(statement);
        if (step == SQLITE_DONE) { sqlite3_finalize(statement); if (found) *found = false; return true; }
        if (step != SQLITE_ROW) { if (error) *error = QString::fromUtf8(sqlite3_errmsg(db)); sqlite3_finalize(statement); return false; }
        if (found) *found = true;
        work->requestId = QString::fromUtf8(reinterpret_cast<const char *>(sqlite3_column_text(statement, 0)));
        work->jobId = QString::fromUtf8(reinterpret_cast<const char *>(sqlite3_column_text(statement, 1)));
        work->submissionId = QString::fromUtf8(reinterpret_cast<const char *>(sqlite3_column_text(statement, 2)));
        work->phase = QString::fromUtf8(reinterpret_cast<const char *>(sqlite3_column_text(statement, 3)));
        work->expiresAt = sqlite3_column_int64(statement, 4);
        work->startedAt = sqlite3_column_int64(statement, 8);
        const auto blob = [&](int column) { const auto *bytes = static_cast<const char *>(sqlite3_column_blob(statement, column)); const int size = sqlite3_column_bytes(statement, column); return bytes && size > 0 ? QByteArray(bytes, size) : QByteArray{}; };
        work->assignment = blob(5); work->checkpoint = blob(6); work->result = blob(7);
        sqlite3_finalize(statement);
        return true;
    }

    bool recordReceipt(const QString &accountId, const QString &campaignId, const QString &jobId,
                       const QString &submissionId, const QByteArray &receipt) override {
        if (sqlite3_exec(db, "BEGIN IMMEDIATE", nullptr, nullptr, nullptr) != SQLITE_OK) return false;
        sqlite3_stmt *insert = nullptr;
        bool okay = sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO campaign_receipts(account_id,campaign_id,job_id,submission_id,receipt,received_at_ms) VALUES(?,?,?,?,?,?)", -1, &insert, nullptr) == SQLITE_OK;
        if (okay) {
            i4917::client::bindText(insert, 1, accountId); i4917::client::bindText(insert, 2, campaignId); i4917::client::bindText(insert, 3, jobId); i4917::client::bindText(insert, 4, submissionId);
            sqlite3_bind_blob(insert, 5, receipt.constData(), static_cast<int>(receipt.size()), SQLITE_TRANSIENT);
            sqlite3_bind_int64(insert, 6, nowMs());
            okay = sqlite3_step(insert) == SQLITE_DONE;
        }
        if (insert) sqlite3_finalize(insert);
        sqlite3_stmt *remove = nullptr;
        if (okay) okay = sqlite3_prepare_v2(db, "DELETE FROM campaign_work WHERE account_id=? AND campaign_id=?", -1, &remove, nullptr) == SQLITE_OK;
        if (okay) {
            const QByteArray a = accountId.toUtf8(), c = campaignId.toUtf8();
            sqlite3_bind_text(remove, 1, a.constData(), static_cast<int>(a.size()), SQLITE_TRANSIENT); sqlite3_bind_text(remove, 2, c.constData(), static_cast<int>(c.size()), SQLITE_TRANSIENT);
            okay = sqlite3_step(remove) == SQLITE_DONE;
        }
        if (remove) sqlite3_finalize(remove);
        const int transactionResult = sqlite3_exec(db, okay ? "COMMIT" : "ROLLBACK", nullptr, nullptr, nullptr);
        if (okay && transactionResult != SQLITE_OK) {
            sqlite3_exec(db, "ROLLBACK", nullptr, nullptr, nullptr);
            return false;
        }
        return okay;
    }

    bool latestReceipt(const QString &accountId, const QString &campaignId, QString *jobId, QByteArray *receipt) override {
        sqlite3_stmt *statement = nullptr;
        if (sqlite3_prepare_v2(db, "SELECT job_id,receipt FROM campaign_receipts WHERE account_id=? AND campaign_id=? ORDER BY received_at_ms DESC LIMIT 1", -1, &statement, nullptr) != SQLITE_OK) return false;
        const QByteArray a = accountId.toUtf8(), c = campaignId.toUtf8();
        sqlite3_bind_text(statement, 1, a.constData(), static_cast<int>(a.size()), SQLITE_TRANSIENT); sqlite3_bind_text(statement, 2, c.constData(), static_cast<int>(c.size()), SQLITE_TRANSIENT);
        if (sqlite3_step(statement) != SQLITE_ROW) { sqlite3_finalize(statement); return false; }
        *jobId = QString::fromUtf8(reinterpret_cast<const char *>(sqlite3_column_text(statement, 0)));
        const auto *bytes = static_cast<const char *>(sqlite3_column_blob(statement, 1));
        const int size = sqlite3_column_bytes(statement, 1);
        *receipt = bytes && size > 0 ? QByteArray(bytes, size) : QByteArray{};
        sqlite3_finalize(statement);
        return true;
    }

    bool clear(const QString &accountId, const QString &campaignId) override {
        sqlite3_stmt *statement = nullptr;
        if (sqlite3_prepare_v2(db, "DELETE FROM campaign_work WHERE account_id=? AND campaign_id=?", -1, &statement, nullptr) != SQLITE_OK) return false;
        const QByteArray a = accountId.toUtf8(), c = campaignId.toUtf8();
        sqlite3_bind_text(statement, 1, a.constData(), static_cast<int>(a.size()), SQLITE_TRANSIENT); sqlite3_bind_text(statement, 2, c.constData(), static_cast<int>(c.size()), SQLITE_TRANSIENT);
        const bool okay = sqlite3_step(statement) == SQLITE_DONE; sqlite3_finalize(statement); return okay;
    }
};
} // namespace

CampaignCoordinator::CampaignCoordinator(QUrl serverBaseUrl, QObject *parent,
                                         CoordinatorDependencies dependencies)
    : QObject(parent), serverBaseUrl_(std::move(serverBaseUrl)), auth_(serverBaseUrl_),
      dependencies_(std::move(dependencies)) {
    if (!dependencies_.nowMs) dependencies_.nowMs = [] { return QDateTime::currentMSecsSinceEpoch(); };
    if (!dependencies_.createApiClient) {
        dependencies_.createApiClient = [](QUrl url, QObject *owner) { return new CampaignApiClient(std::move(url), owner); };
    }
    api_ = dependencies_.createApiClient(serverBaseUrl_, this);
    if (!api_) api_ = new CampaignApiClient(serverBaseUrl_, this);
    if (!dependencies_.createStore) {
        dependencies_.createStore = [](std::function<qint64()> clock) {
            return std::make_unique<SqliteCoordinatorStore>(std::move(clock));
        };
    }
    store_ = dependencies_.createStore(dependencies_.nowMs);
    if (!store_) store_ = std::make_unique<SqliteCoordinatorStore>(dependencies_.nowMs);
    if (!dependencies_.createSolver) {
        dependencies_.createSolver = [](i4917::CandidateRange range) { return createNativeSolver(range); };
    }
    if (!dependencies_.restoreSolver) {
        dependencies_.restoreSolver = [](const std::vector<uint8_t> &checkpoint) -> std::unique_ptr<SolverBackend> {
            return restoreNativeSolver(checkpoint);
        };
    }
    if (!dependencies_.isOnBatteryPower) dependencies_.isOnBatteryPower = [] { return isOnBatteryPower(); };
    QSettings settings;
    pauseOnBattery_ = settings.value(QStringLiteral("pauseOnBattery"), false).toBool();
    reducedResourceMode_ = settings.value(QStringLiteral("reducedResourceMode"), false).toBool();
    solverTimer_.setInterval(reducedResourceMode_ ? 40 : 0);
    connect(&solverTimer_, &QTimer::timeout, this, &CampaignCoordinator::solveChunk);
    retryTimer_.setSingleShot(true);
    connect(&retryTimer_, &QTimer::timeout, this, &CampaignCoordinator::leaseOrResume);
    batteryTimer_.setInterval(2'000);
    connect(&batteryTimer_, &QTimer::timeout, this, [this] {
        if (!pauseOnBattery_) {
            if (pausedByBattery_ && !dependencies_.isOnBatteryPower()) {
                pausedByBattery_ = false;
                resume();
            }
            return;
        }
        if (dependencies_.isOnBatteryPower() && running_) {
            running_ = false;
            solverTimer_.stop(); retryTimer_.stop();
            pausedByBattery_ = true;
            updateStatus(QStringLiteral("battery-paused"), QStringLiteral("Paused because this device is on battery power."));
        } else if (!dependencies_.isOnBatteryPower() && pausedByBattery_) {
            pausedByBattery_ = false;
            resume();
        }
    });
    connect(&auth_, &NativeAuthSession::accessTokenReady, this, [this](const QString &token, int expiresIn) {
        accessToken_ = token;
        refreshTimer_.start(qMax(30, expiresIn - 60) * 1000);
        leaseOrResume();
    });
    connect(&auth_, &NativeAuthSession::failed, this, [this](const QString &message) { updateStatus(QStringLiteral("authentication-error"), message); });
    connect(&refreshTimer_, &QTimer::timeout, &auth_, &NativeAuthSession::refreshAccessToken);
    connect(api_, &CampaignApiClient::assignmentReceived, this, &CampaignCoordinator::onAssignment);
    connect(api_, &CampaignApiClient::waitingForWork, this, [this] {
        updateStatus(QStringLiteral("waiting"), QStringLiteral("No candidate range is ready yet."));
        if (running_) retryTimer_.start(3'000);
    });
    connect(api_, &CampaignApiClient::campaignExhausted, this, [this] { updateStatus(QStringLiteral("exhausted"), QStringLiteral("The campaign has no more ranges.")); });
    connect(api_, &CampaignApiClient::resultReceived, this, [this](const QByteArray &receipt) {
        if (!store_->recordReceipt(accountId_, campaignId_, activeJobId_, submissionId_, receipt)) {
            updateStatus(QStringLiteral("storage-error"), QStringLiteral("The server receipt arrived, but could not be saved locally; the original submission remains available to retry."));
            return;
        }
        SubmissionReceipt receiptMessage;
        lastReceipt_ = receiptMessage.ParseFromArray(receipt.constData(), static_cast<int>(receipt.size()))
            ? QStringLiteral("Received %1 · submission %2 · job %3")
                .arg(QDateTime::fromMSecsSinceEpoch(static_cast<qint64>(receiptMessage.received_at_ms()), QTimeZone::utc()).toLocalTime().toString(Qt::ISODate),
                     QString::fromStdString(receiptMessage.submission_id()), QString::fromStdString(receiptMessage.job_id()))
            : QStringLiteral("Server receipt saved.");
        clearAssignment(false);
        updateStatus(QStringLiteral("received"), QStringLiteral("The server returned a receipt for this range."));
        if (running_) retryTimer_.start(200);
    });
    connect(api_, &CampaignApiClient::requestFailed, this, [this](const QString &message, int code) {
        updateStatus(code >= 400 && code < 500 ? QStringLiteral("error") : QStringLiteral("retrying"), message);
        if (code >= 400 && code < 500) { running_ = false; solverTimer_.stop(); retryTimer_.stop(); }
        else if (running_) retryTimer_.start(3'000);
    });
}

CampaignCoordinator::~CampaignCoordinator() = default;

bool CampaignCoordinator::start(QString *error) {
    if (!store_->open(error)) return false;
    StoredCredential credential;
    CredentialStore credentialStore;
    if (!credentialStore.load(&credential, error)) {
        if (error && error->isEmpty()) *error = QStringLiteral("Sign in before starting the native solver.");
        return false;
    }
    accountId_ = credential.accountId;
    auth_.setExpectedAccountId(accountId_);
    running_ = false;
    if (!restoreCheckpoint(error)) return false;
    batteryTimer_.start();
    return true;
}

void CampaignCoordinator::requestAccessToken() { auth_.refreshAccessToken(); }

void CampaignCoordinator::leaseOrResume() {
    if (!running_ || accessToken_.isEmpty()) return;
    CoordinatorWork work;
    bool hasSavedWork = false;
    QString storageError;
    if (!store_->load(accountId_, campaignId_, &work, &hasSavedWork, &storageError)) {
        updateStatus(QStringLiteral("storage-error"), QStringLiteral("Could not read the saved assignment safely: %1").arg(storageError));
        running_ = false; return;
    }
    if (hasSavedWork) {
        if (!work.result.isEmpty() && work.phase == QStringLiteral("outbox")) {
            assignmentBytes_ = work.assignment; resultBytes_ = work.result; submissionId_ = work.submissionId;
            submitOutbox(); return;
        }
        if (solver_ && work.phase == QStringLiteral("working")) { solverTimer_.start(); updateStatus(QStringLiteral("searching")); return; }
        if (!work.assignment.isEmpty()) { updateStatus(QStringLiteral("stale"), QStringLiteral("A saved assignment could not be resumed. It remains recorded locally.")); running_ = false; return; }
        requestId_ = work.requestId;
    }
    if (requestId_.isEmpty()) requestId_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
    QString error;
    if (!store_->save(accountId_, campaignId_, requestId_, {}, 0, {}, {}, {}, {}, QStringLiteral("leasing"), 0)) {
        updateStatus(QStringLiteral("error"), QStringLiteral("Could not save the lease request before sending it.")); running_ = false; return;
    }
    const auto identity = currentEvaluatorIdentity();
    if (identity.buildId.isEmpty()) { updateStatus(QStringLiteral("error"), QStringLiteral("Could not identify this client executable.")); running_ = false; return; }
    api_->requestLease(accessToken_, campaignId_, requestId_, identity);
    updateStatus(QStringLiteral("requesting"), QStringLiteral("Requesting one certified candidate range."));
}

void CampaignCoordinator::onAssignment(const QByteArray &serializedAssignment) {
    AssignedCandidateRange assignment;
    if (!assignment.ParseFromArray(serializedAssignment.constData(), static_cast<int>(serializedAssignment.size())) ||
        assignment.campaign_id() != campaignId_.toStdString()) {
        updateStatus(QStringLiteral("error"), QStringLiteral("The server returned an invalid campaign assignment.")); running_ = false; return;
    }
    const auto identity = currentEvaluatorIdentity();
    if (assignment.evaluator().semantics_revision() != identity.semanticsRevision.toStdString() ||
        assignment.evaluator().build_id() != identity.buildId.toStdString()) {
        updateStatus(QStringLiteral("error"), QStringLiteral("The assignment names a different evaluator binary.")); running_ = false; return;
    }
    bool prefixOk = false;
    const QString prefixText = QString::fromStdString(assignment.prefix());
    const uint32_t prefix = prefixText.toUInt(&prefixOk, 16);
    const bool canonicalPrefix = prefixText.size() == 7 && std::all_of(prefixText.cbegin(), prefixText.cend(), [](QChar c) {
        return (c >= QLatin1Char('0') && c <= QLatin1Char('9')) || (c >= QLatin1Char('a') && c <= QLatin1Char('f'));
    });
    if (!prefixOk || !canonicalPrefix || assignment.job_id().empty() || assignment.lease().generation() == 0 ||
        assignment.lease().token().empty() || assignment.lease().expires_at_ms() <= static_cast<uint64_t>(nowMs()) ||
        assignment.lease().expires_at_ms() > static_cast<uint64_t>(std::numeric_limits<qint64>::max())) {
        updateStatus(QStringLiteral("error"), QStringLiteral("The server returned an invalid or expired candidate range lease.")); running_ = false; return;
    }
    assignmentBytes_ = serializedAssignment;
    activeJobId_ = QString::fromStdString(assignment.job_id());
    evaluatorBuildId_ = QString::fromStdString(assignment.evaluator().build_id());
    currentPrefix_ = QString::fromStdString(assignment.prefix());
    leaseExpiresAt_ = QDateTime::fromMSecsSinceEpoch(static_cast<qint64>(assignment.lease().expires_at_ms()), QTimeZone::utc());
    startedAt_ = QDateTime::fromMSecsSinceEpoch(nowMs(), QTimeZone::utc());
    solver_ = dependencies_.createSolver(i4917::CandidateRange{prefix, 0, i4917::kCandidateSuffixSize});
    if (!solver_) { updateStatus(QStringLiteral("error"), QStringLiteral("No compatible native solver backend is available.")); running_ = false; return; }
    requestId_.clear();
    if (!persistCheckpoint()) { updateStatus(QStringLiteral("error"), QStringLiteral("Could not persist the assignment checkpoint.")); running_ = false; return; }
    progressClock_.start(); lastProgressMs_ = 0; lastProgressCandidates_ = 0; candidatesPerSecond_ = 0;
    updateStatus(QStringLiteral("searching"));
    if (running_) solverTimer_.start();
}

void CampaignCoordinator::solveChunk() {
    if (!running_ || !solver_) { solverTimer_.stop(); return; }
    if (QDateTime::fromMSecsSinceEpoch(nowMs(), QTimeZone::utc()) >= leaseExpiresAt_) {
        solverTimer_.stop(); running_ = false; updateStatus(QStringLiteral("lease-expired"), QStringLiteral("This assignment expired before the range completed. It will not be submitted.")); return;
    }
    solver_->advance(solver_->preferredBatchSize());
    const auto &progress = solver_->progress();
    const qint64 now = progressClock_.elapsed();
    const qint64 elapsed = now - lastProgressMs_;
    if (elapsed >= 1'000) {
        const uint64_t delta = progress.completedCandidates - lastProgressCandidates_;
        candidatesPerSecond_ = static_cast<double>(delta) * 1000.0 / static_cast<double>(elapsed);
        lastProgressMs_ = now; lastProgressCandidates_ = progress.completedCandidates;
    }
    if (!persistCheckpoint()) { solverTimer_.stop(); running_ = false; updateStatus(QStringLiteral("storage-error"), QStringLiteral("Could not save search progress; work has paused.")); return; }
    updateStatus(progress.complete ? QStringLiteral("completed-locally") : QStringLiteral("searching"));
    if (progress.complete) prepareSubmission();
}

void CampaignCoordinator::prepareSubmission() {
    if (!solver_ || solver_->progress().outcomes.errors != 0 ||
        solver_->progress().completedCandidates != i4917::kCandidateSuffixSize) {
        solverTimer_.stop(); running_ = false; updateStatus(QStringLiteral("invalid-result"), QStringLiteral("The full candidate range did not complete canonically.")); return;
    }
    AssignedCandidateRange assignment;
    if (!assignment.ParseFromArray(assignmentBytes_.constData(), static_cast<int>(assignmentBytes_.size()))) {
        solverTimer_.stop(); running_ = false; updateStatus(QStringLiteral("invalid-result"), QStringLiteral("Saved assignment could not be decoded.")); return;
    }
    const auto result = canonicalRangeResult(assignment, solver_->progress());
    std::string bytes;
    if (!result.SerializeToString(&bytes)) { solverTimer_.stop(); running_ = false; updateStatus(QStringLiteral("invalid-result"), QStringLiteral("Could not encode canonical range results.")); return; }
    resultBytes_ = QByteArray::fromStdString(bytes);
    submissionId_ = QUuid::createUuid().toString(QUuid::WithoutBraces);
    if (!persistCheckpoint()) { solverTimer_.stop(); running_ = false; updateStatus(QStringLiteral("storage-error"), QStringLiteral("Could not save the completed result before upload.")); return; }
    solverTimer_.stop();
    updateStatus(QStringLiteral("uploading"));
    submitOutbox();
}

void CampaignCoordinator::submitOutbox() {
    if (!running_ || accessToken_.isEmpty() || assignmentBytes_.isEmpty() || resultBytes_.isEmpty()) return;
    api_->submitResult(accessToken_, assignmentBytes_, resultBytes_, submissionId_);
    updateStatus(QStringLiteral("uploading"));
}

bool CampaignCoordinator::persistCheckpoint() {
    QByteArray checkpoint;
    if (solver_) {
        const auto bytes = solver_->checkpoint();
        checkpoint = QByteArray(reinterpret_cast<const char *>(bytes.data()), static_cast<qsizetype>(bytes.size()));
    }
    return store_->save(accountId_, campaignId_, requestId_, activeJobId_, leaseExpiresAt_.toMSecsSinceEpoch(),
      assignmentBytes_, checkpoint, resultBytes_, submissionId_, resultBytes_.isEmpty() ? (assignmentBytes_.isEmpty() ? QStringLiteral("leasing") : QStringLiteral("working")) : QStringLiteral("outbox"), startedAt_.toMSecsSinceEpoch());
}

bool CampaignCoordinator::restoreCheckpoint(QString *error) {
    CoordinatorWork work;
    bool hasSavedWork = false;
    QString receiptJob;
    QByteArray receiptBytes;
    if (store_->latestReceipt(accountId_, campaignId_, &receiptJob, &receiptBytes)) {
        activeJobId_ = receiptJob;
        SubmissionReceipt receiptMessage;
        lastReceipt_ = receiptMessage.ParseFromArray(receiptBytes.constData(), static_cast<int>(receiptBytes.size()))
            ? QStringLiteral("Received %1 · submission %2 · job %3")
                .arg(QDateTime::fromMSecsSinceEpoch(static_cast<qint64>(receiptMessage.received_at_ms()), QTimeZone::utc()).toLocalTime().toString(Qt::ISODate),
                     QString::fromStdString(receiptMessage.submission_id()), QString::fromStdString(receiptMessage.job_id()))
            : QStringLiteral("Server receipt saved.");
    }
    if (!store_->load(accountId_, campaignId_, &work, &hasSavedWork, error)) return false;
    if (!hasSavedWork) return true;
    requestId_ = work.requestId; assignmentBytes_ = work.assignment; resultBytes_ = work.result;
    submissionId_ = work.submissionId; activeJobId_ = work.jobId;
    if (!work.assignment.isEmpty()) {
        if (work.expiresAt <= nowMs()) {
            if (error) *error = QStringLiteral("Saved candidate range lease expired; this result cannot be submitted as new work.");
            return false;
        }
        if (work.phase == QStringLiteral("outbox")) return true;
        if (work.checkpoint.isEmpty()) { if (error) *error = QStringLiteral("Saved assignment has no checkpoint."); return false; }
        std::vector<uint8_t> bytes(static_cast<size_t>(work.checkpoint.size()));
        std::memcpy(bytes.data(), work.checkpoint.constData(), bytes.size());
        try { solver_ = dependencies_.restoreSolver(bytes); }
        catch (const std::exception &) { if (error) *error = QStringLiteral("Saved search checkpoint is invalid; the assignment was not resumed."); return false; }
        if (!solver_) { if (error) *error = QStringLiteral("No compatible backend can restore the saved assignment checkpoint."); return false; }
        AssignedCandidateRange assignment;
        if (!assignment.ParseFromArray(work.assignment.constData(), static_cast<int>(work.assignment.size()))) {
            if (error) *error = QStringLiteral("Saved assignment is invalid."); return false;
        }
        if (assignment.job_id().empty() || assignment.lease().generation() == 0 || assignment.lease().token().empty() ||
            assignment.lease().expires_at_ms() != static_cast<uint64_t>(work.expiresAt)) {
            if (error) *error = QStringLiteral("Saved assignment lease metadata is incomplete or does not match the checkpoint.");
            return false;
        }
        currentPrefix_ = QString::fromStdString(assignment.prefix());
        evaluatorBuildId_ = QString::fromStdString(assignment.evaluator().build_id());
        startedAt_ = work.startedAt > 0 ? QDateTime::fromMSecsSinceEpoch(work.startedAt, QTimeZone::utc()) : QDateTime{};
        progressClock_.start(); lastProgressMs_ = 0;
        lastProgressCandidates_ = solver_->progress().completedCandidates; candidatesPerSecond_ = 0;
        leaseExpiresAt_ = QDateTime::fromMSecsSinceEpoch(work.expiresAt, QTimeZone::utc());
        const auto identity = currentEvaluatorIdentity();
        if (assignment.evaluator().build_id() != identity.buildId.toStdString() ||
            assignment.evaluator().semantics_revision() != identity.semanticsRevision.toStdString()) {
            if (error) *error = QStringLiteral("Saved assignment belongs to a different evaluator build."); return false;
        }
        bool prefixOk = false;
        const uint32_t prefix = QString::fromStdString(assignment.prefix()).toUInt(&prefixOk, 16);
        const auto &range = solver_->progress().range;
        if (!prefixOk || assignment.prefix().size() != 7 || range.prefix != prefix || range.suffixStart != 0 ||
            range.suffixCount != i4917::kCandidateSuffixSize || solver_->progress().completedCandidates > i4917::kCandidateSuffixSize) {
            if (error) *error = QStringLiteral("Saved checkpoint does not match the assigned seven-nibble prefix and full suffix range.");
            solver_.reset();
            return false;
        }
    }
    return true;
}

void CampaignCoordinator::clearAssignment(bool removeStoredWork) {
    solverTimer_.stop(); solver_.reset(); assignmentBytes_.clear(); resultBytes_.clear(); submissionId_.clear();
    currentPrefix_.clear(); activeJobId_.clear(); leaseExpiresAt_ = {};
    if (removeStoredWork) store_->clear(accountId_, campaignId_);
}

void CampaignCoordinator::pause() { pausedByBattery_ = false; running_ = false; solverTimer_.stop(); retryTimer_.stop(); updateStatus(QStringLiteral("paused")); }
void CampaignCoordinator::resume() {
    if (running_) return;
    if (pauseOnBattery_ && dependencies_.isOnBatteryPower()) {
        pausedByBattery_ = true;
        updateStatus(QStringLiteral("battery-paused"), QStringLiteral("Waiting for external power before resuming the search."));
        return;
    }
    pausedByBattery_ = false;
    running_ = true;
    if (accessToken_.isEmpty()) requestAccessToken(); else leaseOrResume();
}
void CampaignCoordinator::stop() { pause(); updateStatus(QStringLiteral("stopped")); }

void CampaignCoordinator::setPauseOnBattery(bool enabled) {
    pauseOnBattery_ = enabled;
    QSettings settings;
    settings.setValue(QStringLiteral("pauseOnBattery"), enabled);
    settings.sync();
    if (enabled && running_ && dependencies_.isOnBatteryPower()) {
        running_ = false;
        solverTimer_.stop(); retryTimer_.stop();
        pausedByBattery_ = true;
        updateStatus(QStringLiteral("battery-paused"), QStringLiteral("Paused because this device is on battery power."));
    } else {
        updateStatus(state_);
    }
}

void CampaignCoordinator::setReducedResourceMode(bool enabled) {
    reducedResourceMode_ = enabled;
    solverTimer_.setInterval(enabled ? 40 : 0);
    QSettings settings;
    settings.setValue(QStringLiteral("reducedResourceMode"), enabled);
    settings.sync();
    updateStatus(state_);
}

void CampaignCoordinator::updateStatus(QString state, QString detail) {
    state_ = std::move(state); detail_ = std::move(detail); emit statusChanged(status());
}

QJsonObject CampaignCoordinator::status() const {
    const auto completed = solver_ ? solver_->progress().completedCandidates : 0;
    QJsonObject object{{QStringLiteral("state"), state_}, {QStringLiteral("detail"), detail_},
      {QStringLiteral("campaignId"), campaignId_}, {QStringLiteral("jobId"), activeJobId_},
      {QStringLiteral("accountId"), accountId_},
      {QStringLiteral("prefix"), currentPrefix_}, {QStringLiteral("completedCandidates"), QString::number(completed)},
      {QStringLiteral("solverBackend"), solver_ ? solver_->name() : QString()},
      {QStringLiteral("evaluatorBuildId"), evaluatorBuildId_},
      {QStringLiteral("pauseOnBattery"), pauseOnBattery_},
      {QStringLiteral("reducedResourceMode"), reducedResourceMode_},
      {QStringLiteral("rangeCandidates"), QString::number(i4917::kCandidateSuffixSize)},
      {QStringLiteral("candidatesPerSecond"), candidatesPerSecond_}, {QStringLiteral("leaseExpiresAt"), leaseExpiresAt_.toString(Qt::ISODate)},
      {QStringLiteral("startedAt"), startedAt_.isValid() ? startedAt_.toLocalTime().toString(Qt::ISODate) : QString()},
      {QStringLiteral("lastReceipt"), lastReceipt_}};
    const double percentage = solver_ ? static_cast<double>(completed) * 100.0 / static_cast<double>(i4917::kCandidateSuffixSize) : 0.0;
    object.insert(QStringLiteral("percentage"), percentage);
    if (solver_ && candidatesPerSecond_ > 0.0) {
        const double seconds = static_cast<double>(i4917::kCandidateSuffixSize - completed) / candidatesPerSecond_;
        object.insert(QStringLiteral("estimatedSecondsRemaining"), seconds);
        object.insert(QStringLiteral("estimatedCompletion"), QDateTime::fromMSecsSinceEpoch(nowMs(), QTimeZone::utc()).addMSecs(static_cast<qint64>(seconds * 1000.0)).toLocalTime().toString(Qt::ISODate));
    }
    if (startedAt_.isValid()) object.insert(QStringLiteral("elapsedSeconds"), startedAt_.secsTo(QDateTime::fromMSecsSinceEpoch(nowMs(), QTimeZone::utc())));
    return object;
}

qint64 CampaignCoordinator::nowMs() const { return dependencies_.nowMs(); }

} // namespace i4917::client
