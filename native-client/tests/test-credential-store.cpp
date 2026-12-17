#include "4917-client/credential-store.hpp"

#include <QCoreApplication>
#include <QFile>
#include <QFileInfo>
#include <QTemporaryDir>
#include <QStandardPaths>

#include <cassert>

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("4917-tests"));
    QCoreApplication::setApplicationName(QStringLiteral("native-client"));
    QTemporaryDir temporary;
    assert(temporary.isValid());
    qputenv("XDG_CONFIG_HOME", temporary.path().toUtf8());
    QStandardPaths::setTestModeEnabled(true);

    i4917::client::CredentialStore store;
    const i4917::client::StoredCredential original{QStringLiteral("secret-refresh-token"),
      QStringLiteral("account-123"), QStringLiteral("device-456")};
    QString error;
    assert(store.save(original, &error));
    const QFileDevice::Permissions permission = QFileInfo(store.path()).permissions();
    assert((permission & (QFileDevice::ReadGroup | QFileDevice::WriteGroup | QFileDevice::ExeGroup |
                          QFileDevice::ReadOther | QFileDevice::WriteOther | QFileDevice::ExeOther)) == 0);

    i4917::client::StoredCredential restored;
    assert(store.load(&restored, &error));
    assert(restored.refreshToken == original.refreshToken);
    assert(restored.accountId == original.accountId);
    assert(restored.deviceId == original.deviceId);
    assert(store.remove(&error));
    assert(!QFileInfo::exists(store.path()));
    return 0;
}
