#include "4917-client/credential-store.hpp"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSaveFile>
#include <QStandardPaths>

#include <string>
#include <vector>

#ifdef Q_OS_WIN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#endif

namespace i4917::client {
namespace {
void setError(QString *target, const QString &message) { if (target) *target = message; }

#ifdef Q_OS_WIN
bool verifyOwnerOnlyAcl(const std::wstring &path);

bool applyOwnerOnlyAcl(const std::wstring &path, bool inherit) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
    DWORD required = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &required);
    std::vector<BYTE> tokenBytes(required);
    const bool readUser = required > 0 && GetTokenInformation(token, TokenUser, tokenBytes.data(), required, &required);
    CloseHandle(token);
    if (!readUser) return false;
    auto *user = reinterpret_cast<TOKEN_USER *>(tokenBytes.data());
    EXPLICIT_ACCESSW access{};
    access.grfAccessPermissions = FILE_ALL_ACCESS;
    access.grfAccessMode = SET_ACCESS;
    access.grfInheritance = inherit ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
    access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    access.Trustee.TrusteeType = TRUSTEE_IS_USER;
    access.Trustee.ptstrName = static_cast<LPWSTR>(user->User.Sid);
    PACL acl = nullptr;
    if (SetEntriesInAclW(1, &access, nullptr, &acl) != ERROR_SUCCESS) return false;
    const DWORD result = SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr, acl, nullptr);
    LocalFree(acl);
    return result == ERROR_SUCCESS && verifyOwnerOnlyAcl(path);
}
#endif

bool restrictDirectory(const QString &path) {
    if (!QDir().mkpath(path)) return false;
#ifdef Q_OS_WIN
    const std::wstring nativePath = QDir::toNativeSeparators(path).toStdWString();
    return applyOwnerOnlyAcl(nativePath, true);
#else
    return QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner | QFileDevice::ExeOwner) &&
        (QFileInfo(path).permissions() & (QFileDevice::ReadGroup | QFileDevice::WriteGroup | QFileDevice::ExeGroup |
                                          QFileDevice::ReadOther | QFileDevice::WriteOther | QFileDevice::ExeOther)) == 0;
#endif
}

bool privateFile(const QString &path) {
#ifdef Q_OS_WIN
    const std::wstring nativePath = QDir::toNativeSeparators(path).toStdWString();
    return applyOwnerOnlyAcl(nativePath, false);
#else
    return QFile::setPermissions(path, QFileDevice::ReadOwner | QFileDevice::WriteOwner) &&
        (QFileInfo(path).permissions() & (QFileDevice::ReadGroup | QFileDevice::WriteGroup | QFileDevice::ExeGroup |
                                          QFileDevice::ReadOther | QFileDevice::WriteOther | QFileDevice::ExeOther)) == 0;
#endif
}

#ifdef Q_OS_WIN
bool verifyOwnerOnlyAcl(const std::wstring &path) {
    PACL acl = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const DWORD read = GetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION, nullptr, nullptr, &acl, nullptr, &descriptor);
    if (read != ERROR_SUCCESS || !acl || !descriptor) { if (descriptor) LocalFree(descriptor); return false; }
    HANDLE token = nullptr;
    bool okay = OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) != 0;
    DWORD required = 0;
    if (okay) GetTokenInformation(token, TokenUser, nullptr, 0, &required);
    std::vector<BYTE> tokenBytes(required);
    if (okay) okay = required > 0 && GetTokenInformation(token, TokenUser, tokenBytes.data(), required, &required) != 0;
    if (token) CloseHandle(token);
    if (okay) {
        auto *user = reinterpret_cast<TOKEN_USER *>(tokenBytes.data());
        okay = acl->AceCount == 1;
        void *rawAce = nullptr;
        if (okay) okay = GetAce(acl, 0, &rawAce) != 0;
        if (okay) {
            auto *ace = static_cast<ACCESS_ALLOWED_ACE *>(rawAce);
            okay = ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
                (ace->Mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS &&
                EqualSid(&ace->SidStart, user->User.Sid) != 0;
        }
    }
    LocalFree(descriptor);
    return okay;
}
#endif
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
