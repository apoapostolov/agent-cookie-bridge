const path = require('node:path');
const registration = require(path.resolve(__dirname, '..', '..', 'host', 'src', 'registration.js'));

const acquire = registration.acquireInstallLock;
registration.acquireInstallLock = async function acquireThenLoseLock(...args) {
  const lock = await acquire.apply(this, args);
  lock.state.releasing = false;
  lock.child.kill();
  await new Promise((resolve) => lock.child.once('exit', resolve));
  return lock;
};
