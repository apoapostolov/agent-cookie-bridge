#!/usr/bin/env python3
"""Dependency-free MCP stdio server for the local Agent Cookie Bridge host.

Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout with only the Python
standard library. It exposes two tools: one named cookie export and one
browser-mediated fetch. Both call the host at http://127.0.0.1:<port> using the
bearer token and X-Caller name from ~/.agent-cookie-bridge/config.json.

This server never opens the browser's on-disk cookie jar and never prints or
stores a cookie value. Host responses pass back to the caller as tool results.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict

HOME = os.environ.get(
    "ACB_HOME", os.path.join(os.path.expanduser("~"), ".agent-cookie-bridge")
)
CONFIG_PATH = os.path.join(HOME, "config.json")
SETUP = "node packages/host/bin/bridge.js init, then node packages/host/bin/bridge.js serve"


class BridgeError(Exception):
    """A local setup problem that the caller can fix."""


def load_config() -> Dict[str, Any]:
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as handle:
            config = json.load(handle)
    except (OSError, ValueError) as exc:
        raise BridgeError(f"Missing local host config. Run: {SETUP} ({exc})") from exc
    token = config.get("token")
    port = config.get("port")
    if not token or not isinstance(port, int) or port <= 0:
        raise BridgeError(f"Incomplete local host config. Run: {SETUP}")
    return {
        "token": token,
        "port": port,
        "callers": config.get("callers") or [],
        "unattendedCallers": config.get("unattendedCallers") or [],
        "allowlist": config.get("allowlist") or [],
        "fetchAllowlist": config.get("fetchAllowlist") or [],
    }


def select_caller(config: Dict[str, Any]) -> str:
    pool = config["callers"] or ["cli"]
    requested = os.environ.get("ACB_CALLER", "").strip()
    if requested in pool:
        return requested
    for name in pool:
        if name not in config["unattendedCallers"]:
            return name
    return pool[0]


def domain_allowed(entries: Any, host: str) -> bool:
    normalized = host.strip().lower().split("/")[0].split(":")[0].lstrip(".")
    for entry in entries:
        base = str(entry).strip().lower().lstrip(".")
        if normalized and base and (normalized == base or normalized.endswith("." + base)):
            return True
    return False


def _post(config: Dict[str, Any], caller: str, path: str, payload: Dict[str, Any]) -> Any:
    request = urllib.request.Request(
        f"http://127.0.0.1:{config['port']}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + str(config["token"]),
            "X-Caller": caller,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001 - report the network error to the caller
        return {
            "ok": False,
            "error": {
                "code": "HOST_UNAVAILABLE",
                "message": f"Local host is not reachable. Run: {SETUP} ({type(exc).__name__}: {exc})",
            },
        }
    try:
        return json.loads(body)
    except ValueError:
        return {"ok": False, "error": {"code": "INVALID_RESPONSE", "message": body[:500]}}


def acb_export(args: Dict[str, Any]) -> Any:
    try:
        config = load_config()
    except BridgeError as exc:
        return {"ok": False, "error": {"code": "CONFIG_ERROR", "message": str(exc)}}
    caller = select_caller(config)
    domain = str(args.get("domain") or "").strip()
    name = str(args.get("name") or "").strip()
    if not domain or not name:
        return {"ok": False, "error": {"code": "INVALID_REQUEST", "message": "One domain and one cookie name are required. There is no bulk dump."}}
    if not domain_allowed(config["allowlist"], domain):
        return {"ok": False, "error": {"code": "DOMAIN_NOT_ALLOWED", "message": "Domain is not in the export allowlist."}}
    payload: Dict[str, Any] = {"domain": domain, "name": name}
    if args.get("force") is True:
        if caller in config["unattendedCallers"]:
            return {"ok": False, "error": {"code": "UNATTENDED_FORCE_REFUSED", "message": "Force is interactive only. Cron and unattended callers must never force."}}
        payload["force"] = True
        payload["interactive"] = True
    return _post(config, caller, "/v1/export", payload)


def acb_fetch(args: Dict[str, Any]) -> Any:
    try:
        config = load_config()
    except BridgeError as exc:
        return {"ok": False, "error": {"code": "CONFIG_ERROR", "message": str(exc)}}
    caller = select_caller(config)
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
    return _post(config, caller, "/v1/fetch", payload)


EXPORT_DESCRIPTION = (
    "Read one named cookie for one allowlisted domain through the local Agent Cookie Bridge host. "
    "Cookies are credentials: never print, log or store a returned value outside the tool result. "
    "Protected domains are refused with a warning and no value. "
    "No value returned for a protected domain. Use the browser-mediated fetch path for protected sessions. "
    "There is no bulk dump and no all-cookies call. "
    "Force is interactive only, writes an audit entry, and is refused for cron and unattended callers."
)
FETCH_DESCRIPTION = (
    "Perform one browser-mediated fetch through the local Agent Cookie Bridge host. The signed-in browser "
    "sends the request with its own cookies and applies any Set-Cookie response in the profile; the caller "
    "receives status, headers and body. Cookies are credentials and are never read by this server. "
    "Protected domains are handled by the browser over HTTPS. There is no bulk dump and no all-cookies call."
)

TOOLS = {
    "acb_export": (
        acb_export,
        {
            "type": "object",
            "properties": {
                "domain": {"type": "string", "description": "One allowlisted domain or host. No wildcards and no lists."},
                "name": {"type": "string", "description": "One cookie name for that domain. This tool reads exactly one cookie."},
                "force": {"type": "boolean", "description": "Interactive override for a protected domain. Writes an audit entry. Refused for cron and unattended callers."},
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
                "serverInfo": {"name": "agent-cookie-bridge", "version": "0.1.0"},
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
            return {"jsonrpc": "2.0", "id": ident,
                    "result": {"content": [{"type": "text",
                                            "text": json.dumps(result, ensure_ascii=False, default=str)}]}}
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
