#pragma once

#include <QObject>
#include <QJsonObject>
#include <QLocalServer>
#include <QLocalSocket>
#include <QUrl>

#include <memory>

namespace i4917::client {
class CampaignCoordinator;

QString agentSocketName();
bool sendAgentCommand(const QString &command, QJsonObject *response, int timeoutMs = 3000);

class AgentIpcServer : public QObject {
    Q_OBJECT
public:
    explicit AgentIpcServer(QUrl serverUrl, QObject *parent = nullptr);
    bool start(QString *error = nullptr);

private:
    void handleClient(QLocalSocket *socket);
    QUrl serverUrl_;
    QLocalServer server_;
    std::unique_ptr<CampaignCoordinator> coordinator_;
};
}
