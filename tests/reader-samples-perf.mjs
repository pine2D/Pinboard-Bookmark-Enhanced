// Opt in with node tests/reader-samples-perf.mjs [220|1000|5000].
// Compare runs on the same machine. Only content and final placement gate.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startQa } from '../scripts/qa-session.mjs';
import { makeReaderSamples } from '../scripts/reader-samples.mjs';

const { chromium } = createRequire(new URL('../.qa-scan/package.json', import.meta.url))('playwright');
const sizes = process.argv.length === 2 ? [1000, 5000] : [Number(process.argv[2])];
assert.ok(process.argv.length <= 3 && sizes.every(n => [220, 1000, 5000].includes(n)), 'expected 220, 1000 or 5000');
const viewport = { width: 1440, height: 900 };
const dir = startQa('reader-samples-perf', { sizes, viewport });
const index = makeReaderSamples(dir);

// Time only the two real asynchronous phases. A warm open seeded again by
// the fixture would look fast but would have no hits at the end of the probe.
function instrument() {
  document.addEventListener('pbp:rendered', () => {
    const metrics = window.sampleMetrics = {};
    for (const [name, key] of [['_pbpTrBuildWork', 'prepareMs'], ['_pbpTrProbeCache', 'probeMs']]) {
      const fn = window[name];
      window[name] = async (...args) => {
        const start = performance.now();
        await fn(...args);
        metrics[key] = performance.now() - start;
        if (key === 'probeMs') metrics.hits = Object.keys(args[0].trMd).length;
      };
    }
  }, { once: true, capture: true });
}

async function measure(page, size) {
  const url = new URL('md-preview.html', pathToFileURL(index));
  url.search = new URLSearchParams({ article: 'long', size, opening: 'resume' });
  async function open(hits) {
    await page.goto(url.href);
    await page.waitForFunction(() => document.documentElement.dataset.sample);
    const metrics = await page.evaluate(() => ({
      readyMs: performance.now(), ...window.sampleMetrics, count: document.querySelectorAll('#rendered-view .pb-tr').length
    }));
    assert.ok(metrics.prepareMs > 0 && metrics.probeMs >= 0 && metrics.count === size && metrics.hits === hits,
      JSON.stringify(metrics));
    return metrics;
  }
  const first = await open(0);
  await page.locator('#rendered-view [data-pb] a[href="#crossing"]').click();
  await page.waitForFunction(() => !pbpArticleJumpActive());
  const n = Math.floor(.72 * size) + 1;
  // Wait for a real save before leaving the document.
  const deadline = Date.now() + 10000;
  while (await page.evaluate(async () =>
    (await pbpAiCacheGet(pbpReaderScrollKey(_pbpTrState.url, 'reading')))?.result?.n) !== n) {
    if (Date.now() >= deadline) throw new Error('expected a saved jump to block ' + n);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await page.goto('about:blank');
  const reopen = await open(size);
  const offsets = await page.evaluate(async () => {
    const result = [];
    const heading = document.getElementById('crossing');
    for (const mode of ['bilingual', 'translated', 'original', 'bilingual']) {
      const start = performance.now();
      if (result.length) document.querySelector('[data-tr-mode="' + mode + '"]').click();
      const el = mode === 'translated' ? heading.nextElementSibling : heading;
      const tops = [];
      for (let i = 0; i < 12; i++) {
        await new Promise(requestAnimationFrame);
        const r = el.getBoundingClientRect();
        if (_pbpTrState.mode !== mode || !r.height) throw new Error('missing heading in ' + mode);
        tops.push(r.top);
        if (i === 1) result.push({ mode, twoFramesMs: performance.now() - start, tops });
      }
    }
    return result;
  });
  const peakPx = Math.max(...offsets.flatMap(s => s.tops.map(Math.abs)));
  const settledPx = Math.max(...offsets.map(s => Math.abs(s.tops.at(-1))));
  const record = { size, n, first, reopen, offsets, peakPx, settledPx };
  writeFileSync(join(dir, size + '.json'), JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify({ size, first, reopen, switchMs: offsets.slice(1).map(s => s.twoFramesMs), peakPx, settledPx }));
  assert.ok(settledPx < 4, 'reading point moved: ' + settledPx);
}

let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ offline: true, viewport, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('request', req => { if (/^https?:/.test(req.url())) errors.push(req.url()); });
  await page.addInitScript(instrument);
  for (const size of sizes) await measure(page, size);
  assert.deepEqual(errors, []);
} finally {
  try { await browser?.close(); } finally { rmSync(dirname(index), { recursive: true, force: true }); }
}
