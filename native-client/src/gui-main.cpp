#include "4917-client/agent-ipc.hpp"
#include "4917-client/credential-store.hpp"
#include "4917-client/device-authorization.hpp"

#include <QApplication>
#include <QCheckBox>
#include <QDesktopServices>
#include <QDir>
#include <QFileInfo>
#include <QFont>
#include <QHBoxLayout>
#include <QIcon>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLabel>
#include <QLineEdit>
#include <QLocale>
#include <QMessageBox>
#include <QProgressBar>
#include <QPushButton>
#include <QStandardPaths>
#include <QSignalBlocker>
#include <QTimer>
#include <QThread>
#include <QVBoxLayout>
#include <QWidget>
#include <QProcess>

using namespace i4917::client;

namespace {
QString agentExecutablePath() {
    const QString applicationDirectory = QCoreApplication::applicationDirPath();
    const QStringList candidates{
        QDir(applicationDirectory).filePath(QStringLiteral("4917-agent")),
        QDir(applicationDirectory).filePath(QStringLiteral("../../../4917-agent")),
        QDir(applicationDirectory).filePath(QStringLiteral("../../../bin/4917-agent")),
    };
    for (const QString &candidate : candidates) {
        const QFileInfo executable(candidate);
        if (executable.isFile() && executable.isExecutable()) return executable.canonicalFilePath();
    }
    return QStandardPaths::findExecutable(QStringLiteral("4917-agent"));
}

QJsonObject agentStatus() {
    QJsonObject status;
    if (!sendAgentCommand(QStringLiteral("status"), &status, 700))
        return {{QStringLiteral("state"), QStringLiteral("offline")}, {QStringLiteral("detail"), QStringLiteral("Coordinator is not running.")}};
    return status;
}
void ensureCoordinator(const QUrl &serverUrl, QLabel *status) {
    QJsonObject response;
    StoredCredential credential;
    QString credentialError;
    if (!CredentialStore().load(&credential, &credentialError)) { status->setText(credentialError); return; }
    if (sendAgentCommand(QStringLiteral("status"), &response, 300) &&
        response.value(QStringLiteral("accountId")).toString() == credential.accountId) return;
    if (!response.isEmpty()) {
        QJsonObject ignored;
        sendAgentCommand(QStringLiteral("shutdown"), &ignored, 300);
        QThread::msleep(400);
    }
    const QString executable = agentExecutablePath();
    if (executable.isEmpty()) {
        status->setText(QStringLiteral("Signed in, but the 4917-agent coordinator executable could not be found."));
        return;
    }
    if (!QProcess::startDetached(executable,
                                 {QStringLiteral("daemon"), QStringLiteral("--server"), serverUrl.toString()})) {
        status->setText(QStringLiteral("Signed in, but could not start the background coordinator."));
    }
}
}

int main(int argc, char **argv) {
    QApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("4917"));
    QCoreApplication::setApplicationName(QStringLiteral("4917-agent"));
    const QIcon appIcon(QStringLiteral(":/brand/brand-mark.svg"));
    app.setWindowIcon(appIcon);
    QWidget window;
    window.setWindowTitle(QStringLiteral("4917 volunteer solver"));
    window.setWindowIcon(appIcon);
    window.resize(720, 620);
    auto *layout = new QVBoxLayout(&window);
    auto *heading = new QLabel(QStringLiteral("4917 native volunteer"));
    QFont headingFont = heading->font(); headingFont.setPointSize(22); headingFont.setBold(true); heading->setFont(headingFont);
    auto *brandRow = new QHBoxLayout;
    auto *brandMark = new QLabel;
    brandMark->setObjectName(QStringLiteral("brandMark"));
    brandMark->setAccessibleName(QStringLiteral("Program 4917 logo"));
    brandMark->setPixmap(appIcon.pixmap(48, 48));
    brandRow->addWidget(brandMark, 0, Qt::AlignVCenter);
    brandRow->addWidget(heading, 1, Qt::AlignVCenter);
    brandRow->addStretch(1);
    layout->addLayout(brandRow);
    layout->addWidget(new QLabel(QStringLiteral("The coordinator manages candidate ranges and submissions for this user account.")));

    auto *server = new QLineEdit(qEnvironmentVariable("P18_SERVER_URL"));
    server->setPlaceholderText(QStringLiteral("https://your-domain"));
    layout->addWidget(new QLabel(QStringLiteral("Website")));
    layout->addWidget(server);
    auto *login = new QPushButton(QStringLiteral("Sign in with website"));
    layout->addWidget(login);
    auto *identity = new QLabel;
    identity->setWordWrap(true);
    layout->addWidget(identity);

    auto *progress = new QProgressBar;
    progress->setRange(0, 1000);
    progress->setFormat(QStringLiteral("%p%"));
    layout->addWidget(progress);
    auto *status = new QLabel(QStringLiteral("Not signed in"));
    status->setWordWrap(true);
    layout->addWidget(status);
    auto *range = new QLabel(QStringLiteral("No active candidate range"));
    range->setWordWrap(true);
    layout->addWidget(range);

    auto *pauseOnBattery = new QCheckBox(QStringLiteral("Pause on battery power and resume when plugged in"));
    layout->addWidget(pauseOnBattery);
    auto *reducedResource = new QCheckBox(QStringLiteral("Reduce CPU use while a range is running"));
    layout->addWidget(reducedResource);

    auto *controls = new QHBoxLayout;
    auto *run = new QPushButton(QStringLiteral("Run"));
    auto *pause = new QPushButton(QStringLiteral("Pause"));
    auto *resume = new QPushButton(QStringLiteral("Resume"));
    auto *stop = new QPushButton(QStringLiteral("Stop"));
    controls->addWidget(run); controls->addWidget(pause); controls->addWidget(resume); controls->addWidget(stop);
    layout->addLayout(controls);
    auto *detail = new QLabel(QStringLiteral("No server receipt yet."));
    detail->setWordWrap(true);
    layout->addWidget(detail);
    layout->addStretch(1);

    const auto refresh = [status, range, identity, progress, detail, pauseOnBattery, reducedResource] {
        const QJsonObject current = agentStatus();
        const QSignalBlocker blocker(pauseOnBattery);
        const QSignalBlocker resourceBlocker(reducedResource);
        pauseOnBattery->setChecked(current.value(QStringLiteral("pauseOnBattery")).toBool());
        reducedResource->setChecked(current.value(QStringLiteral("reducedResourceMode")).toBool());
        const QString state = current.value(QStringLiteral("state")).toString(QStringLiteral("offline"));
        status->setText(QStringLiteral("%1 — %2").arg(state, current.value(QStringLiteral("detail")).toString()));
        const QString prefix = current.value(QStringLiteral("prefix")).toString();
        const double percent = current.value(QStringLiteral("percentage")).toDouble();
        progress->setValue(qBound(0, static_cast<int>(percent * 10.0), 1000));
        const double speed = current.value(QStringLiteral("candidatesPerSecond")).toDouble();
        const QString speedText = speed > 0 ? QStringLiteral("%1 candidates/s").arg(QLocale().toString(speed, 'f', 0)) : QStringLiteral("measuring speed");
        const QString eta = current.value(QStringLiteral("estimatedCompletion")).toString();
        const QString started = current.value(QStringLiteral("startedAt")).toString();
        const qint64 elapsed = current.value(QStringLiteral("elapsedSeconds")).toInteger();
        range->setText(prefix.isEmpty() ? QStringLiteral("No active candidate range") :
            QStringLiteral("Prefix %1 · %2% · %3 checked · %4\nStarted %5 · elapsed %6s · ETA %7 · lease expires %8")
              .arg(prefix).arg(percent, 0, 'f', 2).arg(current.value(QStringLiteral("completedCandidates")).toString())
              .arg(speedText, started, QString::number(elapsed), eta.isEmpty() ? QStringLiteral("estimating") : eta,
                   current.value(QStringLiteral("leaseExpiresAt")).toString()));
        const QString backend = current.value(QStringLiteral("solverBackend")).toString(QStringLiteral("not active"));
        identity->setText(QStringLiteral("Solver: %1 · evaluator build %2")
            .arg(backend, current.value(QStringLiteral("evaluatorBuildId")).toString(QStringLiteral("not assigned"))));
        const QString receipt = current.value(QStringLiteral("lastReceipt")).toString();
        detail->setText(receipt.isEmpty() ? QStringLiteral("No server receipt recorded yet.") : QStringLiteral("Latest server receipt: %1").arg(receipt));
    };
    QTimer poll; poll.setInterval(1000);
    QObject::connect(&poll, &QTimer::timeout, &window, refresh);
    poll.start();
    QObject::connect(login, &QPushButton::clicked, &window, [&, login, status] {
        auto *flow = new DeviceAuthorizationFlow(QUrl(server->text()), {}, &window);
        login->setEnabled(false);
        QObject::connect(flow, &DeviceAuthorizationFlow::verificationRequired, &window, [status](const QUrl &url, const QString &code) {
            status->setText(QStringLiteral("Waiting for approval. Enter code %1 in the browser.").arg(code));
            QDesktopServices::openUrl(url);
            QMessageBox::information(nullptr, QStringLiteral("Approve this device"),
                QStringLiteral("Open %1 and enter:\n\n%2").arg(url.toString(), code));
        });
        QObject::connect(flow, &DeviceAuthorizationFlow::authorized, &window, [&, status](const QString &accountId) {
            status->setText(QStringLiteral("Signed in as %1. Starting the per-user coordinator.").arg(accountId));
            ensureCoordinator(QUrl(server->text()), status);
            QTimer::singleShot(350, &window, refresh);
        });
        QObject::connect(flow, &DeviceAuthorizationFlow::failed, status, &QLabel::setText);
        QObject::connect(flow, &DeviceAuthorizationFlow::finished, login, [login, flow] { login->setEnabled(true); flow->deleteLater(); });
        flow->begin(QStringLiteral("4917 desktop client"));
    });
    QObject::connect(run, &QPushButton::clicked, &window, [status] {
        QJsonObject response;
        if (!sendAgentCommand(QStringLiteral("run"), &response)) status->setText(QStringLiteral("Sign in first. The coordinator is not running."));
    });
    QObject::connect(pause, &QPushButton::clicked, &window, [] { QJsonObject response; sendAgentCommand(QStringLiteral("pause"), &response); });
    QObject::connect(resume, &QPushButton::clicked, &window, [] { QJsonObject response; sendAgentCommand(QStringLiteral("resume"), &response); });
    QObject::connect(stop, &QPushButton::clicked, &window, [] { QJsonObject response; sendAgentCommand(QStringLiteral("stop"), &response); });
    QObject::connect(pauseOnBattery, &QCheckBox::toggled, &window, [](bool enabled) {
        QJsonObject response;
        sendAgentCommand(enabled ? QStringLiteral("pause-on-battery") : QStringLiteral("allow-battery"), &response);
    });
    QObject::connect(reducedResource, &QCheckBox::toggled, &window, [](bool enabled) {
        QJsonObject response;
        sendAgentCommand(enabled ? QStringLiteral("reduced-resource") : QStringLiteral("full-speed"), &response);
    });

    StoredCredential credential;
    QString credentialError;
    if (CredentialStore().load(&credential, &credentialError)) {
        status->setText(QStringLiteral("Signed in as account %1.").arg(credential.accountId));
        ensureCoordinator(QUrl(server->text()), status);
    } else if (!credentialError.isEmpty()) status->setText(credentialError);
    refresh();
    window.show();
    return app.exec();
}
