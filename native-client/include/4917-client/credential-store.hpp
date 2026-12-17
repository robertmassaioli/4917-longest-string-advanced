#pragma once

#include <QString>

namespace i4917::client {

struct StoredCredential {
    QString refreshToken;
    QString accountId;
    QString deviceId;
};

class CredentialStore {
public:
    QString path() const;
    bool save(const StoredCredential &credential, QString *error = nullptr) const;
    bool load(StoredCredential *credential, QString *error = nullptr) const;
    bool remove(QString *error = nullptr) const;
};

} // namespace i4917::client
