#pragma once

namespace i4917::client {

// Returns true only when the platform reports that the computer is on battery.
// Unknown power state is treated as external power so the client does not stop
// work merely because a platform does not expose a battery API.
bool isOnBatteryPower();

} // namespace i4917::client
