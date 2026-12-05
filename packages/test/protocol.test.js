const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('@agent-cookie-bridge/core');

test('the shared protocol carries an on-demand discovery message', () => {
  assert.equal(core.MESSAGE.DISCOVER, 'DISCOVER');
  const frame = Buffer.from(core.encodeMessage({ type: core.MESSAGE.DISCOVER, requestId: 'd1' }));
  const received = [];
  core.createFrameDecoder((message) => received.push(message)).push(frame);
  assert.deepEqual(received, [{ type: 'DISCOVER', requestId: 'd1' }]);
});

test('native messaging frames survive chunked input', () => {
  const received = [];
  const decoder = core.createFrameDecoder((message) => received.push(message));
  const frame = Buffer.from(core.encodeMessage({ type: 'PING', requestId: 'abc' }));
  decoder.push(frame.subarray(0, 3));
  decoder.push(frame.subarray(3, 8));
  decoder.push(frame.subarray(8));
  assert.deepEqual(received, [{ type: 'PING', requestId: 'abc' }]);
});

test('oversized native messaging frames are rejected', () => {
  let error = null;
  const decoder = core.createFrameDecoder(() => {}, (cause) => { error = cause; }, 32);
  const frame = Buffer.from(core.encodeMessage({ type: 'PING', body: 'x'.repeat(64) }));
  decoder.push(frame);
  assert.match(error.message, /exceeds size limit/);
});

test('audit entries carry metadata only and never cookie values', () => {
  const line = core.formatAudit({
    caller: 'cli',
    domain: 'https://accounts.google.com/path',
    cookieName: 'SID',
    force: true,
    outcome: 'forced'
  });
  const entry = JSON.parse(line);
  assert.deepEqual(Object.keys(entry).sort(), ['action', 'caller', 'cookieName', 'domain', 'force', 'outcome', 'timestamp']);
  assert.equal(entry.domain, 'accounts.google.com');
  assert.equal(entry.force, true);
  assert.equal(line.includes('value'), false);
});
