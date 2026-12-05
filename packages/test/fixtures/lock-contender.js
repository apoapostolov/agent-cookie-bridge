const fs = require('node:fs');
const path = require('node:path');
const registration = require(path.resolve(__dirname, '..', '..', 'host', 'src', 'registration.js'));

const installDir = process.argv[2];
const resultPath = process.argv[3];
const lockPath = path.join(installDir, '.registration.lock');
try {
  const lock = registration.acquireInstallLock(installDir, 5000);
  const result = {
    ok: true,
    owner: lock.owner,
    acquiredAt: Date.now(),
    metadataAtAcquire: fs.readFileSync(lockPath, 'utf8')
  };
  fs.writeFileSync(resultPath, JSON.stringify(result));
  setTimeout(() => {
    registration.releaseInstallLock(lock);
    result.releasedAt = Date.now();
    fs.writeFileSync(resultPath, JSON.stringify(result));
    process.exit(0);
  }, 300);
} catch (error) {
  fs.writeFileSync(resultPath, JSON.stringify({ ok: false, code: error.code || error.message }));
  process.exitCode = 1;
}
