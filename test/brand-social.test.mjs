// The social preview: brand/social-preview.png, written by
// scripts/brand/social-preview.mjs. The test reads the committed PNG's header
// only; it never renders.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BRAND_DIR } from '../scripts/brand/build.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('social-preview.png is a 1280 × 640 PNG under 1 MB', async () => {
  const png = await readFile(join(BRAND_DIR, 'social-preview.png'));
  assert.ok(png.subarray(0, 8).equals(PNG_SIGNATURE), 'not a PNG');
  assert.equal(png.toString('latin1', 12, 16), 'IHDR');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1280, 640]);
  assert.ok(png.length < 1024 * 1024, `${png.length} bytes is not under 1 MB`);
});
