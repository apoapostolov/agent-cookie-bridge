const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const core = require('@agent-cookie-bridge/core');

const root = path.resolve(__dirname, '..');
const sharedFile = path.join(root, 'core', 'src', 'shared.js');
const backgroundFile = path.join(root, 'core', 'extension', 'background.js');

function createHarness(options) {
  const input = options || {};
  const listeners = [];
  const posted = [];
  const cookieCalls = [];
  const stored = {
    allowlist: input.allowlist || [],
    fetchAllowlist: core.DEFAULT_PROTECTED_DOMAINS.slice(),
    protectedDomains: core.DEFAULT_PROTECTED_DOMAINS.slice()
  };
  const port = {
    postMessage(message) { posted.push(message); },
    onMessage: { addListener(fn) { listeners.push(fn); } },
    onDisconnect: { addListener() {} }
  };
  const browser = {
    runtime: {
      connectNative(name) {
        assert.equal(name, core.NATIVE_HOST_NAME);
        return port;
      }
    },
    storage: {
      local: {
        get(keys) {
          return Promise.resolve(Object.fromEntries(keys.map((key) => [key, stored[key]])));
        },
        set(data) {
          Object.assign(stored, data);
          return Promise.resolve();
        }
      }
    },
    cookies: {
      get(details) {
        cookieCalls.push(details);
        return Promise.resolve(input.cookie || null);
      },
      getAll(details) {
        cookieCalls.push(details);
        const list = typeof input.getAll === 'function' ? input.getAll(details) : (input.cookies || []);
        return Promise.resolve(list);
      }
    }
  };
  const context = vm.createContext({
    console,
    URL,
    TextEncoder,
    TextDecoder,
    setTimeout() { return 0; },
    clearTimeout() {},
    browser,
    fetch: input.fetch || (() => Promise.reject(new Error('fetch stub missing')))
  });
  context.globalThis = context;
  vm.runInContext(fs.readFileSync(sharedFile, 'utf8'), context, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(backgroundFile, 'utf8'), context, { filename: 'background.js' });

  return {
    listeners,
    posted,
    cookieCalls,
    stored,
    context,
    async dispatch(message) {
      await new Promise((resolve) => setImmediate(resolve));
      for (const listener of listeners) await listener(message);
      await new Promise((resolve) => setImmediate(resolve));
    },
    last() { return posted[posted.length - 1]; }
  };
}

test('the shipped background script answers ping and config in a vm harness', async () => {
  const harness = createHarness();
  await harness.dispatch({ type: core.MESSAGE.PING, requestId: '1' });
  assert.equal(harness.last().data.status, 'ok');

  await harness.dispatch({ type: core.MESSAGE.CONFIG, requestId: '2', config: { allowlist: ['example.test'] } });
  assert.equal(harness.last().data.status, 'configured');
  assert.deepEqual(harness.stored.allowlist, ['example.test']);
});

test('re-injecting the background script does not double-bind native listeners', () => {
  const harness = createHarness({ allowlist: ['example.test'] });
  const before = harness.listeners.length;
  vm.runInContext(fs.readFileSync(backgroundFile, 'utf8'), harness.context, { filename: 'background.js' });
  assert.equal(harness.listeners.length, before);
});

test('an allowlisted export returns a named cookie with expiry metadata', async () => {
  const harness = createHarness({
    allowlist: ['example.test'],
    cookie: { name: 'sid', domain: 'example.test', path: '/', value: 'SECRET', expirationDate: 1893456000 }
  });
  await harness.dispatch({ type: core.MESSAGE.EXPORT_COOKIE, requestId: '3', domain: 'example.test', name: 'sid' });
  const response = harness.last();
  assert.equal(response.ok, true);
  assert.equal(response.data.value, 'SECRET');
  assert.equal(response.data.expirationDate, 1893456000);
  assert.equal(response.data.session, false);
  assert.equal(harness.cookieCalls.length, 1);
});

test('a session cookie is reported explicitly with no expiry', async () => {
  const harness = createHarness({
    allowlist: ['example.test'],
    cookie: { name: 'sid', domain: 'example.test', path: '/', value: 'SECRET' }
  });
  await harness.dispatch({ type: core.MESSAGE.EXPORT_COOKIE, requestId: '4', domain: 'example.test', name: 'sid' });
  assert.equal(harness.last().data.session, true);
  assert.equal(harness.last().data.expirationDate, null);
});

test('a protected export returns a warning and never reads the cookie', async () => {
  const harness = createHarness({
    allowlist: ['google.com'],
    cookie: { name: 'SID', domain: 'google.com', path: '/', value: 'SECRET' }
  });
  await harness.dispatch({ type: core.MESSAGE.EXPORT_COOKIE, requestId: '5', domain: 'google.com', name: 'SID' });
  const response = harness.last();
  assert.equal(response.ok, false);
  assert.equal(response.data, null);
  assert.equal(response.warning.code, 'PROTECTED_DOMAIN');
  assert.equal(harness.cookieCalls.length, 0);
});

test('discovery reports names, counts and expiry state without cookie values', async () => {
  const harness = createHarness({
    allowlist: ['example.test'],
    cookies: [
      { name: 'sid', domain: '.example.test', path: '/', value: 'SECRET-A', expirationDate: 1893456000 },
      { name: 'theme', domain: 'example.test', path: '/', value: 'SECRET-B' },
      { name: 'sid', domain: '.example.test', path: '/', value: 'SECRET-A', expirationDate: 1893456000 }
    ]
  });
  await harness.dispatch({ type: core.MESSAGE.DISCOVER, requestId: 'd1' });
  const response = harness.last();
  assert.equal(response.ok, true);
  assert.equal(response.data.domains.length, 1);
  const entry = response.data.domains[0];
  assert.equal(entry.domain, 'example.test');
  assert.equal(entry.protected, false);
  assert.deepEqual(Array.from(entry.cookieNames), ['sid', 'theme']);
  assert.equal(entry.hasCookies, true);
  assert.equal(entry.cookieCount, 2);
  assert.equal(entry.sessionCookieCount, 1);
  assert.equal(entry.persistentCookieCount, 1);
  assert.equal(entry.earliestExpirationDate, 1893456000);
  assert.equal(JSON.stringify(response).includes('SECRET'), false);
  assert.deepEqual(Array.from(harness.cookieCalls, (call) => call.url), ['https://example.test/', 'http://example.test/']);
});

test('discovery with an empty allowlist returns no domains and reads no cookies', async () => {
  const harness = createHarness();
  await harness.dispatch({ type: core.MESSAGE.DISCOVER, requestId: 'd2' });
  assert.deepEqual(Array.from(harness.last().data.domains), []);
  assert.equal(harness.cookieCalls.length, 0);
});

test('discovery redacts protected domain names by default', async () => {
  const harness = createHarness({
    allowlist: ['google.com'],
    cookies: [{ name: 'SID', domain: '.google.com', path: '/', value: 'SECRET', expirationDate: 1893456000 }]
  });
  await harness.dispatch({ type: core.MESSAGE.DISCOVER, requestId: 'd3' });
  const entry = harness.last().data.domains[0];
  assert.equal(entry.protected, true);
  assert.equal(entry.hasCookies, true);
  assert.equal(entry.cookieCount, 1);
  assert.equal('cookieNames' in entry, false);
  assert.equal(entry.warning.code, 'PROTECTED_DOMAIN');
  assert.equal(JSON.stringify(harness.last()).includes('SECRET'), false);
});

test('interactive force includes protected names in discovery with a warning', async () => {
  const harness = createHarness({
    allowlist: ['google.com'],
    cookies: [{ name: 'SID', domain: '.google.com', path: '/', value: 'SECRET' }]
  });
  await harness.dispatch({ type: core.MESSAGE.DISCOVER, requestId: 'd4', force: true, interactive: true });
  const entry = harness.last().data.domains[0];
  assert.equal(entry.protected, true);
  assert.deepEqual(Array.from(entry.cookieNames), ['SID']);
  assert.equal(entry.warning.code, 'PROTECTED_FORCE');
  assert.equal(JSON.stringify(harness.last()).includes('SECRET'), false);
});

test('browser-mediated fetch returns status, headers and body without cookie values', async () => {
  const fetchCalls = [];
  const fetchStub = (url, init) => {
    fetchCalls.push({ url, init });
    return Promise.resolve({
      status: 200,
      statusText: 'OK',
      headers: {
        forEach(callback) {
          callback('text/plain', 'content-type');
          callback('SID=SECRET', 'set-cookie');
        }
      },
      text: () => Promise.resolve('response body')
    });
  };
  const harness = createHarness({ fetch: fetchStub });
  await harness.dispatch({
    type: core.MESSAGE.FETCH,
    requestId: '6',
    url: 'https://accounts.google.com/api',
    method: 'GET',
    headers: { Cookie: 'SID=SECRET', 'X-Test': 'yes' }
  });
  const response = harness.last();
  assert.equal(response.ok, true);
  assert.equal(response.data.status, 200);
  assert.equal(response.data.body, 'response body');
  assert.equal(response.data.headers['set-cookie'], undefined);
  assert.equal(JSON.stringify(response).includes('SECRET'), false);
  assert.equal(fetchCalls[0].init.credentials, 'include');
  assert.equal(fetchCalls[0].init.headers.Cookie, undefined);
  assert.equal(response.warning.code, 'BROWSER_MEDIATED_SESSION');
});
