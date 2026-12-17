#include "4917-client/device-authorization.hpp"

#include <QJsonDocument>
#include <QJsonObject>
#include <QNetworkReply>

namespace i4917::client {
namespace {
QString jsonString(const QJsonObject &object, const QString &key) { return object.value(key).toString(); }
}

DeviceAuthorizationFlow::DeviceAuthorizationFlow(QUrl serverBaseUrl, CredentialStore store, QObject *parent)
    : QObject(parent), baseUrl_(std::move(serverBaseUrl)), store_(std::move(store)) {
    pollTimer_.setSingleShot(true);
    connect(&pollTimer_, &QTimer::timeout, this, &DeviceAuthorizationFlow::pollToken);
}

QUrl DeviceAuthorizationFlow::endpoint(const QString &path) const {
    QUrl url = baseUrl_;
    QString basePath = url.path();
    if (!basePath.endsWith(QLatin1Char('/'))) basePath += QLatin1Char('/');
    url.setPath(basePath + path);
    return url;
}

void DeviceAuthorizationFlow::begin(const QString &deviceName) {
    cancelled_ = false;
    if (!baseUrl_.isValid() || (baseUrl_.scheme() != QStringLiteral("https") && baseUrl_.host() != QStringLiteral("127.0.0.1") &&
        baseUrl_.host() != QStringLiteral("localhost"))) {
        emit failed(QStringLiteral("The server URL must use HTTPS (HTTP is allowed only on loopback for development)."));
        emit finished(); return;
    }
    QNetworkRequest request(endpoint(QStringLiteral("api/native/device-authorization")));
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
    const QByteArray body = QJsonDocument(QJsonObject{{QStringLiteral("deviceName"), deviceName}}).toJson(QJsonDocument::Compact);
    QNetworkReply *reply = network_.post(request, body);
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray body = reply->readAll(); reply->deleteLater();
        if (status < 200 || status >= 300) { emit failed(QStringLiteral("Could not start device sign-in (HTTP %1). ").arg(status)); emit finished(); return; }
        const QJsonObject response = QJsonDocument::fromJson(body).object();
        deviceCode_ = jsonString(response, QStringLiteral("deviceCode"));
        const QString verificationPath = jsonString(response, QStringLiteral("verificationPath"));
        const QString userCode = jsonString(response, QStringLiteral("userCode"));
        const int interval = response.value(QStringLiteral("interval")).toInt(5);
        const int expiresIn = response.value(QStringLiteral("expiresIn")).toInt(900);
        if (deviceCode_.isEmpty() || verificationPath.isEmpty() || userCode.isEmpty() || interval < 1 || expiresIn < 1) {
            emit failed(QStringLiteral("The server returned an invalid device authorization response.")); emit finished(); return;
        }
        pollIntervalSeconds_ = interval;
        expiresAt_ = QDateTime::currentDateTimeUtc().addSecs(expiresIn);
        const QUrl verifyUrl = baseUrl_.resolved(QUrl(verificationPath));
        emit verificationRequired(verifyUrl, userCode);
        pollTimer_.start(pollIntervalSeconds_ * 1000);
    });
}

void DeviceAuthorizationFlow::pollToken() {
    if (cancelled_) { emit finished(); return; }
    if (QDateTime::currentDateTimeUtc() >= expiresAt_) { emit failed(QStringLiteral("Device authorization expired. Start sign-in again.")); emit finished(); return; }
    QNetworkRequest request(endpoint(QStringLiteral("api/native/device-token")));
    request.setHeader(QNetworkRequest::ContentTypeHeader, QStringLiteral("application/json"));
    const QByteArray body = QJsonDocument(QJsonObject{{QStringLiteral("grantType"), QStringLiteral("urn:ietf:params:oauth:grant-type:device_code")},
        {QStringLiteral("deviceCode"), deviceCode_}}).toJson(QJsonDocument::Compact);
    QNetworkReply *reply = network_.post(request, body);
    connect(reply, &QNetworkReply::finished, this, [this, reply] {
        const int status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const QByteArray body = reply->readAll(); reply->deleteLater();
        handlePollResponse(body, status);
    });
}

void DeviceAuthorizationFlow::handlePollResponse(const QByteArray &body, int statusCode) {
    const QJsonObject response = QJsonDocument::fromJson(body).object();
    const QString error = jsonString(response, QStringLiteral("error"));
    if (statusCode >= 200 && statusCode < 300) {
        const StoredCredential credential{jsonString(response, QStringLiteral("refreshToken")),
            jsonString(response, QStringLiteral("accountId")), jsonString(response, QStringLiteral("deviceId"))};
        QString saveError;
        if (!store_.save(credential, &saveError)) { emit failed(saveError); emit finished(); return; }
        emit authorized(credential.accountId); emit finished(); return;
    }
    if (error == QStringLiteral("authorization_pending")) { pollTimer_.start(pollIntervalSeconds_ * 1000); return; }
    if (error == QStringLiteral("slow_down")) { pollIntervalSeconds_ += 5; pollTimer_.start(pollIntervalSeconds_ * 1000); return; }
    if (error == QStringLiteral("access_denied")) { emit failed(QStringLiteral("Device sign-in was denied.")); emit finished(); return; }
    if (error == QStringLiteral("expired_token")) { emit failed(QStringLiteral("Device authorization expired. Start sign-in again.")); emit finished(); return; }
    emit failed(QStringLiteral("Could not complete device sign-in (HTTP %1). ").arg(statusCode)); emit finished();
}

void DeviceAuthorizationFlow::cancel() { cancelled_ = true; pollTimer_.stop(); emit finished(); }
} // namespace i4917::client
