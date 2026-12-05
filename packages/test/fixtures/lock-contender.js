const fs = require('node:fs');
const path = require('node:path');
const registration = require(path.resolve(__dirname, '..', '..', 'host', 'src', 'registration.js'));

const installDir = process.argv[2];
const resultPath = process.argv[3];
try {
  const lock = registration.acquireInstallLock(installDir, 5000);
  fs.writeFileSync(resultPath, JSON.stringify({ ok: true, owner: lock.owner }));
  setTimeout(() => {
    registration.releaseInstallLock(lock);
    process.exit(0);
  }, 300);
} catch (error) {
  fs.writeFileSync(resultPath, JSON.stringify({ ok: false, code: error.code || error.message }));
  process.exitCode = 1;
}
