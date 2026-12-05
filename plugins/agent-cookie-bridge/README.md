# agent-cookie-bridge

An MCP server for the local Agent Cookie Bridge host. It gives any MCP client three tools. `acb_discover` lists allowlisted domains with cookie state and no values. `acb_export` reads one named cookie for one allowlisted domain. `acb_fetch` sends one request through the signed-in browser. The server uses only the Python standard library and never opens the browser's on-disk cookie jar.

## Install

1. Start and initialize the host from the repository root:

   ```bash
   node packages/host/bin/bridge.js init --allowlist example.test
   node packages/host/bin/bridge.js serve
   ```

   `init` writes `~/.agent-cookie-bridge/config.json` and prints the token. Keep the token private. The MCP server reads the token, port and caller from that file on each call.

   `init --allowlist` sets the export allowlist. To fetch a custom domain, add it to `fetchAllowlist` in the config file. That list holds the protected domains by default. Restart `serve` after `init --force`, because the running host keeps its startup config. Set `ACB_HOME` to an absolute path to use another config directory. Set `ACB_CALLER` to an interactive caller before using `force`; with no explicit caller, force is refused.

2. Install and enable the plugin:

   ```bash
   hermes plugins install https://github.com/apoapostolov/agent-cookie-bridge/tree/main/plugins/agent-cookie-bridge
   hermes plugins enable agent-cookie-bridge
   ```

   A plugin-declared MCP server binds at session start, so start a new chat before using the tools.

## Tools

- `acb_discover(force?)`: one entry per allowlisted domain with presence, count, distinct names and session or expiry state. No cookie values are returned, and an empty allowlist returns an empty list. Protected domains omit names unless `force` is used by an explicit interactive caller; forced discovery writes an audit entry.
- `acb_export(domain, name, force?)`: one cookie by domain and name. The domain must be in the export allowlist. Protected domains return a warning with no value. Force is interactive only, writes an audit entry, and is refused for unattended callers.
- `acb_fetch(url, method?, headers?, body?)`: one request through the browser. The browser supplies its own cookies and applies `Set-Cookie` responses. The caller receives status, headers and body. The allowlist is checked on the URL you pass; the browser follows redirects, so redirect targets are not rechecked. Send dependent state-changing fetches one at a time and check their effects before retrying a timeout.

All three tools call `http://127.0.0.1:<port>` with `Authorization: Bearer <token>` and `X-Caller: <name>` from the config file. No token is stored in this plugin. If the config is missing or the daemon is down, the tools return an error naming `node packages/host/bin/bridge.js init` and `serve`.

## Safety

- Cookies are credentials. This server never prints, logs or stores a cookie value. Values pass back only as the tool result to the caller.
- Default deny. Export sends only one domain and one cookie name. Discovery returns names and state for allowlisted domains only; there is no bulk dump of cookie values.
- Protected domains return a warning with no value. Force needs an interactive caller and writes one audit entry without a value. Cron and unattended callers never force.
- `expirationDate` is the local deletion time. No refresh is scheduled from it.

## License

MIT
