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
    const rect = await observer.evaluate(({ url, unsupported, footer, stage, draft }) => {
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
      if (footer === 'buttons') {
        if (!visible('#ocr-import-btn') || !el('#save-tabset-btn').offsetWidth) return null;
      } else if (visible('.quick-row') || visible('.quick-links') ||
                 visible('#offline-queue-bar') !== (footer === 'queue') ||
                 visible('#batch-progress') !== (footer === 'batch')) return null;
      const anchor = el(footer === 'buttons' ? '#ocr-import-btn' : footer === 'queue' ? '#offline-queue-bar' :
        footer === 'batch' ? '#batch-progress' : unsupported ? '#url-warning' : '#submit-btn');
      if (!anchor.offsetHeight) return null;

      const root = doc.documentElement;
      const last = anchor.getBoundingClientRect();
      const cancel = el('#batch-cancel-btn').getBoundingClientRect();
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
        theme: root.dataset.theme, width: win.innerWidth, height: win.innerHeight,
        clientWidth: root.clientWidth, clientHeight: root.clientHeight, scrollWidth: root.scrollWidth,
        scrollY: win.scrollY, maxScroll, stripHeight: strip.getBoundingClientRect().height,
        topGap: unsupported && footer === 'buttons'
          ? el('.quick-links').getBoundingClientRect().top - el('#url-warning').getBoundingClientRect().bottom : null,
        cancelOffset: footer === 'batch' ? (cancel.top + cancel.bottom - last.top - last.bottom) / 2 : null,
        cancelClearance: footer === 'batch' ? Math.min(cancel.top - el('#url-warning').getBoundingClientRect().bottom,
          win.innerHeight - cancel.bottom) : null,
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

async function editNotes(observer, value) {
  await observer.evaluate(text => {
    const [win] = chrome.extension.getViews({ type: 'popup' });
    const notes = win.document.querySelector('#description-input');
    notes.focus();
    notes.value = text;
    notes.dispatchEvent(new win.Event('input', { bubbles: true }));
  }, value);
}

async function run(dpr, zoom) {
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
      recent = false, open = 1, draft = false }, exercise) => {
      await worker.evaluate(settings => chrome.storage.local.set(settings), {
        popupWidth: width, themePresetKey: preset, optShowQuickLinks: !empty, optShowQuickRow: !empty, optShowRecent: recent,
      });
      await (unsupported ? blank : page).bringToFront();
      await worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        await chrome.action.openPopup({ windowId: tab.windowId });
      });
      const record = async (stage, footer = empty ? 'empty' : 'buttons') => {
        const state = { setting: width, open, unsupported, recent, draft, stage, footer };
        const rect = await measure(observer, state);
        samples.push({ ...state, ...rect });
        assert.equal(rect.dpr, dpr);
        assert.equal(rect.zoom, zoom);
        assert.equal(rect.theme, preset === 'platinum' ? 'platinum-dark' : preset);
      };
      await record('open');
      if (exercise) await exercise(record);
      await observer.evaluate(() => chrome.extension.getViews({ type: 'popup' })[0].close());
      await observer.waitForFunction(() => !chrome.extension.getViews({ type: 'popup' }).length,
        null, { polling: 50, timeout: 4000 });
    };

    // Keep both opens of the original short-form matrix, before creating any draft.
    const cases = [[720, 'gruvbox-dark'], [550, 'gruvbox-dark']];
    if (dpr === 1.5) cases.push([720, 'platinum']);
    for (const [width, preset] of cases) {
      for (const open of [1, 2]) await popup({ width, preset, open });
    }
    if (dpr === 1.5) {
      await popup({ empty: true });
      const special = { unsupported: true, empty: true };
      await popup({ ...special, preset: 'gruvbox-dark', recent: true });
      for (const preset of ['platinum', 'gruvbox-dark']) {
        await popup({ unsupported: true, preset });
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
          await worker.evaluate(async () => {
            const { account } = await getCurrentBookmarkAuth();
            await chrome.storage.local.set({ batch_progress: { account, ts: Date.now(), running: true, total: 2, i: 1 } });
          });
          await record('running', 'batch');
        });
        await worker.evaluate(() => chrome.storage.local.remove('batch_progress'));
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
  if (s.footer === 'empty' && s.stripHeight !== 0) return false;
  if (s.topGap !== null && !near(s.topGap, inset)) return false;
  if (s.footer === 'queue') return s.stripHeight > 0 && near(s.gap);
  if (s.footer === 'batch' && (!near(s.cancelOffset) || s.cancelClearance < 0)) return false;
  return near(s.gap, s.unsupported && s.footer === 'empty' ? 0 : inset);
}

const failures = samples.filter(s => !fits(s));
console.log(`Action popup: ${samples.length} measurements, ${failures.length} failures`);
assert.equal(failures.length, 0, 'Unexpected action popup bounds or footer spacing: ' + JSON.stringify(failures[0]));
