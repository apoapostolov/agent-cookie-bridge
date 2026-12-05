#!/usr/bin/env python3
"""Dependency-free MCP stdio server for the local Agent Cookie Bridge host.

Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout with only the Python
standard library. It exposes three tools: discovery without cookie values, one
named cookie export and one browser-mediated fetch. All call the host at
http://127.0.0.1:<port> using the bearer token and X-Caller name from
~/.agent-cookie-bridge/config.json.

This server never opens the browser's on-disk cookie jar and never prints or
stores a cookie value. Host responses pass back to the caller as tool results.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Tuple

HOME = os.path.abspath(
    os.environ.get("ACB_HOME", os.path.join(os.path.expanduser("~"), ".agent-cookie-bridge"))
)
CONFIG_PATH = os.path.join(HOME, "config.json")
SETUP = "node packages/host/bin/bridge.js init, then node packages/host/bin/bridge.js serve"
DEFAULT_PORT = 17321
DEFAULT_FETCH_DOMAINS = [
    "google.com", "youtube.com", "googleusercontent.com", "gstatic.com",
    "googleapis.com", "cloudflare.com", "akamai.com", "auth0.com", "okta.com",
]
DEFAULT_CALLERS = ["cli", "cron"]
DEFAULT_UNATTENDED = ["cron"]
CLIENT_TIMEOUT_S = 20
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class BridgeError(Exception):
    """A local setup problem that the caller can fix."""


def load_config() -> Dict[str, Any]:
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as handle:
            config = json.load(handle)
    except (OSError, ValueError) as exc:
        raise BridgeError(f"Missing local host config. Run: {SETUP} ({exc})") from exc
    token = config.get("token")
    port = config.get("port", DEFAULT_PORT)
    if not token or not isinstance(port, int) or port <= 0:
        raise BridgeError(f"Incomplete local host config. Run: {SETUP}")
    return {
        "token": token,
        "port": port,
        "callers": config.get("callers") or DEFAULT_CALLERS[:],
        "unattendedCallers": config.get("unattendedCallers") or DEFAULT_UNATTENDED[:],
        "allowlist": config.get("allowlist") or [],
        "fetchAllowlist": config.get("fetchAllowlist") or DEFAULT_FETCH_DOMAINS[:],
    }


def resolve_caller(config: Dict[str, Any]) -> Tuple[str, bool]:
    """Return the caller name and whether it was explicitly chosen as interactive."""
    pool = config["callers"] or ["cli"]
    requested = os.environ.get("ACB_CALLER", "").strip()
    if requested and requested in pool:
        return requested, requested not in config["unattendedCallers"]
    fallback = next((name for name in pool if name not in config["unattendedCallers"]), pool[0])
    return fallback, False


def domain_allowed(entries: Any, host: str) -> bool:
    normalized = host.strip().lower().split("/")[0].split(":")[0].lstrip(".")
    for entry in entries:
        base = str(entry).strip().lower().lstrip(".")
        if normalized and base and (normalized == base or normalized.endswith("." + base)):
            return True
    return False


def _request(
    config: Dict[str, Any],
    caller: str,
    path: str,
    payload: Dict[str, Any] | None = None,
    method: str = "POST",
) -> Any:
    headers = {
        "Authorization": "Bearer " + str(config["token"]),
        "X-Caller": caller,
    }
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{config['port']}{path}",
        data=data,
        headers=headers,
        method=method,
    )
    try:
        # The default opener honours HTTP proxy settings, which could carry the
        # bearer token to a proxy. Send this loopback request with no proxy.
        with OPENER.open(request, timeout=CLIENT_TIMEOUT_S) as response:
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001 - report the network error to the caller
        timed_out = isinstance(exc, (TimeoutError, socket.timeout)) or (
            isinstance(exc, urllib.error.URLError)
            and isinstance(exc.reason, (TimeoutError, socket.timeout))
        )
        code = "HOST_TIMEOUT" if timed_out else "HOST_UNAVAILABLE"
        detail = (
            f"Local host did not answer within {CLIENT_TIMEOUT_S}s. Check the browser extension. Run: {SETUP}"
            if timed_out
            else f"Local host is not reachable. Run: {SETUP} ({type(exc).__name__}: {exc})"
        )
        return {"ok": False, "error": {"code": code, "message": detail}}
    try:
        return json.loads(body)
    except ValueError:
        return {"ok": False, "error": {"code": "INVALID_RESPONSE", "message": body[:500]}}


def acb_export(args: Dict[str, Any]) -> Any:
    try:
        config = load_config()
    except BridgeError as exc:
        return {"ok": False, "error": {"code": "CONFIG_ERROR", "message": str(exc)}}
    caller, interactive = resolve_caller(config)
    domain = str(args.get("domain") or "").strip()
    name = str(args.get("name") or "").strip()
    if not domain or not name:
        return {"ok": False, "error": {"code": "INVALID_REQUEST", "message": "One domain and one cookie name are required. There is no bulk dump."}}
    if not domain_allowed(config["allowlist"], domain):
        return {"ok": False, "error": {"code": "DOMAIN_NOT_ALLOWED", "message": "Domain is not in the export allowlist."}}
    payload: Dict[str, Any] = {"domain": domain, "name": name}
    if args.get("force") is True:
        if not interactive:
            return {"ok": False, "error": {"code": "UNATTENDED_FORCE_REFUSED", "message": "Force is interactive only. Set ACB_CALLER to an interactive caller. Cron and unattended callers must never force."}}
        payload["force"] = True
        payload["interactive"] = True
    return _request(config, caller, "/v1/export", payload)


def acb_discover(args: Dict[str, Any]) -> Any:
    try:
        config = load_config()
    except BridgeError as exc:
        return {"ok": False, "error": {"code": "CONFIG_ERROR", "message": str(exc)}}
    caller, interactive = resolve_caller(config)
    if args.get("force") is True and not interactive:
        return {"ok": False, "error": {"code": "UNATTENDED_FORCE_REFUSED", "message": "Force is interactive only. Set ACB_CALLER to an interactive caller. Cron and unattended callers must never force."}}
    path = "/v1/discover?force=true&interactive=true" if args.get("force") is True else "/v1/discover"
    return _request(config, caller, path, None, "GET")


def acb_fetch(args: Dict[str, Any]) -> Any:
    try:
        config = load_config()
    except BridgeError as exc:
        return {"ok": False, "error": {"code": "CONFIG_ERROR", "message": str(exc)}}
    caller, _interactive = resolve_caller(config)
    url = str(args.get("url") or "").strip()
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return {"ok": False, "error": {"code": "INVALID_URL", "message": "url must be an absolute http or https URL."}}
    if not domain_allowed(config["fetchAllowlist"], parsed.hostname):
        return {"ok": False, "error": {"code": "FETCH_DOMAIN_NOT_ALLOWED", "message": "Domain is not in the fetch allowlist."}}
    payload: Dict[str, Any] = {"url": url}
    if args.get("method"):
        payload["method"] = args["method"]
    if args.get("headers"):
        payload["headers"] = args["headers"]
    if args.get("body") is not None:
        payload["body"] = args["body"]
    return _request(config, caller, "/v1/fetch", payload)


DISCOVER_DESCRIPTION = (
    "List allowlisted domains with whether cookies exist, cookie count, distinct cookie names and "
    "session or expiry state through the local Agent Cookie Bridge host. No cookie values are returned, "
    "and an empty allowlist returns an empty list. Protected domains are reported as protected with no "
    "cookie names or values unless force is used by an explicit interactive caller. Forced discovery "
    "writes an audit entry. Cron and unattended callers must never force."
)
EXPORT_DESCRIPTION = (
    "Read one named cookie for one allowlisted domain through the local Agent Cookie Bridge host. "
    "Cookies are credentials: never print, log or store a returned value outside the tool result. "
    "Protected domains are refused with a warning and no value. "
    "No value returned for a protected domain. Use the browser-mediated fetch path for protected sessions. "
    "Cookie values are never listed in bulk; use acb_discover for names and state only. "
    "Force is interactive only, writes an audit entry, and needs an explicit ACB_CALLER that is not "
    "an unattended caller. Cron and unattended callers must never force."
)
FETCH_DESCRIPTION = (
    "Perform one browser-mediated fetch through the local Agent Cookie Bridge host. The signed-in browser "
    "sends the request with its own cookies and applies any Set-Cookie response in the profile; the caller "
    "receives status, headers and body. Cookies are credentials and are never read by this server. "
    "Protected domains are handled by the browser over HTTPS. Cookie values are never listed in bulk; "
    "acb_discover handles names and state. "
    "Redirects are followed by the browser, so the allowlist is checked on the URL you pass and not on "
    "redirect targets. Send dependent state-changing fetches one at a time and check their effects before "
    "retrying."
)

TOOLS = {
    "acb_discover": (
        acb_discover,
        {
            "type": "object",
            "properties": {
                "force": {"type": "boolean", "description": "Interactive override for protected domain names. Writes an audit entry. Needs an explicit interactive ACB_CALLER and is refused for cron and unattended callers."},
            },
        },
        DISCOVER_DESCRIPTION,
    ),
    "acb_export": (
        acb_export,
        {
            "type": "object",
            "properties": {
                "domain": {"type": "string", "description": "One allowlisted domain or host. No wildcards and no lists."},
                "name": {"type": "string", "description": "One cookie name for that domain. This tool reads exactly one cookie."},
                "force": {"type": "boolean", "description": "Interactive override for a protected domain. Writes an audit entry. Needs an explicit interactive ACB_CALLER and is refused for cron and unattended callers."},
            },
            "required": ["domain", "name"],
        },
        EXPORT_DESCRIPTION,
    ),
    "acb_fetch": (
        acb_fetch,
        {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "One allowlisted absolute http or https URL."},
                "method": {"type": "string", "description": "HTTP method. Defaults to GET."},
                "headers": {"type": "object", "description": "Extra request headers for this one fetch."},
                "body": {"type": "string", "description": "Request body for this one fetch."},
            },
            "required": ["url"],
        },
        FETCH_DESCRIPTION,
    ),
}


def handle(message: Dict[str, Any]) -> Dict[str, Any] | None:
    method = message.get("method")
    ident = message.get("id")
    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": ident,
            "result": {
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "agent-cookie-bridge", "version": "1.0.0"},
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": ident, "result": {}}
    if method == "tools/list":
        tools = [
            {"name": name, "description": desc, "inputSchema": schema}
            for name, (_, schema, desc) in TOOLS.items()
        ]
        return {"jsonrpc": "2.0", "id": ident, "result": {"tools": tools}}
    if method == "tools/call":
        params = message.get("params") or {}
        name = str(params.get("name") or "")
        arguments = params.get("arguments") or {}
        entry = TOOLS.get(name)
        if not entry:
            return {"jsonrpc": "2.0", "id": ident,
                    "error": {"code": -32601, "message": f"unknown tool: {name}"}}
        try:
            result = entry[0](arguments)
            content = {"content": [{"type": "text",
                                    "text": json.dumps(result, ensure_ascii=False, default=str)}]}
            if isinstance(result, dict) and result.get("ok") is False and "error" in result and "warning" not in result:
                content["isError"] = True
            return {"jsonrpc": "2.0", "id": ident, "result": content}
        except Exception as exc:  # noqa: BLE001 - never leak a traceback to the caller
            return {"jsonrpc": "2.0", "id": ident,
                    "result": {"content": [{"type": "text", "text": str(exc)}], "isError": True}}
    if method and method.startswith("notifications/"):
        return None
    if ident is not None:
        return {"jsonrpc": "2.0", "id": ident,
                "error": {"code": -32601, "message": f"unknown method: {method}"}}
    return None


def main() -> None:
    # JSON-RPC over stdin/stdout is UTF-8 regardless of the Windows code page.
    for stream in (sys.stdin, sys.stdout):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        response = handle(message)
        if response is not None:
            sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
