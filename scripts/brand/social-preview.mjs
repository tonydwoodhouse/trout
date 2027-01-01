#!/usr/bin/env node
// Composes brand/social-preview.png, the 1280 × 640 Open Graph and repo social
// image: the Trout lockup, one headline line, and a cropped slice of the light
// board screenshot bleeding off the right and bottom edges.
//
//   node scripts/brand/social-preview.mjs [--headline "Task routing. A board your agent maintains."]
//
// A manual script, not part of npm test or build.mjs: run it after changing the
// mark, the wordmark, the tokens or site/img/board-light.png, and commit the PNG.
// It reads only committed files (brand/mark-mono.svg, brand/wordmark.svg,
// brand/tokens.json and the screenshot) and renders an in-memory page with
// Playwright's Chromium, so it makes no external requests. The wordmark is
// outlined paths; the headline uses the tokens' system font stack, and the
// script prints which font Chromium actually used for it.

import { readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isEntryPoint } from '../is-entry-point.mjs';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

import { loadTokens, BRAND_DIR } from './build.mjs';

const ROOT = join(BRAND_DIR, '..');
export const SOCIAL_PREVIEW_PATH = join(BRAND_DIR, 'social-preview.png');
export const WIDTH = 1280;
export const HEIGHT = 640;

// A draft headline, not yet confirmed. Change it here or pass --headline.
export const HEADLINE = 'Task routing. A board your agent maintains.';

// The board slice. The screenshot is 2x (3480 × 1800 for a 1740 × 900 page);
// at SCALE 0.6 one CSS pixel of the board draws 1.2 px here, so card titles
// land near 16 px. The slice starts at the screenshot's top-left corner.
const SHOT = 'site/img/board-light.png';
const SHOT_SIZE = [3480, 1800];
const SCALE = 0.6;
const FRAME = { left: 596, top: 64 };

// The Pond lockup's geometry (scripts/brand/outline-wordmark.mjs): the mark is
// 22 units high, and the wordmark sits 9 units past the mark's ink.
const LOCKUP = { markScale: 22 / 24, wordmark: [29.62, 6.38], viewBox: [68.69, 22] };
const LOCKUP_HEIGHT = 92;

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const inner = (svg) => svg.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');

function lockupSvg(markSvg, wordmarkSvg, bg) {
  // No accent: the stripe is a cut-out, so it takes the page colour.
  const mark = inner(markSvg).replace(/stroke="#FFFFFF"/i, `stroke="${bg}"`);
  const [w, h] = LOCKUP.viewBox;
  const [x, y] = LOCKUP.wordmark;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" height="${LOCKUP_HEIGHT}" width="${(LOCKUP_HEIGHT * w) / h}">
    <g transform="scale(${LOCKUP.markScale})">${mark}</g>
    <g transform="translate(${x} ${y})">${inner(wordmarkSvg)}</g>
  </svg>`;
}

function pageHtml({ tokens, lockup, shotUrl, headline }) {
  const c = tokens.colour.light;
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; }
  body { background: ${c.bg}; color: ${c.text}; font-family: ${tokens.type.sans}; position: relative; }
  .lockup { position: absolute; left: 72px; top: 176px; display: block; }
  h1 { position: absolute; left: 76px; top: 300px; width: 470px; margin: 0;
       font-size: 44px; font-weight: 650; line-height: 1.15; letter-spacing: -0.015em; }
  .board { position: absolute; left: ${FRAME.left}px; top: ${FRAME.top}px;
           width: ${SHOT_SIZE[0] * SCALE}px; height: ${SHOT_SIZE[1] * SCALE}px;
           border: 1px solid ${c.border}; border-radius: ${tokens.radius.panel * 1.6}px;
           overflow: hidden; background: ${c.surface};
           box-shadow: 0 2px 6px rgba(20, 28, 22, 0.06), 0 18px 48px rgba(20, 28, 22, 0.08); }
  .board img { display: block; width: 100%; height: 100%; }
</style></head><body>
  <div class="lockup">${lockup}</div>
  <h1 id="headline">${escapeHtml(headline)}</h1>
  <div class="board"><img src="${shotUrl}" alt=""></div>
</body></html>`;
}

// The font Chromium actually drew the headline with, from the DevTools protocol.
async function renderedFont(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#headline' });
  const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
  return fonts.map((f) => f.familyName).join(', ');
}

export async function renderSocialPreview({ headline = HEADLINE } = {}) {
  const tokens = await loadTokens();
  const [markSvg, wordmarkSvg, shot] = await Promise.all([
    readFile(join(BRAND_DIR, 'mark-mono.svg'), 'utf8'),
    readFile(join(BRAND_DIR, 'wordmark.svg'), 'utf8'),
    readFile(join(ROOT, SHOT)),
  ]);
  const html = pageHtml({
    tokens,
    lockup: lockupSvg(markSvg, wordmarkSvg, tokens.colour.light.bg),
    shotUrl: `data:image/png;base64,${shot.toString('base64')}`,
    headline,
  });

  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
    // Block every request: the page is self-contained, so nothing should leave.
    await page.route('**/*', (route) => route.abort());
    await page.setContent(html, { waitUntil: 'load' });
    const font = await renderedFont(page);
    const png = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT } });
    return { png, font };
  } finally {
    await browser.close();
  }
}

if (isEntryPoint(import.meta.url)) {
  const { values } = parseArgs({ options: { headline: { type: 'string', default: HEADLINE } } });
  const { png, font } = await renderSocialPreview({ headline: values.headline });
  await writeFile(SOCIAL_PREVIEW_PATH, png);
  const { size } = await stat(SOCIAL_PREVIEW_PATH);
  console.log(`wrote brand/social-preview.png (${WIDTH} × ${HEIGHT}, ${size} bytes); headline font: ${font}`);
}
