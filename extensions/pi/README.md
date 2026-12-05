# Agent Cookie Bridge for Pi

Two Pi tools are backed by the local Agent Cookie Bridge host. `acb_export` reads one named cookie for one allowlisted domain. `acb_fetch` sends one request through the signed-in browser. Both tools call `http://127.0.0.1:<port>` with the bearer token and `X-Caller` name read from `~/.agent-cookie-bridge/config.json`.

## Install

```bash
pi install C:/git-public/agent-cookie-bridge/extensions/pi
```

The extension file can also be copied into your Pi extensions directory. A new Pi session is needed for registered tools to appear. This extension is not installed in the run that packaged it.

## Before first use

Start and initialize the host from the repository root:

```bash
node packages/host/bin/bridge.js init --allowlist example.test
node packages/host/bin/bridge.js serve
```

`init` writes the config file and prints the token. Keep the token private. If the config file is missing or the daemon is down, both tools return an error naming those two commands.

## Safety

- Cookies are credentials. A returned value is only a tool result for the caller. This file never logs or stores it.
- `acb_export` sends one domain and one cookie name. Protected domains return a warning with no value. Force is interactive only, writes an audit entry, and is refused for cron and unattended callers.
- `acb_fetch` leaves cookies in the browser. The browser applies its own `Set-Cookie` responses.
- `expirationDate` is the local deletion time. No refresh is scheduled from it.
- There is no bulk dump and no all-cookies call.
