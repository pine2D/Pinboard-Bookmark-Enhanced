// Exercise the offline entry the reviewer opens, including a fresh document on
// every run. ask-history-tests.mjs covers the same long input in the extension.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rmSync } from 'node:fs';
import { startQa } from '../scripts/qa-session.mjs';
import { makeReaderSamples } from '../scripts/reader-samples.mjs';
import jumpArticle from './fixtures/reader-samples/long.js';

const { chromium } = createRequire(new URL('../.qa-scan/package.json', import.meta.url))('playwright');
startQa('reader-samples');
for (const n of [200, 220, 1000, 5000]) {
  for (const translated of [true, false]) {
    const blocks = jumpArticle(n, translated).split('\n\n');
    assert.equal(blocks.length, n);
    assert.match(blocks[Math.floor(.72 * n)], translated ? /^## 渡口$/ : /^## Crossing$/);
  }
}
const index = makeReaderSamples();
const errors = [];
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ offline: true, viewport: { width: 1440, height: 920 } });
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
  await page.goto(pathToFileURL(index).href);
  const frame = page.frameLocator('iframe');
  const inside = selector => frame.locator(selector);
  const select = (name, value) => page.selectOption('select[name="' + name + '"]', value);
  const ready = async id => {
    await inside('html[data-sample]').waitFor();
    assert.equal(await inside('html').getAttribute('data-sample'), id, errors.join('\n'));
    assert.equal(await inside('#rendered-view').isVisible(), true);
  };
  async function open(id, choices = {}) {
    if (await page.locator('dialog').isVisible()) {
      await page.click('.tools button:first-child');
      await page.waitForFunction(() => !document.querySelector('iframe').hasAttribute('src'));
    }
    await page.click('nav [data-id="' + id + '"]');
    for (const [name, value] of Object.entries(choices)) await select(name, value);
    await page.click('button.primary');
    await ready(id);
  }
  const width = value => page.selectOption('.tools select', value);
  const view = inside('#rendered-view');
  await open('ferry', { font: 'serif', position: 'middle' });
  assert.ok(await view.locator('p').count() >= 25);
  await inside('html[data-reader-font="serif"]').waitFor();
  assert.ok(await view.evaluate(async el => {
    for (let n = 0; n < 10; n++) await new Promise(requestAnimationFrame);
    const blocks = el.querySelectorAll('[data-pb]');
    return Math.abs(blocks[Math.floor(blocks.length / 2)].getBoundingClientRect().top) <= 4;
  }), 'the middle paragraph is at the top');

  // Test the half-filled state separately, without racing a wall-clock deadline.
  await open('book', { view: 'bilingual', position: 'start', progress: 'half', font: 'large' });
  const count = await view.locator('[data-pb]').count();
  assert.ok(count >= 25);
  assert.equal(await view.locator('.pb-tr').count(), Math.floor(count / 2));
  assert.ok(await inside('body.tr-bilingual').evaluate(el => parseFloat(el.style.getPropertyValue('--pbp-font-scale')) > 1));
  await open('book', { progress: 'later' });
  await inside('html[data-filled="' + count + '"]').waitFor();
  assert.equal(await view.locator('.pb-tr').count(), count);
  assert.ok(await view.evaluate(el => [...el.querySelectorAll('[data-pb]')].every(b =>
    b.nextElementSibling?.dataset.pbTr === b.dataset.pb && b.nextElementSibling.textContent.trim())));
  await inside('[data-tr-mode="translated"]').click();
  await inside('body.tr-only').waitFor();
  assert.equal(await view.locator('h2').first().isVisible(), false);
  assert.ok(await view.locator('.pb-tr em').count() >= 2);

  await open('letters', { font: 'sans' });
  await width('390px');
  for (const lang of ['zh-Hans', 'zh-Hant', 'ja', 'ko', 'fr', 'de', 'ar']) {
    assert.ok(await view.locator('p[lang="' + lang + '"]').count(), lang);
  }
  assert.equal(await view.locator('p[lang="ar"]').first().evaluate(p => getComputedStyle(p).direction), 'rtl');
  assert.ok(await view.evaluate(el => el.ownerDocument.documentElement.scrollWidth <= 390));
  await open('letters', { lang: 'ar' });
  assert.equal(await view.getAttribute('dir'), 'rtl');
  assert.equal(await view.getAttribute('lang'), 'ar');
  assert.equal(await view.locator('bdi').textContent(), 'R-27');

  await open('gauge', { panel: 'dict', theme: 'platinum-dark' });
  await inside('html[data-reader-theme="platinum"]').waitFor();
  await inside('#ask-panel[data-view="dict"]').waitFor();
  await view.locator('figure.pb-mermaid img').waitFor({ state: 'attached' });
  await view.locator('.katex-display').waitFor({ state: 'attached' });
  await view.locator('pre code.hljs').waitFor({ state: 'attached' });
  assert.equal(await view.locator('table tbody tr').count(), 6);
  assert.ok(await view.locator('img').first().evaluate(async img => { await img.decode(); return img.naturalWidth > 1000; }));
  assert.equal(await view.locator('a[href^="#fnref:"]').count(), 2);

  await width('100%');
  await open('long', { size: '220', view: 'translated', progress: 'full', panel: 'closed', theme: 'light' });
  assert.equal(await view.locator('[data-pb]').count(), 220);
  assert.equal(await inside('body').evaluate(el => el.ownerDocument.defaultView.scrollY), 0);
  await view.locator('.pb-tr a[href="#crossing"]').click();
  await inside('#crossing + .pb-tr:focus').waitFor();
  const top = await view.evaluate(async el => {
    for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
    return el.querySelector('#crossing + .pb-tr').getBoundingClientRect().top;
  });
  assert.ok(Math.abs(top) <= 4, 'cold translated link landed at ' + top);
  const before = await inside('#preview-url').getAttribute('href');
  await page.click('.tools button:last-child');
  await inside('html[data-sample="long"] #preview-url:not([href="' + before + '"])').waitFor();
  await inside('body.tr-only').waitFor();
  assert.equal(await view.evaluate(el => el.ownerDocument.defaultView.scrollY), 0);
  assert.deepEqual(errors, []);
  console.log('[reader-samples] PASS: five articles, seven language runs, deferred translation, math, diagram, cold jump and reopen');
} finally {
  try { await browser?.close(); } finally { rmSync(dirname(index), { recursive: true, force: true }); }
}
