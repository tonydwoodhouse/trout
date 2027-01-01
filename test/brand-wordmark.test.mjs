// Wordmark and lockup tests: the outlined SVGs written by
// scripts/brand/outline-wordmark.mjs, checked against brand/tokens.json.
// They read only the committed SVGs, so they never need the font.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';

import { loadTokens, BRAND_DIR } from '../scripts/brand/build.mjs';

const tokens = await loadTokens();
const { light, dark } = tokens.colour;

const read = (name) => readFile(join(BRAND_DIR, name), 'utf8');

// The attributes of every element of one tag, in document order.
function elements(svg, tag) {
  return [...svg.matchAll(new RegExp(`<${tag}\\b([^>]*?)/?>`, 'g'))].map(([, attrs]) =>
    Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v])),
  );
}

// Every fill in the file, in document order.
const fills = (svg) => [...svg.matchAll(/\bfill="([^"]*)"/g)].map(([, v]) => v);

const WORDMARKS = { 'wordmark.svg': light.text, 'wordmark-dark.svg': dark.text };
const LOCKUPS = {
  'lockup-pond.svg': [light.text, light.text, light.border, light.muted],
  'lockup-board.svg': [light.text, light.text, light.border, light.text, light.faint, light.muted],
};
const ALL = [...Object.keys(WORDMARKS), ...Object.keys(LOCKUPS)];

for (const name of ALL) {
  test(`${name} parses and is self-contained`, async () => {
    const svg = await read(name);
    const [root] = elements(svg, 'svg');
    const [, , w, h] = root.viewBox.split(' ').map(Number);
    assert.deepEqual([Number(root.width), Number(root.height)], [w, h]);
    const rendered = new Resvg(svg).render();
    assert.ok(Math.abs(rendered.width - w) < 1.5 && Math.abs(rendered.height - h) < 1.5, `${name} renders at its size`);

    for (const banned of ['<text', '<image', '<style', '<use', 'font-family', '@font-face', 'href']) {
      assert.ok(!svg.includes(banned), `${name} contains ${banned}`);
    }
    const urls = svg.match(/\w+:\/\/[^"'\s)]*/g) ?? [];
    assert.deepEqual(urls, ['http://www.w3.org/2000/svg'], `${name} references ${urls}`);
  });
}

test('the wordmark and lockups use only colours from tokens.json', async () => {
  const allowed = new Set([...Object.values(light), ...Object.values(dark)].map((c) => c.toUpperCase()));
  for (const name of ALL) {
    const svg = await read(name);
    for (const hex of svg.match(/#[0-9a-f]{3,8}\b/gi) ?? []) {
      assert.ok(allowed.has(hex.toUpperCase()), `${name} uses ${hex}`);
    }
    assert.ok(!/\b(rgb|hsl)a?\(/.test(svg), `${name} uses a functional colour`);
  }
});

for (const [name, ink] of Object.entries(WORDMARKS)) {
  test(`${name} is one path in the theme's text colour`, async () => {
    const svg = await read(name);
    assert.equal(elements(svg, 'path').length, 1);
    assert.deepEqual(fills(svg), [ink]);
  });
}

test('both wordmarks share the same outline', async () => {
  const d = async (name) => elements(await read(name), 'path')[0].d;
  assert.equal(await d('wordmark.svg'), await d('wordmark-dark.svg'));
});

for (const [name, expected] of Object.entries(LOCKUPS)) {
  test(`${name} draws the mark with the stripe cut out, then the wordmark, divider and words`, async () => {
    const svg = await read(name);
    assert.equal(elements(svg, 'svg')[0].height, '22');
    const [body, tail, wordmark] = elements(svg, 'path');
    assert.ok(body.d.startsWith(tokens.mark.body), 'the body is the committed mark');
    assert.equal(body['fill-rule'], 'evenodd', 'the stripe is cut out of the body');
    const [, stripeStart] = tokens.mark.stripeOnDark.match(/^M([\d.]+) /);
    assert.ok(body.d.slice(tokens.mark.body.length).startsWith(`M${stripeStart} `), 'the cut-out starts where the dark fish stripe does');
    assert.equal(tail.d, tokens.mark.tail);
    assert.equal(elements(svg, 'g')[0].transform, `scale(${+(22 / 24).toFixed(6)})`);

    const [outline] = elements(await read('wordmark.svg'), 'path');
    assert.equal(wordmark.d.split('M').length, outline.d.split('M').length, 'the same contours as the wordmark');

    const [divider] = elements(svg, 'rect');
    assert.equal(divider.width, '1');
    assert.deepEqual(fills(svg), expected);
  });
}
