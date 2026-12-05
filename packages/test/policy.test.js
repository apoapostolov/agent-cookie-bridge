const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('@agent-cookie-bridge/core');

const allowlist = ['example.test'];
const protectedDomains = core.DEFAULT_PROTECTED_DOMAINS;

test('export denies a domain that is not allowlisted', () => {
  const result = core.evaluateExport({ domain: 'unknown.test', name: 'sid', allowlist, protectedDomains });
  assert.equal(result.decision, 'deny');
  assert.equal(result.reason, 'DOMAIN_NOT_ALLOWED');
});

test('export returns a structured warning for a protected domain without a value', () => {
  const result = core.evaluateExport({ domain: 'accounts.google.com', name: 'SID', allowlist: ['google.com'], protectedDomains });
  assert.equal(result.decision, 'protected');
  assert.equal(result.warning.code, 'PROTECTED_DOMAIN');
  assert.equal('value' in result, false);
});

test('force overrides a protected domain only for an interactive caller', () => {
  const interactive = core.evaluateExport({ domain: 'youtube.com', name: 'VISITOR_INFO1_LIVE', allowlist: ['youtube.com'], protectedDomains, force: true, interactive: true });
  assert.equal(interactive.decision, 'allow');
  assert.equal(interactive.forceUsed, true);

  const unattended = core.evaluateExport({ domain: 'youtube.com', name: 'VISITOR_INFO1_LIVE', allowlist: ['youtube.com'], protectedDomains, force: true });
  assert.equal(unattended.decision, 'deny');
  assert.equal(unattended.reason, 'FORCE_REQUIRES_INTERACTIVE');
});

test('fetch allowlist is separate from the export allowlist and permits protected domains', () => {
  const denied = core.evaluateFetch({ url: 'https://example.test/api', fetchAllowlist: protectedDomains, protectedDomains });
  assert.equal(denied.decision, 'deny');

  const allowed = core.evaluateFetch({ url: 'https://accounts.google.com/api', fetchAllowlist: protectedDomains, protectedDomains });
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.protectedDomain, true);

  const insecure = core.evaluateFetch({ url: 'http://accounts.google.com/api', fetchAllowlist: protectedDomains, protectedDomains });
  assert.equal(insecure.decision, 'deny');
  assert.equal(insecure.reason, 'PROTECTED_REQUIRES_HTTPS');
});

test('cookie shape reports expiry or an explicit session cookie', () => {
  const persisted = core.shapeCookie({ name: 'sid', domain: 'example.test', path: '/', value: 'SECRET', expirationDate: 1893456000 }, true);
  assert.equal(persisted.expirationDate, 1893456000);
  assert.equal(persisted.session, false);
  assert.equal(persisted.value, 'SECRET');

  const session = core.shapeCookie({ name: 'sid', domain: 'example.test', path: '/', value: 'SECRET' }, true);
  assert.equal(session.session, true);
  assert.equal(session.expirationDate, null);
});
