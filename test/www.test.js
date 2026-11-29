'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const WWW = path.join(__dirname, '..', 'www');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * @param {string} name file in www
 * @returns {{ width: number, height: number, colorType: number }} size and PNG colour type (6 = with alpha)
 */
function png(name) {
  const b = fs.readFileSync(path.join(WWW, name));
  assert.ok(b.subarray(0, 8).equals(PNG), `${name} is not a PNG`);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), colorType: b.readUInt8(25) };
}

describe('web app icons', () => {
  it('the manifest names real PNG icons of the stated size, one of them maskable', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(WWW, 'manifest.webmanifest'), 'utf8'));
    for (const icon of manifest.icons) {
      const [w, h] = icon.sizes.split('x').map(Number);
      const p = png(icon.src);
      assert.deepStrictEqual([p.width, p.height], [w, h], icon.src);
    }
    assert.ok(manifest.icons.some(i => i.purpose === 'maskable'));
  });

  it('iOS gets an opaque 180 px icon, embedded in the page and served at the root', () => {
    const touch = png('apple-touch-icon.png');
    assert.deepStrictEqual([touch.width, touch.height], [180, 180]);
    // iOS paints transparent areas black
    assert.notStrictEqual(touch.colorType, 6);
    const data = fs.readFileSync(path.join(WWW, 'apple-touch-icon.png')).toString('base64');
    const html = fs.readFileSync(path.join(WWW, 'index.html'), 'utf8');
    assert.ok(html.includes(`rel="apple-touch-icon" sizes="180x180" href="data:image/png;base64,${data}"`));
    assert.ok(html.includes('<title>MovieSwipe</title>'));
  });
});
