const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const registration = require(path.resolve(__dirname, '..', '..', 'host', 'src', 'registration.js'));

const installDir = process.argv[2];
const resultPath = process.argv[3];
const holdMs = Number(process.argv[4] || 300);

function writeResult(result) {
  try {
    fs.writeFileSync(resultPath, JSON.stringify(result));
  } catch {
    process.exitCode = 1;
  }
}

async function main() {
  let lock = null;
  let result = { ok: false, code: 'NO_LOCK' };
  try {
    lock = await registration.acquireInstallLock(installDir, 5000);
    result = { ok: true, owner: crypto.randomUUID(), kind: lock.kind, acquiredAt: Date.now() };
    writeResult(result);
    await new Promise((resolve) => setTimeout(resolve, holdMs));
    result.releaseRequestedAt = Date.now();
    writeResult(result);
  } catch (error) {
    result = { ok: false, code: error.code || 'LOCK_FIXTURE_FAILED', message: error.message };
    writeResult(result);
    process.exitCode = 1;
  } finally {
    if (!lock) return;
    try {
      await registration.releaseInstallLock(lock);
      if (result.ok) {
        result.releasedAt = Date.now();
        writeResult(result);
      }
    } catch (error) {
      writeResult({ ok: false, code: 'LOCK_RELEASE_FAILED', message: error.message });
      process.exitCode = 1;
    }
  }
}

main();
