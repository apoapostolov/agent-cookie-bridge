#!/usr/bin/env node
const configStore = require('../src/config');
const serverFactory = require('../src/server');

const config = configStore.requireConfig();
configStore.ensureDirs();
const server = serverFactory.createServer({ config });

server.listen(config.port, '127.0.0.1', () => {
  console.error('Agent Cookie Bridge host listening on http://127.0.0.1:' + config.port);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
