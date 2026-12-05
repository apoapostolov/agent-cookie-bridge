---
name: agent-cookie-bridge
description: "Use for Agent Cookie Bridge domain discovery, cookie export, browser-mediated fetch, host setup, native messaging registration, and cron pulls."
version: 1.0.0
author: Apostol Apostolov (apoapostolov), Hermes Agent
license: MIT
category: software-development
platforms: [windows]
metadata:
  hermes:
    tags: [agent-cookie-bridge, cookies, browser-extension, native-messaging, local-api]
---

It reads named cookies from a signed-in browser profile through a local host process. It reads no saved passwords and never opens the browser's on-disk cookie jar. The browser extension is the only component with cookie access.

## Two paths

**Named export** reads one named cookie for an allowlisted domain on demand. There is no bulk cookie dump. A cron job may request specific names at a fixed interval.

**Browser-mediated fetch** handles protected sessions. The agent sends a request, the extension performs it through the browser with profile cookies, and the browser applies any server `Set-Cookie` response inside the profile. The agent receives status, headers and body. Cookie values never leave the browser on this path.

**Discovery** answers which allowlisted domains have cookies. It reports domain, presence, count, distinct names and session or expiry state, with no values. Protected domains omit names by default.

## Config and daemon

Config lives at `~/.agent-cookie-bridge/config.json`, created by `init`. The allowlist starts empty and the policy defaults to deny, so an empty allowlist returns no cookie values. The daemon must be running for any API call. It binds `127.0.0.1` and requires a bearer token and a caller from the config allowlist.

Exact commands for this local install:

```bash
node C:/git-public/agent-cookie-bridge/packages/host/bin/bridge.js init --allowlist example.test,another.test
node C:/git-public/agent-cookie-bridge/packages/host/bin/bridge.js serve
node C:/git-public/agent-cookie-bridge/packages/host/bin/bridge.js status
node C:/git-public/agent-cookie-bridge/packages/host/bin/bridge.js discover --caller cli
node C:/git-public/agent-cookie-bridge/packages/host/bin/bridge.js export --domain example.test --name sid --caller cli
node C:/git-public/agent-cookie-bridge/packages/host/bin/bridge.js fetch --url https://accounts.google.com/api/me --caller cli
```

`init` prints the token and port. Keep the token private. `serve` stays in the foreground. The same calls work over loopback HTTP at `/v1/export`, `/v1/fetch`, `GET /v1/discover` and `/v1/status` with `Authorization: Bearer <token>` and `X-Caller: <name>` headers. Discovery accepts optional `force=true` and `interactive=true` query flags.

## Protected domains and force

Google properties and providers that bind sessions to client signals form a protected set. A protected export returns a structured warning and no value. Adding `--force --interactive` overrides the warning for an interactive caller and writes one audit line to `~/.agent-cookie-bridge/audit.jsonl` with timestamp, caller, domain, cookie name and whether force was used. No audit line carries a cookie value.

Callers listed in `unattendedCallers` cannot force, even when they claim to be interactive. Protected domains stay out of unattended pulls when force is configured for interactive use. Discovery follows the same rule. A protected domain reports `protected: true` with presence and counts but no names or values unless an interactive caller forces it; a forced discovery writes an audit line. An empty export allowlist makes discovery return an empty list.

## Expiry

`expirationDate` is the time when the browser deletes the cookie locally. Reading the cookie again never produces a new value. Only a server `Set-Cookie` response rotates a session. Never schedule a refresh from an expiry value. A session cookie is reported with `session: true` and no expiry date.

## Cron

Add the caller to both `callers` and `unattendedCallers` in the config file. Request specific named cookies for allowlisted domains. Exclude protected domains from the unattended pull. Use the same `export` command with `--caller <name>` and no `force` flag. Discovery with protected domains is for interactive use only; do not schedule it as an unattended pull.

## Browsers

Chrome needs a manual unpacked load from `C:/git-public/agent-cookie-bridge/packages/chrome/dist`. Copy the extension ID from the card before registering the native host.

Firefox and Zen load the add-on from `C:/git-public/agent-cookie-bridge/packages/firefox/dist/manifest.json` through `about:debugging`. The add-on is temporary and disappears when the browser closes.

```bash
powershell.exe -NoProfile -File C:/git-public/agent-cookie-bridge/packages/host/scripts/register-native-host.ps1 -Browser chrome -ExtensionId <extension-id>
powershell.exe -NoProfile -File C:/git-public/agent-cookie-bridge/packages/host/scripts/register-native-host.ps1 -Browser firefox -ProfileDir "C:/Users/<name>/AppData/Mozilla/Firefox/Profiles/<profile>"
```

The script publishes one versioned prebuilt EXE under `%LOCALAPPDATA%\AgentCookieBridge`, writes a sidecar with the current Node and host-script paths, and writes `native-host-chrome.json` and `native-host-firefox.json` there too. Both manifests use that EXE. The Firefox manifest is copied to `<ProfileDir>\native-messaging-hosts\com.agent_cookie_bridge.json`, and the Mozilla registry key for `com.agent_cookie_bridge` points at the Firefox manifest. Add `-DryRun` to print the exact paths before writing.

## Transport

The extension and host use native messaging, so that path opens no port. The agent-facing API is a CLI plus an HTTP endpoint on `127.0.0.1`. There is no telemetry, no analytics and no external network call from the extension or host beyond a fetch the caller requested.

## Evidence

Prove a call with command output. Do not claim a cookie value was read without the response. Report a protected-domain warning or a policy deny as the result it is. Discovery proves presence and names. It does not prove that a session still works. The Node `vm` harness proves shipped background logic only; browser installation and live Google session behavior need a real signed-in profile.

## Repo copy note

This file is the repo copy of the installed Hermes skill. The installed copy in the Hermes skill library at `C:/Users/theap/AppData/Local/hermes/skills/software-development/agent-cookie-bridge/SKILL.md` is the source of truth for this text.
