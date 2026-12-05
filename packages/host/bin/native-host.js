#!/usr/bin/env node
const core = require('@agent-cookie-bridge/core');
const configStore = require('../src/config');
const mailbox = require('../src/mailbox');

const args = process.argv.slice(2);
const mailboxIndex = args.indexOf('--mailbox');
const dir = mailboxIndex >= 0 && args[mailboxIndex + 1] ? args[mailboxIndex + 1] : configStore.mailboxDir();
const timeoutMs = 10000;
let pending = null;

function clearPending() {
  if (pending && pending.timer) clearTimeout(pending.timer);
  pending = null;
}

function onMessage(message) {
  if (!message || message.type !== core.MESSAGE.RESPONSE) return;
  if (!pending || message.requestId !== pending.id) return;
  mailbox.writeResponse(dir, pending.id, message);
  clearPending();
}

const decoder = core.createFrameDecoder(onMessage, (error) => {
  console.error('Native messaging decode error: ' + String(error.message || error));
});

function tick() {
  if (pending) return;
  const items = mailbox.pendingRequests(dir);
  if (!items.length) return;
  const item = items[0];
  pending = {
    id: item.id,
    timer: setTimeout(() => {
      mailbox.writeResponse(dir, item.id, { ok: false, error: { code: 'EXTENSION_TIMEOUT', message: 'Browser did not answer.' } });
      clearPending();
    }, timeoutMs)
  };
  process.stdout.write(Buffer.from(core.encodeMessage(Object.assign({ requestId: item.id }, item.data.message || {}))));
}

const config = configStore.loadConfig();
if (config) {
  const configMessage = {
    type: core.MESSAGE.CONFIG,
    requestId: 'config-' + Date.now(),
    config: {
      allowlist: config.allowlist,
      fetchAllowlist: config.fetchAllowlist,
      protectedDomains: config.protectedDomains
    }
  };
  process.stdout.write(Buffer.from(core.encodeMessage(configMessage)));
}

process.stdin.on('data', (chunk) => decoder.push(chunk));
process.stdin.on('end', () => {
  clearPending();
  clearInterval(poller);
  process.exit(0);
});

const poller = setInterval(tick, 100);
