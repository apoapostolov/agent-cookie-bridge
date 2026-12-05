<div align="center">

<img src="assets/icon-128.png" width="96" alt="Agent Cookie Bridge mark: a robot above a bitten cookie">

<h1>Agent Cookie Bridge</h1>

<p>Local, consent-gated cookie access for AI agents.</p>

</div>

<img src="assets/hero.webp" width="100%" alt="A browser window and a terminal joined by a bridge with a cookie crossing it">

Agent Cookie Bridge lets an agent read named cookies from a signed-in browser profile through a local API. A browser extension is the only component with cookie access. The local host process is the agent-facing API and the transport between the agent and the extension.

The bridge reads cookies only. It never reads saved passwords and never opens the browser's on-disk cookie jar. Chrome and Firefox do not expose saved passwords to extensions, so password access stays outside this project.

## Two paths

**Named cookie export** handles an on-demand read of one cookie for one allowlisted domain. The host checks the allowlist, the extension reads the cookie through the browser API, and the answer includes expiry metadata. There is no bulk cookie dump and no timer that reads every cookie. A cron job can call the same API for specific names at whatever interval it needs.

**Browser-mediated fetch** handles Google and other protected sessions. The agent sends a request, and the extension performs it through the browser with the profile's cookies. The browser carries its own fingerprint, and a server `Set-Cookie` response is applied inside the profile. The agent receives status, headers and body. It never receives cookie values. Use this path when a session has to survive.

**Discovery** reports which allowlisted domains have cookies. It returns domain, presence, count, distinct names and session or expiry state, with no values. Protected domains omit names by default.

The extension and host talk over Chrome or Firefox native messaging, so that path opens no port. The agent-facing API is a CLI and an HTTP endpoint bound to `127.0.0.1`. The host requires a bearer token and a caller from its allowlist, sends no CORS headers, and writes an audit file that stores metadata only.

## Protected domains

Nine domains are protected by default, including Google properties. A protected domain returns a warning and no value. Interactive force with `--force --interactive` overrides it and writes an audit entry; unattended callers cannot force.

`expirationDate` is the local deletion time. Reading a cookie again never produces a new cookie. Only a server `Set-Cookie` response rotates a session, and the bridge schedules no refresh from expiry.

## Discovery

```bash
node packages/host/bin/bridge.js discover --caller cli
```

The host asks the browser through native messaging and returns one entry per allowlisted domain: `domain`, `hasCookies`, `cookieCount`, `cookieNames`, `sessionCookieCount`, `persistentCookieCount` and `earliestExpirationDate`. An empty allowlist returns an empty list. A protected domain reports `protected: true` with counts and a warning, but no names or values. `--force --interactive` reveals names for an interactive caller and writes an audit line; unattended callers cannot force.

The HTTP call is `GET /v1/discover` with the same token and caller headers. It accepts optional `force=true` and `interactive=true` query flags.

## Set up the host

```bash
npm install
npm run build
node packages/host/bin/bridge.js init --allowlist example.test
node packages/host/bin/bridge.js serve
```

On macOS and Linux, native host registration and the test suite need Python 3. The CLI uses `python3` by default and honors `PYTHON` when that variable names a different command.

On macOS and Linux, register the native host with the Node CLI. The CLI publishes a POSIX launcher in the install directory and writes the native messaging manifest for the selected browser. Pass an absolute install directory, and pass an absolute profile directory for Firefox.

Set `EXTENSION_ID` to the ID shown in Chrome, then run this command.

```bash
node packages/host/bin/register-native-host.js --browser chrome --extension-id "$EXTENSION_ID" --write-manifest --install-dir "$HOME/.local/share/AgentCookieBridge"
node packages/host/bin/register-native-host.js --browser firefox --profile-dir "/Users/<name>/Library/Application Support/Firefox/Profiles/<profile>" --install-dir "$HOME/.local/share/AgentCookieBridge"
```

The Firefox command shows the macOS profile path. Use the active Linux profile path on Linux.

`init` writes `~/.agent-cookie-bridge/config.json` and prints the token and port. Keep the token private. `serve` listens on `127.0.0.1` only and stays in the foreground.

### Chrome

1. Open `chrome://extensions`, enable Developer mode and choose **Load unpacked**. Select `packages/chrome/dist`.
2. Copy the extension ID from the card.
3. Register the native messaging host with that ID:

```bash
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser chrome -ExtensionId <extension-id>
```

The script publishes the versioned prebuilt launcher under `%LOCALAPPDATA%\AgentCookieBridge`, writes a sidecar with the current Node and host-script paths, and writes `native-host-chrome.json` there too. The launcher reads the sidecar at runtime, so moving the checkout or Node only needs another registration. The Chrome registry key for `com.agent_cookie_bridge` points at that Chrome manifest. Use `-DryRun` first to see the exact paths.

### Firefox and Zen

1. Open `about:debugging`, choose **This Firefox** or **This Zen**, then **Load Temporary Add-on** and select `packages/firefox/dist/manifest.json`. A temporary add-on is removed when the browser closes.
2. Register the native messaging manifest in the active profile:

```bash
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser firefox -ProfileDir "C:/Users/<name>/AppData/Mozilla/Firefox/Profiles/<profile>"
```

The script writes `native-host-firefox.json` under `%LOCALAPPDATA%\AgentCookieBridge`, copies it to `<ProfileDir>\native-messaging-hosts\com.agent_cookie_bridge.json`, and sets the Mozilla `NativeMessagingHosts` key for `com.agent_cookie_bridge`. The add-on ID is fixed at `bridge@agent-cookie-bridge.local`. The Firefox manifest declares `background.scripts` and omits `background.service_worker`, which Firefox does not support.

### Register both browsers

Register Chrome first, then Firefox. Each browser gets its own manifest, so the second command leaves the first registration intact, and both manifests use the same versioned launcher and runtime sidecar.

```bash
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser chrome -ExtensionId <extension-id> -DryRun
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser firefox -ProfileDir "C:/Users/<name>/AppData/Mozilla/Firefox/Profiles/<profile>" -DryRun
```

Drop `-DryRun` to publish the launcher, write the sidecar, manifests and profile copy, and set the Chrome and Mozilla registry keys. Installation does not need a Rust toolchain; `packages/host/scripts/native-host-launch.rs` is kept for reproducibility.

## Use

Export one named cookie from an allowlisted domain:

```bash
node packages/host/bin/bridge.js export --domain example.test --name sid --caller cli
```

Fetch a protected session through the browser without receiving its cookie values:

```bash
node packages/host/bin/bridge.js fetch --url https://accounts.google.com/api/me --caller cli
```

List cookie state for allowlisted domains without values:

```bash
node packages/host/bin/bridge.js discover --caller cli
```

All commands read the token from `~/.agent-cookie-bridge/config.json`. Pass `--token` to override it. The same calls are available over HTTP as `POST /v1/export`, `POST /v1/fetch` and `GET /v1/discover` with `Authorization: Bearer <token>` and `X-Caller: <name>` headers, plus `GET /v1/status`. Pi and MCP callers get `acb_discover`, `acb_export` and `acb_fetch`.

## Security

- Every HTTP call needs the bearer token and a caller from the configured list. The listener binds `127.0.0.1`; cross-origin requests and CORS preflight are refused.
- The extension reads named cookies through `browser.cookies`, one at a time, for domains the host allows. It never reads the on-disk cookie store or saved passwords.
- Discovery reads names and metadata only. Protected domains omit names unless an interactive caller forces the read. No discovery response contains a cookie value.
- Forced protected reads are interactive only and are recorded with metadata. No log line contains a cookie value.
- The browser-mediated path returns status, headers and body only. `Set-Cookie` headers are filtered from the response, and the browser applies them inside the profile.
- There is no analytics, telemetry or external network call from the host or extension beyond a fetch the caller requested.

## Check the build

```bash
npm test
npm run lint:firefox
```

To rebuild the committed icons from the approved source, install the Python dependency and run the export script:

```bash
python -m pip install -r tools/requirements.txt
python tools/prepare_icon.py
```

The script checks the source SHA-256 and writes the four PNG sizes into `assets/`.

`npm test` built both extension packages, ran the policy and protocol checks, executed the shipped background script in a Node `vm` harness, exercised the native messaging relay and drove the HTTP endpoint on `127.0.0.1`. It passed 57 tests with exit 0. `web-ext lint` reported zero errors, zero warnings and zero notices with exit 0.

Chrome cannot reload an unpacked extension from automation. Installation in a signed-in browser, live cookie reads, live Google session behavior and real native host registration writes remain unverified. The browser owner has not loaded either extension yet. Do not treat this build as proven in a live browser.

## Release notes

See [RELEASE_NOTES.md](RELEASE_NOTES.md) for version 1.0.0.
