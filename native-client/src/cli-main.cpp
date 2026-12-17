#include "4917-client/credential-store.hpp"
#include "4917-client/device-authorization.hpp"

#include <QCoreApplication>
#include <QHostInfo>
#include <QProcess>
#include <QTextStream>

using namespace i4917::client;

namespace {
QUrl serverUrlFromEnvironment() { return QUrl(qEnvironmentVariable("P18_SERVER_URL")); }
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
    if (loginIndex < 0) {
        QString error;
        StoredCredential credential;
        if (args.size() > 1 && args[1] == QStringLiteral("status")) {
            if (!store.load(&credential, &error)) {
                if (!error.isEmpty()) { QTextStream(stderr) << error << Qt::endl; return 1; }
                QTextStream(stdout) << "Not signed in." << Qt::endl; return 0;
            }
            QTextStream(stdout) << "Saved credentials for account: " << credential.accountId << Qt::endl
                                << "Device ID: " << credential.deviceId << Qt::endl;
            return 0;
        }
        if (args.size() > 1 && args[1] == QStringLiteral("logout")) {
            if (!store.remove(&error)) { QTextStream(stderr) << error << Qt::endl; return 1; }
            QTextStream(stdout) << "Removed the local device credential." << Qt::endl; return 0;
        }
        QTextStream(stderr) << "Usage: 4917-agent login [--no-browser] [--server URL] | status | logout" << Qt::endl;
        return 2;
    }
    QUrl base = serverUrlFromEnvironment();
    const int serverIndex = args.indexOf(QStringLiteral("--server"));
    if (serverIndex >= 0 && serverIndex + 1 < args.size()) base = QUrl(args[serverIndex + 1]);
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
