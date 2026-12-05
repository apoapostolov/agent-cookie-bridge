const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const root = path.resolve(__dirname, '..', '..');
const approvedHash = '18f4e8ee99a02567c134ada94d355e9dfd3421e924949c449cef15bc7a61dd98';
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const sizes = [16, 32, 48, 128];
const targets = ['chrome', 'firefox'];

function decodePng(file) {
  const bytes = fs.readFileSync(file);
  assert.ok(bytes.length >= pngSignature.length, `${file} is too short to be a PNG`);
  assert.deepEqual(bytes.subarray(0, pngSignature.length), pngSignature, `${file} has an invalid PNG signature`);

  let offset = pngSignature.length;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let ended = false;
  const imageData = [];

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    assert.ok(offset + 12 + length <= bytes.length, `${file} has a truncated ${type} chunk`);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const declaredCrc = bytes.readUInt32BE(offset + 8 + length);
    const actualCrc = zlib.crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])) >>> 0;
    assert.equal(actualCrc, declaredCrc, `${file} has a corrupt ${type} chunk`);

    if (type === 'IHDR') {
      assert.equal(length, 13, `${file} has a malformed IHDR chunk`);
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
    } else if (type === 'IDAT') {
      imageData.push(data);
    } else if (type === 'IEND') {
      ended = true;
      break;
    }
    offset += 12 + length;
  }

  assert.ok(ended, `${file} has no IEND chunk`);
  assert.equal(bitDepth, 8, `${file} has an unsupported bit depth`);
  assert.equal(colourType, 6, `${file} is not an RGBA PNG`);

  const raw = zlib.inflateSync(Buffer.concat(imageData));
  const rowBytes = width * 4;
  assert.equal(raw.length, height * (rowBytes + 1), `${file} has incomplete image data`);

  const rows = [];
  let previous = Buffer.alloc(rowBytes);
  for (let row = 0; row < height; row += 1) {
    const start = row * (rowBytes + 1);
    const filter = raw[start];
    assert.ok(filter >= 0 && filter <= 4, `${file} has an unknown scanline filter`);
    const current = Buffer.from(raw.subarray(start + 1, start + 1 + rowBytes));
    for (let column = 0; column < rowBytes; column += 1) {
      const left = column >= 4 ? current[column - 4] : 0;
      const up = previous[column];
      const upLeft = column >= 4 ? previous[column - 4] : 0;
      let value = current[column];
      if (filter === 1) value += left;
      if (filter === 2) value += up;
      if (filter === 3) value += Math.floor((left + up) / 2);
      if (filter === 4) {
        const predictor = left + up - upLeft;
        const leftDistance = Math.abs(predictor - left);
        const upDistance = Math.abs(predictor - up);
        const upLeftDistance = Math.abs(predictor - upLeft);
        if (leftDistance <= upDistance && leftDistance <= upLeftDistance) value += left;
        else if (upDistance <= upLeftDistance) value += up;
        else value += upLeft;
      }
      current[column] = value & 0xff;
    }
    rows.push(current);
    previous = current;
  }

  return { width, height, rows };
}

test('approved icon source hash is unchanged', () => {
  const source = path.join(root, 'assets', 'icon-source.png');
  const digest = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  assert.equal(digest, approvedHash);
});

test('exported icons have no pale fringe in partly transparent pixels', () => {
  for (const size of sizes) {
    const icon = decodePng(path.join(root, 'assets', `icon-${size}.png`));
    assert.equal(icon.rows[0][3], 0, `icon-${size}.png has an opaque corner`);
    for (const row of icon.rows) {
      for (let column = 0; column < row.length; column += 4) {
        const alpha = row[column + 3];
        if (alpha > 0 && alpha < 255) {
          const darkestChannel = Math.min(row[column], row[column + 1], row[column + 2]);
          assert.ok(darkestChannel <= 100, `icon-${size}.png has a pale fringe pixel`);
        }
      }
    }
  }
});

test('build leaves no staging or backup directories', () => {
  for (const target of targets) {
    const entries = fs.readdirSync(path.join(root, 'packages', target));
    const leftovers = entries.filter((name) => name.startsWith('dist-staging-') || name.endsWith('.previous'));
    assert.deepEqual(leftovers, [], `${target} left build directories behind`);
  }
});

for (const target of targets) {
  test(`${target} dist contains all four icons at the declared sizes`, () => {
    const dist = path.join(root, 'packages', target, 'dist');
    for (const size of sizes) {
      const file = path.join(dist, `icon-${size}.png`);
      assert.equal(fs.existsSync(file), true, `${file} missing after build`);
      const icon = decodePng(file);
      assert.deepEqual({ width: icon.width, height: icon.height }, { width: size, height: size }, `${file} has wrong dimensions`);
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
