const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const registration = require(path.resolve(__dirname, '..', '..', 'host', 'src', 'registration.js'));

const installDir = process.argv[2];
const resultPath = process.argv[3];
const holdMs = Number(process.argv[4] || 300);

async function main() {
  try {
    const lock = await registration.acquireInstallLock(installDir, 5000);
    const result = { ok: true, owner: crypto.randomUUID(), kind: lock.kind, acquiredAt: Date.now() };
    fs.writeFileSync(resultPath, JSON.stringify(result));
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    result.releaseRequestedAt = Date.now();
    fs.writeFileSync(resultPath, JSON.stringify(result));
    await registration.releaseInstallLock(lock);
    result.releasedAt = Date.now();
    fs.writeFileSync(resultPath, JSON.stringify(result));
  } catch (error) {
    fs.writeFileSync(resultPath, JSON.stringify({ ok: false, code: error.code || error.message }));
    process.exitCode = 1;
  }
}

main();
