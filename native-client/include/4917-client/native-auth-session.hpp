#pragma once

#include "4917-client/credential-store.hpp"

#include <QObject>
#include <QNetworkAccessManager>
#include <QUrl>

namespace i4917::client {

class NativeAuthSession : public QObject {
    Q_OBJECT
public:
    explicit NativeAuthSession(QUrl serverBaseUrl, CredentialStore store = {}, QObject *parent = nullptr);
    void setExpectedAccountId(QString accountId) { expectedAccountId_ = std::move(accountId); }
    void refreshAccessToken();
    void logout();

signals:
    void accessTokenReady(const QString &accessToken, int expiresIn);
    void loggedOut();
    void failed(const QString &message);

private:
    QUrl endpoint(const QString &path) const;
    QUrl baseUrl_;
    CredentialStore store_;
    QNetworkAccessManager network_;
    QString expectedAccountId_;
};

} // namespace i4917::client
