const http = require('node:http');
const core = require('@agent-cookie-bridge/core');
const audit = require('./audit');
const configStore = require('./config');
const mailbox = require('./mailbox');

const maxBodyBytes = 65536;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        reject({ status: 413, code: 'BODY_TOO_LARGE', message: 'Request body exceeds 64 KiB.' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (_error) {
        reject({ status: 400, code: 'INVALID_JSON', message: 'Request body is not JSON.' });
      }
    });
    req.on('error', (error) => reject({ status: 400, code: 'REQUEST_ERROR', message: String(error.message || error) }));
  });
}

function createServer(options) {
  const input = options || {};
  const config = input.config || configStore.requireConfig();
  const dir = input.mailboxDir || configStore.mailboxDir();
  const auditFile = input.auditFile || configStore.auditPath();
  const timeoutMs = input.timeoutMs || 10000;
  const send = input.send || ((message) => mailbox.waitForResponse(dir, mailbox.writeRequest(dir, message), timeoutMs));

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return;
      json(res, error.status || 500, {
        ok: false,
        error: { code: error.code || 'INTERNAL_ERROR', message: String(error.message || error) }
      });
    });
  });

  function authorize(req) {
    if (req.headers.authorization !== 'Bearer ' + config.token) {
      throw { status: 401, code: 'UNAUTHORIZED', message: 'A valid bearer token is required.' };
    }
    const caller = req.headers['x-caller'];
    if (typeof caller !== 'string' || !config.callers.includes(caller)) {
      throw { status: 403, code: 'CALLER_NOT_ALLOWED', message: 'Caller is not in the local caller allowlist.' };
    }
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : config.port;
    const localOrigin = 'http://127.0.0.1:' + port;
    if (req.headers.origin && req.headers.origin !== localOrigin) {
      throw { status: 403, code: 'CROSS_ORIGIN_REFUSED', message: 'Browser cross-origin requests are refused.' };
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      throw { status: 403, code: 'CROSS_ORIGIN_REFUSED', message: 'Browser cross-site requests are refused.' };
    }
    return caller;
  }

  async function handle(req, res) {
    if (req.method === 'OPTIONS') {
      json(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'No CORS preflight is supported.' } });
      return;
    }
    const caller = authorize(req);
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/v1/status') {
      json(res, 200, {
        ok: true,
        data: {
          status: 'ok',
          version: core.VERSION,
          transport: 'native-messaging',
          allowlistedDomains: config.allowlist.length,
          protectedDomainCount: config.protectedDomains.length
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/discover') {
      const force = url.searchParams.get('force') === 'true';
      const interactive = url.searchParams.get('interactive') === 'true';
      const unattendedCaller = Array.isArray(config.unattendedCallers) && config.unattendedCallers.includes(caller);
      if (force && unattendedCaller) {
        audit.appendAudit(auditFile, { action: 'discover', outcome: 'refused', caller, domain: '', cookieName: '', force: true });
        json(res, 403, {
          ok: false,
          error: { code: 'FORCE_REQUIRES_INTERACTIVE', message: 'Protected domains are excluded from unattended pulls. Force is interactive only.' }
        });
        return;
      }
      const allowedForce = force && interactive;
      if (allowedForce) {
        audit.appendAudit(auditFile, { action: 'discover', outcome: 'forced', caller, domain: '', cookieName: '', force: true });
      }
      const response = await send({
        type: core.MESSAGE.DISCOVER,
        force: force,
        interactive: interactive && !unattendedCaller
      });
      if (!response || response.ok !== true) {
        json(res, 403, response || { ok: false, error: { code: 'NO_RESPONSE', message: 'No browser answered the discovery request.' } });
        return;
      }
      if (!response.data || !Array.isArray(response.data.domains)) {
        json(res, 403, { ok: false, error: { code: 'INVALID_RESPONSE', message: 'Browser discovery response had no domain list.' } });
        return;
      }
      json(res, 200, {
        ok: true,
        data: core.sanitizeDiscovery(response.data, { includeProtectedNames: allowedForce })
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/export') {
      const payload = await readBody(req);
      const force = payload.force === true;
      const unattendedCaller = Array.isArray(config.unattendedCallers) && config.unattendedCallers.includes(caller);
      const interactive = payload.interactive === true && !unattendedCaller;
      const decision = core.evaluateExport({
        domain: payload.domain,
        name: payload.name,
        allowlist: config.allowlist,
        protectedDomains: config.protectedDomains,
        force: force,
        interactive: interactive
      });

      if (decision.decision === 'deny') {
        if (force) {
          audit.appendAudit(auditFile, { action: 'export', outcome: 'refused', caller, domain: payload.domain, cookieName: payload.name, force: true });
        }
        json(res, 403, { ok: false, data: null, error: { code: decision.reason, message: 'Cookie read refused by the allowlist policy.' } });
        return;
      }
      if (decision.decision === 'protected') {
        json(res, 200, { ok: false, data: null, warning: decision.warning });
        return;
      }
      if (force) {
        audit.appendAudit(auditFile, { action: 'export', outcome: 'forced', caller, domain: decision.domain, cookieName: decision.name, force: true });
      }
      const response = await send({
        type: core.MESSAGE.EXPORT_COOKIE,
        domain: decision.domain,
        name: decision.name,
        force: force,
        interactive: interactive
      });
      json(res, response && response.ok ? 200 : 403, response || { ok: false, error: { code: 'NO_RESPONSE' } });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/fetch') {
      const payload = await readBody(req);
      const decision = core.evaluateFetch({
        url: payload.url,
        fetchAllowlist: config.fetchAllowlist,
        protectedDomains: config.protectedDomains
      });
      if (decision.decision === 'deny') {
        json(res, 403, { ok: false, error: { code: decision.reason, message: 'Browser-mediated fetch refused by the allowlist policy.' } });
        return;
      }
      const response = await send({
        type: core.MESSAGE.FETCH,
        url: payload.url,
        method: payload.method || 'GET',
        headers: payload.headers,
        body: payload.body
      });
      json(res, response && response.ok ? 200 : 403, response || { ok: false, error: { code: 'NO_RESPONSE' } });
      return;
    }

    json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Unknown endpoint.' } });
  }

  return server;
}

module.exports = { createServer };
