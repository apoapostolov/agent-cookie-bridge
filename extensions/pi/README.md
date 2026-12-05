# Agent Cookie Bridge for Pi

Three Pi tools are backed by the local Agent Cookie Bridge host. `acb_discover` lists allowlisted domains with cookie state and no values. `acb_export` reads one named cookie for one allowlisted domain. `acb_fetch` sends one request through the signed-in browser. All tools call `http://127.0.0.1:<port>` with the bearer token and `X-Caller` name read from `~/.agent-cookie-bridge/config.json`.

## Tools

- `acb_discover(force?)`: one entry per allowlisted domain with presence, count, distinct names and session or expiry state. No cookie values are returned, and an empty allowlist returns an empty list. Protected domains omit names unless `force` is used by an explicit interactive caller; forced discovery writes an audit entry.
- `acb_export(domain, name, force?)`: one named cookie. Protected domains return a warning with no value. Force is interactive only.
- `acb_fetch(url, method?, headers?, body?)`: one browser-mediated request. The browser applies its own `Set-Cookie` responses.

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

`init --allowlist` sets the export allowlist. To fetch a custom domain, add it to `fetchAllowlist` in `~/.agent-cookie-bridge/config.json`. That list holds the protected domains by default. Restart `serve` after `init --force`, because the running host keeps its startup config.

The tools also accept `ACB_HOME` for a different config directory and `ACB_CALLER` to choose the caller. Set `ACB_HOME` to an absolute path so the host and the tools read the same file. Set `ACB_CALLER` to an interactive caller before using `force`; with no explicit caller, force is refused.

## Safety

- Cookies are credentials. A returned value is only a tool result for the caller. This file never logs or stores it.
- `acb_export` sends one domain and one cookie name. Protected domains return a warning with no value. Force is interactive only, writes an audit entry, and is refused for cron and unattended callers.
- `acb_discover` returns names and state without cookie values. Protected domains keep their names hidden by default. Force needs an interactive caller and writes an audit entry without a value.
- `acb_fetch` leaves cookies in the browser. The browser applies its own `Set-Cookie` responses. The fetch allowlist is checked on the URL you pass, while the browser follows redirects, so redirect targets are not rechecked. Send dependent state-changing fetches one at a time and check their effects before retrying a timeout.
- `expirationDate` is the local deletion time. No refresh is scheduled from it.
- There is no bulk dump of cookie values. Discovery lists names and state for allowlisted domains only.
