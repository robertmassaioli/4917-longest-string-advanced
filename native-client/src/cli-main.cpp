#include "4917-client/credential-store.hpp"
#include "4917-client/device-authorization.hpp"
#include "4917-client/coordinator.hpp"
#include "4917-client/agent-ipc.hpp"
#include "4917-client/native-auth-session.hpp"

#include <QCoreApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QHostInfo>
#include <QProcess>
#include <QSysInfo>
#include <QTextStream>
#include <QTimer>
#include <QThread>

#include <csignal>

using namespace i4917::client;

namespace { volatile std::sig_atomic_t interrupted = 0; void handleSignal(int) { interrupted = 1; } }

namespace {
QUrl serverUrlFromEnvironment() { return QUrl(qEnvironmentVariable("P18_SERVER_URL")); }
QUrl serverUrlFromArguments(const QStringList &args) {
    QUrl base = serverUrlFromEnvironment();
    const int index = args.indexOf(QStringLiteral("--server"));
    if (index >= 0 && index + 1 < args.size()) base = QUrl(args[index + 1]);
    return base;
}
bool openInBrowser(const QUrl &url) {
#ifdef Q_OS_MACOS
    return QProcess::startDetached(QStringLiteral("open"), {url.toString()});
#elif defined(Q_OS_WIN)
    return QProcess::startDetached(QStringLiteral("cmd"), {QStringLiteral("/c"), QStringLiteral("start"), QString(), url.toString()});
#else
    return QProcess::startDetached(QStringLiteral("xdg-open"), {url.toString()});
#endif
}
}

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("4917"));
    QCoreApplication::setApplicationName(QStringLiteral("4917-agent"));
    const QStringList args = app.arguments();
    const int loginIndex = args.indexOf(QStringLiteral("login"));
    CredentialStore store;
    if (args.size() > 1 && args[1] == QStringLiteral("daemon")) {
        const QUrl base = serverUrlFromArguments(args);
        if (base.isEmpty() || !base.isValid()) { QTextStream(stderr) << "Set P18_SERVER_URL or pass --server URL." << Qt::endl; return 2; }
        AgentIpcServer daemon(base);
        QString error;
        if (!daemon.start(&error)) { QTextStream(stderr) << error << Qt::endl; return 1; }
        std::signal(SIGINT, handleSignal); std::signal(SIGTERM, handleSignal);
        QTimer signalPoll;
        QObject::connect(&signalPoll, &QTimer::timeout, &app, [&app] { if (interrupted) app.quit(); });
        signalPoll.start(100);
        return app.exec();
    }
    if (args.size() > 1 && args[1] == QStringLiteral("identity")) {
        const auto identity = currentEvaluatorIdentity();
        QTextStream(stdout) << QJsonDocument(QJsonObject{{QStringLiteral("semanticsRevision"), identity.semanticsRevision},
          {QStringLiteral("buildId"), identity.buildId}, {QStringLiteral("backend"), QStringLiteral("C++ CPU")},
          {QStringLiteral("platform"), QSysInfo::productType() + QStringLiteral("-") + QSysInfo::currentCpuArchitecture()}})
          .toJson(QJsonDocument::Compact) << Qt::endl;
        return identity.buildId.isEmpty() ? 1 : 0;
    }
    if (args.size() > 1 && args[1] == QStringLiteral("run")) {
        const QUrl base = serverUrlFromArguments(args);
        if (!base.isValid() || base.isEmpty()) { QTextStream(stderr) << "Set P18_SERVER_URL or pass --server URL." << Qt::endl; return 2; }
        QJsonObject response;
        bool connected = sendAgentCommand(QStringLiteral("status"), &response);
        if (connected) {
            StoredCredential currentCredential;
            QString credentialError;
            if (!store.load(&currentCredential, &credentialError)) {
                QTextStream(stderr) << (credentialError.isEmpty() ? QStringLiteral("Sign in before starting the native solver.") : credentialError) << Qt::endl;
                return 1;
            }
            if (response.value(QStringLiteral("accountId")).toString() != currentCredential.accountId) {
                QJsonObject ignored;
                sendAgentCommand(QStringLiteral("shutdown"), &ignored, 300);
                QThread::msleep(400);
                connected = false;
            }
        }
        if (!connected) {
            if (!QProcess::startDetached(QCoreApplication::applicationFilePath(), {QStringLiteral("daemon"), QStringLiteral("--server"), base.toString()})) {
                QTextStream(stderr) << "Could not start the per-user coordinator." << Qt::endl; return 1;
            }
            connected = false;
            for (int attempt = 0; attempt < 100 && !connected; ++attempt) {
                QThread::msleep(100);
                connected = sendAgentCommand(QStringLiteral("status"), &response, 200);
            }
            if (!connected) { QTextStream(stderr) << "Coordinator did not start. Check `4917-agent daemon` diagnostics." << Qt::endl; return 1; }
        }
        if (!sendAgentCommand(QStringLiteral("run"), &response)) { QTextStream(stderr) << "Could not control the per-user coordinator." << Qt::endl; return 1; }
        const bool json = args.contains(QStringLiteral("--json"));
        const bool foreground = !args.contains(QStringLiteral("--detach"));
        QTextStream(stdout) << QJsonDocument(response).toJson(QJsonDocument::Compact) << Qt::endl;
        if (!foreground || json) return 0;
        std::signal(SIGINT, handleSignal); std::signal(SIGTERM, handleSignal);
        QTimer poll; poll.setInterval(1000);
        QObject::connect(&poll, &QTimer::timeout, &app, [&app] {
            if (interrupted) { QJsonObject ignored; sendAgentCommand(QStringLiteral("pause"), &ignored); app.quit(); return; }
            QJsonObject status;
            if (sendAgentCommand(QStringLiteral("status"), &status)) QTextStream(stdout) << QJsonDocument(status).toJson(QJsonDocument::Compact) << Qt::endl;
        });
        poll.start();
        return app.exec();
    }
    if (args.size() > 1 && (args[1] == QStringLiteral("pause") || args[1] == QStringLiteral("resume") ||
        args[1] == QStringLiteral("stop") || args[1] == QStringLiteral("pause-on-battery") ||
        args[1] == QStringLiteral("allow-battery") || args[1] == QStringLiteral("reduced-resource") ||
        args[1] == QStringLiteral("full-speed"))) {
        QJsonObject response;
        if (!sendAgentCommand(args[1], &response)) { QTextStream(stderr) << "Coordinator is not running. Start it with `4917-agent run`." << Qt::endl; return 1; }
        QTextStream(stdout) << QJsonDocument(response).toJson(QJsonDocument::Compact) << Qt::endl; return 0;
    }
    if (loginIndex < 0) {
        QString error;
        StoredCredential credential;
        if (args.size() > 1 && args[1] == QStringLiteral("status")) {
            QJsonObject agentStatus;
            if (sendAgentCommand(QStringLiteral("status"), &agentStatus, 500)) {
                StoredCredential currentCredential;
                QString credentialError;
                if (store.load(&currentCredential, &credentialError) && agentStatus.value(QStringLiteral("accountId")).toString() != currentCredential.accountId) {
                    QTextStream(stderr) << "A coordinator for another account is running. Stop it before switching accounts." << Qt::endl; return 1;
                }
                if (args.contains(QStringLiteral("--json"))) QTextStream(stdout) << QJsonDocument(agentStatus).toJson(QJsonDocument::Compact) << Qt::endl;
                else QTextStream(stdout) << "Coordinator: " << agentStatus.value(QStringLiteral("state")).toString() << " — " << agentStatus.value(QStringLiteral("detail")).toString() << Qt::endl;
                return 0;
            }
            if (!store.load(&credential, &error)) {
                if (!error.isEmpty()) { QTextStream(stderr) << error << Qt::endl; return 1; }
                if (args.contains(QStringLiteral("--json"))) { QTextStream(stdout) << "{\"state\":\"signed-out\"}" << Qt::endl; return 0; }
                QTextStream(stdout) << "Not signed in." << Qt::endl; return 0;
            }
            if (args.contains(QStringLiteral("--json"))) {
                QTextStream(stdout) << QJsonDocument(QJsonObject{{QStringLiteral("state"), QStringLiteral("stopped")},
                    {QStringLiteral("accountId"), credential.accountId}}).toJson(QJsonDocument::Compact) << Qt::endl;
                return 0;
            }
            QTextStream(stdout) << "Saved credentials for account: " << credential.accountId << Qt::endl
                                << "Device ID: " << credential.deviceId << Qt::endl;
            return 0;
        }
        if (args.size() > 1 && args[1] == QStringLiteral("logout")) {
            const QUrl base = serverUrlFromArguments(args);
            if (!base.isValid() || base.isEmpty()) { QTextStream(stderr) << "Set P18_SERVER_URL so logout can revoke this device with the website." << Qt::endl; return 2; }
            StoredCredential saved;
            QString credentialError;
            if (!store.load(&saved, &credentialError)) {
                if (!credentialError.isEmpty()) { QTextStream(stderr) << credentialError << Qt::endl; return 1; }
                QTextStream(stdout) << "No saved device credential." << Qt::endl; return 0;
            }
            QJsonObject ignored;
            sendAgentCommand(QStringLiteral("shutdown"), &ignored, 500);
            NativeAuthSession auth(base, store);
            int result = 0;
            QObject::connect(&auth, &NativeAuthSession::loggedOut, &app, &QCoreApplication::quit);
            QObject::connect(&auth, &NativeAuthSession::failed, &app, [&app, &result](const QString &message) {
                QTextStream(stderr) << message << Qt::endl; result = 1; app.quit();
            });
            auth.logout();
            app.exec();
            return result;
        }
        QTextStream(stderr) << "Usage: 4917-agent login [--no-browser] [--server URL] | identity | run [--server URL] [--json] [--detach] | daemon [--server URL] | status [--json] | pause | resume | stop | pause-on-battery | allow-battery | reduced-resource | full-speed | logout" << Qt::endl;
        return 2;
    }
    const QUrl base = serverUrlFromArguments(args);
    if (!base.isValid() || base.isEmpty()) {
        QTextStream(stderr) << "Set P18_SERVER_URL or pass --server https://your-domain." << Qt::endl;
        return 2;
    }
    const bool noBrowser = args.contains(QStringLiteral("--no-browser"));
    DeviceAuthorizationFlow flow(base, store);
    int exitCode = 0;
    QObject::connect(&flow, &DeviceAuthorizationFlow::verificationRequired, &app, [noBrowser](const QUrl &url, const QString &code) {
        QTextStream(stdout) << "Open " << url.toString() << Qt::endl << "Enter code: " << code << Qt::endl;
        if (!noBrowser && !openInBrowser(url)) QTextStream(stderr) << "Could not open a browser; use the URL above." << Qt::endl;
    });
    QObject::connect(&flow, &DeviceAuthorizationFlow::authorized, &app, [](const QString &accountId) {
        QTextStream(stdout) << "Signed in as account " << accountId << Qt::endl;
    });
    QObject::connect(&flow, &DeviceAuthorizationFlow::failed, &app, [&exitCode](const QString &message) {
        QTextStream(stderr) << message << Qt::endl; exitCode = 1;
    });
    QObject::connect(&flow, &DeviceAuthorizationFlow::finished, &app, &QCoreApplication::quit);
    flow.begin(QStringLiteral("4917-agent on %1").arg(QHostInfo::localHostName()));
    app.exec();
    return exitCode;
}
