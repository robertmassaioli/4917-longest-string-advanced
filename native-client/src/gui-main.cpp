#include "4917-client/agent-ipc.hpp"
#include "4917-client/credential-store.hpp"
#include "4917-client/device-authorization.hpp"

#include <QApplication>
#include <QClipboard>
#include <QDateTime>
#include <QDesktopServices>
#include <QDir>
#include <QFileInfo>
#include <QFontDatabase>
#include <QFrame>
#include <QHBoxLayout>
#include <QJsonObject>
#include <QLabel>
#include <QLineEdit>
#include <QLocale>
#include <QMainWindow>
#include <QMessageBox>
#include <QPainter>
#include <QPainterPath>
#include <QProgressBar>
#include <QPushButton>
#include <QResizeEvent>
#include <QScrollArea>
#include <QSettings>
#include <QSignalBlocker>
#include <QStackedWidget>
#include <QStandardPaths>
#include <QTextEdit>
#include <QTimer>
#include <QThread>
#include <QVBoxLayout>
#include <QCheckBox>
#include <QProcess>

#include <deque>
#include <vector>

using namespace i4917::client;

namespace {
constexpr auto kLime = "#b2f34a";
constexpr auto kTeal = "#62ded0";
QString agentExecutablePath() {
    const QString dir = QCoreApplication::applicationDirPath();
    const QStringList candidates{QDir(dir).filePath(QStringLiteral("4917-agent")),
        QDir(dir).filePath(QStringLiteral("../../../4917-agent")), QDir(dir).filePath(QStringLiteral("../../../bin/4917-agent"))};
    for (const QString &candidate : candidates) {
        const QFileInfo executable(candidate);
        if (executable.isFile() && executable.isExecutable()) return executable.canonicalFilePath();
    }
    return QStandardPaths::findExecutable(QStringLiteral("4917-agent"));
}
QJsonObject agentStatus() {
    QJsonObject status;
    if (!sendAgentCommand(QStringLiteral("status"), &status, 700))
        return {{QStringLiteral("state"), QStringLiteral("offline")}, {QStringLiteral("detail"), QStringLiteral("Coordinator is not running.")}};
    return status;
}
void ensureCoordinator(const QUrl &serverUrl, QLabel *feedback) {
    QJsonObject response; StoredCredential credential; QString error;
    if (!CredentialStore().load(&credential, &error)) { if (feedback) feedback->setText(error); return; }
    if (sendAgentCommand(QStringLiteral("status"), &response, 300) && response.value(QStringLiteral("accountId")).toString() == credential.accountId) return;
    if (!response.isEmpty()) { QJsonObject ignored; sendAgentCommand(QStringLiteral("shutdown"), &ignored, 300); QThread::msleep(400); }
    const QString executable = agentExecutablePath();
    if (executable.isEmpty()) { if (feedback) feedback->setText(QStringLiteral("Signed in, but the 4917-agent coordinator executable could not be found.")); return; }
    if (!QProcess::startDetached(executable, {QStringLiteral("daemon"), QStringLiteral("--server"), serverUrl.toString()}))
        if (feedback) feedback->setText(QStringLiteral("Signed in, but could not start the background coordinator."));
}

QLabel *label(const QString &text, const QString &style = {}) {
    auto *w = new QLabel(text); w->setWordWrap(true); if (!style.isEmpty()) w->setStyleSheet(style); return w;
}
QFrame *card(QVBoxLayout *parent, const QString &title = {}) {
    auto *frame = new QFrame; frame->setObjectName(QStringLiteral("card"));
    auto *layout = new QVBoxLayout(frame); layout->setContentsMargins(18, 16, 18, 16); layout->setSpacing(11);
    if (!title.isEmpty()) { auto *heading = label(title, QStringLiteral("font-size:15px;font-weight:700;color:#edf4f2")); layout->addWidget(heading); }
    if (parent) parent->addWidget(frame); return frame;
}
QVBoxLayout *inside(QFrame *frame) { return qobject_cast<QVBoxLayout *>(frame->layout()); }
QLabel *metricLabel(const QString &caption, const QString &value, const QString &objectName = {}) {
    auto *w = new QLabel(QStringLiteral("<span style='color:#6f9292;font-size:10px'>%1</span><br><span style='font-size:17px;font-weight:700'>%2</span>").arg(caption.toHtmlEscaped(), value.toHtmlEscaped()));
    w->setTextFormat(Qt::RichText); w->setObjectName(objectName); w->setMinimumHeight(55); return w;
}
QString prettyNumber(double n) { return QLocale().toString(n, 'f', 0); }
QString compactCount(qint64 value) {
    const double count = static_cast<double>(value);
    if (value >= 1'000'000'000) return QStringLiteral("%1B").arg(count / 1'000'000'000.0, 0, 'f', 1);
    if (value >= 1'000'000) return QStringLiteral("%1M").arg(count / 1'000'000.0, 0, 'f', 1);
    if (value >= 1'000) return QStringLiteral("%1K").arg(count / 1'000.0, 0, 'f', 1);
    return QString::number(value);
}
QString localDateTime(const QString &iso, const QString &fallback = QStringLiteral("—")) {
    const QDateTime d = QDateTime::fromString(iso, Qt::ISODate); return d.isValid() ? d.toLocalTime().toString(QStringLiteral("h:mm:ss AP")) : fallback;
}
QString elapsedText(qint64 seconds) {
    if (seconds >= 3600) return QStringLiteral("%1 h %2 min").arg(seconds / 3600).arg((seconds % 3600) / 60);
    if (seconds >= 60) return QStringLiteral("%1 min").arg(seconds / 60);
    return seconds > 0 ? QStringLiteral("%1 sec").arg(seconds) : QStringLiteral("—");
}
QString configuredServerUrl() {
    QSettings settings;
    const QString environmentUrl = qEnvironmentVariable("P18_SERVER_URL").trimmed();
    if (!environmentUrl.isEmpty()) {
        settings.setValue(QStringLiteral("serverUrl"), environmentUrl);
        return environmentUrl;
    }
    return settings.value(QStringLiteral("serverUrl")).toString();
}

class ProgressChart final : public QWidget {
public:
    explicit ProgressChart(QWidget *parent = nullptr) : QWidget(parent) { setMinimumHeight(190); }
    void setTimeline(qint64 startedAt, qint64 estimatedAt, qint64 total, qint64 now) {
        startedAtMs_ = startedAt; estimatedAtMs_ = estimatedAt; totalCandidates_ = total; nowMs_ = now;
        update();
    }
    double recentTrendRate(qint64 now) const {
        std::vector<std::pair<qint64, qint64>> recent;
        for (const auto &sample : samples_) if (sample.first >= now - 120'000 && sample.first <= now) recent.push_back(sample);
        if (recent.size() < 2 || recent.back().first - recent.front().first < 5'000) return 0.0;
        const long double origin = static_cast<long double>(recent.front().first);
        long double meanTime = 0.0L, meanCount = 0.0L;
        for (const auto &[timestamp, count] : recent) {
            meanTime += (static_cast<long double>(timestamp) - origin) / 1000.0L;
            meanCount += static_cast<long double>(count);
        }
        meanTime /= static_cast<long double>(recent.size());
        meanCount /= static_cast<long double>(recent.size());
        long double covariance = 0.0L, variance = 0.0L;
        for (const auto &[timestamp, count] : recent) {
            const long double dt = (static_cast<long double>(timestamp) - origin) / 1000.0L - meanTime;
            covariance += dt * (static_cast<long double>(count) - meanCount);
            variance += dt * dt;
        }
        return variance > 0.0L && covariance > 0.0L ? static_cast<double>(covariance / variance) : 0.0;
    }
    qint64 estimatedCompletionAt(qint64 now, qint64 total, qint64 completed) const {
        const double rate = recentTrendRate(now);
        if (rate <= 0.0 || total <= completed) return 0;
        return now + static_cast<qint64>(static_cast<double>(total - completed) * 1000.0 / rate);
    }
    void addSample(qint64 value, qint64 timestamp) {
        if (!samples_.empty() && samples_.back().second == value) return;
        samples_.emplace_back(timestamp, value);
        update();
    }
    void clearSamples() { samples_.clear(); startedAtMs_ = estimatedAtMs_ = totalCandidates_ = 0; update(); }
protected:
    void paintEvent(QPaintEvent *) override {
        QPainter p(this); p.setRenderHint(QPainter::Antialiasing);
        const QRectF plot = QRectF(rect()).adjusted(68, 24, -12, -54);
        const qint64 now = nowMs_ > 0 ? nowMs_ : QDateTime::currentMSecsSinceEpoch();
        const qint64 start = startedAtMs_ > 0 ? startedAtMs_ : samples_.empty() ? now : samples_.front().first;
        const qint64 eta = estimatedAtMs_;
        const qint64 end = qMax(now + 300'000, eta > start ? eta + 300'000 : now + 300'000);
        const qint64 span = qMax<qint64>(1, end - start);
        const qint64 targetTickInterval = span / 5;
        qint64 tickInterval = 60'000;
        for (const qint64 candidate : {60'000LL, 120'000LL, 300'000LL, 600'000LL, 900'000LL,
                                      1'800'000LL, 3'600'000LL, 7'200'000LL, 10'800'000LL,
                                      21'600'000LL, 43'200'000LL, 86'400'000LL, 172'800'000LL,
                                      432'000'000LL, 604'800'000LL, 1'209'600'000LL, 2'592'000'000LL}) {
            tickInterval = candidate;
            if (candidate >= targetTickInterval) break;
        }
        const qint64 total = totalCandidates_ > 0 ? totalCandidates_ : samples_.empty() ? 1 : qMax<qint64>(1, samples_.back().second);
        const auto xFor = [&](qint64 timestamp) {
            return plot.left() + plot.width() * static_cast<qreal>(timestamp - start) / static_cast<qreal>(qMax<qint64>(1, end - start));
        };
        const auto yFor = [&](qint64 candidates) {
            const qint64 bounded = qBound<qint64>(0, candidates, total);
            return plot.bottom() - plot.height() * static_cast<qreal>(bounded) / static_cast<qreal>(total);
        };

        p.setFont(QFontDatabase::systemFont(QFontDatabase::SmallestReadableFont));
        p.setPen(QColor("#6f9292"));
        for (int i=0;i<4;++i) {
            const qreal fraction = static_cast<qreal>(i) / 3.0;
            const qreal y = plot.top() + plot.height() * fraction;
            const qint64 tick = total - static_cast<qint64>(static_cast<long double>(total) * fraction);
            p.drawText(QRectF(0, y - 7, plot.left() - 9, 14), Qt::AlignRight | Qt::AlignVCenter, compactCount(tick));
            p.setPen(QPen(QColor("#25444a"), 1, Qt::DashLine));
            p.drawLine(QPointF(plot.left(), y), QPointF(plot.right(), y));
            p.setPen(QColor("#6f9292"));
        }

        const bool spansMultipleDays = span >= 24LL * 60 * 60 * 1000;
        const auto timeLabel = [spansMultipleDays](qint64 timestamp) {
            return QDateTime::fromMSecsSinceEpoch(timestamp).toLocalTime().toString(
                spansMultipleDays ? QStringLiteral("d MMM h:mm AP") : QStringLiteral("h:mm AP"));
        };
        p.setPen(QPen(QColor("#25444a"), 1));
        p.drawLine(QPointF(plot.left(), plot.bottom()), QPointF(plot.right(), plot.bottom()));
        const qreal endX = xFor(end);
        const QString endLabel = QStringLiteral("ETA +5m %1").arg(timeLabel(end));
        const qreal endLabelWidth = QFontMetricsF(p.font()).horizontalAdvance(endLabel) + 12;
        qreal previousLabelRight = plot.left() - 8;
        for (qint64 timestamp = start, index = 0; timestamp < end; timestamp = start + ++index * tickInterval) {
            const qreal x = xFor(timestamp);
            p.setPen(QPen(QColor("#1b3b40"), 1, Qt::DashLine));
            if (timestamp > start) p.drawLine(QPointF(x, plot.top()), QPointF(x, plot.bottom()));
            p.setPen(QPen(QColor("#6f9292"), 1));
            p.drawLine(QPointF(x, plot.bottom()), QPointF(x, plot.bottom() + 4));
            const QString text = timeLabel(timestamp);
            const qreal labelWidth = QFontMetricsF(p.font()).horizontalAdvance(text) + 10;
            const qreal labelX = qMax(plot.left(), x - labelWidth / 2);
            if (labelX >= previousLabelRight + 8 && labelX + labelWidth <= plot.right()) {
                p.setPen(QColor("#8ba8a7"));
                p.drawText(QRectF(labelX, plot.bottom() + 7, labelWidth, 18), Qt::AlignHCenter | Qt::AlignVCenter, text);
                previousLabelRight = labelX + labelWidth;
            }
        }
        p.setPen(QPen(QColor("#6f9292"), 1));
        p.drawLine(QPointF(endX, plot.bottom()), QPointF(endX, plot.bottom() + 4));
        p.setPen(QColor("#8ba8a7"));
        p.drawText(QRectF(endX - endLabelWidth, plot.bottom() + 25, endLabelWidth, 18), Qt::AlignRight | Qt::AlignVCenter, endLabel);

        p.save(); p.setClipRect(plot);
        if (now > start) {
            const qreal nowX = xFor(now);
            p.setPen(QPen(QColor("#62ded0"), 1, Qt::DashLine));
            p.drawLine(QPointF(nowX, plot.top()), QPointF(nowX, plot.bottom()));
        }
        if (eta > now) {
            const qreal etaX = xFor(eta);
            p.setPen(QPen(QColor("#ffd166"), 1, Qt::DashLine));
            p.drawLine(QPointF(etaX, plot.top()), QPointF(etaX, plot.bottom()));
        }

        if (samples_.size() >= 2) {
            QPainterPath actual;
            bool started = false;
            for (const auto &[timestamp, completed] : samples_) {
                if (timestamp < start || timestamp > now) continue;
                const QPointF point(xFor(timestamp), yFor(completed));
                if (!started) { actual.moveTo(point); started = true; }
                else actual.lineTo(point);
            }
            p.setPen(QPen(QColor(kLime), 2.5, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
            if (started) p.drawPath(actual);
        }
        if (!samples_.empty()) {
            const auto &[timestamp, completed] = samples_.back();
            const QPointF latest(xFor(timestamp), yFor(completed));
            p.setBrush(QColor(kLime)); p.setPen(QColor("#e2fff1")); p.drawEllipse(latest, 4, 4);
            if (eta > timestamp && static_cast<uint64_t>(completed) < static_cast<uint64_t>(total)) {
                QPen forecast(QColor(kTeal), 2, Qt::DashLine, Qt::RoundCap, Qt::RoundJoin);
                p.setPen(forecast);
                QPainterPath trend; trend.moveTo(latest); trend.lineTo(QPointF(xFor(eta), yFor(total)));
                p.drawPath(trend);
                p.setBrush(QColor("#ffd166")); p.setPen(QPen(QColor("#fff1c7"), 1.5));
                p.drawEllipse(QPointF(xFor(eta), yFor(total)), 4, 4);
            }
        }
        p.restore();

        p.setPen(QColor("#6f9292"));
        const qreal nowX = xFor(now);
        const auto drawTopLabel = [&](qreal x, const QString &text, const QColor &color) {
            constexpr qreal labelWidth = 112;
            const qreal left = qBound(plot.left(), x - labelWidth / 2, plot.right() - labelWidth);
            p.setPen(color);
            p.drawText(QRectF(left, 2, labelWidth, 18), Qt::AlignHCenter | Qt::AlignVCenter, text);
        };
        drawTopLabel(nowX, QStringLiteral("Now · %1").arg(timeLabel(now)), QColor(kTeal));
        if (eta > 0) {
            const qreal etaX = xFor(eta);
            p.setPen(QColor("#ffd166"));
            drawTopLabel(etaX, QStringLiteral("ETA · %1").arg(timeLabel(eta)), QColor("#ffd166"));
        }
        if (samples_.size() < 2) {
            p.setPen(QColor("#a0b8b7"));
            p.drawText(plot, Qt::AlignCenter, QStringLiteral("Collecting full-range progress samples…"));
        }
    }
private: std::deque<std::pair<qint64, qint64>> samples_;
    qint64 startedAtMs_ = 0, estimatedAtMs_ = 0, totalCandidates_ = 0, nowMs_ = 0;
};

class DesktopWindow final : public QMainWindow {
public:
    DesktopWindow() {
        setWindowTitle(QStringLiteral("4917 Native Solver")); setMinimumSize(800, 640); resize(1200, 850);
        auto *root = new QWidget; auto *outer = new QHBoxLayout(root); outer->setContentsMargins(0,0,0,0); outer->setSpacing(0);
        auto *sidebar = new QWidget; sidebar->setObjectName(QStringLiteral("sidebar")); sidebar->setFixedWidth(224); auto *side = new QVBoxLayout(sidebar); side->setContentsMargins(16,22,14,16); side->setSpacing(7);
        auto *brand = new QHBoxLayout; auto *mark = new QLabel; mark->setObjectName(QStringLiteral("brandMark")); mark->setAccessibleName(QStringLiteral("4917 application logo")); mark->setFixedSize(46,46); mark->setAlignment(Qt::AlignCenter); mark->setPixmap(QIcon(QStringLiteral(":/brand/brand-mark.svg")).pixmap(40,40)); auto *brandText = new QVBoxLayout; brandText->addWidget(label(QStringLiteral("Search volunteers"),QStringLiteral("font-weight:700;font-size:13px"))); brandText->addWidget(label(QStringLiteral("Native solver"),QStringLiteral("color:#6f9292;font-size:10px"))); brand->addWidget(mark); brand->addLayout(brandText); side->addLayout(brand); side->addSpacing(19);
        side->addWidget(label(QStringLiteral("WORKSPACE"),QStringLiteral("color:#668687;font-size:9px;font-weight:700;letter-spacing:2px;padding:5px 9px")));
        const QStringList names{QStringLiteral("Overview"),QStringLiteral("Work queue"),QStringLiteral("Results & receipts"),QStringLiteral("Solver & performance"),QStringLiteral("Settings"),QStringLiteral("CLI commands")};
        for (int i=0;i<names.size();++i) { auto *button=new QPushButton(QStringLiteral("◇   ")+names[i]); button->setObjectName(QStringLiteral("navButton")); button->setCheckable(true); button->setProperty("page",i); navButtons_.push_back(button); side->addWidget(button); connect(button,&QPushButton::clicked,this,[this,i]{showPage(i);}); }
        side->addStretch(); account_ = label(QStringLiteral("●   Signed out"),QStringLiteral("padding:13px;border:1px solid #25454a;border-radius:10px;background:#10272b;color:#a0b8b7;font-size:11px")); side->addWidget(account_);
        outer->addWidget(sidebar);
        auto *right = new QWidget; auto *rightLayout = new QVBoxLayout(right); rightLayout->setContentsMargins(0,0,0,0); rightLayout->setSpacing(0);
        auto *top = new QWidget; top->setObjectName(QStringLiteral("topbar")); auto *topLayout = new QHBoxLayout(top); topLayout->setContentsMargins(28,0,28,0); crumb_=label(QStringLiteral("Workspace   /   Overview"),QStringLiteral("color:#6f9292;font-size:11px")); connection_=label(QStringLiteral("●  Connecting"),QStringLiteral("color:#a0b8b7;font-size:10px")); feedback_=label(QString(),QStringLiteral("color:#f3c26b;font-size:10px")); topLayout->addWidget(crumb_); topLayout->addStretch(); topLayout->addWidget(feedback_); topLayout->addSpacing(14); topLayout->addWidget(connection_); rightLayout->addWidget(top);
        stack_=new QStackedWidget; for (int i=0;i<6;++i) stack_->addWidget(buildPage(i)); rightLayout->addWidget(stack_,1); outer->addWidget(right,1); setCentralWidget(root);
        setStyleSheet(QStringLiteral("QMainWindow,QWidget{background:#0a2024;color:#edf4f2;font-family:-apple-system,'Segoe UI',sans-serif;font-size:12px} QLabel{background:transparent} #sidebar{background:#0b2024;border-right:1px solid #213f44} #topbar{background:#0c2226;border-bottom:1px solid #1b383d;min-height:58px} #card{border:1px solid #25454a;border-radius:12px;background:#112b2f} #navButton{min-height:39px;text-align:left;padding:0 11px;border:1px solid transparent;border-radius:8px;background:transparent;color:#a7c0bf} #navButton:hover{background:#112b30} #navButton:checked{color:%1;border:1px solid #235b5c;background:#103236} QPushButton{min-height:34px;padding:0 13px;border:1px solid #356268;border-radius:8px;background:#112e32;color:#dce9e6;font-weight:650} QPushButton:hover{background:#193a3e} QPushButton:disabled{color:#6f9292} QPushButton#primary{color:#14210c;background:%1;border-color:#b8ef55} QPushButton#danger{color:#ffaaa2;background:#3c2828;border-color:#774742} QLineEdit,QTextEdit{padding:9px;border:1px solid #356268;border-radius:7px;background:#071b1e;color:#edf4f2} QProgressBar{height:12px;border:1px solid #254348;border-radius:6px;background:#092024;text-align:center} QProgressBar::chunk{border-radius:5px;background:qlineargradient(x1:0,y1:0,x2:1,y2:0,stop:0 #62ded0,stop:1 #b2f34a)} QCheckBox{background:transparent;spacing:10px;color:#c8d8d3} QCheckBox::indicator{width:16px;height:16px} #brandMark{border:1px solid #3e6c6d;border-radius:10px;background:#102e32}" ).arg(kLime));
        showPage(0); refresh();
        poll_.setInterval(1000); connect(&poll_,&QTimer::timeout,this,[this]{refresh();}); poll_.start();
    }
private:
    QWidget *pageShell(const QString &eyebrow, const QString &title, const QString &description, QVBoxLayout **bodyOut) {
        auto *scroll=new QScrollArea; scroll->setWidgetResizable(true); scroll->setFrameShape(QFrame::NoFrame); auto *content=new QWidget; auto *layout=new QVBoxLayout(content); layout->setContentsMargins(30,24,30,28); layout->setSpacing(15);
        layout->addWidget(label(eyebrow.toUpper(),QStringLiteral("color:#62ded0;font:700 10px monospace;letter-spacing:2px")));
        auto *titleLabel=label(title,QStringLiteral("font-size:29px;font-weight:750;letter-spacing:-1px")); layout->addWidget(titleLabel); layout->addWidget(label(description,QStringLiteral("color:#a0b8b7;font-size:12px")));
        *bodyOut=layout; scroll->setWidget(content); return scroll;
    }
    QWidget *buildPage(int index) {
        QVBoxLayout *body=nullptr; QStringList titles{QStringLiteral("Native solver"),QStringLiteral("Work queue"),QStringLiteral("Results & receipts"),QStringLiteral("Solver & performance"),QStringLiteral("Settings"),QStringLiteral("CLI commands")};
        QStringList descriptions{QStringLiteral("Run campaign work locally with a native evaluator."),QStringLiteral("Current assignment and lease status from the coordinator."),QStringLiteral("Latest durable receipt recorded by this device."),QStringLiteral("Active backend, evaluator build, and observed search rate."),QStringLiteral("Website connection and local resource preferences."),QStringLiteral("Supported commands for the same native coordinator.")};
        auto *page=pageShell(QStringLiteral("Your contribution"),titles[index],descriptions[index],&body);
        if(index==0) buildOverview(body); else if(index==1) buildQueue(body); else if(index==2) buildResults(body); else if(index==3) buildSolver(body); else if(index==4) buildSettings(body); else buildCli(body);
        body->addStretch();
        return page;
    }
    void buildOverview(QVBoxLayout *body) {
        auto *banner=card(body); banner->setObjectName(QStringLiteral("banner")); bannerState_=label(QStringLiteral("●  Connecting to the native coordinator…"),QStringLiteral("color:#dce9e3;font-size:12px")); inside(banner)->addWidget(bannerState_);
        auto *controls=card(body);auto *controlLayout=inside(controls);auto *row=new QHBoxLayout;auto *copy=new QVBoxLayout;controlState_=label(QStringLiteral("Coordinator status"),QStringLiteral("font-weight:700"));controlHint_=label(QStringLiteral("Sign in to receive and run assigned work."),QStringLiteral("color:#6f9292;font-size:10px"));copy->addWidget(controlState_);copy->addWidget(controlHint_);row->addLayout(copy);row->addStretch();runButton_=new QPushButton(QStringLiteral("Run"));runButton_->setObjectName(QStringLiteral("primary"));pauseButton_=new QPushButton(QStringLiteral("Pause"));resumeButton_=new QPushButton(QStringLiteral("Resume"));stopButton_=new QPushButton(QStringLiteral("Stop run"));stopButton_->setObjectName(QStringLiteral("danger"));row->addWidget(runButton_);row->addWidget(pauseButton_);row->addWidget(resumeButton_);row->addWidget(stopButton_);controlLayout->addLayout(row);connect(runButton_,&QPushButton::clicked,this,[this]{command(QStringLiteral("run"));});connect(pauseButton_,&QPushButton::clicked,this,[this]{command(QStringLiteral("pause"));});connect(resumeButton_,&QPushButton::clicked,this,[this]{command(QStringLiteral("resume"));});connect(stopButton_,&QPushButton::clicked,this,[this]{command(QStringLiteral("stop"));});
        auto *columns=new QHBoxLayout; overviewColumns_=columns; columns->setSpacing(14); auto *rangeFrame=new QFrame; rangeFrame->setObjectName(QStringLiteral("card")); auto *rangeLayout=new QVBoxLayout(rangeFrame); rangeLayout->setContentsMargins(20,18,20,18); rangeLayout->setSpacing(11);
        auto *rangeHeading=new QHBoxLayout; rangeHeading->addWidget(label(QStringLiteral("Current candidate range"),QStringLiteral("font-size:15px;font-weight:700"))); rangeHeading->addStretch(); stateBadge_=label(QStringLiteral("● IDLE"),QStringLiteral("color:#b2f34a;font-size:10px;font-weight:700")); rangeHeading->addWidget(stateBadge_); rangeLayout->addLayout(rangeHeading);
        rangeLayout->addWidget(label(QStringLiteral("SEVEN-NIBBLE PREFIX"),QStringLiteral("color:#79b8ad;font:700 9px monospace;letter-spacing:2px"))); prefix_=label(QStringLiteral("No active range"),QStringLiteral("color:#b2f34a;font:600 35px monospace;letter-spacing:5px")); rangeLayout->addWidget(prefix_); rangeLayout->addWidget(label(QStringLiteral("Progress in the currently assigned candidate range."),QStringLiteral("color:#a0b8b7;font-size:11px")));
        auto *percentRow=new QHBoxLayout; progressText_=label(QStringLiteral("0.00% complete"),QStringLiteral("font-size:23px;font-weight:750")); countText_=label(QStringLiteral("No active assignment"),QStringLiteral("color:#9bb4b3;font-size:10px")); countText_->setAlignment(Qt::AlignRight|Qt::AlignVCenter); percentRow->addWidget(progressText_); percentRow->addStretch(); percentRow->addWidget(countText_); rangeLayout->addLayout(percentRow); progress_=new QProgressBar; progress_->setRange(0,1000); progress_->setTextVisible(false); rangeLayout->addWidget(progress_);
        startedText_=label(QStringLiteral("Started —   ·   elapsed —   ·   lease expires —"),QStringLiteral("color:#6f9292;font-size:10px")); rangeLayout->addWidget(startedText_);
        auto *metrics=new QHBoxLayout; etaMetric_=metricLabel(QStringLiteral("ESTIMATED RANGE COMPLETION"),QStringLiteral("—"),QStringLiteral("etaMetric")); speedMetric_=metricLabel(QStringLiteral("CURRENT SEARCH SPEED"),QStringLiteral("—")); metrics->addWidget(etaMetric_);metrics->addWidget(speedMetric_);rangeLayout->addLayout(metrics);
        columns->addWidget(rangeFrame,3); auto *right=new QVBoxLayout; right->setSpacing(14); auto *solver=card(right,QStringLiteral("Native solver")); backend_=label(QStringLiteral("Backend unavailable"),QStringLiteral("color:#b2f34a;font-size:16px;font-weight:700;padding:12px;border:1px solid #32604d;border-radius:8px;background:#132e29")); inside(solver)->addWidget(backend_); buildInfo_=label(QStringLiteral("Evaluator build —"),QStringLiteral("color:#a0b8b7;font-size:10px"));inside(solver)->addWidget(buildInfo_); auto *run=card(right,QStringLiteral("This run")); queueInfo_=label(QStringLiteral("Assignment and queue totals are not reported by this coordinator."),QStringLiteral("color:#a0b8b7;font-size:11px"));inside(run)->addWidget(queueInfo_);receiptSummary_=label(QStringLiteral("Latest receipt: none recorded"),QStringLiteral("color:#a0b8b7;font-size:10px"));inside(run)->addWidget(receiptSummary_);columns->addLayout(right,2);body->addLayout(columns);
        auto *lower=new QHBoxLayout; overviewLower_=lower; auto *chart=card(nullptr,QStringLiteral("Progress over time")); chart->setParent(body->parentWidget()); chart->setSizePolicy(QSizePolicy::Expanding,QSizePolicy::Preferred); chartWidget_=new ProgressChart; chartSubtitle_=label(QStringLiteral("Actual progress since range start · recent trend projected through completion and 5 minutes beyond"),QStringLiteral("color:#6f9292;font-size:10px"));inside(chart)->addWidget(chartSubtitle_);inside(chart)->addWidget(chartWidget_);lower->addWidget(chart,3);
        auto *activity=card(nullptr,QStringLiteral("Recent activity")); activity->setParent(body->parentWidget()); auto *activityLayout=inside(activity); auto *view=new QPushButton(QStringLiteral("View receipts"));view->setObjectName(QStringLiteral("subtle"));connect(view,&QPushButton::clicked,this,[this]{showPage(2);});activityLayout->addWidget(view,0,Qt::AlignRight);activityText_=label(QStringLiteral("Activity will appear as this session observes coordinator state."),QStringLiteral("color:#a0b8b7;font-size:11px"));activityLayout->addWidget(activityText_);lower->addWidget(activity,2);body->addLayout(lower);
    }
    void buildQueue(QVBoxLayout *body) { auto *f=card(body,QStringLiteral("Current assignment"));auto*l=inside(f);queueState_=label(QStringLiteral("No assignment is currently reported."));l->addWidget(queueState_);queuePrefix_=metricLabel(QStringLiteral("PREFIX"),QStringLiteral("—"));queueJob_=metricLabel(QStringLiteral("JOB"),QStringLiteral("—"));queueLease_=metricLabel(QStringLiteral("LEASE EXPIRES"),QStringLiteral("—"));auto*r=new QHBoxLayout;r->addWidget(queuePrefix_);r->addWidget(queueJob_);r->addWidget(queueLease_);l->addLayout(r);l->addWidget(label(QStringLiteral("Queue totals are not exposed by the coordinator."),QStringLiteral("color:#6f9292;font-size:10px"))); }
    void buildResults(QVBoxLayout *body) { auto*f=card(body,QStringLiteral("Latest durable receipt"));receiptDetail_=label(QStringLiteral("No server receipt recorded yet."));inside(f)->addWidget(receiptDetail_);inside(f)->addWidget(label(QStringLiteral("This view reflects the most recent locally persisted server receipt. Full receipt history and validation details are not exposed by the current coordinator status."),QStringLiteral("color:#6f9292;font-size:11px"))); }
    void buildSolver(QVBoxLayout *body) { auto*f=card(body,QStringLiteral("Active evaluator"));solverDetail_=label(QStringLiteral("Backend —\nEvaluator build —\nObserved rate —"));inside(f)->addWidget(solverDetail_);inside(f)->addWidget(label(QStringLiteral("The selected backend and build are reported by the active assignment. Hardware device details and comparative benchmark data are unavailable."),QStringLiteral("color:#6f9292;font-size:11px"))); }
    void buildSettings(QVBoxLayout *body) { auto*f=card(body,QStringLiteral("Website and sign in"));auto*l=inside(f);l->addWidget(label(QStringLiteral("Website URL"),QStringLiteral("color:#a0b8b7")));server_=new QLineEdit(configuredServerUrl());server_->setPlaceholderText(QStringLiteral("https://your-domain"));l->addWidget(server_);connect(server_,&QLineEdit::editingFinished,this,[this]{QSettings settings;settings.setValue(QStringLiteral("serverUrl"),server_->text().trimmed());});login_=new QPushButton(QStringLiteral("Sign in with website"));login_->setObjectName(QStringLiteral("primary"));l->addWidget(login_);connect(login_,&QPushButton::clicked,this,[this]{beginLogin();});l->addWidget(identity_ = label(QStringLiteral("Signed out"),QStringLiteral("color:#a0b8b7")));auto*opts=card(body,QStringLiteral("Local resource preferences"));auto*ol=inside(opts);battery_=new QCheckBox(QStringLiteral("Pause on battery power and resume when plugged in"));reduced_=new QCheckBox(QStringLiteral("Reduce CPU use while a range is running"));ol->addWidget(battery_);ol->addWidget(reduced_);connect(battery_,&QCheckBox::toggled,this,[](bool on){QJsonObject r;sendAgentCommand(on?QStringLiteral("pause-on-battery"):QStringLiteral("allow-battery"),&r);});connect(reduced_,&QCheckBox::toggled,this,[](bool on){QJsonObject r;sendAgentCommand(on?QStringLiteral("reduced-resource"):QStringLiteral("full-speed"),&r);}); }
    QString cliCommands() const { const QString url=server_?server_->text().trimmed():QString();return QStringLiteral("4917-agent status --json\n4917-agent run\n4917-agent run --server '%1'").arg(url.isEmpty()?QStringLiteral("https://your-domain"):url); }
    void buildCli(QVBoxLayout *body) { auto*f=card(body,QStringLiteral("Supported commands"));auto*l=inside(f);cliText_=new QTextEdit;cliText_->setReadOnly(true);cliText_->setMinimumHeight(160);l->addWidget(cliText_);auto*copy=new QPushButton(QStringLiteral("Copy commands"));l->addWidget(copy,0,Qt::AlignLeft);connect(copy,&QPushButton::clicked,this,[this]{QApplication::clipboard()->setText(cliCommands());feedback_->setText(QStringLiteral("Supported CLI commands copied."));});l->addWidget(label(QStringLiteral("The CLI uses the same per-user coordinator and saved assignment."),QStringLiteral("color:#6f9292;font-size:11px"))); }
    void showPage(int i) { stack_->setCurrentIndex(i); const QStringList names{QStringLiteral("Overview"),QStringLiteral("Work queue"),QStringLiteral("Results & receipts"),QStringLiteral("Solver & performance"),QStringLiteral("Settings"),QStringLiteral("CLI commands")};crumb_->setText(QStringLiteral("Workspace   /   ")+names[i]);for(int n=0;n<navButtons_.size();++n)navButtons_[n]->setChecked(n==i); }
    void command(const QString &cmd) { QJsonObject response; if(!sendAgentCommand(cmd,&response)) feedback_->setText(QStringLiteral("Coordinator is unavailable. Sign in or retry when it is running.")); else { const QString detail=response.value(QStringLiteral("detail")).toString();feedback_->setText(detail.isEmpty()?QStringLiteral("Command sent to coordinator."):detail); } QTimer::singleShot(150,this,[this]{refresh();}); }
    void beginLogin() { const QUrl serverUrl(server_->text().trimmed());if(!serverUrl.isValid()||serverUrl.host().isEmpty()){feedback_->setText(QStringLiteral("Enter a valid website URL before signing in."));return;}QSettings settings;settings.setValue(QStringLiteral("serverUrl"),serverUrl.toString());auto*flow=new DeviceAuthorizationFlow(serverUrl,{},this);login_->setEnabled(false);connect(flow,&DeviceAuthorizationFlow::verificationRequired,this,[this](const QUrl&url,const QString&code){feedback_->setText(QStringLiteral("Waiting for approval. Enter code %1 in the browser.").arg(code));QDesktopServices::openUrl(url);QMessageBox::information(this,QStringLiteral("Approve this device"),QStringLiteral("Open %1 and enter:\n\n%2").arg(url.toString(),code));});connect(flow,&DeviceAuthorizationFlow::authorized,this,[this](const QString&id){feedback_->setText(QStringLiteral("Signed in. Starting the per-user coordinator."));ensureCoordinator(QUrl(server_->text()),feedback_);identity_->setText(QStringLiteral("Signed in · account %1").arg(id));QTimer::singleShot(350,this,[this]{refresh();});});connect(flow,&DeviceAuthorizationFlow::failed,this,[this](const QString&error){feedback_->setText(error);});connect(flow,&DeviceAuthorizationFlow::finished,this,[this,flow]{login_->setEnabled(true);flow->deleteLater();});flow->begin(QStringLiteral("4917 desktop client")); }
    void refresh() {
        const QJsonObject s=agentStatus();const QString state=s.value(QStringLiteral("state")).toString(QStringLiteral("offline"));const QString detail=s.value(QStringLiteral("detail")).toString();const QString prefix=s.value(QStringLiteral("prefix")).toString();const QString backend=s.value(QStringLiteral("solverBackend")).toString();const QString job=s.value(QStringLiteral("jobId")).toString();const double pct=s.value(QStringLiteral("percentage")).toDouble();const double speed=s.value(QStringLiteral("candidatesPerSecond")).toDouble();const qint64 done=s.value(QStringLiteral("completedCandidates")).toString().toLongLong();
        const bool connected=state!=QStringLiteral("offline");connection_->setText(connected?QStringLiteral("●  Coordinator connected"):QStringLiteral("●  Coordinator offline"));connection_->setStyleSheet(connected?QStringLiteral("color:#b2f34a;font-size:10px"):QStringLiteral("color:#f28c83;font-size:10px"));account_->setText(s.value(QStringLiteral("accountId")).toString().isEmpty()?QStringLiteral("●   Signed out"):QStringLiteral("●   Signed in · account %1").arg(s.value(QStringLiteral("accountId")).toString()));
        bannerState_->setText(QStringLiteral("●  %1%2").arg(state.toUpper(),detail.isEmpty()?QString():QStringLiteral("  ·  ")+detail));stateBadge_->setText(QStringLiteral("● ")+state.toUpper());prefix_->setText(prefix.isEmpty()?QStringLiteral("No active range"):prefix.toUpper());progress_->setValue(qBound(0,static_cast<int>(pct*10),1000));progressText_->setText(QStringLiteral("%1% complete").arg(pct,0,'f',2));const qint64 total=s.value(QStringLiteral("rangeCandidates")).toString().toLongLong();countText_->setText(prefix.isEmpty()?QStringLiteral("No active assignment"):QStringLiteral("%1 of %2 candidates").arg(prettyNumber(static_cast<double>(done)),prettyNumber(static_cast<double>(total))));
        const QString started=s.value(QStringLiteral("startedAt")).toString();const qint64 elapsed=s.value(QStringLiteral("elapsedSeconds")).toInteger();const QString lease=localDateTime(s.value(QStringLiteral("leaseExpiresAt")).toString());startedText_->setText(QStringLiteral("Started %1   ·   elapsed %2   ·   lease expires %3").arg(localDateTime(started),elapsedText(elapsed),lease));
        const bool paused=state.contains(QStringLiteral("paused"));
        backend_->setText(backend.isEmpty()?QStringLiteral("Backend not active"):backend);buildInfo_->setText(QStringLiteral("Evaluator build · %1").arg(s.value(QStringLiteral("evaluatorBuildId")).toString(QStringLiteral("not assigned"))));receiptSummary_->setText(s.value(QStringLiteral("lastReceipt")).toString().isEmpty()?QStringLiteral("Latest receipt: none recorded"):QStringLiteral("Latest receipt: %1").arg(s.value(QStringLiteral("lastReceipt")).toString()));
        const bool active=!prefix.isEmpty();runButton_->setEnabled(connected&&!active);pauseButton_->setEnabled(active&&!paused);resumeButton_->setEnabled(active&&paused);stopButton_->setEnabled(active);controlState_->setText(state==QStringLiteral("searching")?QStringLiteral("Range processing"):state==QStringLiteral("paused")?QStringLiteral("Paused safely"):state==QStringLiteral("uploading")?QStringLiteral("Uploading result"):state==QStringLiteral("offline")?QStringLiteral("Coordinator offline"):state.toUpper());controlHint_->setText(paused?QStringLiteral("Checkpoint is saved locally; lease time continues while paused."):active?QStringLiteral("Pause safely or stop after saving the current checkpoint."):QStringLiteral("Run asks the coordinator to request assigned work."));
        queueState_->setText(prefix.isEmpty()?QStringLiteral("No active assignment. Coordinator state: %1 · %2").arg(state,detail):QStringLiteral("%1 · %2% complete · %3 candidates checked").arg(state).arg(pct,0,'f',2).arg(prettyNumber(static_cast<double>(done))));queuePrefix_->setText(QStringLiteral("<span style='color:#6f9292;font-size:10px'>PREFIX</span><br><b>%1</b>").arg(prefix.isEmpty()?QStringLiteral("—"):prefix));queueJob_->setText(QStringLiteral("<span style='color:#6f9292;font-size:10px'>JOB</span><br><b>%1</b>").arg(job.isEmpty()?QStringLiteral("—"):job));queueLease_->setText(QStringLiteral("<span style='color:#6f9292;font-size:10px'>LEASE EXPIRES</span><br><b>%1</b>").arg(lease));
        receiptDetail_->setText(s.value(QStringLiteral("lastReceipt")).toString().isEmpty()?QStringLiteral("No server receipt recorded yet."):QStringLiteral("Latest durable receipt\n\n%1").arg(s.value(QStringLiteral("lastReceipt")).toString()));solverDetail_->setText(QStringLiteral("Backend: %1\nEvaluator build: %2\nObserved speed: %3 candidates/s").arg(backend.isEmpty()?QStringLiteral("not active"):backend,s.value(QStringLiteral("evaluatorBuildId")).toString(QStringLiteral("not assigned")),speed>0?prettyNumber(speed):QStringLiteral("measuring")));
        if(identity_){const QString id=s.value(QStringLiteral("accountId")).toString();identity_->setText(id.isEmpty()?QStringLiteral("Signed out"):QStringLiteral("Signed in · account %1").arg(id));}if(battery_&&reduced_){QSignalBlocker b1(battery_),b2(reduced_);battery_->setChecked(s.value(QStringLiteral("pauseOnBattery")).toBool());reduced_->setChecked(s.value(QStringLiteral("reducedResourceMode")).toBool());}
        cliText_->setPlainText(cliCommands());activityText_->setText(prefix.isEmpty()?QStringLiteral("%1 · %2").arg(state,detail):QStringLiteral("Assigned prefix %1 · %2 · %3").arg(prefix,state,localDateTime(started)));
        const QString key=s.value(QStringLiteral("accountId")).toString()+QLatin1Char('/')+job;
        if(key!=chartKey_){chartKey_=key;chartWidget_->clearSamples();}
        chartSubtitle_->setText(QStringLiteral("Progress captured in this window · recent trend projected through completion and 5 minutes beyond"));
        const qint64 now=QDateTime::currentMSecsSinceEpoch();
        const qint64 startedAtMs=QDateTime::fromString(started,Qt::ISODate).toMSecsSinceEpoch();
        if(active&&(state==QStringLiteral("searching")||pct>=100.0))chartWidget_->addSample(done,now);
        const qint64 etaAtMs=chartWidget_->estimatedCompletionAt(now,total,done);
        const double trendSpeed=chartWidget_->recentTrendRate(now);
        chartWidget_->setTimeline(startedAtMs,etaAtMs,total,now);
        etaMetric_->setText(QStringLiteral("<span style='color:#6f9292;font-size:10px'>ESTIMATED RANGE COMPLETION</span><br><span style='font-size:17px;font-weight:700;color:#b2f34a'>%1</span>").arg(paused?QStringLiteral("Paused"):etaAtMs>0?QDateTime::fromMSecsSinceEpoch(etaAtMs).toLocalTime().toString(QStringLiteral("h:mm:ss AP")):QStringLiteral("Measuring trend…")));
        speedMetric_->setText(QStringLiteral("<span style='color:#6f9292;font-size:10px'>2-MINUTE AVERAGE SEARCH SPEED</span><br><span style='font-size:17px;font-weight:700'>%1</span>").arg(trendSpeed>0?QStringLiteral("%1 /s").arg(prettyNumber(trendSpeed)):QStringLiteral("Measuring trend…")));
    }
protected:
    void resizeEvent(QResizeEvent *event) override { QMainWindow::resizeEvent(event); const auto direction=width()<1180?QBoxLayout::TopToBottom:QBoxLayout::LeftToRight; if(overviewColumns_)overviewColumns_->setDirection(direction);if(overviewLower_)overviewLower_->setDirection(direction); }
private:
    QStackedWidget *stack_{};QTimer poll_;QVector<QPushButton*> navButtons_;QBoxLayout *overviewColumns_{},*overviewLower_{};QLabel *crumb_{},*connection_{},*account_{},*bannerState_{},*stateBadge_{},*prefix_{},*progressText_{},*countText_{},*startedText_{},*etaMetric_{},*speedMetric_{},*backend_{},*buildInfo_{},*queueInfo_{},*receiptSummary_{},*activityText_{},*controlState_{},*controlHint_{},*queueState_{},*queuePrefix_{},*queueJob_{},*queueLease_{},*receiptDetail_{},*solverDetail_{},*identity_{},*feedback_{},*chartSubtitle_{};QProgressBar *progress_{};ProgressChart *chartWidget_{};QTextEdit *cliText_{};QPushButton *runButton_{},*pauseButton_{},*resumeButton_{},*stopButton_{},*login_{};QLineEdit *server_{};QCheckBox *battery_{},*reduced_{};QString chartKey_;
};
}

int main(int argc,char **argv) {
    QApplication app(argc,argv);QCoreApplication::setOrganizationName(QStringLiteral("4917"));QCoreApplication::setApplicationName(QStringLiteral("4917-agent"));const QIcon icon(QStringLiteral(":/brand/brand-mark.svg"));app.setWindowIcon(icon);DesktopWindow window;window.setWindowIcon(icon);
    StoredCredential credential;QString error;const QString serverUrl=configuredServerUrl();if(CredentialStore().load(&credential,&error)&&!serverUrl.isEmpty())ensureCoordinator(QUrl(serverUrl),nullptr);window.show();return app.exec();
}
