/**
 * Pi tools for Agent Cookie Bridge.
 *
 * Two operations only: one named cookie export and one browser-mediated fetch.
 * Config, token, port and caller come from ~/.agent-cookie-bridge/config.json.
 * The browser cookie jar is never opened here and no cookie value is logged or
 * stored by this file. Host responses are returned to the caller as tool results.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = process.env.ACB_HOME || join(homedir(), ".agent-cookie-bridge");
const CONFIG_PATH = join(HOME, "config.json");
const SETUP = "node packages/host/bin/bridge.js init, then node packages/host/bin/bridge.js serve";

interface BridgeConfig {
  token: string;
  port: number;
  callers: string[];
  unattendedCallers: string[];
  allowlist: string[];
  fetchAllowlist: string[];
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
  const port = Number(parsed && parsed.port);
  if (!token || typeof token !== "string" || !Number.isInteger(port) || port <= 0) {
    throw new Error(`Incomplete local host config. Run: ${SETUP}`);
  }
  return {
    token,
    port,
    callers: Array.isArray(parsed.callers) ? parsed.callers.map(String) : [],
    unattendedCallers: Array.isArray(parsed.unattendedCallers) ? parsed.unattendedCallers.map(String) : [],
    allowlist: Array.isArray(parsed.allowlist) ? parsed.allowlist.map(String) : [],
    fetchAllowlist: Array.isArray(parsed.fetchAllowlist) ? parsed.fetchAllowlist.map(String) : [],
  };
}

function selectCaller(config: BridgeConfig): string {
  const pool = config.callers.length ? config.callers : ["cli"];
  const requested = (process.env.ACB_CALLER || "").trim();
  if (requested && pool.includes(requested)) return requested;
  return pool.find((name) => !config.unattendedCallers.includes(name)) || pool[0];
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
  caller: string,
  path: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(10000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.token}`,
        "X-Caller": caller,
      },
      body: JSON.stringify(payload),
      signal: combined,
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "HOST_UNAVAILABLE",
        message: `Local host is not reachable. Run: ${SETUP} (${String(error)})`,
      },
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
      "Read one named cookie for one allowlisted domain through the local Agent Cookie Bridge host. Cookies are credentials: treat a returned value as a secret and never write it to a file or log. Protected domains are refused with a warning and no value; use acb_fetch for those sessions. There is no bulk dump and no all-cookies call. Force is interactive only and writes an audit entry; cron and unattended callers must never force.",
    promptSnippet:
      "Use acb_export for one named cookie on an allowlisted domain. Cookies are credentials, protected domains are refused, and no bulk dump exists.",
    parameters: Type.Object({
      domain: Type.String({
        description: "One allowlisted domain or host. No wildcards and no lists.",
      }),
      name: Type.String({
        description: "One cookie name for that domain. This tool reads exactly one cookie.",
      }),
      force: Type.Optional(
        Type.Boolean({
          description:
            "Interactive override for a protected domain. Writes an audit entry. Refused for cron and unattended callers. Leave unset by default.",
        }),
      ),
    }),
    async execute(_id, params, signal) {
      try {
        const config = loadConfig();
        const caller = selectCaller(config);
        const domain = (params.domain || "").trim();
        const name = (params.name || "").trim();
        if (!domain || !name) {
          return textResult({
            ok: false,
            error: { code: "INVALID_REQUEST", message: "One domain and one cookie name are required. There is no bulk dump." },
          });
        }
        if (!domainAllowed(config.allowlist, domain)) {
          return textResult({ ok: false, error: { code: "DOMAIN_NOT_ALLOWED", message: "Domain is not in the export allowlist." } });
        }
        const payload: Record<string, unknown> = { domain, name };
        if (params.force === true) {
          if (config.unattendedCallers.includes(caller)) {
            return textResult({
              ok: false,
              error: { code: "UNATTENDED_FORCE_REFUSED", message: "Force is interactive only. Cron and unattended callers must never force." },
            });
          }
          payload.force = true;
          payload.interactive = true;
        }
        return textResult(await callHost(config, caller, "/v1/export", payload, signal));
      } catch (error) {
        return textResult({ ok: false, error: { code: "CONFIG_ERROR", message: String((error as Error).message || error) } });
      }
    },
  });

  pi.registerTool({
    name: "acb_fetch",
    label: "Agent Cookie Bridge fetch",
    description:
      "Perform one browser-mediated fetch through the local Agent Cookie Bridge host. The signed-in browser sends the request with its own cookies and applies any Set-Cookie response in the profile; the agent receives status, headers and body. Cookies are credentials: no cookie value is read by this tool or written to a file or log. Protected sessions are handled by the browser over HTTPS. There is no bulk dump and no all-cookies call.",
    promptSnippet:
      "Use acb_fetch for protected sessions. The browser sends the request with its own cookies, and no cookie value leaves the browser.",
    parameters: Type.Object({
      url: Type.String({ description: "One allowlisted absolute http or https URL." }),
      method: Type.Optional(Type.String({ description: "HTTP method. Defaults to GET." })),
      headers: Type.Optional(
        Type.Record(Type.String(), Type.String(), { description: "Extra request headers for this one fetch." }),
      ),
      body: Type.Optional(Type.String({ description: "Request body for this one fetch." })),
    }),
    async execute(_id, params, signal) {
      try {
        const config = loadConfig();
        const caller = selectCaller(config);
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
    },
  });
}
