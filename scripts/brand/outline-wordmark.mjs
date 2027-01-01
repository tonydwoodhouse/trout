#!/usr/bin/env node
// Outlines the Trout wordmark and the two header lockups to SVG paths, from
// Selawik Bold, so no committed artwork depends on a typeface:
//   - brand/wordmark.svg, brand/wordmark-dark.svg: "trout" in each theme's text colour
//   - brand/lockup-pond.svg: mark, wordmark, divider, "Pond"
//   - brand/lockup-board.svg: mark, wordmark, divider, "Stock / Product board"
//
// A one-off: it is not part of build.mjs, and nothing else needs the font.
// Download Selawik by hand into brand/.font/ (git-ignored, never committed):
//
//   node scripts/brand/outline-wordmark.mjs brand/.font/selawkb.ttf [brand/.font/selawksb.ttf]
//
// The optional second font, Selawik Semibold, is used for the words set at
// 550. Without it they are outlined from Bold too, and the script says so.
// The output is deterministic: the same fonts give byte-identical files.

import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import opentype from 'opentype.js';

import { loadTokens, BRAND_DIR } from './build.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Numbers in the path data: two decimals, no trailing zeros, no "-0".
export function num(value) {
  const s = value.toFixed(2).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

// Lays out one line of text from a parsed font, with kerning and tracking
// (a fraction of the font size added between letters), with its baseline at
// y = 0 and its pen starting at x = 0. Returns the path commands, in px.
function layout(font, text, size, tracking = 0) {
  const scale = size / font.unitsPerEm;
  const glyphs = font.stringToGlyphs(text);
  const commands = [];
  let x = 0;
  glyphs.forEach((glyph, i) => {
    commands.push(...glyph.getPath(x, 0, size).commands);
    if (i < glyphs.length - 1) {
      x += (glyph.advanceWidth + font.getKerningValue(glyph, glyphs[i + 1])) * scale + tracking * size;
    }
  });
  return commands;
}

// The ink bounds of a list of path commands (on-curve and control points;
// close enough for glyph outlines, whose extremes sit on points).
function bounds(commands) {
  const xs = [];
  const ys = [];
  for (const c of commands) {
    for (const k of ['x', 'x1', 'x2']) if (k in c) xs.push(c[k]);
    for (const k of ['y', 'y1', 'y2']) if (k in c) ys.push(c[k]);
  }
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

// Path data for commands moved by (dx, dy).
function pathData(commands, dx = 0, dy = 0) {
  const p = (x, y) => `${num(x + dx)} ${num(y + dy)}`;
  let at = '';
  return commands
    .map((c) => {
      // opentype.js emits a zero-length L after some curves; drop it.
      const to = c.type === 'Z' ? '' : p(c.x, c.y);
      const same = to === at;
      at = c.type === 'Z' ? '' : to;
      switch (c.type) {
        case 'M':
          return `M${to}`;
        case 'L':
          return same ? '' : `L${to}`;
        case 'Q':
          return `Q${p(c.x1, c.y1)} ${p(c.x, c.y)}`;
        case 'C':
          return `C${p(c.x1, c.y1)} ${p(c.x2, c.y2)} ${p(c.x, c.y)}`;
        case 'Z':
          return 'Z';
        default:
          throw new Error(`unexpected path command ${c.type}`);
      }
    })
    .join('');
}

// A word outlined at a size, with its ink bounds relative to its baseline.
function word(font, text, size, tracking = 0) {
  const commands = layout(font, text, size, tracking);
  return { commands, ...bounds(commands) };
}

// The wordmark on its own: a viewBox tight on the ink, so its top is the
// top of the t and its bottom the lowest overshoot of o and u.
export function wordmarkSvg(mark, fill) {
  const w = mark.x1 - mark.x0;
  const h = mark.y1 - mark.y0;
  return [
    `<svg xmlns="${SVG_NS}" viewBox="0 0 ${num(w)} ${num(h)}" width="${num(w)}" height="${num(h)}">`,
    `  <path d="${pathData(mark.commands, -mark.x0, -mark.y0)}" fill="${fill}"/>`,
    '</svg>',
    '',
  ].join('\n');
}

// The stripe as a capsule, so it can be cut out of the body with evenodd
// instead of painted over it: the lockups sit on any background.
function stripeCutOut(tokens, width) {
  const m = tokens.mark.stripe.match(/^M([\d.]+) ([\d.]+)H([\d.]+)$/);
  if (!m) throw new Error(`unexpected stripe path ${tokens.mark.stripe}`);
  const [x0, y, x1] = m.slice(1).map(Number);
  const r = width / 2;
  return `M${num(x0)} ${num(y - r)}H${num(x1)}A${num(r)} ${num(r)} 0 0 1 ${num(x1)} ${num(y + r)}H${num(x0)}A${num(r)} ${num(r)} 0 0 1 ${num(x0)} ${num(y - r)}Z`;
}

// The header lockup, as the brand design draws it. Every length is in px at the
// header's size: a 22 px mark, the wordmark at 18 px, a 1 px divider, then
// the words. Gaps are ink to ink, measured from the header designs.
// Vertically, the mark and the divider are centred on the row and each
// word's baseline sits where a browser puts it when it centres the line box
// (line-height normal, from the font's hhea metrics).
export const MARK_PX = 22;
export const WORDMARK_PX = 18;

export function lockupSvg(tokens, fonts, spec) {
  const c = tokens.colour.light;
  const { bold } = fonts;
  const height = MARK_PX;
  const centre = height / 2;
  const hhea = bold.tables.hhea;
  const baselineBelowCentre = (hhea.ascender + hhea.descender) / 2 / bold.unitsPerEm;

  // Brand artwork keeps the 24 px stripe at every size, the same as the app tile.
  const stripeWidth = tokens.mark.stripeWidth.find((s) => s.minPx === 24).width;
  const markScale = MARK_PX / Number(tokens.mark.viewBox.split(' ')[3]);
  const parts = [
    `  <g transform="scale(${+markScale.toFixed(6)})" fill="${c.text}">`,
    `    <path d="${tokens.mark.body}${stripeCutOut(tokens, stripeWidth)}" fill-rule="evenodd"/>`,
    `    <path d="${tokens.mark.tail}"/>`,
    '  </g>',
  ];

  // The mark's ink ends short of its 24-unit box; gaps start from the ink.
  const markInkRight = 22.5 * markScale;
  let x = markInkRight + spec.markGap;

  const trout = word(bold, tokens.type.wordmark.text, WORDMARK_PX, tokens.type.wordmark.tracking);
  parts.push(
    `  <path d="${pathData(trout.commands, x - trout.x0, centre + baselineBelowCentre * WORDMARK_PX)}" fill="${c.text}"/>`,
  );
  x += trout.x1 - trout.x0 + spec.dividerGap[0];

  parts.push(
    `  <rect x="${num(x)}" y="${num(centre - spec.dividerHeight / 2)}" width="1" height="${num(spec.dividerHeight)}" fill="${c.border}"/>`,
  );
  x += 1 + spec.dividerGap[1];

  spec.words.forEach((w, i) => {
    const font = w.weight >= 650 ? bold : fonts.semibold ?? bold;
    const outlined = word(font, w.text, w.size);
    if (i > 0) x += spec.wordGap;
    parts.push(
      `  <path d="${pathData(outlined.commands, x - outlined.x0, centre + baselineBelowCentre * w.size)}" fill="${c[w.colour]}"/>`,
    );
    x += outlined.x1 - outlined.x0;
  });

  const width = Math.ceil(x * 100) / 100;
  return [
    `<svg xmlns="${SVG_NS}" viewBox="0 0 ${num(width)} ${height}" width="${num(width)}" height="${height}">`,
    ...parts,
    '</svg>',
    '',
  ].join('\n');
}

// Measured from the Pond header and embedded board header designs, in px at the header's size, ink to ink.
export const LOCKUPS = {
  'lockup-pond.svg': {
    markGap: 9,
    dividerGap: [6, 9],
    dividerHeight: 18,
    wordGap: 0,
    words: [{ text: 'Pond', size: 13, weight: 550, colour: 'muted' }],
  },
  'lockup-board.svg': {
    markGap: 9,
    dividerGap: [11, 12.5],
    dividerHeight: 20,
    wordGap: 12,
    words: [
      { text: 'Stock', size: 14, weight: 650, colour: 'text' },
      { text: '/', size: 14, weight: 550, colour: 'faint' },
      { text: 'Product board', size: 14, weight: 550, colour: 'muted' },
    ],
  },
};

async function loadFont(path) {
  const buffer = await readFile(path);
  return opentype.parse(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

async function main() {
  const [boldPath, semiboldPath] = process.argv.slice(2);
  if (!boldPath) {
    console.error('usage: node scripts/brand/outline-wordmark.mjs <Selawik Bold .ttf> [<Selawik Semibold .ttf>]');
    process.exit(2);
  }
  const tokens = await loadTokens();
  const fonts = { bold: await loadFont(boldPath) };
  if (semiboldPath) fonts.semibold = await loadFont(semiboldPath);
  else console.warn('no Semibold font given: the words set at 550 are outlined from Bold');

  const { text, tracking } = tokens.type.wordmark;
  const trout = word(fonts.bold, text, WORDMARK_PX, tracking);
  const outputs = {
    'wordmark.svg': wordmarkSvg(trout, tokens.colour.light.text),
    'wordmark-dark.svg': wordmarkSvg(trout, tokens.colour.dark.text),
  };
  for (const [name, spec] of Object.entries(LOCKUPS)) outputs[name] = lockupSvg(tokens, fonts, spec);

  for (const [name, svg] of Object.entries(outputs)) {
    await writeFile(join(BRAND_DIR, name), svg);
    console.log(`wrote brand/${name}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
