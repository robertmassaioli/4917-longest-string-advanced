# 049: Keep the screen awake during live work

**Status:** Implemented  
**Created:** 2026-12-13

## Goal

Prevent a visible browser from dimming its screen while it is actively searching
a candidate range. This keeps long-running volunteer work observable and avoids
the device suspending the page during compute.

## Behavior

1. Request the Screen Wake Lock while the live-run state is `running` or
   `active`.
2. Keep the lock while the user navigates to another page in the same app. The
   run page remains mounted in the app shell, so its wake-lock lifecycle is
   tied to run state rather than the selected route.
3. Release the lock when work pauses, finishes, stops, or waits outside active
   computation (including scheduled and result-upload states).
4. Follow browser behavior when the page becomes hidden: the browser may
   release the lock, and the app should request it again when the page becomes
   visible while work is still active.
5. Treat wake-lock support as best-effort. Insecure origins, unsupported
   browsers, and rejected requests must not interrupt the run.

## Implementation

Reuse the existing `useWakeLockWhile` lifecycle used by device speed tests.
Apply it in `LiveRunPageView` using the run state, which remains mounted across
in-app navigation. No separate user control is needed because active work
itself is the request to keep the screen awake.

## Validation notes

- Confirm active/running state requests a screen wake lock.
- Confirm paused, scheduled, uploading, and idle states do not hold a lock.
- Confirm navigating to another route does not release the lock while work
  continues.
- Confirm an unavailable or rejected wake-lock API does not affect run state.
