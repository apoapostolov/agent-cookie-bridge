(function () {
  'use strict';

  if (globalThis.__acbBackgroundLoaded === true) return;
  globalThis.__acbBackgroundLoaded = true;

  const core = globalThis.AgentCookieBridge;
  const browserApi = globalThis.browser || globalThis.chrome;
  if (!core || !browserApi || !browserApi.runtime) return;

  const storage = browserApi.storage && browserApi.storage.local;
  const maxBodyLength = 65536;
  let port = null;
  let config = {
    allowlist: [],
    fetchAllowlist: core.DEFAULT_PROTECTED_DOMAINS.slice(),
    protectedDomains: core.DEFAULT_PROTECTED_DOMAINS.slice()
  };

  function respond(requestId, payload) {
    if (!port || typeof port.postMessage !== 'function') return;
    port.postMessage(Object.assign({ type: core.MESSAGE.RESPONSE, requestId: requestId }, payload));
  }

  function deny(requestId, code, message) {
    respond(requestId, { ok: false, data: null, error: { code: code, message: message } });
  }

  function readCookie(name, domain) {
    const get = browserApi.cookies && browserApi.cookies.get;
    if (!get) return Promise.resolve(null);
    return Promise.resolve(get({ url: 'https://' + domain + '/', name: name })).then((cookie) => {
      if (cookie) return cookie;
      return Promise.resolve(get({ url: 'http://' + domain + '/', name: name }));
    });
  }

  function readAllCookies(domain) {
    const getAll = browserApi.cookies && browserApi.cookies.getAll;
    if (!getAll) return Promise.resolve([]);
    return Promise.all([
      Promise.resolve(getAll({ url: 'https://' + domain + '/' })),
      Promise.resolve(getAll({ url: 'http://' + domain + '/' }))
    ]).then((lists) => {
      const seen = new Set();
      const cookies = [];
      lists.forEach((list) => {
        (Array.isArray(list) ? list : []).forEach((cookie) => {
          if (!cookie) return;
          const key = String(cookie.name) + '|' + String(cookie.domain) + '|' + String(cookie.path);
          if (seen.has(key)) return;
          seen.add(key);
          cookies.push(cookie);
        });
      });
      return cookies;
    });
  }

  function handleDiscover(message) {
    const domains = config.allowlist
      .map((entry) => core.normalizeDomain(entry))
      .filter((entry, index, list) => entry && list.indexOf(entry) === index);
    const force = message.force === true;
    const interactive = message.interactive === true;

    if (!domains.length) {
      respond(message.requestId, { ok: true, data: { domains: [] } });
      return Promise.resolve();
    }

    return Promise.all(domains.map((domain) => {
      const decision = core.evaluateDiscovery({
        domain: domain,
        allowlist: config.allowlist,
        protectedDomains: config.protectedDomains,
        force: force,
        interactive: interactive
      });
      if (decision.decision === 'deny') {
        return Promise.resolve({ domain: domain, error: { code: decision.reason, message: 'Domain refused by the allowlist policy.' } });
      }
      return readAllCookies(domain).then((cookies) => {
        const entry = core.shapeDiscovery(domain, cookies, {
          protectedDomain: decision.protectedDomain === true,
          includeNames: decision.decision === 'allow'
        });
        if (decision.warning) entry.warning = decision.warning;
        return entry;
      });
    })).then((entries) => {
      respond(message.requestId, { ok: true, data: { domains: entries } });
    }, (error) => {
      deny(message.requestId, 'COOKIE_READ_FAILED', String(error && error.message ? error.message : error));
    });
  }

  function handleExport(message) {
    const decision = core.evaluateExport({
      domain: message.domain,
      name: message.name,
      allowlist: config.allowlist,
      protectedDomains: config.protectedDomains,
      force: message.force === true,
      interactive: message.interactive === true
    });

    if (decision.decision === 'protected') {
      respond(message.requestId, { ok: false, data: null, warning: decision.warning });
      return Promise.resolve();
    }
    if (decision.decision === 'deny') {
      deny(message.requestId, decision.reason, 'Cookie read refused by the allowlist policy.');
      return Promise.resolve();
    }

    return readCookie(decision.name, decision.domain).then((cookie) => {
      if (!cookie) {
        respond(message.requestId, {
          ok: true,
          data: null,
          warning: { code: 'COOKIE_NOT_FOUND', message: 'The browser did not report that cookie.' }
        });
        return;
      }
      const response = { ok: true, data: core.shapeCookie(cookie, true) };
      if (decision.warning) response.warning = decision.warning;
      respond(message.requestId, response);
    }, (error) => {
      deny(message.requestId, 'COOKIE_READ_FAILED', String(error && error.message ? error.message : error));
    });
  }

  function handleFetch(message) {
    const decision = core.evaluateFetch({
      url: message.url,
      fetchAllowlist: config.fetchAllowlist,
      protectedDomains: config.protectedDomains
    });
    if (decision.decision === 'deny') {
      deny(message.requestId, decision.reason, 'Browser-mediated fetch refused by the allowlist policy.');
      return Promise.resolve();
    }

    const init = { method: message.method || 'GET', credentials: 'include', redirect: 'follow' };
    if (message.headers && typeof message.headers === 'object') {
      const headers = {};
      Object.keys(message.headers).forEach((key) => {
        const lower = key.toLowerCase();
        if (lower !== 'cookie' && lower !== 'set-cookie') headers[key] = String(message.headers[key]);
      });
      init.headers = headers;
    }
    if (typeof message.body === 'string') init.body = message.body;

    return Promise.resolve(globalThis.fetch(message.url, init)).then((result) => {
      const headers = {};
      if (result.headers && typeof result.headers.forEach === 'function') {
        result.headers.forEach((value, key) => {
          if (key.toLowerCase() !== 'set-cookie') headers[key] = value;
        });
      }
      return Promise.resolve(result.text()).then((text) => {
        const truncated = text.length > maxBodyLength;
        const response = {
          ok: true,
          data: {
            status: result.status,
            statusText: result.statusText,
            headers: headers,
            body: truncated ? text.slice(0, maxBodyLength) : text,
            truncated: truncated
          }
        };
        if (decision.protectedDomain) {
          response.warning = {
            code: 'BROWSER_MEDIATED_SESSION',
            message: 'The browser sent this request with profile cookies. No cookie values were returned.'
          };
        }
        respond(message.requestId, response);
      });
    }, (error) => {
      deny(message.requestId, 'FETCH_FAILED', String(error && error.message ? error.message : error));
    });
  }

  function onNativeMessage(message) {
    if (!message || typeof message !== 'object') return Promise.resolve();
    const requestId = message.requestId;
    if (message.type === core.MESSAGE.PING) {
      respond(requestId, { ok: true, data: { status: 'ok', version: core.VERSION } });
      return Promise.resolve();
    }
    if (message.type === core.MESSAGE.CONFIG) {
      const incoming = message.config || {};
      if (Array.isArray(incoming.allowlist)) config.allowlist = incoming.allowlist.slice();
      if (Array.isArray(incoming.fetchAllowlist)) config.fetchAllowlist = incoming.fetchAllowlist.slice();
      if (Array.isArray(incoming.protectedDomains)) config.protectedDomains = incoming.protectedDomains.slice();
      if (storage && typeof storage.set === 'function') {
        Promise.resolve(storage.set({ allowlist: config.allowlist, fetchAllowlist: config.fetchAllowlist, protectedDomains: config.protectedDomains })).catch(() => {});
      }
      respond(requestId, { ok: true, data: { status: 'configured' } });
      return Promise.resolve();
    }
    if (message.type === core.MESSAGE.DISCOVER) return handleDiscover(message);
    if (message.type === core.MESSAGE.EXPORT_COOKIE) return handleExport(message);
    if (message.type === core.MESSAGE.FETCH) return handleFetch(message);
    deny(requestId, 'UNKNOWN_MESSAGE_TYPE', 'Unsupported native messaging request.');
    return Promise.resolve();
  }

  function connect() {
    if (!browserApi.runtime.connectNative) return;
    try {
      port = browserApi.runtime.connectNative(core.NATIVE_HOST_NAME);
      if (port.onMessage && typeof port.onMessage.addListener === 'function') port.onMessage.addListener(onNativeMessage);
      if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
        port.onDisconnect.addListener(function () {
          port = null;
          setTimeout(connect, 1000);
        });
      }
    } catch (_error) {
      port = null;
      setTimeout(connect, 1000);
    }
  }

  function start() {
    if (!storage || typeof storage.get !== 'function') {
      connect();
      return;
    }
    Promise.resolve(storage.get(['allowlist', 'fetchAllowlist', 'protectedDomains'])).then((saved) => {
      const source = saved || {};
      if (Array.isArray(source.allowlist)) config.allowlist = source.allowlist.slice();
      if (Array.isArray(source.fetchAllowlist)) config.fetchAllowlist = source.fetchAllowlist.slice();
      if (Array.isArray(source.protectedDomains)) config.protectedDomains = source.protectedDomains.slice();
      connect();
    }, connect);
  }

  start();
})();
