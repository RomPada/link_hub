import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

test('featured surface and badge follow the configured landing accent', () => {
  const section = css.split('/* Featured card: palette follows')[1];
  assert.ok(section, 'featured CSS block should exist');
  for (const selector of ['.public-link-featured {', '.public-link-featured .featured-tag {', '.landing-shell .public-link-featured .public-link-arrow {']) {
    const block = section.split(selector)[1]?.split('}')[0];
    assert.ok(block?.includes('var(--hub-accent)'), `${selector} must use the configured accent`);
  }
  assert.match(app, /--hub-accent:\$\{attr\(profile\.accent_color/);
});

test('featured arrow remains white on a dark tinted surface, even on hover/focus', () => {
  const hover = css.match(/\.landing-shell \.public-link-featured:hover \.public-link-arrow,\s*\.landing-shell \.public-link-featured:focus-visible \.public-link-arrow \{([^}]+)\}/);
  assert.ok(hover, 'specific hover and focus override exists');
  assert.match(hover[1], /color:#fff/);
  assert.match(hover[1], /background:linear-gradient/);
  assert.match(hover[1], /var\(--hub-accent\)/);
  assert.match(css, /\.public-link-featured \{[^}]*min-height:85px/);
  assert.match(css, /\.public-link-featured \.featured-tag \{[^}]*position:absolute/);
});
