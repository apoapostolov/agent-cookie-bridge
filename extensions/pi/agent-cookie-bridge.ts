/**
 * Pi tools for Agent Cookie Bridge.
 *
 * Three operations: domain discovery, one named cookie export and one
 * browser-mediated fetch. Discovery reports names and state with no values.
 * Config, token, port and caller come from ~/.agent-cookie-bridge/config.json.
 * The browser cookie jar is never opened here and no cookie value is logged or
 * stored by this file. Host responses are returned to the caller as tool results.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const HOME = resolve(process.env.ACB_HOME || join(homedir(), ".agent-cookie-bridge"));
const CONFIG_PATH = join(HOME, "config.json");
const SETUP = "node packages/host/bin/bridge.js init, then node packages/host/bin/bridge.js serve";
const DEFAULT_PORT = 17321;
const DEFAULT_FETCH_DOMAINS = [
  "google.com",
  "youtube.com",
  "googleusercontent.com",
  "gstatic.com",
  "googleapis.com",
  "cloudflare.com",
  "akamai.com",
  "auth0.com",
  "okta.com"
];
const CLIENT_TIMEOUT_MS = 20000;

interface BridgeConfig {
  token: string;
  port: number;
  callers: string[];
  unattendedCallers: string[];
  allowlist: string[];
  fetchAllowlist: string[];
}

interface Caller {
  name: string;
  interactive: boolean;
}

function textResult(obj: unknown) {
  const body = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
  return { content: [{ type: "text" as const, text: body }] };
}

function loadConfig(): BridgeConfig {
  let parsed: Record<string, unknown>;
  try {
    if (!existsSync(CONFIG_PATH)) throw new Error("config.json not found");
    parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    throw new Error(`Missing local host config. Run: ${SETUP}`);
  }
  const token = parsed && parsed.token;
  const port = parsed && parsed.port === undefined ? DEFAULT_PORT : Number(parsed && parsed.port);
  if (!token || typeof token !== "string" || !Number.isInteger(port) || port <= 0) {
    throw new Error(`Incomplete local host config. Run: ${SETUP}`);
  }
  return {
    token,
    port,
    callers: Array.isArray(parsed.callers) ? parsed.callers.map(String) : ["cli", "cron"],
    unattendedCallers: Array.isArray(parsed.unattendedCallers) ? parsed.unattendedCallers.map(String) : ["cron"],
    allowlist: Array.isArray(parsed.allowlist) ? parsed.allowlist.map(String) : [],
    fetchAllowlist: Array.isArray(parsed.fetchAllowlist)
      ? parsed.fetchAllowlist.map(String)
      : DEFAULT_FETCH_DOMAINS.slice()
  };
}

function resolveCaller(config: BridgeConfig): Caller {
  const pool = config.callers.length ? config.callers : ["cli"];
  const requested = (process.env.ACB_CALLER || "").trim();
  if (requested && pool.includes(requested)) {
    return { name: requested, interactive: !config.unattendedCallers.includes(requested) };
  }
  const fallback = pool.find((name) => !config.unattendedCallers.includes(name)) || pool[0];
  return { name: fallback, interactive: false };
}

function domainAllowed(list: string[], host: string): boolean {
  const normalized = host.trim().toLowerCase().split("/")[0].split(":")[0].replace(/^\.+/, "");
  return list.some((base) => {
    const value = base.trim().toLowerCase().replace(/^\.+/, "");
    return Boolean(normalized && value && (normalized === value || normalized.endsWith("." + value)));
  });
}

async function callHost(
  config: BridgeConfig,
  caller: Caller,
  path: string,
  payload: Record<string, unknown> | undefined,
  signal?: AbortSignal,
  method = "POST"
): Promise<unknown> {
  const timeout = AbortSignal.timeout(CLIENT_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
      method,
      headers: {
        ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        Authorization: `Bearer ${config.token}`,
        "X-Caller": caller.name
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: combined
    });
  } catch (error) {
    if (timeout.aborted) {
      return {
        ok: false,
        error: {
          code: "HOST_TIMEOUT",
          message: `Local host did not answer within ${CLIENT_TIMEOUT_MS / 1000}s. Check the browser extension. Run: ${SETUP}`
        }
      };
    }
    return {
      ok: false,
      error: {
        code: "HOST_UNAVAILABLE",
        message: `Local host is not reachable. Run: ${SETUP} (${String(error)})`
      }
    };
  }
  const body = await response.text();
  try {
    return JSON.parse(body);
  } catch {
    return { ok: false, error: { code: "INVALID_RESPONSE", message: body.slice(0, 500) } };
  }
}

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "acb_export",
    label: "Agent Cookie Bridge export",
    description:
      "Read one named cookie for one allowlisted domain through the local Agent Cookie Bridge host. Cookies are credentials: treat a returned value as a secret and never write it to a file or log. Protected domains are refused with a warning and no value; use acb_fetch for those sessions. Cookie values are never listed in bulk; use acb_discover for names and state only. Force is interactive only and writes an audit entry. It needs an explicit caller set with ACB_CALLER that is not an unattended caller; cron and unattended callers must never force.",
    promptSnippet:
      "Use acb_export for one named cookie on an allowlisted domain. Cookies are credentials, protected domains are refused, and no bulk dump exists.",
    parameters: Type.Object({
      domain: Type.String({
        description: "One allowlisted domain or host. No wildcards and no lists."
      }),
      name: Type.String({
        description: "One cookie name for that domain. This tool reads exactly one cookie."
      }),
      force: Type.Optional(
        Type.Boolean({
          description:
            "Interactive override for a protected domain. Writes an audit entry. Needs an explicit interactive ACB_CALLER and is refused for cron and unattended callers. Leave unset by default."
        })
      )
    }),
    async execute(_id, params, signal) {
      try {
        const config = loadConfig();
        const caller = resolveCaller(config);
        const domain = (params.domain || "").trim();
        const name = (params.name || "").trim();
        if (!domain || !name) {
          return textResult({
            ok: false,
            error: { code: "INVALID_REQUEST", message: "One domain and one cookie name are required. There is no bulk dump." }
          });
        }
        if (!domainAllowed(config.allowlist, domain)) {
          return textResult({ ok: false, error: { code: "DOMAIN_NOT_ALLOWED", message: "Domain is not in the export allowlist." } });
        }
        const payload: Record<string, unknown> = { domain, name };
        if (params.force === true) {
          if (!caller.interactive) {
            return textResult({
              ok: false,
              error: {
                code: "UNATTENDED_FORCE_REFUSED",
                message: "Force is interactive only. Set ACB_CALLER to an interactive caller. Cron and unattended callers must never force."
              }
            });
          }
          payload.force = true;
          payload.interactive = true;
        }
        return textResult(await callHost(config, caller, "/v1/export", payload, signal));
      } catch (error) {
        return textResult({ ok: false, error: { code: "CONFIG_ERROR", message: String((error as Error).message || error) } });
      }
    }
  });

  pi.registerTool({
    name: "acb_discover",
    label: "Agent Cookie Bridge discovery",
    description:
      "List allowlisted domains with whether cookies exist, cookie count, distinct cookie names, and session or expiry state through the local Agent Cookie Bridge host. No cookie values are returned, and an empty allowlist returns an empty list. Protected domains are reported as protected with no cookie names or values unless force is used by an explicit interactive caller. Forced discovery writes an audit entry. Cron and unattended callers must never force.",
    promptSnippet:
      "Use acb_discover to find which allowlisted domains have cookies and their names or expiry state. It returns no values and redacts protected domains by default.",
    parameters: Type.Object({
      force: Type.Optional(
        Type.Boolean({
          description:
            "Interactive override for protected domain names. Writes an audit entry. Needs an explicit interactive ACB_CALLER and is refused for cron and unattended callers. Leave unset by default."
        })
      )
    }),
    async execute(_id, params, signal) {
      try {
        const config = loadConfig();
        const caller = resolveCaller(config);
        if (params.force === true && !caller.interactive) {
          return textResult({
            ok: false,
            error: {
              code: "UNATTENDED_FORCE_REFUSED",
              message: "Force is interactive only. Set ACB_CALLER to an interactive caller. Cron and unattended callers must never force."
            }
          });
        }
        const path = params.force === true ? "/v1/discover?force=true&interactive=true" : "/v1/discover";
        return textResult(await callHost(config, caller, path, undefined, signal, "GET"));
      } catch (error) {
        return textResult({ ok: false, error: { code: "CONFIG_ERROR", message: String((error as Error).message || error) } });
      }
    }
  });

  pi.registerTool({
    name: "acb_fetch",
    label: "Agent Cookie Bridge fetch",
    description:
      "Perform one browser-mediated fetch through the local Agent Cookie Bridge host. The signed-in browser sends the request with its own cookies and applies any Set-Cookie response in the profile; the agent receives status, headers and body. Cookies are credentials: no cookie value is read by this tool or written to a file or log. Protected sessions are handled by the browser over HTTPS. There is no bulk dump and no all-cookies call. Redirects are followed by the browser, so the allowlist is checked on the URL you pass and not on redirect targets. Cookie values are never listed in bulk; acb_discover handles names and state. Send dependent state-changing fetches one at a time and check their effects before retrying.",
    promptSnippet:
      "Use acb_fetch for protected sessions. The browser sends the request with its own cookies, and no cookie value leaves the browser.",
    parameters: Type.Object({
      url: Type.String({ description: "One allowlisted absolute http or https URL." }),
      method: Type.Optional(Type.String({ description: "HTTP method. Defaults to GET." })),
      headers: Type.Optional(
        Type.Record(Type.String(), Type.String(), { description: "Extra request headers for this one fetch." })
      ),
      body: Type.Optional(Type.String({ description: "Request body for this one fetch." }))
    }),
    async execute(_id, params, signal) {
      try {
        const config = loadConfig();
        const caller = resolveCaller(config);
        let host: string;
        try {
          host = new URL(params.url).hostname;
        } catch {
          return textResult({ ok: false, error: { code: "INVALID_URL", message: "url must be an absolute http or https URL." } });
        }
        if (!domainAllowed(config.fetchAllowlist, host)) {
          return textResult({ ok: false, error: { code: "FETCH_DOMAIN_NOT_ALLOWED", message: "Domain is not in the fetch allowlist." } });
        }
        const payload: Record<string, unknown> = { url: params.url };
        if (params.method) payload.method = params.method;
        if (params.headers) payload.headers = params.headers;
        if (params.body !== undefined) payload.body = params.body;
        return textResult(await callHost(config, caller, "/v1/fetch", payload, signal));
      } catch (error) {
        return textResult({ ok: false, error: { code: "CONFIG_ERROR", message: String((error as Error).message || error) } });
      }
    }
  });
}
