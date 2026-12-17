#include "4917-client/credential-store.hpp"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSaveFile>
#include <QStandardPaths>

#ifdef Q_OS_WIN
#include <QOperatingSystemVersion>
#endif

namespace i4917::client {
namespace {
void setError(QString *target, const QString &message) { if (target) *target = message; }

bool restrictDirectory(const QString &path) {
    if (!QDir().mkpath(path)) return false;
#ifdef Q_OS_WIN
    // Qt's portable permission flags do not prove that a Windows ACL excludes
    // other users. Refuse persistence until an owner-only ACL adapter is added.
    return false;
#else
    return QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner) &&
        (QFileInfo(path).permissions() & (QFileDevice::ReadGroup | QFileDevice::WriteGroup | QFileDevice::ExeGroup |
                                          QFileDevice::ReadOther | QFileDevice::WriteOther | QFileDevice::ExeOther)) == 0;
#endif
}

bool privateFile(const QString &path) {
#ifdef Q_OS_WIN
    Q_UNUSED(path);
    return false;
#else
    return QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner) &&
        (QFileInfo(path).permissions() & (QFileDevice::ReadGroup | QFileDevice::WriteGroup | QFileDevice::ExeGroup |
                                          QFileDevice::ReadOther | QFileDevice::WriteOther | QFileDevice::ExeOther)) == 0;
#endif
}
} // namespace

QString CredentialStore::path() const {
    return QDir(QStandardPaths::writableLocation(QStandardPaths::AppConfigLocation)).filePath(QStringLiteral("credentials.json"));
}

bool CredentialStore::save(const StoredCredential &credential, QString *error) const {
    if (credential.refreshToken.isEmpty() || credential.accountId.isEmpty() || credential.deviceId.isEmpty()) {
        setError(error, QStringLiteral("The authorization response did not include a complete credential.")); return false;
    }
    const QString filePath = path();
    const QFileInfo info(filePath);
    if (!restrictDirectory(info.absolutePath())) {
        setError(error, QStringLiteral("Could not establish a private credential directory; the refresh token was not saved.")); return false;
    }
    QSaveFile file(filePath);
    file.setPermissions(QFileDevice::ReadOwner | QFileDevice::WriteOwner);
    if (!file.open(QIODevice::WriteOnly)) {
        setError(error, QStringLiteral("Could not open the private credential file: %1").arg(file.errorString())); return false;
    }
    const QJsonObject object{{QStringLiteral("version"), 1}, {QStringLiteral("refreshToken"), credential.refreshToken},
        {QStringLiteral("accountId"), credential.accountId}, {QStringLiteral("deviceId"), credential.deviceId}};
    if (file.write(QJsonDocument(object).toJson(QJsonDocument::Compact)) < 0 || !file.commit() || !privateFile(filePath)) {
        QFile::remove(filePath);
        setError(error, QStringLiteral("Could not verify owner-only credential file permissions; the refresh token was not saved.")); return false;
    }
    return true;
}

bool CredentialStore::load(StoredCredential *credential, QString *error) const {
    if (!credential) { setError(error, QStringLiteral("Credential output is required.")); return false; }
    QFile file(path());
    if (!file.exists()) return false;
    if (!privateFile(file.fileName())) {
        setError(error, QStringLiteral("Credential file permissions are not private; sign out and authorize this device again.")); return false;
    }
    if (!file.open(QIODevice::ReadOnly)) { setError(error, file.errorString()); return false; }
    QJsonParseError parseError;
    const QJsonDocument document = QJsonDocument::fromJson(file.readAll(), &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        setError(error, QStringLiteral("Credential file is invalid; sign in again.")); return false;
    }
    const QJsonObject object = document.object();
    if (object.value(QStringLiteral("version")).toInt() != 1) { setError(error, QStringLiteral("Credential file version is unsupported.")); return false; }
    credential->refreshToken = object.value(QStringLiteral("refreshToken")).toString();
    credential->accountId = object.value(QStringLiteral("accountId")).toString();
    credential->deviceId = object.value(QStringLiteral("deviceId")).toString();
    if (credential->refreshToken.isEmpty() || credential->accountId.isEmpty() || credential->deviceId.isEmpty()) {
        setError(error, QStringLiteral("Credential file is incomplete; sign in again.")); return false;
    }
    return true;
}

bool CredentialStore::remove(QString *error) const {
    const QString filePath = path();
    if (!QFileInfo::exists(filePath)) return true;
    if (!QFile::remove(filePath)) { setError(error, QStringLiteral("Could not remove the credential file.")); return false; }
    return true;
}
} // namespace i4917::client
