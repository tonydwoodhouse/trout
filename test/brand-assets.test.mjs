// Brand asset tests: the committed mark and favicon SVGs checked against
// brand/tokens.json, and the rendered PNGs checked for presence and size.
// Nothing here needs a database.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { loadTokens, pngTargets, withStripeWidth, withFishTransform, BRAND_DIR, PLUGIN_ICON_PATH } from '../scripts/brand/build.mjs';

const tokens = await loadTokens();
const { colour, mark } = tokens;
const markStripe = mark.stripeWidth.find((s) => s.minPx === 24).width;

// The attributes of every element of one tag, in document order.
function elements(svg, tag) {
  return [...svg.matchAll(new RegExp(`<${tag}\\b([^>]*?)/?>`, 'g'))].map(([, attrs]) =>
    Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v])),
  );
}

function assertFish(svg, { ink, stripe, stripeWidth, stripePath = mark.stripe }) {
  assert.deepEqual(elements(svg, 'svg')[0].viewBox, mark.viewBox);
  const paths = elements(svg, 'path');
  assert.equal(paths.length, 3);
  const [body, tail, line] = paths;
  assert.deepEqual(body, { d: mark.body, fill: ink });
  assert.deepEqual(tail, { d: mark.tail, fill: ink });
  assert.deepEqual(line, {
    d: stripePath,
    stroke: stripe,
    'stroke-width': String(stripeWidth),
    'stroke-linecap': 'round',
  });
}

const read = (name) => readFile(join(BRAND_DIR, name), 'utf8');

// The dark fish (light-theme ink) starts its stripe further from the tail.
const MARKS = {
  'mark.svg': { ink: colour.light.text, stripe: tokens.accent.samples.light, stripePath: mark.stripeOnDark },
  'mark-dark.svg': { ink: colour.dark.text, stripe: tokens.accent.samples.dark, stripePath: mark.stripe },
  'mark-mono.svg': { ink: colour.light.text, stripe: colour.light.surface, stripePath: mark.stripeOnDark },
  'mark-mono-dark.svg': { ink: colour.dark.text, stripe: colour.dark.surface, stripePath: mark.stripe },
};

for (const [name, { ink, stripe, stripePath }] of Object.entries(MARKS)) {
  test(`${name} matches the mark in tokens.json`, async () => {
    const svg = await read(name);
    assertFish(svg, { ink, stripe, stripeWidth: markStripe, stripePath });
    assert.equal(elements(svg, 'rect').length, 0);
    assert.equal(elements(svg, 'g').length, 0);
  });
}

// A tile in one colour, the fish cut from it in the ground colour, and the
// stripe back in the tile colour.
const FAVICONS = {
  'favicon.svg': { tile: colour.light.text, fish: colour.light.bg },
  'favicon-dark.svg': { tile: colour.dark.text, fish: colour.dark.bg },
};

for (const [name, { tile, fish }] of Object.entries(FAVICONS)) {
  test(`${name} matches the tile in tokens.json`, async () => {
    const svg = await read(name);
    const rects = elements(svg, 'rect');
    assert.equal(rects.length, 1);
    assert.deepEqual(rects[0], { width: '24', height: '24', rx: String(mark.tile.radius), fill: tile });
    assert.deepEqual(elements(svg, 'g'), [{ transform: mark.tile.fishTransform }]);
    assertFish(svg, { ink: fish, stripe: tile, stripeWidth: mark.tile.faviconStripe.svg });
  });
}

test('no brand SVG uses a colour outside tokens.json', async () => {
  const allowed = new Set(
    [...Object.values(colour.light), ...Object.values(colour.dark), ...Object.values(tokens.accent.samples)].map((c) =>
      c.toUpperCase(),
    ),
  );
  for (const name of [...Object.keys(MARKS), ...Object.keys(FAVICONS)]) {
    for (const hex of (await read(name)).match(/#[0-9a-f]{3,8}\b/gi) ?? []) {
      assert.ok(allowed.has(hex.toUpperCase()), `${name} uses ${hex}`);
    }
  }
});

test('withStripeWidth changes only the stripe width', async () => {
  const svg = await read('favicon.svg');
  const thick = withStripeWidth(svg, tokens, 2.8);
  assert.equal(elements(thick, 'path')[2]['stroke-width'], '2.8');
  assert.equal(thick.replace('stroke-width="2.8"', 'stroke-width="1.9"'), svg);
  assert.throws(() => withStripeWidth('<svg/>', tokens, 1.9));
});

// Width and height from a PNG's IHDR chunk.
async function pngSize(path) {
  const buf = await readFile(path);
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG', `${path} is not a PNG`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

test('every brand PNG exists at its pixel size, with the stripe width for that size', async () => {
  const targets = pngTargets(tokens);
  const names = targets.map((t) => relative(dirname(BRAND_DIR), t.path));
  for (const size of [16, 32, 180, 512]) assert.ok(names.includes(`brand/favicon-${size}.png`));
  for (const { path, size, stripeWidth, fishTransform } of targets) {
    assert.deepEqual(await pngSize(path), [size, size], path);
    assert.equal(stripeWidth, mark.tile.faviconStripe[size]);
    assert.equal(fishTransform, mark.tile.fishTransformBySize[size] ?? mark.tile.fishTransform);
  }
});

test('only the 16 px favicon moves the fish, and only vertically', () => {
  const moved = pngTargets(tokens).filter((t) => t.fishTransform !== mark.tile.fishTransform);
  assert.deepEqual(moved.map((t) => t.size), [16]);
  const [x, y] = moved[0].fishTransform.match(/translate\(([\d.]+) ([\d.]+)\)/).slice(1).map(Number);
  const [x0, y0] = mark.tile.fishTransform.match(/translate\(([\d.]+) ([\d.]+)\)/).slice(1).map(Number);
  assert.equal(x, x0);
  assert.ok(Math.abs((y - y0) * (16 / 24) - 0.5) < 1e-9, 'half a pixel lower at 16 px');
});

test('withFishTransform changes only the fish group', async () => {
  const svg = await read('favicon.svg');
  const nudged = withFishTransform(svg, 'translate(2.9 3.85) scale(0.74)');
  assert.deepEqual(elements(nudged, 'g'), [{ transform: 'translate(2.9 3.85) scale(0.74)' }]);
  assert.equal(nudged.replace('3.85', '3.1'), svg);
  assert.throws(() => withFishTransform('<svg/>', 'scale(1)'));
});

test('the plugin icon is the 512 px app tile', async () => {
  assert.deepEqual(await pngSize(PLUGIN_ICON_PATH), [512, 512]);
  assert.deepEqual(await readFile(PLUGIN_ICON_PATH), await readFile(join(BRAND_DIR, 'favicon-512.png')));
});
