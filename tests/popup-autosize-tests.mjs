// Chrome sizes an action popup itself. A popup.html tab (even at the same DPR)
// cannot catch a scrollbar-sized reservation left behind by that negotiation.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isolatedFontconfigEnv } from '../scripts/ci-fonts-env.mjs';
import { guardProfile, runQaChild, startQa, withIsolatedDisplay } from '../scripts/qa-session.mjs';
import { createPinboardMock, PINBOARD_MOCK_ROOT } from './bookmark-live-pinboard-mock.mjs';

// The standard 1280x1024 Xvfb screen clips a real DPR 2 popup to ~420 DIP.
// Use a larger display for this test alone, including under verify's Xvfb.
if (process.platform === 'linux' && process.env.PBP_REAL_DISPLAY !== '1' && !process.argv.includes('--large-display')) {
  const launch = withIsolatedDisplay(process.execPath, [fileURLToPath(import.meta.url), '--large-display']);
  launch.args.unshift('-s', '-screen 0 2560x1800x24');
  const result = await runQaChild(launch.command, launch.args, launch.options);
  if (result.error) throw new Error(result.error);
  process.exit(result.code ?? 1);
}
const report = startQa('popup-autosize');
const root = resolve(import.meta.dirname, '..');
const { chromium } = createRequire(join(root, '.qa-scan/package.json'))('playwright');
const env = isolatedFontconfigEnv('popup-autosize')?.env;
const article = 'https://example.test/question/123456789012345678';
const token = 'qa:' + '0'.repeat(40);
const samples = [];

// Read the real popup from a background extension tab, without changing focus
// or injecting any CSS. Wait for the expected content, fonts and native resize.
async function measure(observer, state) {
  let previous;
  let since;
  for (let i = 0; i < 100; i++) {
    const rect = await observer.evaluate(({ url, unsupported, footer, stage, draft, empty, counts, recent }) => {
      const [win] = chrome.extension.getViews({ type: 'popup' });
      const doc = win?.document;
      if (doc?.readyState !== 'complete' || doc.fonts.status !== 'loaded') return null;
      const el = selector => doc.querySelector(selector);
      const visible = selector => !!el(selector)?.offsetHeight;
      if (unsupported) {
        if (!visible('#main-section.unsupported-url #url-warning') || !el('#submit-btn').disabled) return null;
      } else if (el('#url-input').value !== url || el('#submit-btn').disabled) return null;
      if (draft && !visible('#status-msg button.action-link')) return null;

      const strip = el('.quick-actions');
      if (empty ? visible('.quick-row') || visible('.quick-links') :
          !visible('#ocr-import-btn') || !visible('#save-tabset-btn')) return null;
      if (visible('#offline-queue-bar') !== (footer === 'queue') ||
          visible('#batch-progress') !== (footer === 'batch')) return null;
      if (counts && !el('#batch-progress-text').textContent.trim().startsWith(counts)) return null;
      if (recent && (!visible('#recent-bookmarks a') || el('#recent-bookmarks button') ||
          el('#recent-bookmarks a').href !== 'https://example.test/recent')) return null;
      if (!recent && visible('#recent-bookmarks')) return null;
      const anchor = el(footer === 'recent' ? '#recent-bookmarks a' : footer === 'buttons' ? '#ocr-import-btn' : footer === 'queue' ? '#offline-queue-bar' :
        footer === 'batch' ? '.batch-progress-wrap' : stage === 'dismissed' ? '#status-msg' :
        unsupported ? '#url-warning' : '#submit-btn');
      if (!anchor.offsetHeight) return null;

      const root = doc.documentElement;
      const last = anchor.getBoundingClientRect();
      const maxScroll = root.scrollHeight - root.clientHeight;
      if (stage === 'scrolled') {
        if (maxScroll < 2) return null;
        if (Math.abs(win.scrollY - maxScroll) > 1) {
          win.scrollTo({ top: root.scrollHeight, behavior: 'instant' });
          return null;
        }
      }
      const body = doc.body.getBoundingClientRect();
      return {
        dpr: win.devicePixelRatio, zoom: Number(win.getComputedStyle(doc.body).zoom),
        focus: doc.activeElement?.id,
        theme: root.dataset.theme, locale: root.lang, width: win.innerWidth, height: win.innerHeight,
        clientWidth: root.clientWidth, clientHeight: root.clientHeight, scrollWidth: root.scrollWidth,
        scrollY: win.scrollY, maxScroll, stripHeight: strip.getBoundingClientRect().height,
        topGap: unsupported && (footer === 'buttons' || footer === 'recent' || (footer === 'batch' && stage !== 'finished'))
          ? (footer === 'buttons' ? el('.quick-links').getBoundingClientRect() :
            footer === 'recent' ? el('#recent-bookmarks').getBoundingClientRect() : last).top -
            el('#url-warning').getBoundingClientRect().bottom : null,
        bodyWidth: body.width, bodyBottom: body.bottom, gap: win.innerHeight - last.bottom,
        extraBottom: win.innerHeight - body.bottom, extraRight: win.innerWidth - body.right,
      };
    }, { url: article, ...state });
    const signature = JSON.stringify(rect);
    if (rect && signature === previous && performance.now() - since >= 200) return rect;
    if (signature !== previous) since = performance.now();
    previous = signature;
    await delay(50);
  }
  throw new Error('Unstable or missing action popup: ' + JSON.stringify(state) + ' ' + previous);
}

// Only the inner face should be painted. A centred button alone doesn't
// catch the label margin on a lone SVG, or a bevel covering the hit target.
async function measureBatch(observer, expected) {
  return observer.evaluate(p => {
    const [win] = chrome.extension.getViews({ type: 'popup' });
    const doc = win.document;
    const el = s => doc.querySelector(s);
    const bar = el('#batch-progress');
    const button = el('#batch-cancel-btn');
    const label = el('#batch-progress-text');
    const detail = el('#batch-progress-detail');
    const css = e => win.getComputedStyle(e);
    const box = e => e.getBoundingClientRect();
    const track = box(bar);
    const hit = box(button);
    const face = box(button.querySelector('.btn-ic'));
    const svg = box(button.querySelector('svg'));
    const zoom = Number(css(doc.body).zoom);
    const cx = b => b.left + b.width / 2;
    const cy = b => b.top + b.height / 2;
    const expectedDetail = [
      p.queued && win.t('offlineQueued', String(p.queued)),
      p.resumeCount && win.t('batchResumed', String(p.resumeCount), '2'),
    ].filter(Boolean);
    const hasDetail = !!detail?.offsetHeight;
    const notice = detail && box(detail);
    const group = box(el('.batch-progress-wrap'));
    const fits = e => e.scrollHeight <= e.clientHeight + 1 && e.scrollWidth <= e.clientWidth + 1;
    const buttonStyle = css(button);
    return {
      track: track.height / zoom, face: face.width / zoom, hit: Math.min(hit.width, hit.height) / zoom,
      separation: (hit.left - track.right) / zoom,
      centerError: Math.max(Math.abs(cy(track) - cy(hit)), Math.abs(cy(hit) - cy(face)),
        Math.abs(cx(hit) - cx(face)), Math.abs(cx(face) - cx(svg)), Math.abs(cy(face) - cy(svg))) / zoom,
      faceError: Math.max(Math.abs(face.height - track.height), Math.abs(face.width - face.height)) / zoom,
      clearTarget: buttonStyle.backgroundColor === 'rgba(0, 0, 0, 0)' && buttonStyle.backgroundImage === 'none' &&
        buttonStyle.boxShadow === 'none' && !parseFloat(buttonStyle.borderWidth),
      visibleIcon: svg.width > 0 && svg.height > 0 && css(button).visibility === 'visible',
      separateControl: !bar.contains(button) && !!button.title && !!button.getAttribute('aria-label'),
      fullTrack: Math.abs(group.right - track.right) < 1,
      fill: box(el('#batch-progress-fill')).width / (bar.clientWidth * zoom),
      independentMotion: [bar, button].some(e => css(e).animationName !== 'none'),
      value: Number(bar.getAttribute('aria-valuenow')),
      countsFit: fits(label) && label.textContent.trim().startsWith(p.i + '/' + p.total),
      detailFits: hasDetail === !!expectedDetail.length && (!hasDetail || (
        expectedDetail.every(s => detail.textContent.includes(s)) && fits(detail) &&
        notice.top >= Math.max(track.bottom, hit.bottom) && notice.bottom <= group.bottom + 1 &&
        notice.left >= group.left - 1 && notice.right <= group.right + 1)),
      disabled: button.disabled, done: !!p.done, pct: Math.round(100 * p.i / p.total),
    };
  }, expected);
}

function batchFits(b, stage) {
  if (!b.countsFit || !b.detailFits || b.independentMotion || b.value !== b.pct ||
      Math.abs(b.fill - b.pct / 100) > 0.01) return false;
  if (b.done) return b.fullTrack && b.hit === 0 && !b.visibleIcon;
  return b.hit >= 23.95 && b.track >= 14 && b.face <= 18 && b.faceError <= 0.1 &&
    Math.abs(b.separation - 8) <= 0.1 && b.centerError <= 0.5 && b.clearTarget && b.visibleIcon &&
    b.separateControl && b.disabled === (stage === 'stopping');
}

async function editNotes(observer, value) {
  await observer.evaluate(text => {
    const [win] = chrome.extension.getViews({ type: 'popup' });
    const notes = win.document.querySelector('#description-input');
    notes.focus();
    notes.value = text;
    notes.dispatchEvent(new win.Event('input', { bubbles: true }));
  }, value);
}

async function run(dpr, zoom, recentOnly = false) {
  const profile = mkdtempSync(join(tmpdir(), 'pbp-popup-autosize-'));
  const cleanup = guardProfile(profile);
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      headless: false, viewport: null, locale: 'en-US', env,
      args: ['--disable-extensions-except=' + root, '--load-extension=' + root,
        '--force-device-scale-factor=' + dpr, '--window-size=1152,850', '--disable-gpu',
        '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    const mock = createPinboardMock({ token });
    await context.route(/^https?:/, async route => {
      const url = route.request().url();
      if (url === article) return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<title>' + '弹窗尺寸测试'.repeat(20) + '</title><p>Example article</p>' });
      if (url.startsWith(PINBOARD_MOCK_ROOT + 'posts/recent?')) {
        return route.fulfill({ json: { user: 'qa', date: '2026-01-01T00:00:00Z',
          posts: [{ href: 'https://example.test/recent', description: 'Read this again', extended: '',
            tags: 'reading', time: '2026-01-01T00:00:00Z', shared: 'no', toread: 'no' }] } });
      }
      if (url.startsWith(PINBOARD_MOCK_ROOT)) return route.fulfill(await mock.transport(url));
      return route.abort('blockedbyclient');
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 8000 });
    await worker.evaluate(async secret => {
      await primeSettings();
      await chrome.storage.local.set({
        optSyncEnabled: false, syncApiKeys: false, pinboardToken: obfuscateKey(secret),
        optLang: 'en', optTheme: 'dark', optPopupFollowTheme: true,
        aiProvider: 'deepseek', deepseekApiKey: obfuscateKey('mock-key'), optAiAutoTags: false,
        optShowAiTags: true, optShowAiSummary: true, optShowSearch: false, optShowSuggestTags: true,
        optShowQuickLinks: true, optShowQuickRow: true, optShowRecent: false,
      });
    }, token);
    const observer = await context.newPage();
    await observer.goto(new URL('manifest.json', worker.url()).href);
    const page = await context.newPage();
    await page.goto(article);
    const blank = await context.newPage();
    const popup = async ({ width = 720, preset = 'platinum', unsupported = false, empty = false,
      recent = false, open = 1, draft = false, lang = 'en', scheme = 'dark' }, exercise) => {
      await worker.evaluate(settings => chrome.storage.local.set(settings), {
        popupWidth: width, themePresetKey: preset, optLang: lang, optTheme: scheme,
        optShowQuickLinks: !empty, optShowQuickRow: !empty, optShowRecent: recent,
      });
      await (unsupported ? blank : page).bringToFront();
      await worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        await chrome.action.openPopup({ windowId: tab.windowId });
      });
      const record = async (stage, footer = recent ? 'recent' : empty ? 'empty' : 'buttons', batch) => {
        const state = { setting: width, open, unsupported, recent, draft, stage, footer, empty, lang };
        const rect = await measure(observer, { ...state, counts: batch && batch.i + '/' + batch.total });
        if (batch) rect.batch = await measureBatch(observer, batch);
        const sample = { ...state, ...rect };
        samples.push(sample);
        assert.equal(rect.dpr, dpr);
        assert.equal(rect.locale, lang === 'zh_CN' ? 'zh-Hans' : lang);
        assert.equal(rect.zoom, zoom);
        assert.equal(rect.theme, preset === 'platinum' ? 'platinum-' + scheme : preset);
        return sample;
      };
      const opening = await record('open');
      if (exercise) await exercise(record, opening);
      await observer.evaluate(() => chrome.extension.getViews({ type: 'popup' })[0].close());
      await observer.waitForFunction(() => !chrome.extension.getViews({ type: 'popup' }).length,
        null, { polling: 50, timeout: 4000 });
    };

    // A closed popup can leave reads in the shared worker queue (3.1 s per
    // reservation). Exercise recent bookmarks in a fresh profile so this also
    // preserves the first web open in the regular matrix.
    if (recentOnly) return await popup({ unsupported: true, empty: true, preset: 'gruvbox-dark', recent: true });

    // Exercise the extension's storage listener, not a popup.html tab or a
    // CSS fixture. Verify both the clickable target and the cancellation write.
    const runBatch = async (record, { cancel = false, finish = false } = {}) => {
      const update = async (stage, p) => {
        await worker.evaluate(async progress => {
          const { account } = await getCurrentBookmarkAuth();
          await chrome.storage.local.set({ batch_progress: {
            account, ts: Date.now(), runId: 'layout-run', running: !progress.done, ...progress,
          } });
        }, p);
        return record(stage, 'batch', p);
      };
      await update('running', { total: 2, i: 1, saved: 1 });
      if (finish || cancel) {
        await update('resumed', { total: 50, i: 25, saved: 24, queued: 1, aiFailed: 1, resumeCount: 1 });
        const nearEnd = { total: 50, i: 49, saved: 49 };
        const near = await update('near-end', nearEnd);
        // Keep focus on cancel through either activation or natural completion.
        // The ring should follow the face, clear of the outer hit area.
        near.focusFits = await observer.evaluate(() => {
          const [win] = chrome.extension.getViews({ type: 'popup' });
          const btn = win.document.querySelector('#batch-cancel-btn');
          btn.focus();
          const css = win.getComputedStyle(btn);
          const gap = (btn.offsetWidth - btn.querySelector('.btn-ic').offsetWidth) / 2 + parseFloat(css.outlineOffset);
          return btn.matches(':focus-visible') && css.outlineStyle !== 'none' && gap >= 0 && gap <= 2;
        });
        if (cancel) {
          await observer.evaluate(() => {
            const [win] = chrome.extension.getViews({ type: 'popup' });
            const doc = win.document;
            const btn = doc.querySelector('#batch-cancel-btn');
            const r = btn.getBoundingClientRect();
            // The transparent pad outside the 16px face must be usable too.
            const target = doc.elementFromPoint(r.left + 1, r.top + r.height / 2);
            if (!btn.contains(target)) throw Error('Batch cancel hit target is obstructed');
            target.click();
          });
          await record('stopping', 'batch', nearEnd);
          assert.equal(await worker.evaluate(async () =>
            (await chrome.storage.local.get('batch_cancel_requested')).batch_cancel_requested?.runId), 'layout-run');
        }
        await update('finished', cancel ? { ...nearEnd, done: true, error: 'cancelled' }
          : { total: 50, i: 50, saved: 50, done: true });
        await record('dismissed');
      }
      await worker.evaluate(() => chrome.storage.local.remove(['batch_progress', 'batch_cancel_requested']));
    };

    // Keep both opens of the original short-form matrix, before creating any draft.
    const cases = [[720, 'gruvbox-dark'], [550, 'gruvbox-dark']];
    if (dpr === 1.5) cases.push([720, 'platinum']);
    for (const [width, preset] of cases) {
      for (const open of [1, 2]) await popup({ width, preset, open });
    }
    if (dpr === 1.5) {
      await popup({ empty: true }, async (_, opening) => {
        // Use both production feedback builders. No AI request is needed.
        opening.feedbackGaps = await observer.evaluate(() => {
          const [win] = chrome.extension.getViews({ type: 'popup' });
          win.showAIError('tags', { code: 'invalid_response', message: 'Example' });
          win.showFeedback({ variant: 'error', title: 'Example', message: 'Example' });
          const zoom = Number(win.getComputedStyle(win.document.body).zoom);
          return [...win.document.querySelectorAll('.feedback-card')].filter(c => c.offsetHeight).map(card => {
            const icon = card.querySelector('.fc-icon svg').getBoundingClientRect();
            return (card.querySelector('.fc-body').getBoundingClientRect().left - icon.right) / zoom;
          });
        });
      });
      const special = { unsupported: true, empty: true };
      await popup({ ...special, preset: 'gruvbox-dark' });
      for (const preset of ['platinum', 'gruvbox-dark']) {
        await popup({ width: 420, empty: true, preset }, async (_, opening) => {
          opening.tagsFit = await observer.evaluate(async () => {
            const [win] = chrome.extension.getViews({ type: 'popup' });
            const doc = win.document, input = doc.getElementById('tags-input');
            const existing = 'bookmark-' + 'english'.repeat(13);
            win.applyTagData({ [existing]: 171 });
            input.focus();
            async function type(value) {
              input.value = value;
              input.dispatchEvent(new win.Event('input', { bubbles: true }));
              await new Promise(resolve => win.requestAnimationFrame(resolve));
            }
            async function fits(query, expected) {
              await type(query);
              const item = doc.querySelector('.ac-item');
              const name = item.querySelector('.tag-text');
              const icon = item.querySelector('.ac-new-icon');
              const count = item.querySelector('.ac-count');
              const zoom = Number(win.getComputedStyle(doc.body).zoom);
              if (!name || name.textContent !== expected || name.title !== expected ||
                  item.scrollWidth > item.clientWidth + 1 || doc.documentElement.scrollWidth > win.innerWidth + 1) return false;
              if (count) return expected === existing && count.textContent === '(171)' &&
                count.getBoundingClientRect().right <= item.getBoundingClientRect().right;
              const gap = (name.getBoundingClientRect().left - icon.getBoundingClientRect().right) / zoom;
              return expected !== existing && gap >= 1 && gap <= 6;
            }
            const long = 'new' + 'a'.repeat(200);
            const result = [await fits('read', 'read'), await fits(long, long), await fits('book', existing)];
            input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            result.push(doc.querySelector('#tags-display .tag-text')?.textContent === existing);
            // Tag input is real draft input. Keep the next opening a clean form.
            if (!await win.pbpDiscardPopupDraft()) throw Error('Tag fixture left a draft behind');
            return result;
          });
        });
        await popup({ unsupported: true, preset }, async (_, opening) => {
          opening.feedbackInsets = await observer.evaluate(() => {
            const [win] = chrome.extension.getViews({ type: 'popup' });
            const doc = win.document;
            win.showStatus('status-msg', 'Example', 'success');
            const { element: card } = win.showFeedback({ variant: 'warning', message: 'Example' });
            const form = doc.querySelector('.form-body'), zoom = Number(win.getComputedStyle(doc.body).zoom);
            return [parseFloat(win.getComputedStyle(doc.getElementById('status-msg')).paddingInlineStart),
              (card.getBoundingClientRect().left - form.getBoundingClientRect().left) / zoom];
          });
        });
        await popup({ ...special, preset }, async record => {
          // Both updates arrive after the static controls have been switched off.
          // Exercise the real queue and batch listeners, including the nested progress bar.
          await worker.evaluate(async () => {
            const { account } = await getCurrentBookmarkAuth();
            await chrome.storage.local.set({ offlineQueue: [{
              queueId: 'popup-layout', account, queuedAt: Date.now(), mode: 'merge',
              url: 'https://example.test/queued', title: 'Queued', notes: '', tags: '', private: true, toread: false,
            }] });
          });
          await record('queued', 'queue');
          await worker.evaluate(() => chrome.storage.local.set({ offlineQueue: [] }));
          await record('cleared');
          await runBatch(record);
        });
      }
      await popup({ preset: 'platinum' }, record => runBatch(record, { cancel: true }));
      await popup({ ...special, width: 420, lang: 'de' }, record => runBatch(record, { cancel: true }));
      await popup({ ...special, width: 420, lang: 'zh_CN', preset: 'gruvbox-dark' },
        record => runBatch(record, { finish: true }));
    } else {
      for (const preset of ['platinum', 'gruvbox-dark']) {
        await popup({ width: 420, empty: true, unsupported: true, preset, scheme: dpr === 1 ? 'light' : 'dark' },
          record => runBatch(record));
      }
    }
    if (dpr > 1) {
      // At 2x, restoring a short draft puts the form just under the height cap.
      // Clearing long notes used to leave the popup stuck 18px taller and 7px wider.
      const size = { width: dpr === 2 ? 650 : 720 };
      await popup(size, async record => {
        await editNotes(observer, 'Short draft');
        await record('seeded');
      });
      for (const preset of dpr === 2 ? ['platinum'] : ['platinum', 'gruvbox-dark']) {
        const restored = { ...size, preset, draft: true };
        await popup({ ...restored, open: 2 }, async record => {
          await editNotes(observer, 'One line of notes.\n'.repeat(25));
          await record('scrolled');
          await editNotes(observer, '');
          await record('shortened');
        });
        await popup({ ...restored, open: 3 });
      }
    }
  } finally {
    try { await context?.close(); } finally { cleanup(); }
  }
}

await run(1.5, 1.12, true);
for (const [dpr, zoom] of [[1.5, 1.12], [2, 1.22], [1, 1]]) await run(dpr, zoom);
writeFileSync(join(report, env ? 'popup-autosize-ci.json' : 'popup-autosize.json'), JSON.stringify(samples, null, 2) + '\n');
// Only vertical scrolling may consume width. Never accept a phantom horizontal
// scrollbar, or leave the extra width in place once the content shrinks.
function fits(s) {
  const near = (a, b = 0) => Math.abs(a - b) <= 1.5;
  const scrolled = s.stage === 'scrolled';
  const width = Math.min(s.setting * s.zoom, 799);
  const inset = 8 * s.zoom;
  if (!near(s.extraBottom) || !near(s.height, s.clientHeight) || s.scrollWidth > s.clientWidth + 1) return false;
  if (scrolled) {
    if (s.scrollY <= 0 || !near(s.scrollY, s.maxScroll) || s.height !== 600 ||
        !near(s.extraRight, s.width - s.clientWidth) || !near(s.bodyWidth, s.clientWidth)) return false;
  } else if (s.maxScroll > 1 || !near(s.extraRight) || !near(s.bodyWidth, width)) return false;
  if (s.feedbackGaps && (s.feedbackGaps.length !== 2 || !s.feedbackGaps.every(gap => near(gap, 8)))) return false;
  if (s.tagsFit && !s.tagsFit.every(Boolean)) return false;
  if (s.feedbackInsets && !s.feedbackInsets.every(inset => near(inset, 12))) return false;
  if (s.stage === 'near-end' && !s.focusFits) return false;
  if ((s.stage === 'stopping' || s.stage === 'finished') && s.focus !== 'batch-progress') return false;
  if (s.stage === 'dismissed' && !s.empty && s.focus !== 'batch-bookmark-btn') return false;
  if (s.footer === 'empty' && s.stripHeight !== 0) return false;
  if (s.topGap !== null && !near(s.topGap, inset)) return false;
  if (s.footer === 'queue') return s.stripHeight > 0 && near(s.gap);
  if (s.footer === 'batch' && !batchFits(s.batch, s.stage)) return false;
  return near(s.gap, s.unsupported && s.footer === 'empty' ? 0 : inset);
}

const failures = samples.filter(s => !fits(s));
console.log(`Action popup: ${samples.length} measurements, ${failures.length} failures`);
assert.equal(failures.length, 0, 'Unexpected action popup bounds or footer spacing: ' + JSON.stringify(failures[0]));
