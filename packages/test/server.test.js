const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('@agent-cookie-bridge/core');
const serverFactory = require(path.resolve(__dirname, '..', 'host', 'src', 'server.js'));

function makeFixture(options) {
  const input = options || {};
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-server-'));
  const config = Object.assign(core.buildDefaultConfig(), {
    token: 'test-token',
    port: 0,
    allowlist: ['example.test', 'google.com'],
    fetchAllowlist: core.DEFAULT_PROTECTED_DOMAINS.slice(),
    callers: ['cli', 'cron']
  });
  const sent = [];
  const server = serverFactory.createServer({
    config,
    mailboxDir: path.join(temp, 'mailbox'),
    auditFile: path.join(temp, 'audit.jsonl'),
    send(message) {
      sent.push(message);
      if (input.send) return input.send(message);
      if (message.type === core.MESSAGE.DISCOVER) {
        return Promise.resolve({
          ok: true,
          data: {
            domains: [
              { domain: 'example.test', protected: false, hasCookies: true, cookieCount: 1, cookieNames: ['sid'], sessionCookieCount: 1, persistentCookieCount: 0, earliestExpirationDate: null, value: 'SECRET' },
              { domain: 'google.com', protected: true, hasCookies: true, cookieCount: 1, cookieNames: ['SID'], sessionCookieCount: 0, persistentCookieCount: 1, earliestExpirationDate: 1893456000, value: 'SECRET', warning: { code: 'PROTECTED_DOMAIN', message: 'No cookie names or values are returned for a protected domain.' } }
            ]
          }
        });
      }
      return Promise.resolve({ type: core.MESSAGE.RESPONSE, requestId: 'stub', ok: true, data: { name: message.name, domain: message.domain, value: 'SECRET', session: true } });
    }
  });
  return { temp, config, sent, server, base: '' };
}

async function withFixture(callback, options) {
  const fixture = makeFixture(options);
  await new Promise((resolve) => fixture.server.listen(0, '127.0.0.1', resolve));
  fixture.base = 'http://127.0.0.1:' + fixture.server.address().port;
  try {
    await callback(fixture);
  } finally {
    await new Promise((resolve) => fixture.server.close(resolve));
    fs.rmSync(fixture.temp, { recursive: true, force: true });
  }
}

function request(fixture, route, options) {
  const input = options || {};
  const headers = Object.assign({ Authorization: 'Bearer ' + fixture.config.token, 'X-Caller': 'cli' }, input.headers);
  return fetch(fixture.base + route, Object.assign({}, input, { headers }));
}

test('the HTTP endpoint requires a token, a known caller and a same-origin request', async () => {
  await withFixture(async (fixture) => {
    let response = await fetch(fixture.base + '/v1/status');
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('access-control-allow-origin'), null);

    response = await request(fixture, '/v1/status', { headers: { 'X-Caller': 'stranger' } });
    assert.equal(response.status, 403);

    response = await request(fixture, '/v1/status', { headers: { Origin: 'https://evil.example' } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'CROSS_ORIGIN_REFUSED');

    response = await request(fixture, '/v1/status', { method: 'OPTIONS' });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  });
});

test('an allowlisted named export reaches the extension and returns its response', async () => {
  await withFixture(async (fixture) => {
    const response = await request(fixture, '/v1/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'example.test', name: 'sid', caller: 'cli' })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.value, 'SECRET');
    assert.equal(fixture.sent[0].type, core.MESSAGE.EXPORT_COOKIE);
    assert.equal(fixture.sent[0].name, 'sid');
  });
});

test('protected domains stop at the host with a structured warning', async () => {
  await withFixture(async (fixture) => {
    const response = await request(fixture, '/v1/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: 'google.com', name: 'SID' })
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.warning.code, 'PROTECTED_DOMAIN');
    assert.equal(body.data, null);
    assert.equal(fixture.sent.length, 0);
  });
});

test('every force attempt is audited with metadata and no cookie value', async () => {
  await withFixture(async (fixture) => {
    const body = { domain: 'example.test', name: 'sid', force: true, interactive: true };
    await request(fixture, '/v1/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const unattended = await request(fixture, '/v1/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caller': 'cron' },
      body: JSON.stringify({ domain: 'google.com', name: 'SID', force: true })
    });
    assert.equal(unattended.status, 403);

    const lyingCron = await request(fixture, '/v1/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Caller': 'cron' },
      body: JSON.stringify({ domain: 'google.com', name: 'SID', force: true, interactive: true })
    });
    assert.equal(lyingCron.status, 403);

    const lines = fs.readFileSync(fixture.temp + '/audit.jsonl', 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(lines.length, 3);
    assert.deepEqual(lines.map((line) => line.outcome), ['forced', 'refused', 'refused']);
    assert.equal(lines[0].caller, 'cli');
    assert.equal(lines[0].cookieName, 'sid');
    assert.equal(lines[0].domain, 'example.test');
    assert.equal(lines[0].force, true);
    assert.equal(fs.readFileSync(fixture.temp + '/audit.jsonl', 'utf8').includes('SECRET'), false);
  });
});

test('GET /v1/discover forwards the message and strips values and protected names', async () => {
  await withFixture(async (fixture) => {
    const response = await request(fixture, '/v1/discover');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(fixture.sent[0].type, core.MESSAGE.DISCOVER);
    assert.equal(body.data.domains.length, 2);
    assert.deepEqual(body.data.domains[0].cookieNames, ['sid']);
    assert.equal('cookieNames' in body.data.domains[1], false);
    assert.equal(body.data.domains[1].warning.code, 'PROTECTED_DOMAIN');
    assert.equal(JSON.stringify(body).includes('SECRET'), false);
    assert.equal(fs.existsSync(fixture.temp + '/audit.jsonl'), false);
  });
});

test('/v1/discover requires a token, a known caller and a same-origin request', async () => {
  await withFixture(async (fixture) => {
    let response = await fetch(fixture.base + '/v1/discover');
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, 'UNAUTHORIZED');

    response = await request(fixture, '/v1/discover', { headers: { 'X-Caller': 'stranger' } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'CALLER_NOT_ALLOWED');

    response = await request(fixture, '/v1/discover', { headers: { Origin: 'https://evil.example' } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'CROSS_ORIGIN_REFUSED');
    assert.equal(fixture.sent.length, 0);
  });
});

test('discovery keeps the extension timeout error shape', async () => {
  await withFixture(async (fixture) => {
    const response = await request(fixture, '/v1/discover');
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'EXTENSION_TIMEOUT');
    assert.equal(body.error.message, 'No browser responded to the request.');
    assert.equal('data' in body, false);
  }, {
    send: () => Promise.resolve({ ok: false, error: { code: 'EXTENSION_TIMEOUT', message: 'No browser responded to the request.' } })
  });
});

test('forced discovery needs an interactive caller and is audited with metadata only', async () => {
  await withFixture(async (fixture) => {
    const unattended = await request(fixture, '/v1/discover?force=true&interactive=true', { headers: { 'X-Caller': 'cron' } });
    assert.equal(unattended.status, 403);
    assert.equal((await unattended.json()).error.code, 'FORCE_REQUIRES_INTERACTIVE');
    assert.equal(fixture.sent.length, 0);

    const forced = await request(fixture, '/v1/discover?force=true&interactive=true');
    assert.equal(forced.status, 200);
    assert.deepEqual(fixture.sent[0], { type: core.MESSAGE.DISCOVER, force: true, interactive: true });
    const body = await forced.json();
    assert.deepEqual(body.data.domains[1].cookieNames, ['SID']);
    assert.equal(JSON.stringify(body).includes('SECRET'), false);

    const lines = fs.readFileSync(fixture.temp + '/audit.jsonl', 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(lines.map((line) => line.action), ['discover', 'discover']);
    assert.deepEqual(lines.map((line) => line.outcome), ['refused', 'forced']);
    assert.equal(JSON.stringify(lines).includes('SECRET'), false);
  });
});

test('a fetch request is forwarded without logging or returning cookie values', async () => {
  await withFixture(async (fixture) => {
    const response = await request(fixture, '/v1/fetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://accounts.google.com/api', method: 'GET' })
    });
    assert.equal(response.status, 200);
    assert.equal(fixture.sent[0].type, core.MESSAGE.FETCH);
    assert.equal(fixture.sent[0].url, 'https://accounts.google.com/api');
    assert.equal(fs.existsSync(fixture.temp + '/audit.jsonl'), false);
  });
});
