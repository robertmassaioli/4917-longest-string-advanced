#include "4917-client/device-authorization.hpp"

#include <QApplication>
#include <QDesktopServices>
#include <QFont>
#include <QLabel>
#include <QLineEdit>
#include <QPushButton>
#include <QTextBrowser>
#include <QVBoxLayout>
#include <QWidget>

using namespace i4917::client;

int main(int argc, char **argv) {
    QApplication app(argc, argv);
    QCoreApplication::setOrganizationName(QStringLiteral("4917"));
    QCoreApplication::setApplicationName(QStringLiteral("4917-agent"));
    QWidget window;
    window.setWindowTitle(QStringLiteral("4917 volunteer solver"));
    window.resize(560, 360);
    auto *layout = new QVBoxLayout(&window);
    auto *heading = new QLabel(QStringLiteral("Connect your native solver"));
    QFont headingFont = heading->font(); headingFont.setPointSize(20); headingFont.setBold(true); heading->setFont(headingFont);
    layout->addWidget(heading);
    layout->addWidget(new QLabel(QStringLiteral("Sign in with your website account. Device credentials stay on this computer.")));
    auto *server = new QLineEdit(qEnvironmentVariable("P18_SERVER_URL"));
    server->setPlaceholderText(QStringLiteral("https://your-domain"));
    layout->addWidget(server);
    auto *button = new QPushButton(QStringLiteral("Sign in"));
    layout->addWidget(button);
    auto *status = new QLabel(QStringLiteral("Not signed in"));
    status->setWordWrap(true); layout->addWidget(status);
    auto *details = new QTextBrowser(); details->setOpenExternalLinks(true); layout->addWidget(details, 1);

    auto *flow = new DeviceAuthorizationFlow(QUrl(), {}, &window);
    QObject::connect(button, &QPushButton::clicked, &window, [flow, server, status, details, button] {
        flow->deleteLater();
        auto *nextFlow = new DeviceAuthorizationFlow(QUrl(server->text()), {}, server);
        button->setEnabled(false);
        QObject::connect(nextFlow, &DeviceAuthorizationFlow::verificationRequired, details,
          [status, details](const QUrl &url, const QString &code) {
            status->setText(QStringLiteral("Waiting for approval. Enter code %1 in the browser.").arg(code));
            QDesktopServices::openUrl(url);
            details->setHtml(QStringLiteral("<p><a href=\"%1\">Open the verification page</a></p><p>Code: <strong>%2</strong></p>")
              .arg(url.toString(QUrl::FullyEncoded), code.toHtmlEscaped()));
          });
        QObject::connect(nextFlow, &DeviceAuthorizationFlow::authorized, status, [status, details](const QString &accountId) {
            status->setText(QStringLiteral("Signed in as account %1. Native work awaits evaluator certification by an administrator.").arg(accountId));
            details->clear();
          });
        QObject::connect(nextFlow, &DeviceAuthorizationFlow::failed, status, [status](const QString &message) { status->setText(message); });
        QObject::connect(nextFlow, &DeviceAuthorizationFlow::finished, button, [button] { button->setEnabled(true); });
        nextFlow->begin(QStringLiteral("4917 desktop client"));
      });
    window.show();
    return app.exec();
}
