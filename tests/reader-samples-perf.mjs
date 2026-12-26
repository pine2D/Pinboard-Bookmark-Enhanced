// Opt in with node tests/reader-samples-perf.mjs [220|1000|5000].
// Compare times on the same machine. Gate content, placement and yielding.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { guardProfile, startQa } from '../scripts/qa-session.mjs';
import { makeReaderSamples } from '../scripts/reader-samples.mjs';

const { chromium } = createRequire(new URL('../.qa-scan/package.json', import.meta.url))('playwright');
const sizes = process.argv.length === 2 ? [1000, 5000] : [Number(process.argv[2])];
assert.ok(process.argv.length <= 3 && sizes.every(n => [220, 1000, 5000].includes(n)), 'expected 220, 1000 or 5000');
const viewport = { width: 1440, height: 900 };
const dir = startQa('reader-samples-perf', { sizes, viewport });
const index = makeReaderSamples(dir);
const cleanup = guardProfile(dirname(index));

// probeMs includes preparation on a hit. A warm open seeded again by the
// fixture would look fast but would have no hits at the end of the probe.
function instrument() {
  document.addEventListener('pbp:rendered', () => {
    const metrics = window.sampleMetrics = { prepared: 0, largest: 0, frames: 0, conversions: 0, reads: 0 };
    const markdown = window.pbpAiMdOf, cache = window.pbpTrCacheGet;
    window.pbpAiMdOf = n => { metrics.conversions++; return markdown(n); };
    window.pbpTrCacheGet = (...args) => { metrics.reads++; return cache(...args); };
    const ready = new MutationObserver(() => {
      metrics.readyMs = performance.now(); // Includes preset on first open, excludes runner polling.
      ready.disconnect();
    });
    ready.observe(document.documentElement, { attributes: true, attributeFilter: ['data-sample'] });
    // Count actual rendering opportunities while building the detached
    // layer. Neither multiple microtasks nor an IDB wait after publish counts.
    const prepare = window._pbpTrPrepareFill, pause = window._pbpTrYieldReplay, commit = window._pbpTrCommitFill;
    let frame, batch = 0, publish, written = 0;
    const tick = () => { metrics.frames++; frame = requestAnimationFrame(tick); };
    window._pbpTrPrepareFill = (st, w, ...rest) => {
      if (st.replay) {
        if (!metrics.prepared) {
          metrics.firstBlock = w.n;
          frame = requestAnimationFrame(tick);
        }
        metrics.prepared++;
        metrics.largest = Math.max(metrics.largest, ++batch);
      }
      return prepare(st, w, ...rest);
    };
    window._pbpTrYieldReplay = () => { batch = 0; return pause(); };
    window._pbpTrCommitFill = (...args) => {
      if (metrics.prepared && !written) {
        cancelAnimationFrame(frame);
        publish = performance.now();
      }
      commit(...args);
      if (metrics.prepared && ++written === metrics.prepared) metrics.publishMs = performance.now() - publish;
    };
    for (const [name, key] of [['_pbpTrBuildWork', 'prepareMs'], ['_pbpTrProbeCache', 'probeMs']]) {
      const fn = window[name];
      window[name] = async (...args) => {
        const start = performance.now();
        const result = await fn(...args);
        metrics[args[2]?.probeOnly ? 'eligibilityMs' : key] = performance.now() - start;
        if (key === 'probeMs') metrics.hits = Object.keys(args[0].trMd).length;
        return result;
      };
    }
  }, { once: true, capture: true });
}

async function measure(page, size) {
  const n = Math.floor(.72 * size) + 1;
  const url = new URL('md-preview.html', pathToFileURL(index));
  // AI enabled, but no translation preset. Opening just the original must
  // stop at the first translatable block (the opening heading).
  url.search = new URLSearchParams({ article: 'long', size, progress: 'none', panel: 'ask' });
  await page.goto(url.href);
  await page.waitForFunction(() => document.documentElement.dataset.sample && !!_pbpTrState?.workReady);
  const cold = await page.evaluate(async () => {
    await _pbpTrState.workReady;
    const settledMs = performance.now();
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    return { ...window.sampleMetrics, settledMs, work: _pbpTrState.work.length,
      tokens: Number(document.getElementById('tr-estimate').dataset.tokens) };
  });
  assert.ok(cold.reads === 1 && cold.hits === 0 && cold.conversions === 1 && cold.work === 0 &&
    cold.eligibilityMs >= 0 && cold.prepareMs === undefined && cold.tokens > 0, JSON.stringify(cold));
  url.search = new URLSearchParams({ article: 'long', size, opening: 'resume' });
  async function open(hits) {
    await page.goto(url.href);
    await page.waitForFunction(() => document.documentElement.dataset.sample);
    const metrics = await page.evaluate(() => ({
      ...window.sampleMetrics, count: document.querySelectorAll('#rendered-view .pb-tr').length
    }));
    assert.ok(metrics.readyMs > 0 && metrics.prepareMs > 0 && metrics.probeMs >= 0 && metrics.count === size && metrics.hits === hits
      && metrics.reads === 1 && metrics.conversions === size + (hits ? 0 : 1),
      JSON.stringify(metrics));
    if (hits) {
      assert.equal(metrics.firstBlock, n, 'the saved block should lead cache replay: ' + JSON.stringify(metrics));
      // A boosted queue can yield dozens of times while starving rendering.
      // Require repeated opportunities on a book, not a specific frame rate.
      assert.ok(metrics.prepared === hits && metrics.largest <= 128 && metrics.publishMs >= 0
        && metrics.frames >= Math.floor(hits / 1000), JSON.stringify(metrics));
    }
    return metrics;
  }
  const first = await open(0);
  await page.locator('#rendered-view [data-pb] a[href="#crossing"]').click();
  await page.waitForFunction(() => !pbpArticleJumpActive());
  // Wait for a real save before leaving the document.
  async function savedPoint(side, frac) {
    const deadline = Date.now() + 10000;
    do {
      const entry = await page.evaluate(() => pbpAiCacheGet(pbpReaderScrollKey(_pbpTrState.url, 'reading')));
      const p = entry?.result;
      if (p?.n === n && p.side === side && Math.abs(p.frac - frac) < .04) return p;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw new Error('expected a saved jump to ' + side + ' block ' + n);
  }
  await savedPoint('orig', 0);
  await page.goto('about:blank');
  const reopen = await open(size);
  const sample = point => page.evaluate(async p => {
    const result = [];
    const heading = document.getElementById('crossing');
    for (const mode of p ? ['bilingual'] : ['bilingual', 'translated', 'original', 'bilingual']) {
      const start = performance.now();
      if (result.length) document.querySelector('[data-tr-mode="' + mode + '"]').click();
      const el = p || mode === 'translated' ? heading.nextElementSibling : heading;
      const tops = [];
      for (let i = 0; i < 12; i++) {
        await new Promise(requestAnimationFrame);
        const r = el.getBoundingClientRect();
        if (_pbpTrState.mode !== mode || !r.height) throw new Error('missing heading in ' + mode);
        tops.push(r.top + (p?.frac || 0) * r.height);
        if (i === 1) result.push({ mode, side: el === heading ? 'orig' : 'tr', twoFramesMs: performance.now() - start, tops });
      }
    }
    return result;
  }, point);
  const offsets = await sample(null);
  await page.keyboard.press('Shift'); // end restore suppression before the new scroll
  await page.evaluate(() => {
    const r = document.querySelector('#crossing + .pb-tr').getBoundingClientRect();
    scrollBy({ top: r.top + .35 * r.height, behavior: 'instant' });
  });
  const point = await savedPoint('tr', .35);
  await page.goto('about:blank');
  const trReopen = await open(size);
  offsets.push(...await sample(point));
  const peakPx = Math.max(...offsets.flatMap(s => s.tops.map(Math.abs)));
  const settledPx = Math.max(...offsets.map(s => Math.abs(s.tops.at(-1))));
  const record = { size, n, cold, first, reopen, point, trReopen, offsets, peakPx, settledPx };
  writeFileSync(join(dir, size + '.json'), JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify({ size, cold, first, reopen, trReopen, switchMs: offsets.slice(1, 4).map(s => s.twoFramesMs), peakPx, settledPx }));
  assert.ok(peakPx < 16 && settledPx < 4, 'reading point moved: ' + [peakPx, settledPx]);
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
  try { await browser?.close(); } finally { cleanup(); }
}
