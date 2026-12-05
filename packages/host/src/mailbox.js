const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function requestPath(dir, id) {
  return path.join(dir, id + '.request.json');
}

function responsePath(dir, id) {
  return path.join(dir, id + '.response.json');
}

function writeRequest(dir, message) {
  const id = crypto.randomUUID();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(requestPath(dir, id), JSON.stringify({ id: id, message: message }), { mode: 0o600 });
  return id;
}

function pendingRequests(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.request.json'))
    .sort()
    .map((name) => {
      const id = name.slice(0, -'.request.json'.length);
      return { id: id, file: path.join(dir, name), data: JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) };
    });
}

function writeResponse(dir, id, response) {
  fs.writeFileSync(responsePath(dir, id), JSON.stringify(response), { mode: 0o600 });
  const request = requestPath(dir, id);
  if (fs.existsSync(request)) fs.unlinkSync(request);
}

function waitForResponse(dir, id, timeoutMs) {
  const target = responsePath(dir, id);
  const started = Date.now();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (fs.existsSync(target)) {
        clearInterval(timer);
        const response = JSON.parse(fs.readFileSync(target, 'utf8'));
        fs.unlinkSync(target);
        resolve(response);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        const request = requestPath(dir, id);
        if (fs.existsSync(request)) fs.unlinkSync(request);
        resolve({ ok: false, error: { code: 'EXTENSION_TIMEOUT', message: 'No browser responded to the request.' } });
      }
    }, 25);
  });
}

module.exports = {
  requestPath,
  responsePath,
  writeRequest,
  pendingRequests,
  writeResponse,
  waitForResponse
};
