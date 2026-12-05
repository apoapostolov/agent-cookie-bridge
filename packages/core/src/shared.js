(function (root) {
  'use strict';

  const VERSION = '1.0.0';
  const NATIVE_HOST_NAME = 'com.agent_cookie_bridge';

  const MESSAGE = {
    PING: 'PING',
    CONFIG: 'CONFIG',
    DISCOVER: 'DISCOVER',
    EXPORT_COOKIE: 'EXPORT_COOKIE',
    FETCH: 'FETCH',
    RESPONSE: 'RESPONSE'
  };

  // Providers whose sessions are commonly bound to client signals or bot checks.
  // The host config can extend this list; removing a default needs an explicit config entry.
  const DEFAULT_PROTECTED_DOMAINS = [
    'google.com',
    'youtube.com',
    'googleusercontent.com',
    'gstatic.com',
    'googleapis.com',
    'cloudflare.com',
    'akamai.com',
    'auth0.com',
    'okta.com'
  ];

  function normalizeDomain(value) {
    if (typeof value !== 'string') return '';
    let text = value.trim().toLowerCase();
    if (text.includes('://')) {
      try {
        text = new URL(text).hostname;
      } catch (_error) {
        return '';
      }
    }
    text = text.split('/')[0].split(':')[0].replace(/^\.+/, '');
    return /^[a-z0-9.-]+$/.test(text) ? text : '';
  }

  function matchesDomain(domain, base) {
    const normalized = normalizeDomain(domain);
    const normalizedBase = normalizeDomain(base);
    return Boolean(normalized && normalizedBase && (normalized === normalizedBase || normalized.endsWith('.' + normalizedBase)));
  }

  function isProtectedDomain(domain, protectedDomains) {
    const list = Array.isArray(protectedDomains) ? protectedDomains : DEFAULT_PROTECTED_DOMAINS;
    return list.some((base) => matchesDomain(domain, base));
  }

  function evaluateExport(options) {
    const input = options || {};
    const domain = normalizeDomain(input.domain);
    const name = typeof input.name === 'string' ? input.name : '';
    const allowlist = Array.isArray(input.allowlist) ? input.allowlist : [];
    const protectedDomains = Array.isArray(input.protectedDomains) ? input.protectedDomains : DEFAULT_PROTECTED_DOMAINS;
    const force = input.force === true;
    const interactive = input.interactive === true;
    const base = { domain, name, forceUsed: force };

    if (!domain || !name) {
      return Object.assign(base, { decision: 'deny', reason: 'INVALID_REQUEST' });
    }
    if (!allowlist.some((baseDomain) => matchesDomain(domain, baseDomain))) {
      return Object.assign(base, { decision: 'deny', reason: 'DOMAIN_NOT_ALLOWED' });
    }

    if (isProtectedDomain(domain, protectedDomains)) {
      if (force && interactive) {
        return Object.assign(base, {
          decision: 'allow',
          reason: 'FORCED_PROTECTED_DOMAIN',
          warning: {
            code: 'PROTECTED_FORCE',
            message: 'Protected domain exported with force. The event was written to the audit log.'
          }
        });
      }
      if (force) {
        return Object.assign(base, {
          decision: 'deny',
          reason: 'FORCE_REQUIRES_INTERACTIVE',
          warning: {
            code: 'UNATTENDED_FORCE_REFUSED',
            message: 'Protected domains are excluded from unattended pulls. Force is interactive only.'
          }
        });
      }
      return Object.assign(base, {
        decision: 'protected',
        reason: 'PROTECTED_DOMAIN',
        warning: {
          code: 'PROTECTED_DOMAIN',
          message: 'No value returned for a protected domain. Use the browser-mediated fetch path for protected sessions.'
        }
      });
    }

    return Object.assign(base, { decision: 'allow', reason: 'ALLOWLISTED' });
  }

  function evaluateFetch(options) {
    const input = options || {};
    let parsed;
    try {
      parsed = new URL(input.url);
    } catch (_error) {
      return { decision: 'deny', reason: 'INVALID_URL' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { decision: 'deny', reason: 'INVALID_SCHEME' };
    }
    const domain = normalizeDomain(parsed.hostname);
    const fetchAllowlist = Array.isArray(input.fetchAllowlist) ? input.fetchAllowlist : [];
    const protectedDomains = Array.isArray(input.protectedDomains) ? input.protectedDomains : DEFAULT_PROTECTED_DOMAINS;
    const protectedDomain = isProtectedDomain(domain, protectedDomains);

    if (!fetchAllowlist.some((baseDomain) => matchesDomain(domain, baseDomain))) {
      return { decision: 'deny', reason: 'FETCH_DOMAIN_NOT_ALLOWED', domain };
    }
    if (protectedDomain && parsed.protocol !== 'https:') {
      return { decision: 'deny', reason: 'PROTECTED_REQUIRES_HTTPS', domain };
    }
    return {
      decision: 'allow',
      reason: protectedDomain ? 'PROTECTED_BROWSER_MEDIATED' : 'FETCH_ALLOWLISTED',
      domain,
      protectedDomain
    };
  }

  function evaluateDiscovery(options) {
    const input = options || {};
    const domain = normalizeDomain(input.domain);
    const allowlist = Array.isArray(input.allowlist) ? input.allowlist : [];
    const protectedDomains = Array.isArray(input.protectedDomains) ? input.protectedDomains : DEFAULT_PROTECTED_DOMAINS;
    const force = input.force === true;
    const interactive = input.interactive === true;
    const base = { domain, forceUsed: force };

    if (!domain) return Object.assign(base, { decision: 'deny', reason: 'INVALID_REQUEST' });
    if (!allowlist.some((baseDomain) => matchesDomain(domain, baseDomain))) {
      return Object.assign(base, { decision: 'deny', reason: 'DOMAIN_NOT_ALLOWED' });
    }
    if (isProtectedDomain(domain, protectedDomains)) {
      if (force && interactive) {
        return Object.assign(base, {
          decision: 'allow',
          reason: 'FORCED_PROTECTED_DOMAIN',
          protectedDomain: true,
          warning: {
            code: 'PROTECTED_FORCE',
            message: 'Protected domain discovered with force. The event was written to the audit log.'
          }
        });
      }
      if (force) {
        return Object.assign(base, {
          decision: 'deny',
          reason: 'FORCE_REQUIRES_INTERACTIVE',
          protectedDomain: true,
          warning: {
            code: 'UNATTENDED_FORCE_REFUSED',
            message: 'Protected domains are excluded from unattended pulls. Force is interactive only.'
          }
        });
      }
      return Object.assign(base, {
        decision: 'protected',
        reason: 'PROTECTED_DOMAIN',
        protectedDomain: true,
        warning: {
          code: 'PROTECTED_DOMAIN',
          message: 'No cookie names or values are returned for a protected domain. Use the browser-mediated fetch path for protected sessions.'
        }
      });
    }
    return Object.assign(base, { decision: 'allow', reason: 'ALLOWLISTED', protectedDomain: false });
  }

  function shapeDiscovery(domain, cookies, options) {
    const input = options || {};
    const list = Array.isArray(cookies) ? cookies : [];
    const names = [];
    const expirations = [];
    let sessionCookies = 0;
    list.forEach((cookie) => {
      const source = cookie || {};
      if (typeof source.name === 'string' && source.name && names.indexOf(source.name) === -1) names.push(source.name);
      if (typeof source.expirationDate === 'number' && Number.isFinite(source.expirationDate)) expirations.push(source.expirationDate);
      else sessionCookies += 1;
    });
    names.sort();
    const shaped = {
      domain: normalizeDomain(domain),
      protected: input.protectedDomain === true,
      hasCookies: list.length > 0,
      cookieCount: list.length,
      sessionCookieCount: sessionCookies,
      persistentCookieCount: list.length - sessionCookies,
      earliestExpirationDate: expirations.length ? Math.min.apply(null, expirations) : null
    };
    if (input.includeNames === true) shaped.cookieNames = names;
    return shaped;
  }

  const DISCOVERY_FIELDS = [
    'domain',
    'protected',
    'hasCookies',
    'cookieCount',
    'sessionCookieCount',
    'persistentCookieCount',
    'earliestExpirationDate'
  ];

  function sanitizeDiscovery(data, options) {
    const entries = data && Array.isArray(data.domains) ? data.domains : [];
    const includeProtectedNames = Boolean(options && options.includeProtectedNames);
    return {
      domains: entries.map((entry) => {
        const source = entry || {};
        const shaped = {};
        DISCOVERY_FIELDS.forEach((field) => { shaped[field] = source[field]; });
        if (Array.isArray(source.cookieNames) && (!shaped.protected || includeProtectedNames)) {
          shaped.cookieNames = source.cookieNames.filter((name) => typeof name === 'string');
        }
        if (source.warning && typeof source.warning === 'object') {
          shaped.warning = { code: String(source.warning.code || ''), message: String(source.warning.message || '') };
        }
        if (source.error && typeof source.error === 'object') {
          shaped.error = { code: String(source.error.code || ''), message: String(source.error.message || '') };
        }
        return shaped;
      })
    };
  }

  function shapeCookie(cookie, includeValue) {
    const source = cookie || {};
    const shaped = {
      name: source.name,
      domain: source.domain,
      path: source.path,
      expirationDate: null,
      session: true
    };
    if (typeof source.expirationDate === 'number' && Number.isFinite(source.expirationDate)) {
      shaped.expirationDate = source.expirationDate;
      shaped.session = false;
    }
    if (includeValue === true) shaped.value = source.value;
    return shaped;
  }

  function formatAudit(entry) {
    const source = entry || {};
    return JSON.stringify({
      timestamp: source.timestamp || new Date().toISOString(),
      action: source.action || 'export',
      outcome: source.outcome || 'allowed',
      caller: source.caller || 'unknown',
      domain: normalizeDomain(source.domain) || source.domain || '',
      cookieName: source.cookieName || '',
      force: source.force === true
    });
  }

  function encodeMessage(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const frame = new Uint8Array(4 + bytes.length);
    new DataView(frame.buffer).setUint32(0, bytes.length, true);
    frame.set(bytes, 4);
    return frame;
  }

  function createFrameDecoder(onMessage, onError, maxSize) {
    let pending = new Uint8Array(0);
    const limit = maxSize || 1024 * 1024;

    return {
      push(chunk) {
        const input = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        const joined = new Uint8Array(pending.length + input.length);
        joined.set(pending, 0);
        joined.set(input, pending.length);
        pending = joined;

        while (pending.length >= 4) {
          const length = new DataView(pending.buffer, pending.byteOffset, 4).getUint32(0, true);
          if (length > limit) {
            pending = new Uint8Array(0);
            if (onError) onError(new Error('Native messaging frame exceeds size limit'));
            return;
          }
          if (pending.length < 4 + length) return;
          const body = pending.slice(4, 4 + length);
          pending = pending.slice(4 + length);
          try {
            onMessage(JSON.parse(new TextDecoder().decode(body)));
          } catch (error) {
            if (onError) onError(error);
          }
        }
      }
    };
  }

  function buildDefaultConfig() {
    return {
      version: VERSION,
      port: 17321,
      token: '',
      allowlist: [],
      fetchAllowlist: DEFAULT_PROTECTED_DOMAINS.slice(),
      protectedDomains: DEFAULT_PROTECTED_DOMAINS.slice(),
      callers: ['cli', 'cron'],
      unattendedCallers: ['cron']
    };
  }

  const api = {
    VERSION,
    NATIVE_HOST_NAME,
    MESSAGE,
    DEFAULT_PROTECTED_DOMAINS,
    normalizeDomain,
    matchesDomain,
    isProtectedDomain,
    evaluateExport,
    evaluateFetch,
    evaluateDiscovery,
    shapeDiscovery,
    sanitizeDiscovery,
    shapeCookie,
    formatAudit,
    encodeMessage,
    createFrameDecoder,
    buildDefaultConfig
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  root.AgentCookieBridge = Object.assign(root.AgentCookieBridge || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this);
