const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const approvedHash = '18f4e8ee99a02567c134ada94d355e9dfd3421e924949c449cef15bc7a61dd98';
const sizes = [16, 32, 48, 128];
const targets = ['chrome', 'firefox'];

function readPngSize(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG', `${file} is not a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test('approved icon source hash is unchanged', () => {
  const source = path.join(root, 'assets', 'icon-source.png');
  const digest = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  assert.equal(digest, approvedHash);
});

for (const target of targets) {
  test(`${target} dist contains all four icons at the declared sizes`, () => {
    const dist = path.join(root, 'packages', target, 'dist');
    for (const size of sizes) {
      const file = path.join(dist, `icon-${size}.png`);
      assert.equal(fs.existsSync(file), true, `${file} missing after build`);
      assert.deepEqual(readPngSize(file), { width: size, height: size }, `${file} has wrong dimensions`);
    }
  });

  test(`${target} manifest declares icons and action.default_icon`, () => {
    const dist = path.join(root, 'packages', target, 'dist');
    const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'));
    assert.ok(manifest.icons, `${target} manifest has no icons`);
    assert.ok(manifest.action && manifest.action.default_icon, `${target} manifest has no action.default_icon`);

    for (const size of sizes) {
      const key = String(size);
      assert.equal(manifest.icons[key], `icon-${size}.png`);
      assert.equal(manifest.action.default_icon[key], `icon-${size}.png`);
      assert.equal(fs.existsSync(path.join(dist, manifest.icons[key])), true);
      assert.equal(fs.existsSync(path.join(dist, manifest.action.default_icon[key])), true);
    }
  });
}
