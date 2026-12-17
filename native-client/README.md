# Native volunteer client

`4917-agent` and `4917-desktop` are the authenticated native worker for the
longest-program campaign. Both use one per-user coordinator process. The
coordinator owns the account-scoped SQLite checkpoint/outbox, lease requests,
solver, and submissions; the command line and Qt window control it over a
current-user-only local socket.

## Build

Install Qt 6 (Core, Network, Gui, Widgets), Protobuf, and SQLite development
libraries, then build from the repository root:

```sh
cmake -S native-client -B build/native-client -DCMAKE_BUILD_TYPE=Release
cmake --build build/native-client --parallel
ctest --test-dir build/native-client --output-on-failure
```

For a headless build without Qt Widgets:

```sh
cmake -S native-client -B build/native-cli-only -DCMAKE_BUILD_TYPE=Release \
  -DI4917_BUILD_GUI=OFF -DBUILD_TESTING=OFF
cmake --build build/native-cli-only --parallel
```

To stage an installable build under a chosen prefix:

```sh
cmake --install build/native-client --prefix "$PWD/build/native-stage"
```

On macOS, the desktop target is an `.app` bundle. Build and stage a release
bundle with:

```sh
cmake -S native-client -B build/native-release -DCMAKE_BUILD_TYPE=Release
cmake --build build/native-release --parallel
cmake --install build/native-release --prefix "$PWD/build/native-stage"
"$(brew --prefix qt)/bin/macdeployqt" build/native-stage/4917-desktop.app -always-overwrite
```

Before distributing a macOS build, sign the app and the separately installed
CLI with the developer's Developer ID certificate, verify the signatures, then
submit and staple the notarization ticket using Apple's `notarytool` and
`stapler`. Signing credentials and team identifiers belong in the developer's
local signing setup or CI secrets, never in this repository. The current
project does not yet produce an automated signed/notarized release artifact.
The `macdeployqt` path may differ for a Qt installer installation.

The CMake install target also stages native executables and this guide on Linux
and Windows. Linux headless builds are supported by the portable CPU backend.
Windows credential ACL code is present, but packaging and its ACL tests have
not yet been verified on a Windows runner. Neither macOS nor other platforms
currently ship a campaign-certified Metal backend; the app reports the C++ CPU
backend accurately.

## Sign in and run

Set the website URL once for the shell, or pass `--server` to `login` and
`run`. The website must be HTTPS; HTTP is allowed only for localhost development.

```sh
export P18_SERVER_URL=https://your-development-domain
./build/native-client/4917-agent login
./build/native-client/4917-agent identity
./build/native-client/4917-agent run
```

The identity command prints the semantics revision, SHA-256 of the actual
`4917-agent` executable, backend, and platform. An administrator must run the
native evaluator conformance suite, then certify that exact identity for the
campaign under **Administration → Campaign operations → Certified evaluator
builds**. Until then, the server rejects native lease requests. Rebuilding the
executable changes its SHA-256 and requires a new certification.

`run` starts the per-user coordinator if necessary, resumes processing, and
prints JSON status once per second. Use `run --detach` to return after starting
or resuming it, `run --json` for one status response, and `status --json`,
`pause`, `resume`, or `stop` to inspect/control the same run. Ctrl-C pauses at
the next saved solver boundary. `logout` asks the website to revoke the device
credential before removing it locally (set `P18_SERVER_URL` or pass
`--server`). Device codes and access tokens expire after 15 minutes; refresh
tokens expire after 90 days and rotate on every successful refresh. The token
scopes are `campaign:read`, `campaign:lease`, and `campaign:submit`. Approval
codes are single use. The server returns explicit pending, slow-down, denied,
expired, and revoked responses; the client increases its polling delay when
asked and requires a new browser approval after revocation/expiry. Device
credentials cannot authorize account administration or browser-session routes.
Use `pause-on-battery` to pause work while unplugged and automatically resume
when external power returns, or `allow-battery` to let work continue on battery.
Use `reduced-resource` to add a 40 ms gap between solver chunks, or `full-speed`
to remove that gap. The desktop exposes both preferences as saved checkboxes.
The current local API does not configure an additional request-rate limit;
device-code polling is bounded by the server-issued interval and its
`slow_down` response. A deployment-facing rate limit remains a hardening item.

The Qt window is `./build/native-client/4917-desktop`. It supports device-code
sign-in and shows the same coordinator's range, rate, ETA, lease expiry, and
receipt state. It does not start compute merely because sign-in completed. Its
optional battery policy pauses at a solver chunk boundary and resumes when the
platform reports external power.

## Data and evaluator limits

The refresh token is stored separately from work data in a permission-restricted
per-user credential file. On Unix-like systems the file and directory are
owner-only; on Windows the client installs and verifies a protected DACL for
the current user and refuses persistence if it cannot. Work checkpoints and
receipts live in a private per-user SQLite file with the account ID in every
work key. Switching accounts cannot resume another account's assignment.

The current backend is the portable C++ CPU range evaluator. It evaluates the
full assigned nine-nibble suffix exactly and checkpoints complete canonical
winner/outcome data. It does not yet use the existing Metal executable; a
Metal backend must first expose the same assignment contract and pass the same
conformance suite. The fixed server lease is 24 hours; local checkpoints do
not renew it. The coordinator leaves expired work and rejected receipts for
inspection rather than claiming that they were accepted.

The first release supports one campaign adapter: `longest-program-search-v1`.
Browser cookies are never read or reused. Diagnostic/status output contains no
access or refresh token.
