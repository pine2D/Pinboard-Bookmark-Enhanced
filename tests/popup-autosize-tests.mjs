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
// or injecting any CSS. Wait for the form, fonts and native resize to settle.
async function measure(observer) {
  let previous;
  let since;
  for (let i = 0; i < 100; i++) {
    const rect = await observer.evaluate(url => {
      const [win] = chrome.extension.getViews({ type: 'popup' });
      const doc = win?.document;
      if (doc?.readyState !== 'complete' || doc.fonts.status !== 'loaded' ||
          doc.querySelector('#url-input')?.value !== url || doc.querySelector('#submit-btn')?.disabled !== false) return null;
      const button = doc.querySelector('#ocr-import-btn').getBoundingClientRect();
      if (!button.height || !doc.querySelector('#save-tabset-btn').offsetWidth) return null;
      const body = doc.body.getBoundingClientRect();
      return {
        dpr: win.devicePixelRatio, zoom: Number(win.getComputedStyle(doc.body).zoom),
        theme: doc.documentElement.dataset.theme, width: win.innerWidth, height: win.innerHeight,
        bodyWidth: body.width, bodyBottom: body.bottom, gap: win.innerHeight - button.bottom,
        extraBottom: win.innerHeight - body.bottom, extraRight: win.innerWidth - body.right,
      };
    }, article);
    const signature = JSON.stringify(rect);
    if (rect && signature === previous && performance.now() - since >= 200) return rect;
    if (signature !== previous) since = performance.now();
    previous = signature;
    await delay(50);
  }
  throw new Error('No stable, populated action popup: ' + previous);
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
    // The reported case uses Gruvbox. Also check the shared sheet's own
    // adaptive theme at the DPR where the original bottom gap appeared.
    const cases = [[720, 'gruvbox-dark'], [550, 'gruvbox-dark']];
    if (dpr === 1.5) cases.push([720, 'platinum']);
    for (const [width, preset] of cases) {
      await worker.evaluate(settings => chrome.storage.local.set(settings), { popupWidth: width, themePresetKey: preset });
      for (const open of [1, 2]) {
        await page.bringToFront();
        await worker.evaluate(async () => {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          await chrome.action.openPopup({ windowId: tab.windowId });
        });
        const rect = await measure(observer);
        samples.push({ setting: width, open, ...rect });
        console.log(`${rect.theme} DPR ${dpr} width ${width} #${open} ${rect.width}×${rect.height} gap=${rect.gap.toFixed(2)} extra bottom=${rect.extraBottom.toFixed(2)} right=${rect.extraRight.toFixed(2)}`);
        assert.equal(rect.dpr, dpr);
        assert.equal(rect.zoom, zoom);
        assert.equal(rect.theme, preset === 'platinum' ? 'platinum-dark' : preset);
        await observer.evaluate(() => chrome.extension.getViews({ type: 'popup' })[0].close());
        await observer.waitForFunction(() => !chrome.extension.getViews({ type: 'popup' }).length,
          null, { polling: 50, timeout: 4000 });
      }
    }
  } finally {
    try { await context?.close(); } finally { cleanup(); }
  }
}

for (const [dpr, zoom] of [[1.5, 1.12], [2, 1.22], [1, 1]]) await run(dpr, zoom);
writeFileSync(join(report, env ? 'popup-autosize-ci.json' : 'popup-autosize.json'), JSON.stringify(samples, null, 2) + '\n');
// The designed footer inset is sp-4 (8px) before CSS zoom. Allow fractional
// CSS pixels and the native window's integer rounding, never an extra scrollbar.
const failures = samples.filter(s =>
  Math.abs(s.bodyWidth - Math.min(s.setting * s.zoom, 799)) > 1.5 ||
  Math.abs(s.extraBottom) > 1.5 || Math.abs(s.extraRight) > 1.5 ||
  Math.abs(s.gap - 8 * s.zoom) > 1.5);
assert.equal(failures.length, 0, 'Unexpected action popup bounds or footer spacing: ' + JSON.stringify(failures[0]));
