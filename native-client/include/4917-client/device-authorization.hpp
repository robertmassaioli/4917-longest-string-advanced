#pragma once

#include "4917-client/credential-store.hpp"

#include <QObject>
#include <QDateTime>
#include <QNetworkAccessManager>
#include <QTimer>
#include <QUrl>

namespace i4917::client {

class DeviceAuthorizationFlow : public QObject {
    Q_OBJECT
public:
    explicit DeviceAuthorizationFlow(QUrl serverBaseUrl, CredentialStore store = {}, QObject *parent = nullptr);
    void begin(const QString &deviceName);
    void cancel();

signals:
    void verificationRequired(const QUrl &url, const QString &userCode);
    void authorized(const QString &accountId);
    void failed(const QString &message);
    void finished();

private:
    void requestDeviceCode();
    void pollToken();
    void handlePollResponse(const QByteArray &body, int statusCode);
    QUrl endpoint(const QString &path) const;

    QUrl baseUrl_;
    CredentialStore store_;
    QNetworkAccessManager network_;
    QTimer pollTimer_;
    QString deviceCode_;
    QDateTime expiresAt_;
    int pollIntervalSeconds_ = 5;
    bool cancelled_ = false;
};

} // namespace i4917::client
