#include "4917-client/system-power.hpp"

#include <QtGlobal>

#ifdef Q_OS_MACOS
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/ps/IOPowerSources.h>
#include <IOKit/ps/IOPSKeys.h>
#elif defined(Q_OS_WIN)
#define NOMINMAX
#include <windows.h>
#elif defined(Q_OS_LINUX)
#include <QDir>
#include <QFile>
#include <QTextStream>
#endif

namespace i4917::client {

bool isOnBatteryPower() {
#ifdef Q_OS_MACOS
    CFTypeRef info = IOPSCopyPowerSourcesInfo();
    if (!info) return false;
    CFArrayRef sources = IOPSCopyPowerSourcesList(info);
    bool onBattery = false;
    if (sources) {
        for (CFIndex index = 0; index < CFArrayGetCount(sources); ++index) {
            const auto source = static_cast<CFTypeRef>(CFArrayGetValueAtIndex(sources, index));
            CFDictionaryRef description = IOPSGetPowerSourceDescription(info, source);
            if (!description) continue;
            const auto state = static_cast<CFStringRef>(CFDictionaryGetValue(description, kIOPSPowerSourceStateKey));
            if (state && CFStringCompare(state, CFSTR("Battery Power"), 0) == kCFCompareEqualTo) {
                onBattery = true;
                break;
            }
        }
        CFRelease(sources);
    }
    CFRelease(info);
    return onBattery;
#elif defined(Q_OS_WIN)
    SYSTEM_POWER_STATUS status{};
    return GetSystemPowerStatus(&status) != 0 && status.ACLineStatus == 0 && status.BatteryFlag != 255;
#elif defined(Q_OS_LINUX)
    const QDir supplies(QStringLiteral("/sys/class/power_supply"));
    for (const QString &entry : supplies.entryList(QDir::Dirs | QDir::NoDotAndDotDot)) {
        QFile type(supplies.filePath(entry + QStringLiteral("/type")));
        QFile status(supplies.filePath(entry + QStringLiteral("/status")));
        if (!type.open(QIODevice::ReadOnly) || !status.open(QIODevice::ReadOnly)) continue;
        if (type.readAll().trimmed() == "Battery" && status.readAll().trimmed() == "Discharging") return true;
    }
    return false;
#else
    return false;
#endif
}

} // namespace i4917::client
