#include "4917-client/agent-ipc.hpp"

#include "4917-client/coordinator.hpp"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QFileDevice>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>

namespace i4917::client {

QString agentSocketName() {
    const QString directory = QStandardPaths::writableLocation(QStandardPaths::AppLocalDataLocation);
    const QByteArray digest = QCryptographicHash::hash(QFile::encodeName(directory), QCryptographicHash::Sha256).toHex().left(20);
    return QStringLiteral("4917-agent-%1").arg(QString::fromLatin1(digest));
}

bool sendAgentCommand(const QString &command, QJsonObject *response, int timeoutMs) {
    QLocalSocket socket;
    socket.connectToServer(agentSocketName(), QIODevice::ReadWrite);
    if (!socket.waitForConnected(timeoutMs)) return false;
    socket.write(QJsonDocument(QJsonObject{{QStringLiteral("command"), command}}).toJson(QJsonDocument::Compact) + '\n');
    if (!socket.waitForBytesWritten(timeoutMs) || !socket.waitForReadyRead(timeoutMs)) return false;
    QByteArray bytes = socket.readLine();
    if (bytes.isEmpty()) bytes = socket.readAll();
    const QJsonDocument document = QJsonDocument::fromJson(bytes);
    if (!document.isObject()) return false;
    if (response) *response = document.object();
    return true;
}

AgentIpcServer::AgentIpcServer(QUrl serverUrl, QObject *parent)
    : QObject(parent), serverUrl_(std::move(serverUrl)), coordinator_(std::make_unique<CampaignCoordinator>(serverUrl_)) {
    server_.setSocketOptions(QLocalServer::UserAccessOption);
    connect(&server_, &QLocalServer::newConnection, this, [this] {
        while (server_.hasPendingConnections()) handleClient(server_.nextPendingConnection());
    });
}

bool AgentIpcServer::start(QString *error) {
    const QString directory = QStandardPaths::writableLocation(QStandardPaths::AppLocalDataLocation);
    if (!QDir().mkpath(directory) || !QFile::setPermissions(directory, QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner)) {
        if (error) *error = QStringLiteral("Could not create a private coordinator directory.");
        return false;
    }
    if (!server_.listen(agentSocketName())) {
        if (error) *error = QStringLiteral("The per-user coordinator is already running or its local socket is unavailable: %1").arg(server_.errorString());
        return false;
    }
    QString startError;
    if (!coordinator_->start(&startError)) {
        server_.close();
        if (error) *error = startError;
        return false;
    }
    QFile::setPermissions(server_.fullServerName(), QFileDevice::ReadOwner | QFileDevice::WriteOwner);
    return true;
}

void AgentIpcServer::handleClient(QLocalSocket *socket) {
    connect(socket, &QLocalSocket::readyRead, this, [this, socket] {
        while (socket->canReadLine()) {
            const QJsonObject request = QJsonDocument::fromJson(socket->readLine()).object();
            const QString command = request.value(QStringLiteral("command")).toString();
            QJsonObject response;
            if (command == QStringLiteral("status")) response = coordinator_->status();
            else if (command == QStringLiteral("pause")) { coordinator_->pause(); response = coordinator_->status(); }
            else if (command == QStringLiteral("resume") || command == QStringLiteral("run")) { coordinator_->resume(); response = coordinator_->status(); }
            else if (command == QStringLiteral("stop")) { coordinator_->stop(); response = coordinator_->status(); }
            else if (command == QStringLiteral("pause-on-battery")) { coordinator_->setPauseOnBattery(true); response = coordinator_->status(); }
            else if (command == QStringLiteral("allow-battery")) { coordinator_->setPauseOnBattery(false); response = coordinator_->status(); }
            else if (command == QStringLiteral("reduced-resource")) { coordinator_->setReducedResourceMode(true); response = coordinator_->status(); }
            else if (command == QStringLiteral("full-speed")) { coordinator_->setReducedResourceMode(false); response = coordinator_->status(); }
            else if (command == QStringLiteral("shutdown")) { coordinator_->pause(); response = QJsonObject{{QStringLiteral("state"), QStringLiteral("shutting-down")}}; QCoreApplication::quit(); }
            else response = QJsonObject{{QStringLiteral("error"), QStringLiteral("Unknown coordinator command.")}};
            socket->write(QJsonDocument(response).toJson(QJsonDocument::Compact) + '\n');
            socket->flush();
        }
    });
    connect(socket, &QLocalSocket::disconnected, socket, &QObject::deleteLater);
}

}
