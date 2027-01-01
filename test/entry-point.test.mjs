// isEntryPoint: how the scripts decide whether they were run directly or
// imported for their helpers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const HELPER = pathToFileURL(resolve('scripts/is-entry-point.mjs')).href;

function node(args, input) {
  return spawnSync(process.execPath, args, { input, encoding: 'utf8' });
}

test('a script run directly, or through a symlinked path, is the entry point', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trout-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'script.mjs');
  writeFileSync(script, `import { isEntryPoint } from '${HELPER}';\nconsole.log(isEntryPoint(import.meta.url));\n`);
  symlinkSync(script, join(dir, 'link.mjs'));

  assert.equal(node([script]).stdout.trim(), 'true');
  assert.equal(node([join(dir, 'link.mjs')]).stdout.trim(), 'true');
});

test('code read from stdin is not the entry point and does not throw', () => {
  const result = node(['--input-type=module', '-'], `import { isEntryPoint } from '${HELPER}';\nconsole.log(isEntryPoint('file:///no/such/script.mjs'));\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'false');
});

test('a module imported by another script is not the entry point', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'trout-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'lib.mjs'), `import { isEntryPoint } from '${HELPER}';\nexport const main = isEntryPoint(import.meta.url);\n`);
  writeFileSync(join(dir, 'run.mjs'), `import { main } from './lib.mjs';\nconsole.log(main);\n`);

  assert.equal(node([join(dir, 'run.mjs')]).stdout.trim(), 'false');
});
