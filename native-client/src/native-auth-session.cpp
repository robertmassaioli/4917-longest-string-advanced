#include "4917-client/native-auth-session.hpp"

#include <QJsonDocument>
#include <QJsonObject>
#include <QNetworkReply>
#include <QNetworkRequest>

namespace i4917::client {

NativeAuthSession::NativeAuthSession(QUrl serverBaseUrl, CredentialStore store, QObject *parent)
    : QObject(parent), baseUrl_(std::move(serverBaseUrl)), store_(std::move(store)) {}

QUrl NativeAuthSession::endpoint(const QString &path) const {
    QUrl url = baseUrl_;
    QString basePath = url.path();
    if (!basePath.endsWith(QLatin1Char('/'))) basePath += QLatin1Char('/');
    url.setPath(basePath + path);
    return url;
}

void NativeAuthSession::refreshAccessToken() {
    StoredCredential credential;
    QString error;
    if (!store_.load(&credential, &error)) {
        emit failed(error.isEmpty() ? QStringLiteral("Sign in before requesting a campaign access token.") : error);
        return;
    }
    if (!expectedAccountId_.isEmpty() && credential.accountId != expectedAccountId_) {
        emit failed(QStringLiteral("The saved sign-in belongs to a different account than the running coordinator. Stop it and sign in again."));
        return;
    }
    QNetworkRequest request(endpoint(QStringLiteral("api/native/device-token")));
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
    const QByteArray body = QJsonDocument(QJsonObject{{QStringLiteral("grantType"), QStringLiteral("refresh_token")},
        {QStringLiteral("refreshToken"), credential.refreshToken}}).toJson(QJsonDocument::Compact);
    QNetworkReply *reply = network_.post(request, body);
    connect(reply, &QNetworkReply::finished, this, [this, reply, credential] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QJsonObject response = QJsonDocument::fromJson(reply->readAll()).object();
        reply->deleteLater();
        if (status < 200 || status >= 300) { emit failed(QStringLiteral("Native sign-in expired or was revoked. Sign in again (HTTP %1). ").arg(status)); return; }
        if (response.value(QStringLiteral("accountId")).toString() != credential.accountId ||
            response.value(QStringLiteral("deviceId")).toString() != credential.deviceId) {
            emit failed(QStringLiteral("The refreshed credential belongs to a different account or device; it was not saved."));
            return;
        }
        StoredCredential rotated{response.value(QStringLiteral("refreshToken")).toString(), credential.accountId, credential.deviceId};
        QString saveError;
        if (!store_.save(rotated, &saveError)) {
            emit failed(saveError);
            return;
        }
        const QString accessToken = response.value(QStringLiteral("accessToken")).toString();
        const int expiresIn = response.value(QStringLiteral("expiresIn")).toInt();
        if (accessToken.isEmpty() || expiresIn < 1) { emit failed(QStringLiteral("The server returned an invalid access token.")); return; }
        emit accessTokenReady(accessToken, expiresIn);
    });
}

void NativeAuthSession::logout() {
    StoredCredential credential;
    QString error;
    if (!store_.load(&credential, &error)) {
        if (store_.remove(&error)) emit loggedOut(); else emit failed(error);
        return;
    }
    QNetworkRequest request(endpoint(QStringLiteral("api/native/device-revoke")));
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
    const QByteArray body = QJsonDocument(QJsonObject{{QStringLiteral("refreshToken"), credential.refreshToken}}).toJson(QJsonDocument::Compact);
    QNetworkReply *reply = network_.post(request, body);
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        reply->deleteLater();
        if (status < 200 || status >= 300) { emit failed(QStringLiteral("Could not revoke this device online. The local credential was kept so you can retry.")); return; }
        QString error;
        if (!store_.remove(&error)) { emit failed(error); return; }
        emit loggedOut();
    });
}

} // namespace i4917::client
