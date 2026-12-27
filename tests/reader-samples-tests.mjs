// Exercise the offline entry the reviewer opens, including a fresh document on
// every run. ask-history-tests.mjs covers the same long input in the extension.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { guardProfile, startQa } from '../scripts/qa-session.mjs';
import { isolatedFontconfigEnv } from '../scripts/ci-fonts-env.mjs';
import { makeReaderSamples } from '../scripts/reader-samples.mjs';
import { nestedCode, nestedFlow } from './fixtures/reader-samples/short.mjs';
import { cr, parseRgba } from '../docs/theme-surface/tools/contrast-audit.mjs';
import jumpArticle from './fixtures/reader-samples/long.js';

const { chromium } = createRequire(new URL('../.qa-scan/package.json', import.meta.url))('playwright');
startQa('reader-samples');
const env = isolatedFontconfigEnv('reader-samples')?.env;
for (const n of [200, 220, 1000, 5000]) {
  for (const translated of [true, false]) {
    const blocks = jumpArticle(n, translated).split('\n\n');
    assert.equal(blocks.length, n);
    assert.match(blocks[Math.floor(.72 * n)], translated ? /^## 渡口$/ : /^## Crossing$/);
  }
}
const index = makeReaderSamples();
const cleanupKit = guardProfile(dirname(index));
const errors = [];

function watchReaderErrors(page) {
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
}

// Use the standalone reader for scroll tests. A focused iframe and its
// outer dialog otherwise introduce a second scroller and a second Escape.
async function readSample(page, width, params, height = 860) {
  await page.setViewportSize({ width, height });
  const url = new URL('md-preview.html', pathToFileURL(index));
  url.search = new URLSearchParams(params);
  await page.goto(url.href);
  await page.locator('html[data-sample="' + params.article + '"]').waitFor();
  await page.evaluate(async () => {
    for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
    document.getElementById('rendered-view').focus({ preventScroll: true });
  });
}

async function downloadReaderFile(page, kind) {
  if (await page.locator('body > #rail-toggle').isVisible()) await page.click('#rail-toggle');
  if (await page.locator('#export-section.rail-collapsed').count()) await page.click('#export-section .rail-sec-head');
  const button = page.locator('#btn-dl-' + kind);
  if (!await button.isVisible()) await page.click('#export-more > summary');
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  assert.ok(download.suggestedFilename().endsWith('.' + kind));
  return download.path();
}

// Exercise both download buttons. A highlighted preview can still export an
// unstyled file if the packaged CSS was unavailable to the export loaders.
async function gaugeDownloads(page, mode = 'original') {
  await page.locator('#rendered-view .katex-display').waitFor({ state: 'attached' });
  await page.locator('#rendered-view pre code.hljs').first().waitFor({ state: 'attached' });
  const styles = {};
  for (const kind of ['html', 'epub']) {
    const path = await downloadReaderFile(page, kind);
    const entry = name => execFileSync('unzip', ['-p', path, 'OEBPS/' + name], { encoding: 'utf8' });
    const html = kind === 'html';
    const source = html ? readFileSync(path, 'utf8') : entry('content.xhtml');
    const { css, ...content } = await page.evaluate(({ source, html }) => {
      const doc = new DOMParser().parseFromString(source, html ? 'text/html' : 'application/xhtml+xml');
      const count = selector => doc.querySelectorAll(selector).length;
      const caption = doc.querySelector('figcaption')?.textContent || '';
      const ids = [...doc.querySelectorAll('[id]')].map(el => el.id);
      const links = [...doc.querySelectorAll('a[href^="#"]')];
      const translated = a => !!a.closest('[data-pbp-translation]');
      const notes = links.filter(a => /^#(?:pbp-)?fn/.test(a.getAttribute('href')));
      return {
        invalid: count('parsererror, script'), rows: count('table tbody tr'), captions: count('figure figcaption'),
        plots: count('figure:not(.pb-mermaid) img'), chinese: caption.includes('图 1'), english: caption.includes('Figure 1.'),
        // The source isolates the Arabic word. The translation input only
        // carries plain text in the cell and in the note.
        directions: count('bdi[lang="ar"][dir="rtl"]'),
        arabic: [...doc.querySelectorAll('td, li')].filter(el => el.textContent.includes('محجوب')).length,
        blanks: [...doc.querySelectorAll('tbody tr:nth-child(3)')]
          .filter(row => row.cells[1].textContent.trim() === '' && row.cells[2].textContent === 'NORTH-0421-0800').length,
        lists: count('ol ul'), quotes: count('blockquote'), headings: count('h2, h3'),
        unique: new Set(ids).size === ids.length, links: links.length,
        paired: notes.filter(a => translated(a) === translated(doc.getElementById(a.getAttribute('href').slice(1)))).length,
        resolved: links.every(a => doc.getElementById(decodeURIComponent(a.getAttribute('href').slice(1)))),
        diagrams: count('figure.pb-mermaid img[src^="data:image/"]'), math: count('math'),
        visual: count('.katex-html'), code: !!doc.querySelector('pre code.hljs .hljs-keyword'),
        css: doc.querySelector('style')?.textContent
      };
    }, { source, html });
    const copies = mode === 'bilingual' ? 2 : 1;
    assert.deepEqual(content, {
      invalid: 0, rows: 6 * copies, captions: 1, plots: 1, chinese: mode !== 'translated', english: mode !== 'original',
      directions: mode === 'translated' ? 0 : 2, arabic: 2 * copies, blanks: copies, lists: copies, quotes: copies, headings: 6,
      unique: true, links: 5 * copies, paired: 4 * copies, resolved: true,
      diagrams: 1, math: copies + 1, visual: html ? copies + 1 : 0, code: true
    }, mode + ' ' + kind);
    styles[kind] = html ? css : entry('styles.css');
    for (const file of ['hljs-github.min.css', 'hljs-github-dark.min.css', 'katex/katex.min.css']) {
      const vendor = readFileSync(new URL('../vendor/' + file, import.meta.url), 'utf8').trim();
      assert.equal(styles[kind].includes(vendor), html || !file.startsWith('katex/'), kind + ' ' + file);
    }
  }
  return styles;
}

// Use the very same article in a clean, offline unpacked extension. Keep its
// real runtime.getURL and fetch implementation independent of the file mock.
async function checkExtensionDownloads(article, offline) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const profile = mkdtempSync(join(tmpdir(), 'pbp-reader-export-'));
  const cleanup = guardProfile(profile);
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      executablePath: chromium.executablePath(), headless: true, env, viewport: { width: 1440, height: 920 },
      args: ['--disable-extensions-except=' + root, '--load-extension=' + root,
        '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND']
    });
    context.setDefaultTimeout(12000);
    await context.route(/^https?:/, route => { errors.push(route.request().url()); return route.abort(); });
    const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    // Serialize with onInstalled so its missing-key defaults cannot
    // overwrite the offline provider between seeding and navigation.
    await sw.evaluate(() => primeSettings());
    const { translation, target, ...data } = article;
    await sw.evaluate(({ data, target }) => chrome.storage.local.set({
      optSyncEnabled: false, previewAiEnabled: true, optLang: 'zh_CN',
      aiProvider: 'ollama', ollamaModel: 'offline-sample', translateTargetLang: target,
      md_preview_data_gauge: { ...data, ts: Date.now() }
    }), { data, target });
    const page = await context.newPage();
    watchReaderErrors(page);
    await page.goto(new URL('md-preview.html?k=gauge', sw.url()).href);
    await page.waitForFunction(() => !!_pbpTrState?.workReady);
    // Cache the supplied English once. The extension reopens it independently
    // of the sample's fill logic and never needs an AI service.
    await page.evaluate(async lines => {
      const st = _pbpTrState;
      await st.workReady;
      if (lines.length !== st.work.length) throw new Error('unexpected translation work count');
      const blocks = Object.fromEntries(st.work.map((w, i) => [w.hash, pbpAiShield(lines[i]).text]));
      await pbpTrCacheSet(st.url, st.target.code, st.modelKey, blocks, st.account);
    }, translation);
    // A reload uses a lightweight restore record and needs a real source
    // tab. A second preview of this offline input gets its own payload.
    await sw.evaluate(data => chrome.storage.local.set({ md_preview_data_replay: { ...data, ts: Date.now() } }), data);
    await page.goto(new URL('md-preview.html?k=replay', sw.url()).href);
    await page.waitForFunction(() => _pbpTrState?.status === 'done');
    for (const mode of ['original', 'bilingual', 'translated']) {
      await page.evaluate(mode => _pbpTrSetMode(_pbpTrState, mode, false), mode);
      const actual = await gaugeDownloads(page, mode);
      for (const kind of ['html', 'epub']) assert.ok(actual[kind] === offline[mode][kind], mode + ' ' + kind + ' styles differ');
    }
    await checkColdTranslation(page, sw);
  } finally {
    try { await context?.close(); } finally { cleanup(); }
  }
}

// No preset or fixture boot hook. Stop after a real chunk, then retry via
// the shortcut. Intercept the provider only after the normal preflight.
async function checkColdTranslation(page, sw) {
  const size = 220;
  await sw.evaluate(markdown => chrome.storage.local.set({
    translateTargetLang: 'zh-CN', trHotkeyConfirm: false,
    md_preview_data_cold: { title: 'Crossing', url: 'https://reading.invalid/cold',
      lang: 'en', source: 'local', markdown, ts: Date.now() }
  }), jumpArticle(size));
  await page.goto(new URL('md-preview.html?k=cold', sw.url()).href);
  await page.waitForFunction(() => !!_pbpTrState?.workReady);
  const first = await page.evaluate(async () => {
    const st = _pbpTrState;
    await st.workReady;
    st.railHandle.expand(true);
    const test = window.coldRun = { calls: 0 };
    const pause = window._pbpTrYieldReplay;
    window._pbpTrYieldReplay = () => {
      if (!st.work.length) return pause();
      window._pbpTrYieldReplay = pause;
      return new Promise(resolve => { test.resume = resolve; });
    };
    window.getAICache = async () => '';
    window.callAIStream = async () => {
      test.calls++;
      test.ready = st.work.length;
      st.ctrl.abort();
      throw new DOMException('Offline stop', 'AbortError');
    };
    return [st.work.length, st.mode, Number(document.getElementById('tr-estimate').dataset.tokens)];
  });
  assert.deepEqual(first, [0, 'original', 18339]);
  // Interrupt both before any work exists and after a partial build. A
  // hidden rail must not swallow the reason or leave an inert Done button.
  for (const action of ['disable', 'model', 'reject', 'reject-after-chunk']) {
    await page.evaluate(action => {
      const st = _pbpTrState, prog = document.getElementById('tr-progress');
      const pause = window._pbpTrYieldReplay;
      document.body.classList.add('zen');
      prog.textContent = t('aiErrorTargetChanged');
      coldRun.fresh = st.s;
      coldRun.started = false;
      window._pbpTrYieldReplay = async () => {
        if (action === 'reject-after-chunk' && !st.work.length) return;
        window._pbpTrYieldReplay = pause;
        coldRun.started = !prog.hidden && prog.textContent === t('trTranslating');
        if (action === 'disable') pbpTrRefreshSettings({ ...st.s, previewAiEnabled: false });
        else if (action === 'model') pbpTrRefreshSettings({ ...st.s, ollamaModel: 'changed' });
        else throw new Error('interrupted preparation');
      };
    }, action);
    await page.keyboard.press('t');
    await page.waitForFunction(() => !_pbpTrState.running);
    const stopped = await page.evaluate(action => {
      const st = _pbpTrState;
      const message = t(action === 'disable' ? 'trAiDisabled' : action === 'model' ? 'trAiTargetChanged' : 'aiUnknownError');
      const notice = document.querySelector('[data-reader-notice="translation"]');
      const result = [coldRun.started, notice?.textContent === message, document.getElementById('tr-progress').textContent === message,
        st.status, st.work.length, !!st.ctrl, _pbpTrIsDoneAll(st), st._settingsAbortCode, coldRun.calls];
      pbpTrRefreshSettings(coldRun.fresh);
      document.body.classList.remove('zen');
      return result;
    }, action);
    assert.deepEqual(stopped, [true, true, true, 'idle', 0, false, false, '', 0], action);
  }
  await page.locator('#btn-translate').click();
  await page.waitForFunction(() => !!coldRun.resume);
  assert.ok(await page.evaluate(() => _pbpTrState.work.length > 0 && _pbpTrState.work.length <= PBP_TR_WORK_CHUNK));
  await page.locator('#btn-tr-stop').click();
  await page.evaluate(() => coldRun.resume());
  await page.waitForFunction(() => !_pbpTrState.running);
  assert.deepEqual(await page.evaluate(() => [coldRun.calls, _pbpTrState.work.length, _pbpTrState.mode,
    _pbpTrState.status, document.activeElement.id]), [0, 0, 'original', 'idle', 'btn-translate']);
  await page.keyboard.press('t');
  await page.waitForFunction(() => coldRun.calls && !_pbpTrState.running);
  assert.deepEqual(await page.evaluate(() => [coldRun.ready, _pbpTrState.work.every((w, i) => w.n === i + 1),
    pbpAiHash(_pbpTrState.work.map(w => w.hash).join('|'))]), [size, true, '83112425']);
}

async function checkGaugeTranslation(page, offline) {
  await readSample(page, 390, { article: 'gauge', view: 'bilingual', progress: 'half', theme: 'platinum-dark' });
  const view = page.locator('#rendered-view');
  assert.equal(await view.locator('.pb-tr').count(), 8);
  assert.equal(await view.locator('.pb-tr ol ul').count(), 1, 'skipped source blocks must not shift the list');
  assert.equal(await view.locator('.pb-tr blockquote').count(), 0);
  const note = page.locator('#fn-pop:popover-open .fn-pop-body');
  await view.locator('.pb-tr a[href="#fn:1"]').click();
  assert.match(await note.innerText(), /虚构/);
  assert.equal(await note.getAttribute('lang'), 'zh-Hans');
  await page.keyboard.press('Escape');
  await checkPairedTable(view, true);
  await readSample(page, 1440, { article: 'gauge', view: 'bilingual' });
  await view.locator('.pb-tr .katex').waitFor({ state: 'attached' });
  assert.equal(await view.locator('.pb-tr[lang="en"]').count(), 16);
  assert.equal(await view.locator('p.pb-picture img').count(), 1);
  assert.equal(await view.locator('em.pb-caption').count(), 2);
  assert.ok(await view.evaluate(el => {
    const pairs = [...el.querySelectorAll('.pb-tr')];
    return pairs.every(tr => tr.previousElementSibling.dataset.pb === tr.dataset.pbTr)
      && pairs.some(tr => tr.querySelector('code')?.textContent === 'null')
      && pairs.some(tr => tr.querySelector('blockquote')?.textContent.includes('trainee'));
  }));
  for (const [selector, lang, text] of [['.pb-tr', 'en', /fictional/], ['[data-pb]', 'zh-Hans', /虚构/]]) {
    const ref = view.locator(selector + ' a[href="#fn:1"]');
    await ref.click();
    assert.match(await note.innerText(), text);
    assert.equal(await note.getAttribute('lang'), lang);
    await page.keyboard.press('Escape');
    await view.locator(selector + ' a[href="#fnref:1"]').click();
    assert.ok(await ref.evaluate(a => a === document.activeElement));
  }
  offline.bilingual = await gaugeDownloads(page, 'bilingual');
  await view.focus();
  await page.keyboard.press('v');
  await page.locator('body.tr-only').waitFor();
  await view.getByRole('link', { name: 'handwritten entries' }).click();
  await view.locator('#手写记录 + .pb-tr:focus').waitFor();
  assert.equal(await view.locator('table:visible').count(), 1);
  await view.locator('.pb-tr a[href="#fn:2"]').click();
  assert.match(await page.locator('#fn-pop:popover-open .fn-pop-body').innerText(), /Time is measured/);
  assert.equal(await note.getAttribute('lang'), 'en');
  await page.keyboard.press('Escape');
  offline.translated = await gaugeDownloads(page, 'translated');
}

async function checkForum(page) {
  const view = page.locator('#rendered-view');
  for (const mode of ['original', 'bilingual', 'translated']) {
    await readSample(page, 390, { article: 'forum', view: mode });
    const translated = mode === 'translated';
    const titles = translated ? ['末班船', '回复', '更新'] : ['The last crossing', 'Replies', 'Update'];
    assert.deepEqual(await page.locator('#toc-list a').allTextContents(), titles);
    const visible = view.locator('blockquote .pb-comment-body:visible, blockquote .pb-tr:visible');
    assert.equal(await visible.count(), mode === 'bilingual' ? 14 : 7);
    assert.equal(await view.locator('blockquote blockquote blockquote').count(), 1);
    const thread = await view.locator('blockquote').first().innerText();
    assert.match(thread, /17:18[\s\S]*17:21[\s\S]*17:24[\s\S]*(?:printed on the back|印在背面)/);
    if (translated) {
      await view.getByRole('link', { name: '怎么走到下面那排台阶' }).click();
      const landing = view.locator('.pb-tr h3:focus');
      assert.equal(await landing.innerText(), '岛上码头');
      assert.ok(await landing.evaluate(el => el.offsetHeight && location.hash === '#at-the-island-landing'));
    }
    // Both saved ranges still exist in a visible thread, even when one
    // language is hidden. Search only the notes the reader can jump to.
    await page.waitForFunction(() => !!_pbpHlState);
    assert.deepEqual(await view.evaluate(el => {
      const src = el.querySelector('.pb-comment-body[data-pb]');
      _pbpHlState.items = ['orig', 'tr'].map(side => ({
        id: side, side, n: Number(src.dataset.pb), lang: src.nextElementSibling.dataset.pbTrLang,
        color: 1, quote: '17:18', note: 'ferry-note-' + side
      }));
      pbpHlRestore();
      return pbpHlCurrentItems().map(item => pbpHlRangeOf(item.id)?.toString());
    }), ['17:18', '17:18']);
    await page.keyboard.press('/');
    for (const [word, found, quote = word] of [['17:24', mode === 'bilingual' ? 2 : 1], ['Tuesday', translated ? 0 : 1],
      ['我周二坐过', mode === 'original' ? 0 : 1], ['ferry-note-orig', translated ? 0 : 1, '17:18'],
      ['ferry-note-tr', mode === 'original' ? 0 : 1, '17:18']]) {
      await page.locator('#search-input').fill(word);
      await page.waitForFunction(n => {
        const counter = document.getElementById('search-count');
        return !counter.hasAttribute('aria-busy') && counter.textContent === (n ? '1' : '0') + ' / ' + n;
      }, found);
      if (found) assert.equal(await page.evaluate(() => {
        const range = CSS.highlights.get('pbp-search-current').values().next().value;
        return range.getBoundingClientRect().width > 0 && range.toString();
      }), quote);
    }
    await page.keyboard.press('Escape');
    if (mode === 'original') continue;
    // Export the article alone. Saved notes add their own chapter.
    await page.evaluate(() => { _pbpHlState.items = []; pbpHlRestore(); });
    const file = await downloadReaderFile(page, 'epub');
    const entry = name => execFileSync('unzip', ['-p', file, 'OEBPS/' + name + '.xhtml'], { encoding: 'utf8' });
    const nav = entry('nav');
    assert.equal(nav.match(/<a /g)?.length, titles.length);
    for (const heading of titles) assert.ok(nav.includes('>' + heading + '</a>'), heading);
    const chapter = entry('content');
    assert.match(chapter, /<h3[^>]*\bid="at-the-island-landing"[^>]*>(?:At the island landing|岛上码头)<\/h3>/);
    assert.ok(chapter.includes('href="#at-the-island-landing"'));
    assert.match(chapter, /17:24[\s\S]+印在背面[\s\S]+17:33/);
  }
}

async function checkPairedTable(view, platinum) {
  const ok = await view.evaluate(async (el, platinum) => {
    const orig = el.querySelector('table[data-pb]');
    const tr = el.querySelector('.pb-tr .pb-table-wrap');
    orig.scrollIntoView({ block: 'start', behavior: 'instant' });
    const left = t => t.getBoundingClientRect().left;
    const move = async t => {
      t.scrollLeft = t.scrollWidth;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const tail = t.querySelector('tbody td:last-child');
      return t.scrollLeft > 0 && tail.getBoundingClientRect().right <= t.getBoundingClientRect().right + 1
        && (getComputedStyle(t).maskImage === 'none') === platinum;
    };
    const start = left(tr);
    if (!await move(orig) || tr.scrollLeft || left(tr) !== start) return false;
    const source = orig.scrollLeft;
    if (!await move(tr) || orig.scrollLeft !== source) return false;
    orig.scrollLeft = tr.scrollLeft = 0;
    return getComputedStyle(orig.parentElement).maskImage === 'none'
      && el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth;
  }, platinum);
  assert.ok(ok, 'each language needs an independent scroll area and edge treatment');
}

async function checkTableScroll(page) {
  await readSample(page, 390, { article: 'gauge' });
  const wrap = page.locator('#rendered-view .pb-table-wrap');
  await wrap.scrollIntoViewIfNeeded();
  const fields = await wrap.evaluate(el => {
    const row = el.querySelector('tbody tr');
    return [...row.cells].slice(0, 3).map(cell => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return [cell.textContent.trim(), range.getClientRects().length];
    });
  });
  assert.deepEqual(fields, [['06:00', 1], ['1.24', 1], ['NORTH-0421-0600', 1]]);
  async function searchCell(text) {
    await page.keyboard.press('/');
    await page.locator('#search-input').fill(text);
    await page.waitForFunction(text => {
      const wrap = document.querySelector('#rendered-view .pb-table-wrap');
      const hit = CSS.highlights.get('pbp-search-current')?.values().next().value;
      if (!hit || hit.toString() !== text || !wrap.contains(hit.startContainer)) return false;
      const rect = hit.getBoundingClientRect(), box = wrap.getBoundingClientRect();
      return rect.left >= box.left && rect.right <= box.right && scrollX === 0;
    }, text);
    await page.keyboard.press('Escape');
  }
  await searchCell('NORTH-0421-0600');
  assert.ok(await wrap.evaluate(el => el.scrollLeft > 0));
  assert.ok(await wrap.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft > 0 && el.querySelector('tbody td:last-child').getBoundingClientRect().right
      <= el.getBoundingClientRect().right + 1 && document.documentElement.scrollWidth <= innerWidth;
  }));

  // Compare the painted masks at both ends of the same table. A translated
  // block can change the inherited direction without changing the page UI.
  async function checkMasks(port) {
    const [start, end, rtlStart, rtlEnd] = await port.evaluate(async el => {
      const mask = async side => {
        el.scrollLeft = side * el.scrollWidth;
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return getComputedStyle(el).maskImage;
      };
      const ltr = [await mask(0), await mask(1)];
      el.parentElement.dir = 'rtl';
      const rtl = [await mask(0), await mask(-1)];
      if (el.scrollLeft >= 0) throw new Error('RTL table never scrolled left');
      return [...ltr, ...rtl];
    });
    assert.ok(start !== 'none' && end !== 'none' && start !== end);
    assert.deepEqual([rtlStart, rtlEnd], [end, start]);
  }
  await checkMasks(wrap);
  await searchCell('06:00');
  await searchCell('NORTH-0421-0600');
  assert.ok(await wrap.evaluate(el => el.scrollLeft < 0));

  await readSample(page, 390, { article: 'gauge', view: 'bilingual' });
  const view = page.locator('#rendered-view');
  await checkPairedTable(view, false);
  await searchCell('Light rain');
  assert.ok(await view.evaluate(el => el.querySelector('.pb-tr .pb-table-wrap').scrollLeft > 0 &&
    el.querySelector('table[data-pb]').scrollLeft === 0));
  await searchCell('水面平静');
  assert.ok(await view.evaluate(el => el.querySelector('table[data-pb]').scrollLeft > 0));
  await view.focus();
  await page.keyboard.press('v');
  await page.locator('body.tr-only').waitFor();
  const source = view.locator('table[data-pb]');
  for (const media of ['print', 'screen']) {
    await page.emulateMedia({ media });
    assert.ok(await source.evaluate(el => !el.offsetHeight && getComputedStyle(el.parentElement).margin === '0px'), media);
  }
  await view.locator('.pb-tr table tr').last().locator('td').last().click();
  await source.waitFor();
  await checkMasks(source);
  // A two-column source must still fill the available width.
  assert.ok(await source.evaluate(table => {
    for (const row of table.rows) while (row.cells.length > 2) row.deleteCell(-1);
    return table.clientWidth > 0 && Math.abs(table.rows[0].getBoundingClientRect().width - table.clientWidth) < 2;
  }));
}

async function checkPrintedCode(page) {
  const line = 'const river = "' + '0123456789'.repeat(34) + '";';
  const table = '| $x$ | $\\alpha$ | Description |\n|---|---|---|\n| $x$ | $\\theta_{\\max}$ | ' + 'Details. '.repeat(48) + '|';
  const columns = '|' + ' n |'.repeat(8) + '\n|' + '---|'.repeat(8)
    + '\n|' + ' $a_i=x+y+z$ |'.repeat(7) + ' Last |';
  const article = { title: 'Long lines', lang: 'en', math: true,
    markdown: '~~~js\n' + line + '\n~~~\n\n' + table + '\n\n' + columns + '\n\n$$p=42$$\n$$q=32$$\n\nEnd.' };
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.press = ' + JSON.stringify(article) + ';\n');
  await readSample(page, 680, { article: 'press', theme: 'dark' });
  await page.locator('pre code.hljs').waitFor();
  await page.locator('pre .pb-copy-code').waitFor({ state: 'attached' });
  await page.locator('td .katex').first().waitFor({ state: 'attached' });
  const html = await page.evaluate(md => composeStyledHtml(md, {}, { math: true }), article.markdown);
  // Still exercise the no-stylesheet MathML fallback separately from real downloads.
  assert.match(html, /<math\b/);
  assert.doesNotMatch(html, /class="katex-html"/);
  try {
    for (const view of ['reader', 'html']) {
      if (view === 'html') {
        await page.goto('about:blank');
        await page.setContent(html);
      }
      const pre = page.locator('pre').first();
      assert.ok(await pre.evaluate(el => el.scrollWidth > el.clientWidth), view);
      const skip = page.locator('#skip-link');
      if (view === 'reader') {
        await skip.focus();
        assert.ok(await skip.evaluate(el => document.activeElement === el));
      }
      await page.emulateMedia({ media: 'print' });
      if (view === 'reader') assert.ok(await skip.isHidden(), 'the skip link must not print on preceding pages');
      const tables = page.locator('table');
      const formulas = await tables.first().locator('.katex').evaluateAll(nodes => nodes.map(e =>
        e.clientWidth > 0 && e.clientWidth >= e.scrollWidth && getComputedStyle(e, '::after').content === 'none'));
      assert.deepEqual(formulas, [true, true, true, true], view + ' short symbols fit their cells');
      assert.ok(await tables.nth(1).evaluate(e => e.rows[1].cells.length === 8 && e.offsetWidth <= e.parentElement.clientWidth + 1),
        view + ' formulas cannot push the last column off the page');
      assert.ok(await page.locator('.katex-display').first().evaluate(e => parseFloat(getComputedStyle(e).marginTop) > 0),
        view + ' separate display equations');
      const printed = await pre.evaluate(el => {
        const code = el.querySelector('code');
        const range = document.createRange();
        range.selectNodeContents(code);
        const rects = [...range.getClientRects()].filter(r => r.width);
        const box = el.getBoundingClientRect();
        return { text: code.textContent.trim(), inside: rects.every(r => r.right <= box.right + 1 && r.left >= box.left - 1),
          wrapped: rects.at(-1).top > rects[0].top };
      });
      assert.deepEqual(printed, { text: line, inside: true, wrapped: true }, view);
      await page.emulateMedia({ media: 'screen' });
    }
  } finally { await page.emulateMedia({ media: null }); }
}

async function checkReadingMarks(page) {
  const article = { title: 'Marks', lang: 'en',
    markdown: 'Ferry [station](#landing), `code` and <ruby lang="ja">京都<rt>きょうと</rt></ruby>.\n\n## Landing' };
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.marks = ' + JSON.stringify(article) + ';\n');
  for (const theme of ['light', 'dark', 'platinum-light', 'platinum-dark']) {
    await readSample(page, 390, { article: 'marks', theme, panel: 'ask' });
    const paints = await page.evaluate(async () => {
      _pbpAskSetOpen(false);
      const st = _pbpTrState;
      await st.workReady;
      const work = st.work.find(w => w.n === 1);
      _pbpTrFill(st, work, work.shielded.text.replace('Ferry', '渡口'));
      _pbpTrSetMode(st, 'bilingual', false);
      const p = pbpAiBlockEl(1);
      return ['hl-1', 'hl-2', 'hl-3', 'hl-4', 'hl-5', 'search', 'search-current', 'flash'].map(name =>
        [p, p.querySelector('a'), p.querySelector('code'), p.querySelector('rt'), p.parentNode.querySelector('.pb-tr')].map(el => {
          const css = getComputedStyle(el, '::highlight(pbp-' + name + ')');
          return [name, css.color, css.backgroundColor, css.textDecorationStyle];
        }));
    });
    assert.equal(new Set(paints.map(row => row[0][2])).size, paints.length, theme);
    for (const [name, ink, fill, style] of paints.flat()) {
      const bg = parseRgba(fill);
      assert.equal(bg[3], 1, theme + ' ' + name + ' must cover lower layers');
      assert.ok(cr(parseRgba(ink), bg) >= 4.5, [theme, name, ink, fill].join(' '));
      if (name === 'flash') assert.equal(style, 'double');
    }
  }
  try {
    await page.emulateMedia({ media: 'print' });
    const edges = await page.locator('#rendered-view .pb-tr').first().evaluate(tr => [
      getComputedStyle(tr.previousElementSibling).breakAfter, getComputedStyle(tr).breakBefore
    ]);
    assert.deepEqual(edges, ['avoid', 'avoid'], 'keep a short source and translation on the same sheet');
  } finally { await page.emulateMedia({ media: null }); }
}

async function checkSelectionCard(page) {
  const article = { title: 'Field notes', lang: 'en', markdown: Array.from({ length: 11 },
    (_, i) => 'On the river the water ran slowly on day ' + (i + 1) + '. A faint reflection moved with the current.').join('\n\n') };
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.river = ' + JSON.stringify(article) + ';\n');
  await readSample(page, 320, { article: 'river', panel: 'ask' }, 540);
  const measureGap = above => page.evaluate(async above => {
    _pbpAskSetOpen(false);
    const frames = async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); };
    await frames();
    const range = document.createRange();
    const text = pbpAiBlockEl(4).firstChild;
    range.setStart(text, 7);
    range.setEnd(text, 12);
    scrollBy({ top: range.getBoundingClientRect().top - (above ? 375 : 130), behavior: 'instant' });
    await frames();
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    pbpExplainInvoke('dict');
    const pop = document.querySelector('#explain-pop:popover-open');
    // Freeze the entry transition while the viewport and answer size settle.
    pop.style.transition = 'none';
    pop.style.translate = '0 -4px';
    for (const height of [210, 250, 230, 430]) {
      pop.style.height = height + 'px';
      await frames();
    }
    pop.style.translate = 'none';
    const card = pop.getBoundingClientRect(), selection = range.getBoundingClientRect();
    const gap = () => {
      const box = pop.getBoundingClientRect();
      return Math.max(selection.top - box.bottom, box.top - selection.bottom);
    };
    const gaps = [above ? selection.top - card.bottom : card.top - selection.bottom];
    for (const action of ['explain', 'dict']) {
      pop.querySelector('.xp-act[data-action="' + action + '"]').click();
      await frames();
      gaps.push(gap());
    }
    if (above) {
      const pin = pop.querySelector('.xp-pin');
      const before = pop.offsetTop;
      pin.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
      await frames();
      const moved = pop.offsetTop;
      pop.querySelector('.xp-act[data-action="translate"]').click();
      await frames();
      return { gaps, pinned: moved > before && pop.offsetTop === moved };
    }
    return { gaps, pinned: true };
  }, above);
  for (const above of [false, true]) {
    const { gaps, pinned } = await measureGap(above);
    assert.ok(gaps.every(g => g >= 7 && g <= 9), 'card moved relative to selection: ' + gaps);
    assert.ok(pinned, 'switching actions moved a manually positioned card');
    await page.keyboard.press('Escape');
    await page.locator('#explain-pop:popover-open').waitFor({ state: 'detached' });
  }
}

async function checkLinkedNotes(page) {
  await readSample(page, 390, { article: 'links' });
  const anchor = page.locator('#rendered-view > p sup a');
  await anchor.click();
  const pop = page.locator('#fn-pop:popover-open .fn-pop-body');
  assert.match(await pop.innerText(), /First/);
  const hash = new URL(page.url()).hash;
  await pop.locator('sup a').press('Enter');
  assert.match(await pop.innerText(), /Second/);
  await pop.locator('sup a').click();
  assert.match(await pop.innerText(), /First/);
  assert.equal(new URL(page.url()).hash, hash);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement === document.querySelector('#rendered-view > p sup a'));
}

// Inspect the files produced by the actual buttons. Render the EPUB chapter
// with its bundled CSS in Chromium after validating the XHTML.
async function openDownload(page, exported, kind) {
  const path = await downloadReaderFile(page, kind);
  const entry = name => execFileSync('unzip', ['-p', path, 'OEBPS/' + name], { encoding: 'utf8' });
  const source = kind === 'html' ? readFileSync(path, 'utf8') : entry('content.xhtml');
  const css = kind === 'epub' ? entry('styles.css') : '';
  await exported.evaluate(({ source, css }) => {
    const doc = new DOMParser().parseFromString(source, css ? 'application/xhtml+xml' : 'text/html');
    if (doc.querySelector('parsererror,script')) throw new Error('Invalid exported article');
    const style = document.createElement('style');
    style.textContent = css || doc.querySelector('style').textContent;
    document.head.replaceChildren(style);
    document.body.replaceWith(doc.body);
    document.documentElement.lang = doc.documentElement.lang;
  }, { source, css });
}

async function checkMetricTable(table, narrow = true) {
  const result = await table.evaluate(el => {
    const titles = [...el.querySelectorAll('td h3')];
    const top = titles.map(t => t.getBoundingClientRect().top);
    const aligned = Math.max(...top) - Math.min(...top) < 1 && titles.every(t => !parseFloat(getComputedStyle(t).marginTop));
    // One line may contain several text runs (a decimal and a Chinese unit).
    const lines = titles.map(t => Math.round(t.getBoundingClientRect().height / parseFloat(getComputedStyle(t).lineHeight)));
    const start = el.scrollLeft;
    el.scrollTo({ left: el.scrollWidth, behavior: 'instant' });
    const scrolls = el.scrollLeft > start && getComputedStyle(el).overflowX === 'auto';
    const reachable = titles.at(-1)?.getBoundingClientRect().right <= el.getBoundingClientRect().right;
    el.scrollTo({ left: start, behavior: 'instant' });
    return { lines, aligned, scrolls, reachable, fits: document.documentElement.scrollWidth <= innerWidth };
  });
  assert.deepEqual(result, { lines: [1, 1, 1, 1], aligned: true, scrolls: narrow, reachable: true, fits: true });
}

async function checkInlineImages(page) {
  // Exercise the same HTML -> Markdown round trip that drops paragraph
  // alignment but keeps a headerless table's headings and cell alignment.
  const markdown = await page.evaluate(() => {
    const img = (w, h) => '<img alt="test" src="data:image/svg+xml;base64,' +
      btoa('<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '"/>') + '">';
    const badge = '<a href="https://example.org/download">' + img(240, 28) + '</a>';
    return htmlToMarkdown([
      '<table><tr><td align="center" width="25%"><h3>12 km</h3>Trail length on foot</td>' +
        '<td align="center" width="25%"><h3>45 min</h3>From the pier<br>to the ridge<br>and back</td>' +
        '<td align="center" width="25%"><h3>0.02 s</h3>Time to open a local map</td>' +
        '<td align="center" width="25%"><h3>30 km</h3>By bicycle<br>via the port</td></tr></table>',
      '<p align="center">' + badge + ' ' + img(160, 20) + '</p>',
      '<p align="center">' + badge + '<br>' + badge + '<br><sub>Two downloads</sub></p>',
      '<p>Before ' + img(20, 20) + ' or ' + badge + ' after.</p>',
      '<p>' + badge + ' ' + img(260, 140) + '</p>',
      '<p>' + badge + ' · ' + badge + '<br><em>Built</em> by <a href="https://example.org/">us</a>.</p>',
      '<blockquote><p>' + badge + ' ' + badge + '</p></blockquote>',
      '<ul><li><p>Tools</p><p>' + badge + ' ' + badge + '</p></li></ul>'
    ].join(''));
  });
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.badges = ' +
    JSON.stringify({ markdown, title: 'Downloads', lang: 'en' }) + ';\n');
  for (const theme of ['', 'platinum-dark']) {
    await readSample(page, 390, { article: 'badges', theme, panel: 'ask' });
    await page.evaluate(() => _pbpAskSetOpen(false));
    const state = await page.locator('#rendered-view').evaluate(async view => {
      const rect = el => el.getBoundingClientRect();
      const [group, caption, prose, mixed, credit] = view.querySelectorAll(':scope > p');
      const [first, last] = group.querySelectorAll('img');
      const photo = mixed.querySelector(':scope > img');
      await Promise.all([...view.querySelectorAll('img')].map(img => img.decode()));
      await new Promise(requestAnimationFrame);
      const compact = img => {
        const s = getComputedStyle(img);
        return !parseFloat(s.marginTop) && !parseFloat(s.marginBottom) && !parseFloat(s.borderWidth) && !parseFloat(s.borderRadius);
      };
      return {
        gap: rect(last).top - rect(first).bottom,
        centered: [group, caption, prose, mixed, credit, view.querySelector('blockquote p'),
          view.querySelector('li p:has(img)')].map(p => getComputedStyle(p).textAlign === 'center'),
        inline: [...view.querySelectorAll('img')].filter(i => i !== photo).every(compact),
        photo: parseFloat(getComputedStyle(photo).marginTop) > 0 && pbpLightboxEligibleImage(photo),
        link: first.closest('a').href, cached: pbpAiMdOf(+group.dataset.pb)
      };
    });
    await checkMetricTable(page.locator('#rendered-view table'));
    assert.ok(state.gap >= 0 && state.gap < 20, 'badges must wrap without illustration margins: ' + state.gap);
    assert.deepEqual(state.centered, [true, true, false, false, true, false, false]);
    assert.ok(state.inline && state.photo);
    assert.equal(state.link, 'https://example.org/download');
    assert.equal(state.cached, markdown.split('\n\n')[1]);
    await page.setViewportSize({ width: 1440, height: 860 });
    await checkMetricTable(page.locator('#rendered-view table'), false);
  }

  await page.setViewportSize({ width: 390, height: 860 });

  // Replay into bilingual mode first. A lazy copy may still be hidden or
  // may already have loaded off the live tree by the time it is attached.
  const paired = await page.evaluate(async () => {
    const st = _pbpTrState;
    await st.workReady;
    const w = st.work.find(w => w.md.includes('Two downloads'));
    const text = w.shielded.text.replace('Two downloads', '两项下载');
    await pbpTrCacheSet(st.url, st.target.code, st.modelKey, { [w.hash]: text }, st.account);
    await pbpTrViewSet(st.url, { lang: st.target.code, mode: 'bilingual' }, st.account);
    await _pbpTrProbeCache(st);
    const p = pbpAiBlockEl(w.n).nextElementSibling.querySelector('p');
    p.scrollIntoView({ block: 'center', behavior: 'instant' });
    const s = getComputedStyle(p);
    return [st.mode, p.textContent.trim(), s.textAlign, p.querySelectorAll(':is(a, img)[hidden]').length,
      Math.round(p.getBoundingClientRect().height / parseFloat(s.lineHeight))];
  });
  assert.deepEqual(paired, ['bilingual', '两项下载', 'center', 2, 1]);
  await page.evaluate(() => _pbpTrSetMode(_pbpTrState, 'translated', false));
  const images = page.locator('#rendered-view .pb-tr img:visible');
  await images.first().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('#rendered-view .pb-tr img')].every(i => i.naturalWidth));
  assert.deepEqual(await images.evaluateAll(imgs => imgs.map(img => getComputedStyle(img).marginTop)), ['0px', '0px']);
  assert.ok(await page.locator('#rendered-view .pb-tr br').evaluateAll(brs =>
    brs.length === 2 && brs.every(br => br.getClientRects().length)));
  const credit = await page.evaluate(async () => {
    const st = _pbpTrState;
    const table = st.work.find(item => pbpAiBlockEl(item.n).matches('table'));
    _pbpTrFill(st, table, table.shielded.text.replace('0.02 s', '0.02 秒').replace('Trail length on foot', '步道全长'));
    const w = st.work.find(item => item.md.includes('Built'));
    _pbpTrFill(st, w, w.shielded.text.replace('Built', '制作'));
    const p = pbpAiBlockEl(w.n).nextElementSibling.querySelector('p');
    const images = [...p.querySelectorAll('img')];
    await Promise.all(images.map(img => img.decode()));
    // Re-run the actual load listener after pairing, even on a warm cache.
    p.classList.remove('pb-image-run');
    images[0].dispatchEvent(new Event('load'));
    return getComputedStyle(p).textAlign;
  });
  assert.equal(credit, 'center');
  const exported = await page.context().newPage();
  try {
    await exported.setViewportSize({ width: 390, height: 860 });
    for (const mode of ['translated', 'bilingual']) {
      await page.evaluate(mode => _pbpTrSetMode(_pbpTrState, mode, false), mode);
      const checkTables = async tables => {
        assert.equal(await tables.count(), mode === 'bilingual' ? 2 : 1);
        assert.match(await tables.last().textContent(), /0\.02 秒/);
        for (const table of await tables.all()) await checkMetricTable(table);
      };
      await checkTables(page.locator('#rendered-view table:visible'));
      for (const kind of ['html', 'epub']) {
        await openDownload(page, exported, kind);
        const notes = exported.locator('p').filter({ hasText: /两项下载|制作/ });
        await checkTables(exported.locator('table'));
        assert.deepEqual(await notes.evaluateAll(ps => ps.map(p => getComputedStyle(p).textAlign)),
          ['center', 'center'], mode + ' ' + kind + ' credits');
      }
    }
  } finally { await exported.close(); }
}

// Run the same measurements on the live reader and the two downloaded
// documents. A count or a CSS string alone cannot catch empty rows.
async function projectLayout(root) {
  const live = root.id === 'rendered-view';
  const align = el => getComputedStyle(el).textAlign.replace(/^-webkit-/, '');
  const rect = el => el.getBoundingClientRect();
  const all = selector => [...root.querySelectorAll(selector)].filter(el => el.getClientRects().length);
  const images = all('img');
  await Promise.all(images.map(img => { img.loading = 'eager'; return img.decode(); }));
  await new Promise(requestAnimationFrame);
  const small = images.filter(i => i.alt !== 'Trail map');
  const map = images.find(i => i.alt === 'Trail map');
  const credits = all('p').filter(p => p.innerText.includes('由渡船船员维护。'));
  const tables = all('table').filter(t => t.querySelector('td strong'));
  return {
    labels: images.map(i => i.alt).sort(),
    linked: images.filter(i => i.closest('a')).map(i => i.closest('a').getAttribute('href')),
    compact: small.every(i => {
      const s = getComputedStyle(i);
      return !parseFloat(s.marginTop) && !parseFloat(s.marginBottom) && !parseFloat(s.borderWidth);
    }),
    sized: small.every(i => i.alt === 'Lee' ? rect(i).width === 20 && rect(i).height === 20
      : /^(Download|Guide)$/.test(i.alt) ? rect(i).width === 160 && rect(i).height === 28 : rect(i).height === 20),
    centered: images.filter(i => i.closest('a')).every(i => align(i.closest('p')) === 'center'),
    photo: !!map && rect(map).height > 90 && !map.classList.contains('pb-inline-image'),
    interaction: !live || (pbpLightboxEligibleImage(map) && _pbpExplainEligibleImage(map) &&
      small.every(i => !pbpLightboxEligibleImage(i) && !_pbpExplainEligibleImage(i))),
    credits: credits.map(p => [p.innerText.replace(/\s+/g, ''), align(p)]),
    metrics: tables.map(t => {
      const [a, b] = t.querySelectorAll('td strong');
      return Math.abs(rect(a).top - rect(b).top) < 1 && rect(t).right - rect(t.querySelector('td:last-child')).right < 3;
    }),
    numbers: all('th:last-child,td:last-child').filter(c => /^(Steps|步数|42|1250)$/.test(c.textContent.trim()))
      .map(align),
    fits: root.ownerDocument.documentElement.scrollWidth <= innerWidth
  };
}

async function checkProject(page) {
  const exported = await page.context().newPage();
  try {
    await exported.setViewportSize({ width: 390, height: 860 });
    for (const view of ['original', 'bilingual', 'translated']) {
      await readSample(page, 390, { article: 'project', view, font: 'serif' });
      const copies = view === 'bilingual' ? 2 : 1;
      const expected = {
        labels: ['Build', 'License', 'Source', 'Download', 'Guide', 'Trail map', ...Array(copies).fill('Lee')].sort(),
        linked: ['build', 'license', 'source', 'download', 'guide'].map(name => 'https://project.invalid/atlas/' + name),
        compact: true, sized: true, centered: true, photo: true, interaction: true,
        credits: view === 'original' ? [] : [[view === 'bilingual' ? '由渡船船员维护。' : '··由渡船船员维护。', 'center']],
        metrics: Array(copies).fill(true), numbers: Array(copies * 3).fill('right'), fits: true
      };
      assert.deepEqual(await page.locator('#rendered-view').evaluate(projectLayout), expected, view + ' reader');
      for (const kind of ['html', 'epub']) {
        await openDownload(page, exported, kind);
        assert.deepEqual(await exported.locator('body').evaluate(projectLayout), expected, view + ' ' + kind);
      }
    }
  } finally { await exported.close(); }
}

async function checkFigureCaptions(page) {
  await readSample(page, 390, { article: 'gauge' });
  const metric = await page.locator('#rendered-view img').first().evaluate(async img => {
    img.scrollIntoView({ block: 'center' });
    await img.decode();
    const caption = img.parentElement.nextElementSibling.querySelector('em');
    const size = el => parseFloat(getComputedStyle(el).fontSize);
    return [caption.getBoundingClientRect().top - img.getBoundingClientRect().bottom,
      size(caption) / size(caption.parentElement), getComputedStyle(caption).fontStyle];
  });
  assert.ok(metric[0] > 0 && metric[0] < 14 && metric[1] >= .85 && metric[1] < 1 && metric[2] === 'normal', JSON.stringify(metric));
  const graph = await page.locator('#rendered-view img').first().getAttribute('src');
  const image = '![water](' + graph + ')';
  const markdown = [image + '\n*Water level.*', 'The station.', image, '*A thought.*', image + ' *An aside.*'].join('\n\n');
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.plot = ' +
    JSON.stringify({ markdown, title: 'Plot', lang: 'en' }) + ';\n');
  await readSample(page, 390, { article: 'plot', panel: 'ask' });
  const state = await page.evaluate(async () => {
    _pbpAskSetOpen(false);
    const st = _pbpTrState;
    await st.workReady;
    const orig = pbpAiBlockEl(1), work = st.work[0];
    _pbpTrFill(st, work, work.shielded.text.replace('Water level.', '水位。'));
    _pbpTrSetMode(st, 'bilingual', false);
    const tr = orig.nextElementSibling;
    orig.scrollIntoView({ block: 'center', behavior: 'instant' });
    const img = orig.querySelector('img');
    await img.decode();
    const cap = orig.querySelector('em'), label = tr.querySelector('em');
    const rect = el => el.getBoundingClientRect();
    return { count: document.querySelectorAll('#rendered-view em.pb-caption').length,
      cached: pbpAiMdOf(1) === '![water](' + img.getAttribute('src') + ') _Water level._',
      gap: rect(cap).top - rect(img).bottom, trGap: rect(label).top - rect(cap).bottom,
      visible: rect(label).height > 0 && !rect(tr.querySelector('img')).width };
  });
  assert.ok(state.count === 2 && state.cached && state.visible && state.gap > 0 && state.gap < 14 &&
    state.trGap > 0 && state.trGap < 14, JSON.stringify(state));
  await readSample(page, 390, { article: 'nestedPlot', view: 'translated' });
  const images = page.locator('#rendered-view img:visible');
  assert.equal(await images.count(), 2);
  assert.ok(await images.evaluateAll(els => els.every(img => img.naturalWidth > 0)));
  const styles = await page.locator('#rendered-view .pb-tr .pb-picture em.pb-caption').evaluateAll(
    els => els.map(el => getComputedStyle(el).fontStyle));
  assert.deepEqual(styles, ['normal', 'normal']);
}

async function checkNarrowLists(page) {
  await readSample(page, 390, { article: 'list', theme: 'platinum-dark' });
  const view = page.locator('#rendered-view');
  const items = await view.locator('li').evaluateAll(rows => rows.map(li => ({
    ordered: li.parentElement.tagName === 'OL',
    checked: li.querySelector(':scope > input, :scope > p > input')?.checked,
    marker: getComputedStyle(li).listStyleType
  })));
  assert.equal(items.length, 9);
  assert.deepEqual(items.filter(row => row.checked !== undefined).map(row => row.checked),
    [true, false, true, false, true, true]);
  for (const { ordered, checked, marker } of items) {
    if (ordered) assert.equal(marker, 'decimal', 'keep step numbers on ordered tasks');
    else assert.equal(marker === 'none', checked !== undefined, 'only tasks replace bullets');
  }

  const toggle = page.locator('#rail-toggle');
  const clear = await view.locator('h2').evaluate(heading => {
    const button = document.getElementById('rail-toggle').getBoundingClientRect();
    scrollBy({ top: heading.getBoundingClientRect().top - button.top, behavior: 'instant' });
    const line = heading.getBoundingClientRect();
    const hit = document.elementFromPoint(line.left + 2, button.top + button.height / 2);
    return button.width >= 38 && button.height >= 38 && button.left >= 0 &&
      button.right <= line.left && heading.contains(hit);
  });
  assert.ok(clear, 'the fixed Platinum drawer button covers the line start');
  await toggle.click();
  await page.locator('#rail:focus-within .rail-ident > #rail-toggle').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('body > #rail-toggle:focus').waitFor();
}

async function checkBilingualPairs(page) {
  const article = { title: 'Tide log', lang: 'en', markdown: [
    '> Wait for the water to settle.', 'First reading.',
    '- Check the gauge\n  - Read twice\n  - Compare\n- Record the time', 'Second reading.',
    '1. North bank\n\n2. South bank', 'No reading today.',
    '> Waiting for a reply.', '~~~js\nconst depth = 3;\n~~~', 'No translation yet.',
    '1. Top\n\n2. Bottom\n\n   - Read twice\n\n   - Compare', 'Next.',
    '<table><tr><td colspan="2">Depth</td></tr></table>', 'Last.'
  ].join('\n\n') };
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.tide = ' + JSON.stringify(article) + ';\n');
  await readSample(page, 390, { article: 'tide', panel: 'ask' });
  const pairs = await page.evaluate(async () => {
    _pbpAskSetOpen(false);
    const st = _pbpTrState;
    await st.workReady;
    const translated = ['> 等水面平静下来。', '第一次读数。'.repeat(8), '- 看水尺\n  - 读两次\n  - 核对\n- 记录时间',
      '第二次读数。', '1. 北岸\n2. 南岸', '今天没有读数。'];
    for (const w of st.work) {
      if (translated[w.n - 1]) _pbpTrFill(st, w, translated[w.n - 1]);
      if (w.n === 7) _pbpTrMarkFailed(st, w, 'Offline', new Error('Offline'));
      if (w.n === 10 || w.n === 12) _pbpTrFill(st, w, w.shielded.text.replace(/Depth|Compare/, '读数'));
    }
    _pbpTrSetMode(st, 'bilingual', false);
    const gaps = [];
    for (const n of [1, 3, 5, 10, 12]) {
      const src = pbpAiBlockEl(n), tr = src.nextElementSibling;
      src.scrollIntoView({ block: 'center', behavior: 'instant' });
      await new Promise(requestAnimationFrame);
      const rect = el => el.getBoundingClientRect();
      let last = src;
      // Quotes have a visible frame. Descend only through undecorated lists.
      while (last.matches('li, ul, ol') && last.lastElementChild?.matches('li, p, ul, ol')) last = last.lastElementChild;
      const first = tr.querySelector(':scope > :is(ol, ul) > li:first-child') || tr.firstElementChild;
      gaps.push([rect(first).top - rect(last).bottom, rect(pbpAiBlockEl(n + 1)).top - rect(tr).bottom]);
    }
    _pbpTrSetMode(st, 'translated', false);
    return { gaps, fallback: [7, 8, 9].map(n => pbpAiBlockEl(n).offsetHeight > 0) };
  });
  for (const [within, between] of pairs.gaps) {
    assert.ok(within > 0 && within < between / 2, 'translation must sit closer to its source: ' + [within, between]);
  }
  assert.deepEqual(pairs.fallback, [true, true, true], 'failed, skipped and pending sources remain visible');
}

async function checkNestedContent(page) {
  const article = { title: 'Field notes', lang: 'en', markdown: [
    '![icon](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)',
    '| Name | Data |\n|---|---|\n| Link | https://example.invalid/' + 'x'.repeat(192) + ' |',
    '<table><tr><th colspan="5">Readings</th></tr><tr><td>06:00</td><td>1.52</td>' +
      '<td>NORTH-0421-0600</td><td>1.25</td><td>1.27</td></tr></table>',
    '~~~mermaid\nflowchart LR\n A[Read] --> B[Check] --> C[Adjust] --> D[Merge] --> E[Group] --> F[Plot] --> G[Save]\n~~~',
    nestedCode, nestedFlow,
    'Continue reading after the diagram. '.repeat(50)
  ].join('\n\n') };
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.nested = ' + JSON.stringify(article) + ';\n');
  await readSample(page, 390, { article: 'nested', panel: 'ask' });
  await page.evaluate(() => _pbpAskSetOpen(false));
  const view = page.locator('#rendered-view');
  const diagrams = view.locator('figure.pb-mermaid img[tabindex="0"]');
  await diagrams.nth(1).waitFor();
  assert.ok(await view.locator('img[alt="icon"]').evaluate(async img => {
    await img.decode();
    return img.tabIndex < 0 && !pbpLightboxEligibleImage(img);
  }));
  assert.ok(await view.evaluate(el => {
    const wrap = el.querySelector('.pb-table-wrap');
    const raw = el.querySelector('table:not(.pb-table-wrap > table)');
    const range = document.createRange();
    range.selectNodeContents(raw.rows[1].cells[2]);
    return wrap.scrollWidth === wrap.clientWidth && raw.scrollWidth > raw.clientWidth
      && range.getClientRects().length === 1 && el.scrollWidth === el.clientWidth;
  }));
  const first = diagrams.first();
  assert.ok(await first.evaluate(img => img.height > 0 && img.height < 48));
  const expected = await first.evaluate(img => [img.naturalWidth, img.naturalHeight]);
  await first.press('Enter');
  await page.locator('#pb-lightbox:popover-open').waitFor();
  await page.keyboard.press('+');
  await page.locator('#pb-lightbox img[data-zoomed="1"]').waitFor();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  assert.ok(await diagrams.nth(1).evaluate(img => img === document.activeElement));

  // A reduced-motion rule must not affect the temporary SVG's measurements.
  // Reload to force a cold Mermaid render rather than reuse the cached image.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await readSample(page, 390, { article: 'nested', panel: 'ask' });
  await page.evaluate(() => _pbpAskSetOpen(false));
  await diagrams.nth(1).waitFor();
  assert.deepEqual(await first.evaluate(img => [img.naturalWidth, img.naturalHeight]), expected);
  await page.emulateMedia({ reducedMotion: null });

  // Replay the shielded source with local translations. A retry replaces
  // the children of the same .pb-tr while the first render is still pending.
  await page.evaluate(async () => {
    const st = _pbpTrState;
    await st.workReady;
    for (const w of st.work) {
      if (!pbpAiBlockEl(w.n).matches('ol, blockquote')) continue;
      const text = w.shielded.text.replace('Run the example.', '运行示例。').replace('Check the diagram.', '检查流程图。');
      _pbpTrFill(st, w, text);
      _pbpTrFill(st, w, text);
    }
    _pbpTrSetMode(st, 'translated', false);
    window.copyToClipboard = text => { window.copiedCode = text; };
  });
  const code = view.locator('.pb-tr ol pre');
  await code.locator('code.hljs .hljs-keyword').waitFor();
  await code.locator('.pb-copy-code').click();
  assert.equal(await page.evaluate(() => window.copiedCode), await code.locator('code').textContent());
  assert.equal(await code.locator('.pb-copy-code').evaluate(btn => _pbpTrPeekToggle(btn)), false);
  const quote = view.locator('.pb-tr blockquote');
  await quote.locator('figure.pb-mermaid img[tabindex="0"]').click();
  await page.locator('#pb-lightbox:popover-open').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await quote.locator('pre[hidden] code.language-mermaid').count(), 1);
  assert.equal(await view.locator('.pb-show-orig').count(), 0);
  assert.ok(await quote.evaluate(el => {
    const img = el.querySelector('figure img');
    scrollBy({ top: img.getBoundingClientRect().top + 4, behavior: 'instant' });
    const tr = el.closest('.pb-tr');
    const hit = pbpReaderViewportPoint(document.getElementById('rendered-view'));
    return img.getBoundingClientRect().top <= 0 && hit?.el === tr && hit.side === 'tr' && hit.n === +tr.dataset.pbTr;
  }), 'a diagram at the viewport top keeps its translated quote as the reading anchor');
}

async function checkMathAndMarkers(page) {
  // Add one stress case to this run's temporary copy, through the same
  // Markdown, direction detection and lazy KaTeX path as the sample kit.
  const wide = 'd=\\sqrt{(x_1-x_2)^2+(y_1-y_2)^2+(z_1-z_2)^2+(t_1-t_2)^2+9876}';
  const list = (start, count) => Array.from({ length: count }, (_, i) => (start + i) + '. المحطة').join('\n');
  const article = { title: 'سجل المحطة', lang: 'ar', math: true, markdown: [
    'المسافة بين النقطتين $' + wide + '$ هنا.', 'عدد الركاب $n=12-3=9$ في المحطة.',
    '$$\\frac{12-3}{3}=3$$', list(1, 2), 'القسم الثاني', list(97, 6), 'القسم الثالث', list(1, 101)
  ].join('\n\n') };
  appendFileSync(new URL('articles.js', pathToFileURL(index)), 'articles.math = ' + JSON.stringify(article) + ';\n');
  await readSample(page, 390, { article: 'math' });
  const view = page.locator('#rendered-view');
  await view.locator('.katex-display').waitFor();
  assert.equal(await view.getAttribute('dir'), 'rtl');
  await page.evaluate(() => document.fonts.ready);
  await page.keyboard.press('/');
  await page.locator('#search-input').fill('9876');
  await page.waitForFunction(() => document.getElementById('search-count').textContent === '1 / 1');
  const math = await view.evaluate(root => {
    const [wide, short, fraction] = root.querySelectorAll('.katex');
    const left = (el, text) => [...el.querySelectorAll('.katex-html span')].find(n =>
      !n.childElementCount && n.textContent === text).getBoundingClientRect().left;
    const hit = CSS.highlights.get('pbp-search-current').values().next().value;
    const rect = hit.getBoundingClientRect(), box = wide.getBoundingClientRect();
    return {
      tex: wide.querySelector('annotation[encoding="application/x-tex"]').textContent,
      visible: wide.querySelector('.katex-html').contains(hit.startContainer)
        && wide.scrollLeft > 0 && rect.left >= box.left && rect.right <= box.right + 1,
      fits: wide.scrollHeight === wide.clientHeight && short.scrollWidth === short.clientWidth
        && root.scrollWidth === root.clientWidth,
      order: left(short, 'n') < left(short, '12') && left(short, '12') < left(short, '9')
        && left(fraction, '12') < left(fraction, '−')
    };
  });
  assert.deepEqual(math, { tex: wide, visible: true, fits: true, order: true });
  await page.keyboard.press('Escape');
  const markers = await view.locator('ol').evaluateAll(lists => lists.map(ol => {
    const style = getComputedStyle(ol.firstElementChild, '::marker');
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = style.fontSize + ' ' + style.fontFamily;
    const last = ol.start + ol.childElementCount - 1;
    const padding = parseFloat(getComputedStyle(ol).paddingInlineStart);
    return [last, padding >= ctx.measureText(last + '. ').width, padding / parseFloat(style.fontSize) > 1.76];
  }));
  assert.deepEqual(markers, [[2, true, false], [102, true, true], [101, true, true]]);
  // With the same page width, only the unbreakable radical needs a
  // printable substitute. A short equation keeps its visible glyphs.
  try {
    await page.emulateMedia({ media: 'print' });
    await page.waitForFunction(() =>
      getComputedStyle(document.querySelector('#rendered-view .katex'), '::after').content.includes('9876'));
    const paper = await view.locator('.katex').evaluateAll(nodes => nodes.map(el => [
      getComputedStyle(el.querySelector('.katex-html')).visibility, getComputedStyle(el, '::after').content !== 'none'
    ]));
    assert.deepEqual(paper, [['hidden', true], ['visible', false], ['visible', false]]);
  } finally { await page.emulateMedia({ media: null }); }
}

async function checkTocFollow(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.move(700, 400);
  for (const theme of ['light', 'platinum-dark']) for (const height of [680, 860]) {
    await readSample(page, 1440, { article: 'book', theme, progress: 'half', view: 'bilingual', position: 'far' }, height);
    const state = await page.evaluate(() => {
      const rail = document.getElementById('rail');
      const link = rail.querySelector('#toc-list a[aria-current="location"]');
      const r = link.getBoundingClientRect();
      const tools = document.getElementById('rail-bottom-row').getBoundingClientRect();
      const edge = rail.getBoundingClientRect().top + rail.clientTop +
        (parseFloat(getComputedStyle(rail, '::before').height) || 0);
      const title = document.getElementById('preview-title').getBoundingClientRect();
      const hit = link.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      // Simulate a longer outline and follow a heading back above the fold.
      const y = window.scrollY;
      const outline = rail.querySelector('#toc-list');
      for (let i = 0; i < 50; i++) outline.append(outline.firstElementChild.cloneNode(true));
      rail.scrollTop = rail.scrollHeight;
      const first = rail.querySelector('#toc-list a');
      const above = first.getBoundingClientRect().bottom < edge;
      keepTocEntryVisible(first);
      const back = first.getBoundingClientRect();
      return { hit, above, back: back.top, edge, returned: back.top >= edge && back.bottom <= tools.top && window.scrollY === y,
        visible: r.bottom <= tools.top && r.top >= edge, wholeTitle: title.top >= edge || title.bottom <= edge,
        active: link.dataset.slug, top: r.top, bottom: r.bottom, bar: tools.top };
    });
    assert.ok(state.visible && state.hit && state.wholeTitle && state.above && state.returned,
      theme + height + JSON.stringify(state));
  }
}

async function checkViewportResize(page) {
  const settle = () => page.evaluate(async () => {
    for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
  });
  for (const [article, view, selector, fraction] of [
    ['ferry', 'original', '[data-pb="22"]', 0],
    ['book', 'bilingual', '[data-pb="17"] + .pb-tr', .4],
    ['long', 'translated', '[data-pb="158"] + .pb-tr', .55]
  ]) {
    await readSample(page, 1440, { article, view, size: 220, progress: 'full' });
    const target = page.locator('#rendered-view ' + selector);
    await target.evaluate(el => pbpScrollArticleTarget(el, { block: 'start' }));
    await page.waitForFunction(() => !pbpArticleJumpActive());
    await settle();
    if (fraction) {
      await target.evaluate((el, f) => {
        const r = el.getBoundingClientRect();
        scrollBy({ top: r.top + f * r.height, behavior: 'instant' });
      }, fraction);
      await settle();
    }
    const initial = await target.evaluate(el => {
      const r = el.getBoundingClientRect();
      return Math.max(0, -r.top / r.height);
    });
    assert.ok(Math.abs(initial - fraction) < .04, article + ' invalid initial position ' + initial);
    async function resize(width, expected) {
      await page.setViewportSize({ width, height: width === 720 ? 430 : 860 });
      await settle();
      const delta = await target.evaluate((el, f) => {
        const r = el.getBoundingClientRect();
        return r.height ? r.top + f * r.height : Infinity;
      }, expected);
      assert.ok(Math.abs(delta) <= 2, article + ' ' + view + ' at ' + width + ' shifted ' + delta);
    }
    // Keep the old point through a late scroll on the same line.
    await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
    await resize(720, initial);
    await resize(1440, initial);

    // Move the text this time. Without scrollend the first quiet frame
    // must capture the new reading point, not reuse the previous one.
    const shifted = await target.evaluate(async el => {
      const suppress = e => e.stopImmediatePropagation();
      const sample = window.pbpReaderViewportPoint;
      let sampled;
      window.pbpReaderViewportPoint = view => {
        const hit = sample(view);
        if (hit?.el === el) sampled = scrollY;
        return hit;
      };
      document.addEventListener('scrollend', suppress, true);
      try {
        const from = scrollY;
        scrollBy({ top: 8, behavior: 'instant' });
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        const r = el.getBoundingClientRect();
        if (scrollY - from < 6 || r.top >= 0 || r.bottom <= 0) throw new Error('expected a new line position');
        if (sampled !== scrollY) throw new Error('missing quiet-frame reading point');
        return -r.top / r.height;
      } finally {
        document.removeEventListener('scrollend', suppress, true);
        window.pbpReaderViewportPoint = sample;
      }
    });
    await resize(720, shifted);
    await resize(1440, shifted);
  }
  // Reader input between the initial resize and a later layout pass wins.
  await page.evaluate(() => window.addEventListener('resize', () => {
    window.dispatchEvent(new WheelEvent('wheel', { deltaY: -500 }));
    scrollTo({ top: 0, behavior: 'instant' });
  }, { once: true }));
  await page.setViewportSize({ width: 720, height: 430 });
  await settle();
  assert.equal(await page.evaluate(() => scrollY), 0, 'resize overrode user input');
}

async function checkReadingCounters(page) {
  await readSample(page, 1440, { article: 'long', size: 220, view: 'bilingual' });
  await page.waitForFunction(() => !!_pbpHlState);
  const result = await page.evaluate(async () => {
    const stats = document.getElementById('reading-stats');
    const badge = _pbpHlNbEls.sec.querySelector('.rail-sec-count');
    const before = stats.textContent;
    const mutations = [];
    const observer = new MutationObserver(entries => mutations.push(...entries));
    for (const el of [stats, badge]) observer.observe(el, { childList: true, characterData: true, subtree: true });
    _pbpHlNotebookRender();
    scrollBy({ top: 2, behavior: 'instant' });
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    observer.disconnect();
    return { before, after: stats.textContent, count: badge.textContent, y: scrollY, writes: mutations.length };
  });
  assert.ok(result.before && result.before === result.after && result.y === 2, JSON.stringify(result));
  assert.equal(result.count, '(0)');
  assert.equal(result.writes, 0, 'unchanged stats and notes should keep their text nodes');
  await page.locator('#rendered-view [data-pb] a[href="#crossing"]').click();
  await page.waitForFunction(before => document.getElementById('reading-stats').textContent !== before, result.before);
}

// Visible blocks can acquire their real height after rAF. Sample at layout
// delivery too, before a correction on the following frame can hide a jump.
async function checkFirstSwitchPaint(page) {
  for (const motion of ['reduce', 'no-preference']) {
    await page.emulateMedia({ reducedMotion: motion });
    await readSample(page, 1440, { article: 'long', size: 220, view: 'bilingual' }, 900);
    await page.evaluate(() => {
      // A correct live DOM can still be hidden behind a displaced screenshot.
      // Count captures, even if the transition finishes before the next poll.
      window.captures = 0;
      const start = document.startViewTransition.bind(document);
      document.startViewTransition = callback => {
        window.captures++;
        const transition = start(callback);
        window.fadeReady = transition.ready.then(() => {
          const fades = document.getAnimations().filter(a => a.animationName?.startsWith('pbp-tr-fade-'));
          for (const fade of fades) fade.pause();
          return fades.length;
        });
        return transition;
      };
    });
    await page.locator('#rendered-view [data-pb] a[href="#crossing"]').click();
    await page.waitForFunction(() => !pbpArticleJumpActive());
    await page.locator('#rendered-view').evaluate(el => el.focus({ preventScroll: true }));
    for (const mode of ['translated', 'original', 'bilingual']) {
      await page.evaluate(mode => {
        const heading = document.getElementById('crossing');
        const target = mode === 'translated' ? heading.nextElementSibling : heading;
        const observer = new MutationObserver(() => {
          const classes = document.body.classList;
          const current = classes.contains('tr-only') ? 'translated' : classes.contains('tr-bilingual') ? 'bilingual' : 'original';
          if (current !== mode) return;
          observer.disconnect();
          const tops = [];
          const sizes = new ResizeObserver(() => tops.push(target.getBoundingClientRect().top));
          sizes.observe(document.getElementById('rendered-view'));
          window.switchSample = async () => {
            if (window.captures) throw new Error('captured a scrolled article in ' + mode);
            for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
            sizes.disconnect();
            return { tops, last: target.getBoundingClientRect().top, height: target.offsetHeight };
          };
        });
        window.switchSample = null;
        observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      }, mode);
      if (motion === 'reduce') await page.keyboard.press('v');
      else await page.locator('#tr-view-toggle [data-tr-mode="' + mode + '"]').click();
      await page.waitForFunction(() => !!window.switchSample);
      const { tops, last, height } = await page.evaluate(() => window.switchSample());
      assert.ok(height && tops.length && tops.every(y => Math.abs(y) < 16) && Math.abs(last) < 4,
        motion + ' ' + mode + ' layout positions ' + JSON.stringify({ tops, last, height }));
    }
    // At the top the usual brief fade remains available. Hold that real
    // animation so it cannot expire on its own before the wheel reaches it.
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    await page.waitForFunction(() => scrollY === 0);
    await page.locator('#rendered-view').evaluate(el => el.focus({ preventScroll: true }));
    await page.keyboard.press('v');
    if (motion === 'reduce') assert.equal(await page.evaluate(() => window.captures), 0);
    else {
      assert.ok(await page.evaluate(() => window.fadeReady), 'missing page-top fade');
      await page.mouse.move(720, 420);
      await page.mouse.wheel(0, 320);
      await page.waitForFunction(() => scrollY > 0 && !_pbpTrState.viewTransition);
    }
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
}

async function checkBilingualSwitch(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await readSample(page, 1440, { article: 'long', size: 220, view: 'translated', progress: 'full' });
  const heading = page.locator('#crossing + .pb-tr');
  const top = () => heading.evaluate(async el => {
    for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
    return el.getBoundingClientRect().top;
  });
  await page.locator('#rendered-view .pb-tr a[href="#crossing"]').click();
  await page.waitForFunction(() => !pbpArticleJumpActive());
  const before = await top();
  assert.ok(Math.abs(before) < 2, 'jump missed the translated heading: ' + before);
  // Chromium sometimes chooses this heading as its own anchor. Exercise
  // the mode switch even when the browser cannot help it.
  await page.evaluate(() => { document.documentElement.style.overflowAnchor = 'none'; });
  await page.locator('#tr-view-toggle [data-tr-mode="bilingual"]').click();
  await page.locator('body.tr-bilingual').waitFor();
  const after = await top();
  assert.ok(Math.abs(after - before) < 2, 'translated heading moved on entering bilingual: ' + after);
}

async function checkLateTranslation(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const [view, side, action] of [
    ['translated', 'orig'], ['bilingual', 'orig'], ['bilingual', 'tr'],
    ['translated', 'orig', 'wheel'], ['bilingual', 'orig', 'jump'],
    ['bilingual', 'orig', 'view'], ['bilingual', 'orig', 'replace'], ['translated', 'orig', 'failed']
  ]) {
    await readSample(page, 1440, { article: 'book', view, progress: 'half' });
    const state = await page.evaluate(async ({ view, side, action }) => {
      const frames = async n => { for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame); };
      const st = _pbpTrState;
      const fill = w => _pbpTrFill(st, w, pbpAiShield(articles.book.translation[w.n - 1]).text);
      const orig = pbpAiBlockEl(24);
      if (side === 'tr') fill(st.work[23]);
      const start = side === 'tr' ? orig.nextElementSibling : orig;
      pbpScrollArticleTarget(start, { block: 'start' });
      await frames(10);
      const box = start.getBoundingClientRect();
      scrollBy({ top: box.top + .65 * box.height, behavior: 'instant' });
      await frames(3);
      const before = start.getBoundingClientRect();
      const fraction = -before.top / before.height;
      // Later paragraphs may arrive first. Never measure a half-mutated batch.
      for (const w of st.work.slice(16).reverse()) {
        if (w.n !== 24 || side !== 'tr') fill(w);
      }
      const toStart = ['wheel', 'view', 'replace'].includes(action);
      if (action === 'wheel') {
        window.dispatchEvent(new WheelEvent('wheel', { deltaY: -500 }));
        if (st.fillAnchor) throw new Error('wheel left a stale batch until the next frame');
      }
      if (action === 'view') _pbpTrSetMode(st, 'original', false);
      if (action === 'replace') document.dispatchEvent(new CustomEvent('pbp:article-will-replace'));
      if (toStart) scrollTo({ top: 0, behavior: 'instant' });
      if (action === 'failed') {
        await frames(10);
        for (const w of st.work.slice(16, 23)) _pbpTrMarkFailed(st, w, 'Offline', null);
      }
      const jump = pbpAiBlockEl(5);
      if (action === 'jump') pbpScrollArticleTarget(jump, { block: 'start' });
      await frames(10);
      const target = view === 'translated' || side === 'tr' ? orig.nextElementSibling : orig;
      const r = target.getBoundingClientRect();
      const distance = toStart ? scrollY : action === 'jump'
        ? jump.getBoundingClientRect().top : r.top + r.height * fraction;
      return { view, side, action, fraction, distance, height: r.height };
    }, { view, side, action });
    assert.ok(Math.abs(state.fraction - .65) < .02 && state.height > 0 && Math.abs(state.distance) < 2,
      JSON.stringify(state));
  }
}

async function checkTranslatedReopen(page) {
  await readSample(page, 390, { article: 'long', size: 220, view: 'original', progress: 'full' });
  const offsets = await page.evaluate(async () => {
    // Replay can make a saved translation visible only after the provisional
    // original has landed. Disable native assistance to expose later reflow.
    document.documentElement.style.overflowAnchor = 'none';
    const url = 'https://example.test/translated-reopen';
    const point = { n: 150, side: 'tr', frac: .4, ts: Date.now() };
    await pbpAiCacheSet(pbpReaderScrollKey(url, 'reading'), point, point.ts);
    const view = document.getElementById('rendered-view');
    await pbpReaderInitScroll(url, view, pbpAiBlocks).restore('reading');
    const orig = pbpAiBlockEl(point.n);
    async function offset(block) {
      for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
      const rect = block.getBoundingClientRect();
      if (!rect.height) throw new Error('saved side is hidden');
      return rect.top + rect.height * point.frac;
    }
    const before = await offset(orig);
    _pbpTrSetMode(_pbpTrState, 'bilingual', false);
    return [before, await offset(orig.nextElementSibling)];
  });
  assert.ok(offsets.every(v => Math.abs(v) < 2), JSON.stringify(offsets));
}

// waitForFunction would see a truthy Promise before IndexedDB resolves.
async function waitForProgress(page, matches) {
  const deadline = Date.now() + 5000;
  let entry;
  do {
    entry = await page.evaluate(() => pbpAiCacheGet(pbpReaderScrollKey(_pbpTrState.url, 'reading')));
    if (matches(entry?.result)) return entry?.result;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error('reading progress did not settle: ' + JSON.stringify(entry?.result));
}

// Use a new document and the reader's own debounced save. No synthetic
// scroll entry, second scroll controller or browser history navigation.
async function checkResume(page) {
  const params = { article: 'long', size: 220, opening: 'resume' };
  const identity = () => page.getAttribute('#preview-url', 'href');
  await readSample(page, 390, params);
  const url = await identity();
  await page.locator('body.tr-bilingual').waitFor();
  await page.evaluate(async () => {
    const st = _pbpTrState;
    const cached = await pbpTrCacheGet(st.url, st.target.code, st.modelKey, st.account);
    if (!st.work.every(w => cached?.blocks[w.hash])) throw new Error('missing cached translation');
    const target = pbpAiBlockEl(150).nextElementSibling;
    target.scrollIntoView({ block: 'start', behavior: 'instant' });
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
    const r = target.getBoundingClientRect();
    scrollBy({ top: r.top + r.height * .4, behavior: 'instant' });
  });
  const point = await waitForProgress(page, p => p?.n === 150 && p.side === 'tr' && Math.abs(p.frac - .4) < .02);
  // A fresh read and a different article length must not borrow or erase it.
  for (const other of [{ opening: 'fresh' }, { size: 200 }]) {
    await readSample(page, 390, { ...params, ...other });
    assert.notEqual(await identity(), url);
    assert.equal(await page.evaluate(() => scrollY), 0);
  }
  await readSample(page, 1180, { ...params, position: 'far', view: 'original', font: 'large' });
  assert.equal(await identity(), url);
  await page.locator('body.tr-bilingual').waitFor();
  assert.equal(await page.locator('#rendered-view .pb-tr').count(), 220);
  const distance = await page.evaluate(({ n, frac }) => {
    const r = pbpAiBlockEl(n).nextElementSibling.getBoundingClientRect();
    return r.height ? Math.abs(r.top + r.height * frac) : Infinity;
  }, point);
  assert.ok(distance < 2, 'reopened on the wrong line: ' + distance);

  // A view preference and a reading point have independent lifetimes.
  for (const [mode, side, n, key] of [['translated', 'tr', 92, 'Home'], ['original', 'orig', 127, 'End']]) {
    await page.keyboard.press('v');
    await page.waitForFunction(mode => _pbpTrState.mode === mode, mode);
    await page.evaluate(async ({ n, side }) => {
      await _pbpTrState.viewTransition?.finished;
      const orig = pbpAiBlockEl(n);
      pbpScrollArticleTarget(side === 'tr' ? orig.nextElementSibling : orig, { block: 'start' });
    }, { n, side });
    await page.waitForFunction(() => !pbpArticleJumpActive());
    await waitForProgress(page, p => p?.n === n && p.side === side);
    await page.goto('about:blank');
    await readSample(page, 390, params);
    assert.equal(await page.evaluate(() => _pbpTrState.mode), mode);
    const y = await page.evaluate(({ side, n }) => {
      const orig = pbpAiBlockEl(n);
      const rect = (side === 'tr' ? orig.nextElementSibling : orig).getBoundingClientRect();
      return rect.height ? Math.abs(rect.top) : Infinity;
    }, { side, n });
    assert.ok(y < 4, mode + ' missed saved block: ' + y);
    await page.keyboard.press(key);
    await waitForProgress(page, p => !p);
    await readSample(page, 390, params);
    assert.deepEqual(await page.evaluate(() => [scrollY, _pbpTrState.mode]), [0, mode]);
  }
}

function savedMode(page) {
  return page.evaluate(async () => (await pbpTrViewGet(_pbpTrState.url, _pbpTrState.account))?.mode);
}

// Pause a real cache hit between slices. The reader can still search and
// export a complete original, and a newer view choice must beat the saved one.
async function checkReplayInteraction(page) {
  await readSample(page, 1440, { article: 'long', size: 220, opening: 'resume' });
  await page.evaluate(() => pbpTrViewSet(_pbpTrState.url, { lang: _pbpTrState.target.code, mode: 'bilingual' }, _pbpTrState.account));
  const next = await page.context().newPage();
  try {
    watchReaderErrors(next);
    await next.emulateMedia({ reducedMotion: 'reduce' });
    await next.setViewportSize({ width: 1440, height: 900 });
    await next.addInitScript(() => {
      document.addEventListener('pbp:rendered', () => {
        const pause = window._pbpTrYieldReplay;
        window._pbpTrYieldReplay = () => {
          // Queue preparation also yields. Pause only after the first
          // cache hit, when the reader is holding an unpublished layer.
          if (!_pbpTrState?.replay) return pause();
          window._pbpTrYieldReplay = pause;
          return new Promise(resolve => { window.resumeReplay = resolve; });
        };
      }, { capture: true, once: true });
    });
    await next.goto(page.url());
    await next.waitForFunction(() => !!window.resumeReplay && !!_pbpHlState);
    assert.deepEqual(await next.evaluate(() => {
      const st = _pbpTrState;
      _pbpHlState.items = [19, 79, 179].map(n => ({
        id: 'tr-' + n, side: 'tr', n, lang: st.target.code, color: 1, quote: '第 ' + n + ' 站', note: 'Stop ' + n
      }));
      pbpHlRestore();
      const reanchor = window.pbpHlReanchorTr, render = window._pbpHlNotebookRender;
      window.replayDraws = 0;
      window.pbpHlReanchorTr = blocks => {
        window._pbpHlNotebookRender = () => { window.replayDraws++; render(); };
        try { reanchor(blocks); } finally { window._pbpHlNotebookRender = render; }
      };
      return [!!st.replay, st.mode, st.status, Object.keys(st.trMd).length,
        document.querySelectorAll('#rendered-view .pb-tr').length, _pbpHlState.items.some(it => !!pbpHlRangeOf(it.id))];
    }), [true, 'original', 'idle', 0, 0, false]);
    const original = readFileSync(await downloadReaderFile(next, 'html'), 'utf8');
    assert.ok(original.includes('The last ferry') && !original.includes('末班渡船'));
    await next.locator('#rendered-view').evaluate(el => el.focus({ preventScroll: true }));
    await next.keyboard.press('t');
    assert.deepEqual(await next.evaluate(() => [!!document.getElementById('tr-ask'), _pbpTrState.running]),
      [false, false], 'do not quote a paid translation while recovering existing blocks');
    await next.locator('#btn-translate').click();
    assert.equal(await next.evaluate(() => _pbpTrState.running), false);
    await next.locator('#rendered-view').evaluate(el => el.focus({ preventScroll: true }));
    await next.keyboard.press('v');
    await next.keyboard.press('v');
    await next.keyboard.press('/');
    await next.locator('#search-input').fill('第 179 站');
    const count = n => next.waitForFunction(n => {
      const counter = document.getElementById('search-count');
      return _pbpSearchState.query === '第 179 站' && !counter.hasAttribute('aria-busy') && counter.textContent === n + ' / ' + n;
    }, n);
    await count(0);
    await next.evaluate(() => window.resumeReplay());
    await next.locator('html[data-sample="long"] body.tr-only').waitFor();
    await count(1);
    assert.deepEqual(await next.evaluate(() => [
      _pbpTrState.status, document.querySelectorAll('#rendered-view .pb-tr').length,
      document.querySelector('#toc-list a[data-slug="crossing"]').textContent.trim(),
      [19, 79, 179].map(n => pbpHlRangeOf('tr-' + n)?.toString()), window.replayDraws,
      document.querySelectorAll('#rendered-view [data-pb-hl-mirror]').length,
      _echoBlockKeys().filter(k => k.startsWith('t')).length,
      window.pbpViewMarkdown().includes('末班渡船')
    ]), ['done', 220, '渡口', ['第 19 站', '第 79 站', '第 179 站'], 1, 3, 220, true]);
    await next.keyboard.press('Escape');
    const translated = readFileSync(await downloadReaderFile(next, 'html'), 'utf8');
    assert.ok(translated.includes('末班渡船') && !translated.includes('The last ferry'));
    assert.equal(await savedMode(next), 'translated');
    // The cycle ends where the provisional view started. The saved choice
    // still needs updating, even though no live class change is necessary.
    await next.reload();
    await next.waitForFunction(() => !!window.resumeReplay);
    await next.locator('#rendered-view').evaluate(el => el.focus({ preventScroll: true }));
    for (let i = 0; i < 3; i++) await next.keyboard.press('v');
    assert.equal(await savedMode(next), 'original', 'the choice must survive even if replay is interrupted');
    await next.evaluate(() => window.resumeReplay());
    await next.locator('html[data-sample="long"]').waitFor();
    assert.equal(await next.evaluate(() => _pbpTrState.mode), 'original');
    assert.equal(await savedMode(next), 'original');
  } finally { await next.close(); }
}

// Hold only the real reading-position lookup, long enough for cached
// translation preparation to finish. Once the user takes over, replay must
// follow the visible text without waiting for the obsolete read to finish.
async function checkDelayedPosition(page) {
  for (const action of ['restore', 'wheel', 'gap']) {
    await page.evaluate(async () => {
      const st = _pbpTrState;
      const point = { n: 159, side: 'tr', frac: .25, ts: Date.now() };
      await pbpAiCacheSet(pbpReaderScrollKey(st.url, 'reading'), point, point.ts);
      await pbpTrViewSet(st.url, { lang: st.target.code, mode: 'bilingual' }, st.account);
    });
    const next = await page.context().newPage();
    try {
      watchReaderErrors(next);
      await next.addInitScript(() => document.addEventListener('pbp:rendered', ({ detail }) => {
        const get = window.pbpAiCacheGet, prepare = window._pbpTrPrepareFill;
        window.pbpAiCacheGet = async (key, ...args) => {
          const result = await get(key, ...args);
          if (key === pbpReaderScrollKey(detail.url, 'reading') && result?.result?.n === 159) {
            await new Promise(resolve => { window.releasePosition = resolve; });
          }
          return result;
        };
        window._pbpTrPrepareFill = (st, w, ...args) => {
          if (st.replay && !window.firstReplayBlock) {
            window.firstReplayBlock = w.n;
            const rect = pbpAiBlockEl(w.n).getBoundingClientRect();
            window.firstVisible = rect.bottom > 0 && rect.top < 24;
          }
          return prepare(st, w, ...args);
        };
      }, { once: true, capture: true }));
      await next.goto(page.url());
      await next.waitForFunction(() => !!window.releasePosition && _pbpTrState?.work.length === 220);
      assert.equal(await next.evaluate(() => window.firstReplayBlock), undefined);
      if (action === 'wheel') {
        await next.mouse.move(640, 420);
        await next.mouse.wheel(0, 360);
      } else if (action === 'gap') {
        await next.evaluate(() => {
          const top = pbpAiBlockEl(6).getBoundingClientRect().top;
          scrollBy({ top: top - 7, behavior: 'instant' });
          const x = pbpAiBlockEl(6).getBoundingClientRect().left + 50;
          if (document.elementFromPoint(x, 1)?.closest('[data-pb]')) throw new Error('expected paragraph gap');
        });
      }
      if (action !== 'restore') await next.locator('body.tr-bilingual').waitFor({ timeout: 5000 });
      await next.evaluate(() => window.releasePosition());
      await next.locator('html[data-sample="long"] body.tr-bilingual').waitFor();
      const state = await next.evaluate(async () => {
        for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        const r = pbpAiBlockEl(159).nextElementSibling.getBoundingClientRect();
        return { first: window.firstReplayBlock, visible: window.firstVisible, distance: Math.abs(r.top + .25 * r.height), y: scrollY };
      });
      if (action === 'gap') assert.equal(state.first, 6);
      const ok = action === 'restore' ? state.first === 159 && state.distance < 4
        : state.visible && state.first > 1 && state.first < 159 && state.distance > 900 && state.y > 0;
      assert.ok(ok, JSON.stringify({ action, ...state }));
    } finally { await next.close(); }
  }
}

// On first layout a wide, original-only book ends above the saved line.
// Let the browser hit that limit before completing real cache playback.
async function checkLateResume(page) {
  const params = { article: 'book', opening: 'resume' };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await readSample(page, 390, params, 730);
  await page.locator('body.tr-only').waitFor();
  await page.keyboard.press('v');
  await page.keyboard.press('v');
  await page.locator('body.tr-bilingual').waitFor();
  await page.evaluate(async () => {
    const tr = pbpAiBlockEl(28).nextElementSibling;
    pbpScrollArticleTarget(tr, { block: 'start' });
    for (let i = 0; i < 16; i++) await new Promise(requestAnimationFrame);
    const r = tr.getBoundingClientRect();
    scrollBy({ top: r.top + .4 * r.height, behavior: 'instant' });
  });
  const saved = await waitForProgress(page, p => p?.n === 28 && p.side === 'tr' && Math.abs(p.frac - .4) < .04);
  await page.goto('about:blank');
  const next = await page.context().newPage();
  try {
    watchReaderErrors(next);
    await next.addInitScript(() => {
      document.addEventListener('pbp:rendered', () => {
        const get = window.pbpTrViewGet;
        window.pbpTrViewGet = async (...args) => {
          for (let i = 0; i < 15; i++) await new Promise(requestAnimationFrame);
          return get(...args);
        };
      }, { capture: true, once: true });
    });
    await readSample(next, 1440, params, 1040);
    const offset = await next.evaluate(p => {
      const r = pbpAiBlockEl(p.n).nextElementSibling.getBoundingClientRect();
      return r.height ? Math.abs(r.top + p.frac * r.height) : Infinity;
    }, saved);
    assert.ok(offset < 2, 'provisional end of book replaced the saved translation: ' + offset);
  } finally { await next.close(); }
}

async function checkPartialResume(page, total) {
  const half = Math.floor(total / 2);
  const params = { article: 'book', opening: 'resume' };
  const read = progress => readSample(page, 390, { ...params, progress });
  async function verify(filled, mode) {
    const state = await page.evaluate(async () => {
      const st = _pbpTrState;
      const cache = await pbpTrCacheGet(st.url, st.target.code, st.modelKey, st.account);
      return [st.mode, st.status, document.querySelectorAll('#rendered-view .pb-tr').length,
        st.work.filter(w => cache?.blocks[w.hash]).length, pbpAiBlockEl(st.work.at(-1).n).offsetHeight > 0];
    });
    assert.deepEqual(state, [mode, filled === total ? 'done' : 'partial', filled, filled, mode !== 'translated' || filled === half]);
  }
  await read('half');
  await verify(half, 'bilingual');
  await page.keyboard.press('v');
  await page.locator('body.tr-only').waitFor();
  // The class changes before the IndexedDB transaction commits. Navigating
  // during that transaction can abort it and reopen the previous choice.
  assert.equal(await savedMode(page), 'translated');
  await read('half');
  await verify(half, 'translated');
  await read('later');
  await verify(half, 'bilingual');
  await read('later');
  await verify(half, 'bilingual');
  await page.locator('html[data-filled="' + total + '"]').waitFor();
  await verify(total, 'bilingual');
  await read('later');
  await verify(total, 'bilingual');
  await read('none');
  assert.equal(await page.locator('.pb-tr').count(), 0);
  await read('half');
  await verify(half, 'translated');
}

async function checkReadingKeys(page) {
  const read = (width, params) => readSample(page, width, params);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const panel of ['ask', 'dict']) {
    await read(1180, { article: 'ferry', panel, position: 'middle' });
    const state = () => page.evaluate(() => ({
      y: scrollY, free: document.getElementById('ask-panel').getBoundingClientRect().top
    }));
    const start = await state();
    for (const [next, back] of [['PageDown', 'PageUp'], ['Space', 'Shift+Space']]) {
      await page.keyboard.press(next);
      const delta = (await state()).y - start.y;
      assert.ok(delta > start.free / 2 && delta < start.free, panel + ' ' + next + ' moved ' + delta);
      await page.keyboard.press(back);
      assert.ok(Math.abs((await state()).y - start.y) <= 1, panel + ' ' + back);
    }
    const input = page.locator(panel === 'ask' ? '#ask-input' : '#reader-dict-query');
    await input.focus();
    await page.keyboard.press('Space');
    assert.equal(await input.inputValue(), ' ');
    assert.equal((await state()).y, start.y);
  }
  // Match the visibility switch in md-video.js, without loading a player.
  assert.deepEqual(await page.evaluate(() => {
    document.body.classList.add('video-mode');
    const view = document.getElementById('rendered-view');
    return [false, true].map(hidden => {
      view.hidden = hidden;
      const key = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
      document.body.dispatchEvent(key);
      return key.defaultPrevented;
    });
  }), [true, false], 'page the video article, leave timeline controls alone');

  await read(390, { article: 'long', view: 'translated', progress: 'full', panel: 'dict' });
  await page.keyboard.press('/');
  await page.locator('#search-input').fill('第 179 站');
  await page.waitForFunction(() => document.getElementById('search-count').textContent === '1 / 1');
  const hit = await page.evaluate(async () => {
    for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
    const r = CSS.highlights.get('pbp-search-current').values().next().value.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, bar: document.getElementById('search-pop').getBoundingClientRect().bottom,
      sheet: document.getElementById('ask-panel').getBoundingClientRect().top };
  });
  assert.ok(hit.top >= hit.bar && hit.bottom <= hit.sheet && hit.bottom > hit.top, JSON.stringify(hit));

  await read(1440, { article: 'ferry', position: 'middle' });
  await page.click('#rail-zen-btn');
  await page.locator('#rendered-view:focus').waitFor();
  await page.waitForFunction(() => {
    const bar = document.getElementById('zen-bar');
    return bar.classList.contains('faded') && Number(getComputedStyle(bar).opacity) <= .06;
  });
  const y = await page.evaluate(() => scrollY);
  await page.keyboard.press('Space');
  await page.waitForFunction(start => scrollY > start + innerHeight / 2, y);
  await page.locator('body.zen').waitFor();
  await page.keyboard.press('z');
  for (const reducedMotion of ['reduce', 'no-preference']) {
    await page.emulateMedia({ reducedMotion });
    await page.locator('#rail-zen-btn').waitFor();
    await page.locator('#rail-zen-btn').press('Enter');
    await page.locator('#zen-exit-btn:focus').waitFor();
    await page.keyboard.press('Space');
    await page.locator('#rail-zen-btn:focus').waitFor();
  }
}

let browser;
try {
  browser = await chromium.launch({ headless: true, env });
  const context = await browser.newContext({ offline: true, viewport: { width: 1440, height: 920 } });
  context.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  watchReaderErrors(page);
  await readSample(page, 1440, { article: 'gauge' });
  const article = await page.evaluate(() => {
    const url = document.getElementById('preview-url').href;
    return { ...articles.gauge, url, baseUrl: url, source: 'local', contentHtml: '', tokens: 0, tags: [] };
  });
  const offline = { original: await gaugeDownloads(page) };
  assert.ok(await page.evaluate(async () => {
    const results = await Promise.allSettled([
      fetch(chrome.runtime.getURL('manifest.json')),
      fetch('https://reading.invalid/vendor/hljs-github.min.css'),
      fetch(chrome.runtime.getURL('vendor/hljs-github.min.css'), { method: 'POST' })
    ]);
    return results.every(result => result.status === 'rejected');
  }), 'the sample must only serve bundled styles over GET');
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
  const examples = page.locator('#examples');
  assert.equal(await page.locator('nav button').count(), 6);
  assert.deepEqual(await examples.locator('option:enabled').evaluateAll(opts => opts.map(o => o.value)),
    ['links', 'list', 'nestedPlot', 'nestedCode', 'project']);
  await examples.selectOption('project');
  await select('view', 'bilingual');
  await page.click('button.primary');
  await ready('project');
  await view.locator('.pb-tr p').filter({ hasText: '由渡船船员维护。' }).waitFor();
  await page.click('.tools button:first-child');
  await page.waitForFunction(() => !document.querySelector('iframe').hasAttribute('src'));
  await examples.selectOption('nestedCode');
  await select('view', 'translated');
  await page.click('button.primary');
  await ready('nestedCode');
  await view.locator('.pb-tr ol pre code.hljs').waitFor();
  await view.locator('.pb-tr blockquote figure.pb-mermaid img').waitFor();
  await open('ferry', { font: 'serif', position: 'middle' });
  assert.equal(await examples.inputValue(), '');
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
  assert.equal(await view.evaluate(el => _pbpTrHideForView(el, 'ko')), false,
    'Korean is only one of seven passages, so a Korean reader still needs Translate');
  for (const lang of ['zh-Hans', 'zh-Hant', 'ja', 'ko', 'fr', 'de', 'ar']) {
    assert.ok(await view.locator('p[lang="' + lang + '"]').count(), lang);
  }
  assert.equal(await view.locator('p[lang="ar"]').first().evaluate(p => getComputedStyle(p).direction), 'rtl');
  assert.ok(await view.evaluate(el => el.ownerDocument.documentElement.scrollWidth <= 390));
  await open('letters', { lang: 'ar' });
  assert.equal(await view.getAttribute('dir'), 'rtl');
  assert.equal(await view.getAttribute('lang'), 'ar');
  assert.equal(await view.locator('bdi').textContent(), 'R-27');

  await open('gauge', { panel: 'dict', theme: 'platinum-dark', progress: 'none' });
  await inside('html[data-reader-theme="platinum"]').waitFor();
  await inside('#ask-panel[data-view="dict"]').waitFor();
  await view.locator('figure.pb-mermaid img').waitFor({ state: 'attached' });
  await view.locator('.katex-display').waitFor({ state: 'attached' });
  await view.locator('pre code.hljs').waitFor({ state: 'attached' });
  assert.equal(await view.locator('table tbody tr').count(), 6);
  assert.ok(await view.locator('img').first().evaluate(async img => { await img.decode(); return img.naturalWidth > 1000; }));
  assert.equal(await view.locator('a[href^="#fnref:"]').count(), 2);

  await width('100%');
  await open('long', { size: '220', progress: 'full', view: 'translated', panel: 'closed', theme: 'light' });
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
  await open('book', { opening: 'resume' });
  await inside('body.tr-bilingual').waitFor();
  const book = await inside('#preview-url').getAttribute('href');
  const link = new URL(await page.locator('.launch a').getAttribute('href'), pathToFileURL(index));
  assert.equal(link.searchParams.get('opening'), 'resume');
  for (const key of ['view', 'position', 'size']) assert.ok(!link.searchParams.has(key), key);
  assert.equal(link.searchParams.get('progress'), 'full');
  // Return to the picker as soon as scrolling stops, before the 600 ms
  // fallback. The iframe may already be hidden when pagehide is delivered.
  await view.evaluate(async () => {
    const orig = pbpAiBlockEl(12);
    pbpScrollArticleTarget(orig, { block: 'start' });
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
    const r = orig.getBoundingClientRect();
    scrollBy({ top: r.top + .35 * r.height, behavior: 'instant' });
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
  });
  await open('book');
  assert.ok(await view.evaluate(async () => {
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame);
    const point = pbpReaderCaptureAnchor(pbpAiBlocks());
    return point?.n === 12 && point.side === 'orig' && Math.abs(point.frac - .35) < .04;
  }), 'quick reopen must return to the original side');
  await inside('[data-tr-mode="translated"]').click();
  await inside('body.tr-only').waitFor();
  await open('ferry');
  assert.equal(await page.locator('select[name="opening"]').isEnabled(), false);
  await open('book');
  assert.equal(await inside('#preview-url').getAttribute('href'), book);
  await inside('body.tr-only').waitFor();
  try {
    await checkLateResume(page);
    await checkResume(page);
    await checkReplayInteraction(page);
    await checkDelayedPosition(page);
    await checkPartialResume(page, count);
  } finally { await page.emulateMedia({ reducedMotion: null }); }
  await checkGaugeTranslation(page, offline);
  await checkForum(page);
  await checkTableScroll(page);
  await checkPrintedCode(page);
  await checkReadingMarks(page);
  await checkSelectionCard(page);
  await checkLinkedNotes(page);
  await checkInlineImages(page);
  await checkProject(page);
  await checkFigureCaptions(page);
  await checkNarrowLists(page);
  await checkBilingualPairs(page);
  await checkNestedContent(page);
  await checkMathAndMarkers(page);
  await checkReadingKeys(page);
  await checkTocFollow(page);
  await checkViewportResize(page);
  await checkReadingCounters(page);
  await checkBilingualSwitch(page);
  await checkFirstSwitchPaint(page);
  await checkTranslatedReopen(page);
  await checkLateTranslation(page);
  await browser.close();
  browser = null;
  await checkExtensionDownloads(article, offline);
  assert.deepEqual(errors, []);
  console.log('[reader-samples] PASS: offline and unpacked extension HTML and EPUB downloads');
  console.log('[reader-samples] PASS: six articles, seven language runs, threaded replies, partial and delayed replay, math, wide tables, translated code, diagram zoom, cold jump, reopen, paging, search, TOC and zen');
} finally {
  try { await browser?.close(); } finally { cleanupKit(); }
}
