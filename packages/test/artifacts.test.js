const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('@agent-cookie-bridge/core');

const root = path.resolve(__dirname, '..', '..');
const paths = {
  skill: 'skills/agent-cookie-bridge/SKILL.md',
  pi: 'extensions/pi/agent-cookie-bridge.ts',
  piReadme: 'extensions/pi/README.md',
  pluginJson: 'plugins/agent-cookie-bridge/plugin.json',
  mcpJson: 'plugins/agent-cookie-bridge/mcp.json',
  server: 'plugins/agent-cookie-bridge/server.py',
  pluginReadme: 'plugins/agent-cookie-bridge/README.md'
};

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

const texts = Object.fromEntries(Object.entries(paths).map(([key, rel]) => [key, read(rel)]));

test('all three packaged artifacts exist and are non-empty', () => {
  for (const [key, rel] of Object.entries(paths)) {
    assert.equal(fs.existsSync(path.join(root, rel)), true, `${key} missing at ${rel}`);
    assert.ok(texts[key].trim().length > 0, `${key} is empty`);
  }
});

test('each artifact declares the three operations', () => {
  assert.match(texts.skill, /Discovery/);
  assert.match(texts.skill, /Named export/);
  assert.match(texts.skill, /Browser-mediated fetch/);

  assert.match(texts.pi, /name: "acb_discover"/);
  assert.match(texts.pi, /name: "acb_export"/);
  assert.match(texts.pi, /name: "acb_fetch"/);

  assert.match(texts.server, /"acb_discover"/);
  assert.match(texts.server, /"acb_export"/);
  assert.match(texts.server, /"acb_fetch"/);
  assert.match(texts.mcpJson, /agent-cookie-bridge/);

  const listed = JSON.parse(texts.mcpJson).mcpServers['agent-cookie-bridge'];
  assert.equal(listed.type, 'stdio');
  assert.deepEqual(listed.args, ['${PLUGIN_ROOT}/server.py']);
});

test('both code artifacts call the local host endpoints', () => {
  for (const key of ['pi', 'server']) {
    assert.match(texts[key], /127\.0\.0\.1/);
    assert.match(texts[key], /\/v1\/discover/);
    assert.match(texts[key], /\/v1\/export/);
    assert.match(texts[key], /\/v1\/fetch/);
  }
});

test('each artifact refuses bulk behavior', () => {
  for (const key of ['skill', 'pi', 'piReadme', 'server', 'pluginReadme']) {
    assert.match(texts[key], /no bulk dump|no bulk cookie dump/i, `${key} does not refuse a bulk dump`);
  }
  for (const key of ['pi', 'server']) {
    assert.doesNotMatch(texts[key], /\b(all_cookies|bulk_export|dump_all|export_all)\b/i);
  }
});

test('each artifact carries protected-domain warning text', () => {
  assert.match(texts.skill, /A protected export returns a structured warning and no value/);
  assert.match(texts.pi, /Protected domains are refused with a warning and no value/);
  assert.match(texts.server, /No value returned for a protected domain\. Use the browser-mediated fetch path for protected sessions\./);
  for (const key of ['piReadme', 'pluginReadme']) {
    assert.match(texts[key], /protected domains/i, `${key} has no protected-domain warning`);
  }
});

test('no artifact hard-codes a token', () => {
  for (const [key, text] of Object.entries(texts)) {
    assert.doesNotMatch(text, /["']?(?:token|TOKEN)["']?\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']/, `${key} has a token literal`);
    assert.doesNotMatch(text, /\b[0-9a-fA-F]{32,}\b/, `${key} has a long hex literal`);
    assert.doesNotMatch(text, /Bearer\s+[A-Za-z0-9._\-]{16,}/, `${key} has a bearer literal`);
  }
});

test('config is read from disk, not pasted into chat', () => {
  for (const key of ['pi', 'server']) {
    assert.match(texts[key], /\.agent-cookie-bridge/);
    assert.match(texts[key], /config\.json/);
    assert.match(texts[key], /X-Caller/);
  }
});

test('force needs an explicit interactive caller in both adapters', () => {
  assert.match(texts.pi, /interactive: !config\.unattendedCallers\.includes\(requested\)/);
  assert.match(texts.pi, /return \{ name: fallback, interactive: false \}/);
  assert.match(texts.server, /return requested, requested not in config\["unattendedCallers"\]/);
  assert.match(texts.server, /return fallback, False/);
  for (const key of ['pi', 'server']) {
    assert.match(texts[key], /UNATTENDED_FORCE_REFUSED/);
    assert.match(texts[key], /ACB_CALLER/);
  }
});

test('host calls bypass proxies and use host defaults', () => {
  assert.match(texts.server, /ProxyHandler\(\{\}\)/);
  assert.match(texts.server, /reconfigure\(encoding="utf-8"\)/);
  assert.match(texts.server, /content\["isError"\] = True/);
  for (const key of ['pi', 'server']) {
    assert.match(texts[key], /17321/);
    assert.match(texts[key], /HOST_TIMEOUT/);
  }
});

test('artifact versions match the core version', () => {
  const version = core.VERSION;
  const escaped = version.replace(/\./g, '\\.');
  assert.match(texts.skill, new RegExp(`^version: ${escaped}\s*$`, 'm'));
  assert.equal(JSON.parse(texts.pluginJson).version, version);
  assert.match(texts.server, new RegExp(`"serverInfo": \{[^}]*"version": "${escaped}"\}`));
});

test('plugin manifests use the agent-plugins 1.0.0 schemas', () => {
  assert.equal(JSON.parse(texts.pluginJson).$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(JSON.parse(texts.mcpJson).$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
});
