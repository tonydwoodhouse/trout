// Brand tests: the contrast rules from the Lateral line brand, checked against
// brand/tokens.json, and site/tokens.css checked against the tokens it is
// generated from. Nothing here needs a database.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { loadTokens, resolveColour, tokensCss, themeProperties, TOKENS_CSS_PATH, SITE_BRAND_DIR, SITE_BRAND_FILES } from '../scripts/brand/build.mjs';

const tokens = await loadTokens();
const THEMES = ['light', 'dark'];
const STATUSES = ['needs_triage', 'backlog', 'todo', 'in_progress', 'blocked', 'in_review', 'done', 'cancelled'];

// WCAG 2 relative luminance and contrast ratio.
function luminance(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `${hex} is not a #RRGGBB colour`);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function assertContrast(theme, name, colour, on, min) {
  for (const bgName of on) {
    const bg = tokens.colour[theme][bgName];
    const ratio = contrast(colour, bg);
    assert.ok(ratio >= min, `${theme} ${name} ${colour} on ${bgName} ${bg} is ${ratio.toFixed(2)}:1, under ${min}:1`);
  }
}

test('contrast checks against known WCAG values', () => {
  assert.equal(contrast('#000000', '#FFFFFF').toFixed(1), '21.0');
  assert.equal(contrast('#777777', '#FFFFFF').toFixed(2), '4.48');
});

test('every status has a glyph colour in both themes', () => {
  for (const theme of THEMES) assert.deepEqual(Object.keys(tokens.status[theme]).sort(), [...STATUSES].sort());
});

test('text, muted and faint clear 4.5:1 on surface, sunken and ground', () => {
  const rule = tokens.contrast.textRoles;
  for (const theme of THEMES) {
    for (const name of rule.tokens) assertContrast(theme, name, tokens.colour[theme][name], rule.on, rule.min);
  }
});

test('urgent clears 4.5:1 on surface, sunken and ground', () => {
  const rule = tokens.contrast.urgent;
  for (const theme of THEMES) assertContrast(theme, 'urgent', tokens.colour[theme].urgent, rule.on, rule.min);
});

test('every status glyph clears 3:1 on surface and sunken', () => {
  const rule = tokens.contrast.statusGlyphs;
  for (const theme of THEMES) {
    for (const status of STATUSES) {
      const colour = resolveColour(tokens, theme, tokens.status[theme][status]);
      assertContrast(theme, status, colour, rule.on, rule.min);
    }
  }
});

test('the blocked-by marker clears 4.5:1 on surface', () => {
  const rule = tokens.contrast.blockedMarker;
  for (const theme of THEMES) assertContrast(theme, 'blocked', tokens.status[theme].blocked, rule.on, rule.min);
});

test('blocked is a lighter red than urgent', () => {
  for (const theme of THEMES) {
    const blocked = tokens.status[theme].blocked;
    const urgent = tokens.colour[theme].urgent;
    assert.ok(luminance(blocked) > luminance(urgent), `${theme} blocked ${blocked} is not lighter than urgent ${urgent}`);
  }
});

test('the no-accent set names tokens that exist', () => {
  for (const theme of THEMES) {
    for (const [key, value] of Object.entries(tokens.accent.none)) {
      if (key.startsWith('$') || ['transparent', 'cut-out'].includes(value)) continue;
      assert.ok(Object.hasOwn(tokens.colour[theme], value), `accent.none.${key} names unknown token ${value}`);
    }
  }
});

test('the landing page accent clears 4.5:1 as text on the page and under its label', () => {
  for (const theme of THEMES) {
    const site = tokens.accent.site[theme];
    for (const bg of ['bg', 'surface', 'sunken']) {
      const ratio = contrast(site.accent, tokens.colour[theme][bg]);
      assert.ok(ratio >= 4.5, `${theme} accent on ${bg} is ${ratio.toFixed(2)}:1`);
    }
    assert.ok(contrast(site['on-accent'], site.accent) >= 4.5, `${theme} on-accent on accent`);
    assert.equal(site['link-line'], site.accent + tokens.accent.linkLineAlpha);
  }
});

test('tokens.css emits every theme value from the tokens', () => {
  const css = tokensCss(tokens);
  const [light, dark] = css.split('@media (prefers-color-scheme: dark)');
  for (const [theme, block] of [['light', light], ['dark', dark]]) {
    for (const [name, value] of themeProperties(tokens, theme)) {
      assert.ok(block.includes(`${name}: ${value};`), `${theme} block is missing ${name}: ${value}`);
    }
  }
  assert.ok(css.includes('--t-s-needs-triage:'), 'status properties use hyphens');
});

test('the committed site/tokens.css is up to date', async () => {
  const committed = await readFile(TOKENS_CSS_PATH, 'utf8');
  assert.equal(committed, tokensCss(tokens), 'site/tokens.css is stale: run node scripts/brand/build.mjs');
});

test('the site carries an up-to-date copy of every brand file it uses', async () => {
  for (const name of SITE_BRAND_FILES) {
    const source = join('brand', name);
    const copy = join(SITE_BRAND_DIR, name);
    if (!existsSync(source)) {
      assert.ok(!existsSync(copy), `site has ${name} but brand/ does not`);
      continue;
    }
    assert.ok(existsSync(copy), `site/img/brand/${name} is missing: run npm run brand`);
    assert.deepEqual(await readFile(copy), await readFile(source), `site/img/brand/${name} is stale: run npm run brand`);
  }
});

test('the type scale is in tokens.css', () => {
  const css = tokensCss(tokens);
  for (const name of Object.keys(tokens.type.scale)) assert.ok(css.includes(`--t-size-${name}:`), `missing --t-size-${name}`);
});
