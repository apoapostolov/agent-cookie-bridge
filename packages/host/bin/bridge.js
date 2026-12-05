#!/usr/bin/env node
const configStore = require('../src/config');

function parseArgs(argv) {
  const flags = {};
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      index += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

async function call(config, method, route, body, flags) {
  const token = flags.token || config.token;
  const headers = {
    Authorization: 'Bearer ' + token,
    'X-Caller': flags.caller || 'cli'
  };
  const options = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch('http://127.0.0.1:' + config.port + route, options);
  return response.json();
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const flags = parseArgs(argv);

  if (command === 'init') {
    const config = configStore.initConfig({
      force: flags.force === true,
      port: flags.port === undefined || flags.port === true ? undefined : Number(flags.port),
      allowlist: typeof flags.allowlist === 'string' ? flags.allowlist.split(',').map((item) => item.trim()).filter(Boolean) : undefined
    });
    console.log(JSON.stringify({ ok: true, data: { configPath: configStore.configPath(), token: config.token, port: config.port } }, null, 2));
    return;
  }

  if (command === 'serve') {
    require('./host');
    return;
  }

  const config = configStore.loadConfig();
  if (!config) throw new Error('No host configuration. Run: agent-cookie-bridge init');

  if (command === 'export') {
    if (!flags.domain || !flags.name) throw new Error('export needs --domain and --name');
    const result = await call(config, 'POST', '/v1/export', {
      domain: flags.domain,
      name: flags.name,
      force: flags.force === true,
      interactive: flags.interactive === true
    }, flags);
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
    return;
  }

  if (command === 'fetch') {
    if (!flags.url) throw new Error('fetch needs --url');
    const headers = typeof flags.headers === 'string' ? JSON.parse(flags.headers) : undefined;
    const result = await call(config, 'POST', '/v1/fetch', {
      url: flags.url,
      method: flags.method || 'GET',
      headers: headers,
      body: flags.body
    }, flags);
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
    return;
  }

  if (command === 'discover') {
    const query = new URLSearchParams();
    if (flags.force === true) query.set('force', 'true');
    if (flags.interactive === true) query.set('interactive', 'true');
    const suffix = query.toString() ? '?' + query.toString() : '';
    const result = await call(config, 'GET', '/v1/discover' + suffix, undefined, flags);
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
    return;
  }

  if (command === 'status') {
    const result = await call(config, 'GET', '/v1/status', undefined, flags);
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
    return;
  }

  throw new Error('Unknown command. Use init, serve, discover, export, fetch or status.');
}

main().catch((error) => {
  console.error(String(error.message || error));
  process.exitCode = 1;
});
