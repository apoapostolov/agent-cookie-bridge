const fs = require('node:fs');
const path = require('node:path');
const registration = require(path.resolve(__dirname, '..', 'host', 'src', 'registration.js'));
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.resolve(__dirname, '..', '..');

test('the Pi extension registers acb_discover as a GET operation', () => {
  const source = fs.readFileSync(path.join(root, 'extensions', 'pi', 'agent-cookie-bridge.ts'), 'utf8');
  assert.match(source, /name:\s*"acb_discover"/);
  assert.match(source, /\/v1\/discover/);
  assert.match(source, /"GET"/);
});

test('the MCP server lists acb_discover alongside export and fetch', () => {
  const server = path.join(root, 'plugins', 'agent-cookie-bridge', 'server.py');
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';
  const result = spawnSync(registration.pythonCommand(), [server], { input: request, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout.trim().split('\n')[0]);
  const names = response.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, ['acb_discover', 'acb_export', 'acb_fetch']);
  const discover = response.result.tools.find((tool) => tool.name === 'acb_discover');
  assert.deepEqual(discover.inputSchema.required || [], []);
  assert.match(discover.description, /No cookie values are returned/);
});
