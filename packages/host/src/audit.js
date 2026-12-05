const fs = require('node:fs');
const core = require('@agent-cookie-bridge/core');

function appendAudit(file, entry) {
  fs.appendFileSync(file, core.formatAudit(entry) + '\n', { mode: 0o600 });
}

module.exports = { appendAudit };
