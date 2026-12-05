# Agent Cookie Bridge 1.0.0

Agent Cookie Bridge is a local tool that lets an agent read named cookies from a signed-in browser profile through a local API. A browser extension is the only component with cookie access. The local host is the agent-facing API and the transport between the agent and the extension.

This is the first public release. It reads cookies only, never saved passwords, and never opens the browser's on-disk cookie jar.

## What it does

- **Named cookie export.** An on-demand read of one cookie for one allowlisted domain. The host checks the allowlist, the extension reads the cookie through the browser API, and the answer includes expiry metadata. There is no bulk dump and no timer that reads every cookie.
- **Browser-mediated fetch.** For Google and other protected sessions, the extension performs the request through the browser with the profile's cookies. The browser carries its own fingerprint and applies server `Set-Cookie` responses inside the profile. The agent receives status, headers and body, never cookie values.
- **Default-deny allowlist.** The host reads only named cookies for domains the operator allows. Nine domains are protected by default, including Google properties. A protected domain returns a warning and no value. Interactive force with `--force --interactive` overrides it and writes an audit entry; unattended callers cannot force.
- **Local-bound host.** The API binds to `127.0.0.1` and requires a bearer token and a caller from the configured list. It sends no CORS headers, and its audit file stores metadata only. No log line contains a cookie value.
- **Expiry metadata without refresh.** `expirationDate` is the local deletion time. Reading again never produces a new cookie. Only a server `Set-Cookie` response rotates a session, and no refresh is scheduled from expiry.
- **Chrome, Firefox and Zen.** Chrome takes a manual unpacked load. Firefox and Zen use a temporary add-on that disappears when the browser closes. Native host registration writes `native-host-chrome.json` for Chrome and `native-host-firefox.json` for Firefox, sharing one wrapper.

## Get started

Install dependencies, build, initialise the host and start it:

```bash
npm install
npm run build
node packages/host/bin/bridge.js init --allowlist example.test
node packages/host/bin/bridge.js serve
```

`init` prints the bearer token and port. Keep the token private. Load the Chrome extension from `packages/chrome/dist` or the temporary Firefox add-on from `packages/firefox/dist/manifest.json`, then register the native host for the browser you loaded. The full steps are in the [README](README.md).

## Verification and limits

At this checkout, `npm test` passed 26 tests with exit 0, and `web-ext lint` reported zero errors with one expected `background.service_worker` warning for Firefox.

Installation in a signed-in browser, live cookie reads, live Google session behavior and real native host registration writes remain unverified. The browser owner has not loaded either extension yet. Do not treat this release as proven in a live browser.
