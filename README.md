# Agent Cookie Bridge

Agent Cookie Bridge lets an AI agent read named cookies from a signed-in browser profile through a local API. A browser extension is the only component with cookie access. The local host process is the agent-facing API and the transport between the agent and the extension.

The bridge reads cookies only. It never reads saved passwords and never opens the browser's on-disk cookie jar. Chrome and Firefox do not expose saved passwords to extensions, so password access stays outside this project.

## Two paths

**Named cookie export** handles an on-demand read of one cookie for one allowlisted domain. The host checks the allowlist, the extension reads the cookie through the browser API, and the answer includes expiry metadata. There is no bulk cookie dump and no timer that reads every cookie. A cron job can call the same API for specific names at whatever interval it needs.

**Browser-mediated fetch** handles Google and other protected sessions. The agent sends a request, and the extension performs it through the browser with the profile's cookies. The browser carries its own fingerprint, and a server-side `Set-Cookie` response is applied inside the profile. The agent receives status, headers and body. It never receives cookie values. Use this path when a session has to survive.

The extension and host talk over Chrome or Firefox native messaging, so that path opens no port. The agent-facing API is a CLI and an HTTP endpoint bound to `127.0.0.1`. The host requires a bearer token and a caller from its allowlist on every HTTP call, refuses browser cross-origin requests, sends no CORS headers, and writes no telemetry. The only outbound request an extension makes is the browser-mediated fetch the agent asked for.

## Consent gate

Export starts from deny. Only domains in the host `allowlist` can be read. Google properties and providers that commonly bind sessions to client signals form a protected set; a protected domain returns a structured warning and no value. The default set lives in `packages/core/src/shared.js` and can be extended in the host config.

The `force` flag overrides a protected domain for an interactive caller. Each force writes a line to `~/.agent-cookie-bridge/audit.jsonl` with timestamp, caller, domain, cookie name and whether force was used. Cookie values are never written to that file. A caller listed in `unattendedCallers` cannot use force, even when it claims to be interactive, and protected domains stay out of unattended pulls even when force is configured for interactive use.

This gate controls consent. It does not protect a session. Reading a cookie leaves the session valid. Replaying that cookie from another IP address or browser fingerprint is what breaks the session, because the server checks the new context against the one it issued the cookie to.

## Expiry metadata

When the browser reports `expirationDate`, the export response includes it. A session cookie comes back with `session: true` and no expiry date. `expirationDate` says when the browser will delete the cookie locally. Reading the cookie again never produces a new value. Only a server response can set a new cookie. No scheduler in this project treats expiry as a refresh trigger.

## Install

Node 20 or newer is required. This repository was built and tested on Node 26.12.1. Work from the checkout root.

```bash
npm install
npm run build
node packages/host/bin/bridge.js init --allowlist example.test
node packages/host/bin/bridge.js serve
```

`init` writes `~/.agent-cookie-bridge/config.json` and prints the token and port. Keep the token private. `serve` listens on `127.0.0.1` only and stays in the foreground.

### Chrome

1. Open `chrome://extensions`, enable Developer mode and choose **Load unpacked**. Select `packages/chrome/dist`.
2. Copy the extension ID from the card.
3. Register the native messaging host with that ID:

```bash
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser chrome -ExtensionId <extension-id>
```

The script writes the shared wrapper `native-host.cmd` and `native-host-chrome.json` under `%LOCALAPPDATA%\AgentCookieBridge`, then points the Chrome registry key for `com.agent_cookie_bridge` at that Chrome manifest. Use `-DryRun` first to see the exact paths.

### Firefox and Zen

1. Open `about:debugging`, choose **This Firefox** or **This Zen**, then **Load Temporary Add-on** and select `packages/firefox/dist/manifest.json`. A temporary add-on is removed when the browser closes.
2. Register the native messaging manifest in the active profile:

```bash
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser firefox -ProfileDir "C:/Users/<name>/AppData/Mozilla/Firefox/Profiles/<profile>"
```

The script writes `native-host-firefox.json` under `%LOCALAPPDATA%\AgentCookieBridge` and copies it to `<ProfileDir>\native-messaging-hosts\com.agent_cookie_bridge.json`. The add-on ID is fixed at `bridge@agent-cookie-bridge.local`. The Firefox manifest declares `background.scripts`, which Firefox runs, alongside `background.service_worker` for a shared cross-browser source.

### Register both browsers

Register Chrome first, then Firefox. Each browser gets its own manifest, so the second command leaves the first registration intact, and both manifests use the same `native-host.cmd` wrapper.

```bash
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser chrome -ExtensionId <extension-id> -DryRun
powershell.exe -NoProfile -File packages/host/scripts/register-native-host.ps1 -Browser firefox -ProfileDir "C:/Users/<name>/AppData/Mozilla/Firefox/Profiles/<profile>" -DryRun
```

Drop `-DryRun` to write the wrapper, manifests and profile copy, and to set the Chrome registry key.

## Use

Export one named cookie from an allowlisted domain:

```bash
node packages/host/bin/bridge.js export --domain example.test --name sid --caller cli
```

Fetch a protected session through the browser without receiving its cookie values:

```bash
node packages/host/bin/bridge.js fetch --url https://accounts.google.com/api/me --caller cli
```

Both commands read the token from `~/.agent-cookie-bridge/config.json`. Pass `--token` to override it. Adding `--force --interactive` to an export allows a protected domain and writes the audit entry described above. The same calls are available over HTTP as `POST /v1/export` and `POST /v1/fetch` with `Authorization: Bearer <token>` and `X-Caller: <name>` headers, plus `GET /v1/status`.

## Check the build

```bash
npm test
npm run lint:firefox
```

The tests build both extension packages, run the policy and protocol checks, execute the shipped background script in a Node `vm` harness, exercise the native messaging relay and drive the HTTP endpoint on `127.0.0.1`. `web-ext lint` reports zero errors. It reports one warning because Firefox does not support the shared `background.service_worker` key; the `background.scripts` key is the one Firefox runs.

Chrome cannot reload an unpacked extension from automation, and this run had no signed-in browser to drive. Browser installation, live cookie reads and live Google session behavior remain unproven.

## Security

- Every HTTP call needs the bearer token and a caller from the configured list. The listener binds `127.0.0.1`; cross-origin requests and CORS preflight are refused.
- The extension reads named cookies through `browser.cookies`, one at a time, for domains the host allows. It never reads the on-disk cookie store or saved passwords.
- Forced protected reads are interactive only and are recorded with metadata. No log line contains a cookie value.
- The browser-mediated path returns status, headers and body only. `Set-Cookie` headers are filtered from the response, and the browser applies them inside the profile.
- There is no analytics, telemetry or external network call from the host or extension beyond a fetch the caller requested.

Manifests and packages declare version `0.1.0` because a manifest needs a version. The project has no release, tag or licence choice.
