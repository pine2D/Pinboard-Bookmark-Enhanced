// Real extension UI against an isolated production archive. All network is blocked.
import { guardProfile, startQa } from '../scripts/qa-session.mjs';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installAskHistoryFixture } from '../scripts/audit-ask-history-fixture.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
// Evidence (screenshots, results.json) goes under $PBP_QA_REPORT_DIR, outside the repo and the system temp dir.
startQa('ask-library');
const reportBase = process.env.PBP_QA_REPORT_DIR;
mkdirSync(reportBase, { recursive: true });
const out = process.env.PBP_ASK_LIBRARY_QA_OUT || mkdtempSync(join(reportBase, 'ask-library-evidence-'));
mkdirSync(out, { recursive: true });
const { chromium } = createRequire(root + '/.qa-scan/package.json')('playwright');
const profile = mkdtempSync(join(tmpdir(), 'pbp-ask-library-'));
const cleanupProfile = guardProfile(profile);
let context;
const checks = [], errors = [];
function check(name, ok, detail) { checks.push({ name, ok, detail }); writeFileSync(out + '/results.json', JSON.stringify({ checks, errors }, null, 2)); if (!ok) throw new Error(name + ': ' + JSON.stringify(detail)); }
// Verify the shared library handoff end-to-end with the real on-device OCR
// cache. The Notes page and the opened reader are fresh extension documents.
async function checkNotesReader(base) {
  const notes = await context.newPage();
  notes.on('pageerror', error => errors.push(error.message));
  await notes.setViewportSize({width: 1080, height: 760});
  await notes.goto(base + '/library.html#notes');
  const fixture = await notes.evaluate(async () => {
    const url = pbpLocalDocUrlFromSha256('c'.repeat(64)), key = pbpNotesArticleKey(url);
    const owner = await pbpVocabCurrentOwner();
    const cached = await pbpOcrDocsPut({url, fileName:'Scanned.pdf', mimeType:'application/pdf',
      pageCount:1, markdown:'# Scanned article\n\nOffline OCR test passage.'});
    await chrome.storage.local.set({[key]: {v:1, url, title:'扫描/Notes', items:[
      {id:'first', owner, n:1, quote:'Offline OCR test passage.', note:'Keep this paragraph', ts:1000},
    ]}});
    await renderNotesPanel();
    return {url, key, cached: !!cached};
  });
  check('an isolated OCR document and its Notes entry are ready', fixture.cached);
  await notes.locator('.notes-hit-btn').filter({hasText: 'Offline OCR test passage.'}).click();
  for (const [width, preset, mode] of [[390, '', 'light'], [1080, '', 'dark'], [2000, 'platinum', 'light'], [390, 'platinum', 'dark']]) {
    await notes.setViewportSize({width, height:760});
    await notes.evaluate(([mode,preset]) => pbpApplyOptionsEarlyTheme(mode,preset,true), [mode,preset]);
    await notes.waitForFunction(w => innerWidth === w && document.querySelector('.notes-open-reader')?.getBoundingClientRect().height > 0, width);
    // Storage refresh can replace the header between locator resolution and
    // evaluate. Resolve and measure the connected buttons in one browser task.
    const layout = await notes.evaluate(() => {
      const pane = document.getElementById('notes-detail-pane').getBoundingClientRect();
      return [...document.querySelectorAll('#notes-detail .notes-detail-actions button')].map(b => {
        const r = b.getBoundingClientRect();
        return {cls:b.classList.item(b.classList.length-1), height:r.height, reachable:r.left >= pane.left && r.right <= pane.right + 1 &&
          r.top >= pane.top && r.bottom <= pane.bottom + 1 && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))};
      });
    });
    check('single Notes header action row is reachable at ' + width + 'px ' + (preset || 'default') + '-' + mode,
      layout.length === 3 && layout.every(b => b.height > 0 && b.reachable), layout);
  }
  await notes.bringToFront(); await notes.locator('.notes-copy-md').click();
  await notes.waitForFunction(() => document.getElementById('notes-status')?.classList.contains('ok'));
  // The copy above uses the user's click. Grant only the read-back probe in
  // this disposable context (CDP cannot grant to a chrome-extension origin).
  await context.grantPermissions(['clipboard-read']);
  const copied = await notes.evaluate(() => navigator.clipboard.readText());
  await context.clearPermissions();
  const [download] = await Promise.all([notes.waitForEvent('download'), notes.locator('.notes-export-md').click()]);
  check('Chromium downloads exactly the copied Notes Markdown and omits the OCR locator',
    download.suggestedFilename() === '扫描_Notes.md' && readFileSync(await download.path(), 'utf8') === copied &&
    copied.includes('> Offline OCR test passage.') && copied.includes('Keep this paragraph') && !copied.includes('pbp-local-doc'));
  const [reader] = await Promise.all([context.waitForEvent('page'), notes.locator('.notes-open-reader').click()]);
  await reader.waitForURL('**/md-preview.html?k=*');
  await reader.locator('#rendered-view').getByText('Offline OCR test passage.', {exact:false}).first().waitFor();
  check('the Notes action restores the cached body in a real reader with a fresh slot and no Ask session',
    new URL(reader.url()).searchParams.size === 1 && await reader.locator('#rendered-view').innerText().then(text => text.includes('Scanned article')));
  await reader.close(); await notes.bringToFront();
  await notes.setViewportSize({width:1080,height:760});
  await notes.evaluate(async () => {
    const url = 'https://api.pinboard.in/fixture', key = pbpNotesArticleKey(url);
    await chrome.storage.local.set({[key]:{v:1,url,title:'Permission fixture',items:[
      {id:'gesture',quote:'Click to verify access',ts:2000,owner:await pbpVocabCurrentOwner()}]}});
    await renderNotesPanel();
    // Exercise the actual MV3 request on an already-granted origin. Return a
    // refusal to the caller afterwards so no external article tab is opened.
    const request = chrome.permissions.request.bind(chrome.permissions);
    chrome.permissions.contains = async () => false;
    chrome.permissions.request = async access => {
      const probe = {active:navigator.userActivation.isActive, origins:access.origins};
      try { probe.granted = await request(access); } catch (error) { probe.error = error.message; }
      window.notesPermissionProbe = probe;
      return false;
    };
  });
  await notes.locator('.notes-hit-btn').filter({hasText:'Click to verify access'}).click();
  await notes.locator('.notes-open-reader').click();
  await notes.waitForFunction(() => !!window.notesPermissionProbe);
  const probe = await notes.evaluate(() => window.notesPermissionProbe);
  check('the Notes click retains native Chrome user activation through the exact-origin request',
    probe.active && probe.granted && probe.origins.join() === 'https://api.pinboard.in/*', probe);
  await notes.close();
}
try {
  context = await chromium.launchPersistentContext(profile, { headless: true, executablePath: chromium.executablePath(), args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  await context.route(/^https?:/, route => route.abort());
  const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const base = 'chrome-extension://' + new URL(sw.url()).hostname;
  await sw.evaluate(() => chrome.storage.local.set({ pinboardToken: 'obf:' + btoa('ask-library-fixture:test-only'), optSyncEnabled: false, optLang: 'zh_TW' }));
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1280, height: 900 }); await page.goto(base + '/library.html#ask');
  await page.waitForFunction(() => typeof pbpAskArchiveAppend === 'function' && typeof _pbpLibAskCurrentOwner === 'function');
  await installAskHistoryFixture(page);
  check('sessions grouped by article', await page.locator('.ask-library-page').count() === 1 && await page.locator('.ask-library-hit').count() === 2);
  await page.locator('.ask-library-hit[data-session="render-session-main"]').click();
  check('the two-pane Ask view hides its return button while the list is visible',
    await page.locator('#ask-library-list').isVisible() && await page.locator('.ask-library-back').count() === 1 &&
    await page.locator('.ask-library-back').isHidden());
  check('latest answers and previous versions remain separate', await page.locator('#ask-library-detail > .ask-library-round').count() === 2 && await page.locator('#ask-library-detail > details .ask-library-round').count() === 1);
  check('raw provider CITES blocks stay archived but do not render as answer prose', await page.evaluate(() => _libAskSessions.some(session => session.records.some(record => /\nCITES[:：]\n/.test(record.a))) && [...document.querySelectorAll('.ask-library-answer')].every(answer => !answer.textContent.includes('CITES'))));
  const summary = page.locator('.ask-library-round .ask-library-evidence > summary').first();
  await summary.click(); await summary.focus(); await page.evaluate(() => pbpLibAskRefresh());
  check('refresh retains expanded evidence and keyboard focus', await page.evaluate(() => document.activeElement?.tagName === 'SUMMARY' && document.activeElement.parentElement.open));
  await page.locator('#ask-library-detail > details > summary').click();
  const exported = await page.evaluate(() => pbpLibAskExport(_libAskSessions.find(row => row.id === 'render-session-main')));
  check('export retains original answer, replacement, and evidence', exported.includes('surrounding words') && exported.includes('definitions explain it directly') && exported.includes('Context helps readers distinguish meanings.'));
  check('Markdown export removes both ASCII and CJK citation protocol tails', !/\nCITES[:：]/.test(exported) && (exported.match(/Context helps readers distinguish meanings\./g) || []).length === 2);
  check('CITES mentioned within prose is preserved while a real final block is parsed', await page.evaluate(() => { const record = { a: 'Explain CITES: as a format.\nCITES：这一行是正文说明\nThe explanation continues.\n\nCITES:\nP8: "source evidence"', cites: [] }; return _pbpLibAskAnswer(record).textContent.includes('这一行是正文说明') && _pbpLibAskAnswer(record).textContent.includes('The explanation continues.') && !_pbpLibAskAnswer(record).textContent.includes('source evidence') && pbpLibAskEvidence(record)[0].quote === 'source evidence'; }));
  await page.locator('#ask-library-search').fill('ｄｅｆｉｎｉｔｉｏｎｓ ｅｘｐｌａｉｎ');
  check('search normalizes width and finds answer text', await page.locator('.ask-library-hit').count() === 1);
  await page.locator('#ask-library-search').fill('no matching answer');
  check('empty search keeps its explicit state', await page.locator('.ask-library-hit').count() === 0 && await page.locator('#ask-library-empty').isVisible());
  await page.locator('#ask-library-search').fill('');
  await page.locator('.ask-library-hit').first().focus(); await page.keyboard.press('Control+Delete');
  check('modified list delete does not open confirmation', await page.locator('.confirm-popover').count() === 0);
  await page.evaluate(() => { const record = { a: '![hidden image](https://tracker.example/a.png)\n\n<script>window.xss=true</script>\n\n[bad](javascript:alert(1))\n\n[good](https://example.test)' }; window.testAnswer = _pbpLibAskAnswer(record); document.getElementById('ask-library-detail').append(testAnswer); });
  check('answers are sanitized without loading remote images', await page.evaluate(() => !testAnswer.querySelector('img, script, iframe, svg, a[href^="javascript:"]') && !window.xss && testAnswer.querySelector('a[href="https://example.test/"]').rel === 'noopener noreferrer'));
  await page.evaluate(() => testAnswer.remove());
  await page.evaluate(() => { window.permissionRequests = []; chrome.permissions.contains = async () => false; chrome.permissions.request = async request => { permissionRequests.push(request); return false; }; });
  await page.locator('.ask-library-actions button').first().click();
  await page.waitForFunction(() => !document.querySelector('.ask-library-actions button').disabled);
  check('declining only the exact source origin preserves history', await page.evaluate(() => permissionRequests.length === 1 && permissionRequests[0].origins[0] === 'https://example.test/*' && _libAskSessions.length === 2 && document.getElementById('ask-library-status').classList.contains('bad')));
  await page.evaluate(() => { chrome.permissions.request = () => new Promise(resolve => { window.finishPermission = resolve; }); });
  await page.locator('.ask-library-actions button').first().click();
  await page.waitForFunction(() => typeof finishPermission === 'function');
  await page.evaluate(() => pbpLibAskRefresh());
  check('history refresh cannot duplicate an in-flight reader open', await page.locator('.ask-library-actions button').first().isDisabled());
  await page.evaluate(() => finishPermission(false));
  await page.waitForFunction(() => !document.querySelector('.ask-library-actions button').disabled);
  // Continue opens the reader on the archived page address. The bookmark bar
  // there must ask about the address the toolbar icon asks about (the cleaned
  // one while the popup cleans on open), while the slot's url stays the page's
  // own so highlights keep their key.
  await page.evaluate(() => {
    window.readerSlots = [];
    window.askStubs = { query: chrome.tabs.query, get: chrome.tabs.get, create: chrome.tabs.create, contains: chrome.permissions.contains, set: chrome.storage.local.set };
    chrome.permissions.contains = async () => true;
    chrome.tabs.query = async () => [{ id: 4242, url: window.continueUrl, status: 'complete', incognito: false }];
    chrome.tabs.get = async () => ({ id: 4242, url: window.continueUrl, status: 'complete', incognito: false });
    window.createdUrls = [];
    chrome.tabs.create = async (props) => { createdUrls.push(props && props.url); return { id: 4243 }; };
    chrome.storage.local.set = function (items, ...rest) {
      const slots = Object.entries(items || {}).filter(([key]) => key.startsWith('md_preview_data_'));
      if (slots.length) { for (const [, slot] of slots) readerSlots.push(slot); return Promise.resolve(); }
      return askStubs.set.call(chrome.storage.local, items, ...rest);
    };
  });
  const tracked = 'https://example.test/reading?utm_source=newsletter&id=7';
  for (const [urlClean, expected] of [[undefined, 'https://example.test/reading?id=7'], [{ enabled: false, onPopupOpen: true, onPaste: true, aggressiveMode: false, customParams: [], excludeParams: [] }, tracked], [{ enabled: true, onPopupOpen: false, onPaste: true, aggressiveMode: false, customParams: [], excludeParams: [] }, tracked]]) {
    const slot = await page.evaluate(async ({ tracked, urlClean }) => {
      if (urlClean === undefined) await chrome.storage.local.remove('urlClean'); else await askStubs.set.call(chrome.storage.local, { urlClean });
      window.continueUrl = tracked; readerSlots.length = 0;
      const session = _libAskSessions.find(row => row.id === 'render-session-main');
      const saved = session.url; session.url = tracked;
      try { await _pbpLibAskContinue(session, document.querySelector('.ask-library-actions button')); }
      finally { session.url = saved; }
      return readerSlots[0] || null;
    }, { tracked, urlClean });
    check('Continue hands the reader the bookmark address under ' + JSON.stringify(urlClean ?? 'default'), slot && slot.url === tracked && slot.baseUrl === tracked && slot.sourceTabUrl === tracked && slot.bookmarkUrl === expected, slot);
  }
  // A video page opens with the same video=1 first-paint mark the popup and
  // the shortcut add, so the dark video default applies before first paint;
  // an ordinary page does not get it.
  for (const [pageUrl, wantMark] of [['https://www.youtube.com/watch?v=dQw4w9WgXcQ', true], ['https://www.bilibili.com/video/BV1xx411c7mD', true], ['https://example.test/reading', false]]) {
    const created = await page.evaluate(async (pageUrl) => {
      window.continueUrl = pageUrl; readerSlots.length = 0; createdUrls.length = 0;
      const session = _libAskSessions.find(row => row.id === 'render-session-main');
      const saved = session.url; session.url = pageUrl;
      try { await _pbpLibAskContinue(session, document.querySelector('.ask-library-actions button')); }
      finally { session.url = saved; }
      return createdUrls.slice();
    }, pageUrl);
    check('Continue on ' + pageUrl + (wantMark ? ' carries' : ' omits') + ' the video=1 mark', created.length === 1 && /[?&]video=1(&|$)/.test(created[0]) === wantMark && created[0].includes('askSession='), created);
  }
  // The slot's account is the bookmark connection, not the library owner: the
  // reader keeps the slot when it equals the current connection and retires
  // its bookmark data only when it does not.
  const continueSlot = () => page.evaluate(async () => {
    window.continueUrl = 'https://example.test/reading'; readerSlots.length = 0;
    await _pbpLibAskContinue(_libAskSessions.find(row => row.id === 'render-session-main'), document.querySelector('.ask-library-actions button'));
    return { slot: readerSlots[0] || null, connection: (await pbpReadBookmarkConnection()).account };
  });
  let handoff = await continueSlot();
  check('Continue under Pinboard hands over the bookmark connection account', handoff.slot && handoff.connection === 'ask-library-fixture' && handoff.slot.account === handoff.connection, handoff);
  // The device's active service (bookmarkServiceActive, local only) decides
  // the connection; the chosen bookmarkService alone does not switch it.
  for (const [service, userId] of [['karakeep', 'user-7'], ['linkding', 'conn-9']]) {
    await page.evaluate(async ({ service, userId }) => {
      const baseUrl = 'https://' + service + '.example/';
      const credential = { v: 1, baseUrl, token: 'fixture-token', connectionId: 'conn-9', ...(service === 'karakeep' ? { userId } : {}) };
      await askStubs.set.call(chrome.storage.local, { bookmarkService: service, [PBP_BOOKMARK_ACTIVE_KEY]: service, [service + 'Url']: baseUrl, [service + 'Token']: obfuscateKey(JSON.stringify(credential)) });
    }, { service, userId });
    handoff = await continueSlot();
    check('Continue under ' + service + ' hands over the current connection, matching what the reader compares', handoff.slot && handoff.connection === service + ':https://' + service + '.example/:' + userId && handoff.slot.account === handoff.connection && handoff.slot.account !== '', handoff);
  }
  await page.evaluate(() => askStubs.set.call(chrome.storage.local, { bookmarkService: 'pinboard', [PBP_BOOKMARK_ACTIVE_KEY]: 'pinboard' }));
  // An unreadable urlClean setting is traced and the reader still opens, with the unchanged page address (tracking parameters included) as the bookmark address.
  await page.evaluate(() => {
    window.warnings = []; window.warnStub = console.warn; console.warn = (...args) => warnings.push(args.join(' '));
    window.settingsStub = window.getSettingsStorage;
    window.getSettingsStorage = async () => ({ get: async () => { throw new Error('storage unavailable'); } });
  });
  handoff = await page.evaluate(async () => {
    const tracked = 'https://example.test/reading?utm_source=x';
    window.continueUrl = tracked; readerSlots.length = 0;
    const session = _libAskSessions.find(row => row.id === 'render-session-main'); const saved = session.url; session.url = tracked;
    try { await _pbpLibAskContinue(session, document.querySelector('.ask-library-actions button')); } finally { session.url = saved; }
    return { slot: readerSlots[0] || null };
  });
  await page.evaluate(() => { window.getSettingsStorage = settingsStub; console.warn = warnStub; });
  check('Continue still opens the reader when the urlClean read throws', handoff.slot && handoff.slot.bookmarkUrl === 'https://example.test/reading?utm_source=x' && handoff.slot.url === handoff.slot.bookmarkUrl && await page.evaluate(() => warnings.some(line => line.includes('urlClean'))), handoff);
  await page.evaluate(async () => {
    Object.assign(chrome.tabs, { query: askStubs.query, get: askStubs.get, create: askStubs.create });
    chrome.permissions.contains = askStubs.contains; chrome.storage.local.set = askStubs.set;
    await chrome.storage.local.remove('urlClean');
  });
  await page.waitForFunction(() => !document.querySelector('.ask-library-actions button').disabled);
  await page.locator('#lib-keys-open').click();
  check('Ask keyboard help exposes conversation keys without vocabulary selection actions', await page.evaluate(() => document.querySelector('#lib-keys [data-keys-for="ask"] dd').getClientRects().length > 0 && [...document.querySelectorAll('#lib-keys [data-keys-for="vocab"] dd, #lib-keys [data-keys-for="notes"] dd, #lib-keys [data-keys-for="selection"] dd')].every(el => !el.getClientRects().length)));
  await page.keyboard.press('/');
  check('search shortcut closes the help popover and focuses Ask search', await page.evaluate(() => document.activeElement.id === 'ask-library-search' && !document.getElementById('lib-keys').matches(':popover-open')));
  await page.waitForFunction(() => !document.getElementById('lib-keys').style.getPropertyValue('--listbox-room'));
  await page.locator('#lib-keys-open').click();
  await page.waitForFunction(() => document.getElementById('lib-keys').style.getPropertyValue('--listbox-room'));
  await page.setViewportSize({ width: 360, height: 200 });
  await page.waitForFunction(() => !document.getElementById('lib-keys').matches(':popover-open'));
  check('resizing dismisses the help panel at its old coordinates', await page.locator('#lib-keys').isHidden());
  await page.locator('#lib-keys-open').click();
  await page.waitForFunction(() => document.getElementById('lib-keys').style.getPropertyValue('--listbox-room'));
  check('the shortcut panel stays on screen and takes keyboard focus when it needs to scroll', await page.locator('#lib-keys').evaluate(panel => {
    const rect = panel.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight && panel.scrollHeight > panel.clientHeight &&
      getComputedStyle(panel).overflowY === 'auto' && document.activeElement === panel;
  }));
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 360, height: 900 });
  await page.locator('.ask-library-back').focus();
  await page.keyboard.press('/');
  check('the shortcut from a narrow Ask detail exposes its search field', await page.evaluate(() =>
    document.activeElement.id === 'ask-library-search' && !document.body.classList.contains('lib-narrow-ask')));
  const hits = page.locator('.ask-library-hit');
  await hits.first().focus();
  for (const [key, index] of [['ArrowDown', 1], ['Home', 0], ['End', 1], ['ArrowUp', 0], ['ArrowDown', 1]]) {
    await page.keyboard.press(key);
    check(key + ' browses narrow Ask without choosing a conversation', await hits.evaluateAll((buttons, at) =>
      !document.body.classList.contains('lib-narrow-ask') && buttons[at] === document.activeElement &&
      buttons[at].tabIndex === 0 && buttons.filter(b => b.tabIndex === 0).length === 1 &&
      buttons[0].getAttribute('aria-current') === 'true', index));
  }
  await page.evaluate(() => pbpLibAskRefresh());
  check('an archive refresh keeps the browsed row as the single tab stop', await hits.nth(1).evaluate(b =>
    b === document.activeElement && b.tabIndex === 0 && b.parentNode.querySelectorAll('[tabindex="0"]').length === 1));
  await page.keyboard.press('Shift+Tab');
  const previousControl = await page.evaluate(() => document.activeElement.id);
  await page.evaluate(() => pbpLibAskRefresh());
  check('a refresh after leaving the narrow list preserves the browsed tab stop without stealing focus',
    previousControl && await hits.nth(1).evaluate((b, id) => b.tabIndex === 0 && document.activeElement.id === id, previousControl));
  await page.setViewportSize({ width: 1280, height: 900 });
  for (const key of ['Delete', 'Backspace']) {
    await page.locator('.ask-library-round h3').first().click();
    await page.keyboard.press(key);
    const confirm = page.locator('.confirm-popover:not(.is-closing)');
    const text = await confirm.textContent();
    check(key + ' from the detail targets the open conversation, not the last browsed row',
      text.includes(await hits.first().locator('.ask-library-question').textContent()) &&
      !text.includes(await hits.nth(1).locator('.ask-library-question').textContent()), text);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.confirm-popover', { state: 'detached' });
  }
  const filter = page.locator('#ask-library-search');
  await filter.fill(await hits.nth(1).locator('.ask-library-question').textContent());
  await page.locator('.ask-library-round h3').first().click();
  await page.keyboard.press('Delete');
  check('filtering out the open session never substitutes another row for deletion',
    await hits.count() === 1 && !await page.locator('.confirm-popover').count());
  for (const [query, remaining] of [[await filter.inputValue(), 1], ['no matching answer', 0]]) {
    await filter.fill('');
    await hits.first().click();
    await filter.fill(query);
    await page.setViewportSize({ width: 360, height: 900 });
    await page.locator('.ask-library-back').click();
    check('returning to a filtered list focuses search and preserves the query: ' + query,
      await filter.evaluate((el, value) => el === document.activeElement && el.value === value, query) &&
      await hits.count() === remaining &&
      !await page.locator('.ask-library-hit[aria-current="true"]').count());
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await filter.fill('');
  await page.setViewportSize({ width: 360, height: 900 });
  await hits.nth(1).focus();
  await page.keyboard.press('Enter');
  check('Enter opens the browsed conversation', await page.evaluate(() =>
    document.activeElement.classList.contains('ask-library-back') && _libAskSelected === 'render-session-second'));
  await page.locator('.ask-library-back').click();
  check('returning to a visible conversation restores focus to its row',
    await hits.nth(1).evaluate(el => el === document.activeElement && el.getAttribute('aria-current') === 'true'));
  await page.keyboard.press('Home');
  await page.keyboard.press('Space');
  check('narrow detail focuses its back action', await page.evaluate(() => document.activeElement.classList.contains('ask-library-back') && document.body.classList.contains('lib-narrow-ask')));
  await page.screenshot({ path: out + '/ask-zh-TW-360.png' });
  await page.setViewportSize({ width: 320, height: 900 });
  for (const locale of ['en', 'zh_CN', 'zh_TW', 'zh_HK', 'de', 'fr', 'ja', 'pl', 'ru']) {
    await page.evaluate(async locale => { await chrome.storage.local.set({ optLang: locale }); await _refreshI18nAsync(); _pbpLibAskRenderList(); _pbpLibAskRenderDetail(); }, locale);
    check('detail fits 320px in ' + locale, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await page.evaluate(() => { _libAskSessions.find(row => row.id === _libAskSelected).title = 'An extremely long title with one uninterrupted segment ' + 'word'.repeat(80); _pbpLibAskRenderDetail(); });
  await page.setViewportSize({ width: 320, height: 900 });
  check('long article title wraps without horizontal overflow', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  // Observe the bottom action after scrolling before opening a confirmation.
  // An automatic test click can otherwise deliver its own pending scroll
  // after opening, which intentionally light-dismisses the shared popover.
  await page.locator('.ask-library-delete').scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.locator('.ask-library-delete').click(); await page.locator('.confirm-popover:not(.is-closing) .confirm-no').click();
  check('cancel deletion keeps the selected session', await page.evaluate(() => _libAskSelected === 'render-session-main' && _libAskSessions.length === 2));
  // A cancelled popover retains its inert DOM during the exit transition;
  // target the live confirmation rather than matching both copies.
  await page.locator('.ask-library-delete').click(); await page.locator('.confirm-popover:not(.is-closing) .confirm-yes').click();
  await page.waitForFunction(() => !_libAskSelected && _libAskSessions.length === 1);
  check('delete returns narrow screen to focusable list', await page.evaluate(() => !document.body.classList.contains('lib-narrow-ask') && document.activeElement.id === 'ask-library-search'));
  await page.locator('.ask-library-hit').click();
  await page.evaluate(async () => { await pbpAskArchiveDelete({ owner: _libAskOwner, sessionId: _libAskSelected }); await pbpLibAskRefresh(); });
  check('remote deletion of selected session leaves no blank narrow detail', await page.evaluate(() => !_libAskSelected && !document.body.classList.contains('lib-narrow-ask') && !document.getElementById('ask-library-empty').hidden));
  await installAskHistoryFixture(page); await page.setViewportSize({ width: 1280, height: 900 });
  // Both reads hang, so the order is ours: the previous owner's read is
  // released while the new owner's is still pending, and the history must
  // stay empty at that moment. (If the new read finished first, or the check
  // ran after it, a stale write would be overwritten and go unnoticed.)
  await page.evaluate(() => {
    window.oldRows = _libAskSessions; window.staleOwner = _libAskOwner; window.pendingReads = {};
    _pbpAskArchiveDefaultStore().read = args => new Promise(resolve => { pendingReads[args.owner === staleOwner ? 'old' : 'new'] = resolve; });
    window.oldRefresh = pbpLibAskRefresh();
  });
  await page.waitForFunction(() => typeof pendingReads.old === 'function');
  // The library owner is the fixed personal-library identity, not the current
  // bookmark login: switching it (not the Pinboard token) is what changes owner.
  await sw.evaluate(() => chrome.storage.local.set({ personalLibraryAccount: 'different-library:test-only' }));
  await page.waitForFunction(() => typeof pendingReads.new === 'function');
  await page.evaluate(async () => { pendingReads.old(oldRows); await oldRefresh; });
  check('late previous-account read cannot repopulate history', await page.locator('.ask-library-hit').count() === 0 && await page.evaluate(() => _libAskSessions.length === 0));
  await page.evaluate(() => pendingReads.new([]));
  await page.waitForFunction(() => !document.getElementById('ask-library-status').textContent);
  check('an empty archive hides its count and has no clear-search action',
    await page.locator('#ask-library-count').isHidden() && await page.locator('#ask-library-empty button').count() === 0);
  // Render cap: the list grows 100 sessions at a time like the notes and vocabulary lists, and picking a session never rebuilds it.
  await page.evaluate(() => {
    _libAskSessions = Array.from({ length: 250 }, (_, i) => ({ id: 's' + i, url: 'https://example.test/p' + (i % 40), title: 'Page ' + (i % 40), updatedAt: 1792800000000 - i, records: [{ id: 'r' + i, q: 'Question ' + i, a: 'Answer ' + i, ts: 1792800000000 - i }] }));
    _libAskSelected = ''; document.getElementById('ask-library-search').value = ''; _pbpLibAskRenderList(true);
  });
  const askCounts = () => page.evaluate(() => ({ hits: document.querySelectorAll('#ask-library-list .ask-library-hit').length, stops: document.querySelectorAll('#ask-library-list .ask-library-hit[tabindex="0"]').length, more: !!document.getElementById('ask-load-more') }));
  let askC = await askCounts();
  check('long Ask history renders one batch with a load-more control', askC.hits === 100 && askC.stops === 1 && askC.more, askC);
  check('count row covers all sessions and articles beyond the first render batch', await page.evaluate(() => {
    const labels = [...document.querySelectorAll('#ask-library-count .lib-count-item')].map(el => el.textContent);
    return labels[0] === t('askHistoryConversations', '250') && labels[1] === t('askHistoryArticles', '40');
  }));
  await page.locator('#ask-library-list .ask-library-hit').nth(3).click();
  check('picking a session keeps the list nodes and moves the single tab stop', await page.evaluate(() => { const hits = [...document.querySelectorAll('#ask-library-list .ask-library-hit')]; return hits.length === 100 && hits[3].getAttribute('aria-current') === 'true' && hits.filter(b => b.getAttribute('aria-current') === 'true').length === 1 && hits.filter(b => b.tabIndex === 0).length === 1 && hits[3].tabIndex === 0 && _libAskSelected === hits[3].dataset.session; }));
  await page.evaluate(() => { window.askHitRef = document.querySelector('#ask-library-list .ask-library-hit'); });
  await page.locator('#ask-library-list .ask-library-hit').nth(4).click();
  check('second pick reuses the same button elements', await page.evaluate(() => askHitRef === document.querySelector('#ask-library-list .ask-library-hit') && document.activeElement === document.querySelectorAll('#ask-library-list .ask-library-hit')[4]));
  const idsBefore = await page.evaluate(() => [...document.querySelectorAll('#ask-library-list .ask-library-hit')].map(b => b.dataset.session));
  await page.locator('#ask-load-more').click();
  check('load more keeps the earlier rows in place and only appends', await page.evaluate(before => { const ids = [...document.querySelectorAll('#ask-library-list .ask-library-hit')].map(b => b.dataset.session); return ids.length > before.length && before.every((id, i) => ids[i] === id); }, idsBefore));
  askC = await askCounts();
  check('load more appends the next batch', askC.hits === 200 && askC.stops === 1 && askC.more, askC);
  await page.evaluate(() => _pbpLibAskRenderList());
  check('a background refresh keeps the expanded batch', (await askCounts()).hits === 200);
  const idsLast = await page.evaluate(() => [...document.querySelectorAll('#ask-library-list .ask-library-hit')].map(b => b.dataset.session));
  await page.locator('#ask-load-more').click();
  check('last batch hands focus to the first newly loaded row', await page.evaluate(before => { const ids = [...document.querySelectorAll('#ask-library-list .ask-library-hit')].map(b => b.dataset.session); return before.every((id, i) => ids[i] === id) && document.activeElement?.dataset.session === ids[before.length] && document.activeElement.tabIndex === 0; }, idsLast));
  askC = await askCounts();
  check('last batch removes the control', askC.hits === 250 && !askC.more, askC);
  await page.locator('#ask-library-search').fill('Question 1');
  askC = await askCounts();
  check('a new search starts again from one batch', askC.hits === 100 && askC.more, askC);
  await page.locator('#ask-library-search').fill('');
  askC = await askCounts();
  check('clearing the search resets the cap', askC.hits === 100 && askC.more, askC);
  await page.evaluate(() => { _libAskSelected = 's240'; _pbpLibAskRenderList(); });
  check('a selected session beyond the cap is rendered', await page.evaluate(() => !!document.querySelector('#ask-library-list [data-session="s240"][aria-current="true"]')));
  await page.evaluate(() => { _libAskSessions = []; _libAskSelected = ''; _pbpLibAskRenderList(true); });
  const cfExport = await page.evaluate(() => {
    const signed = 'https://d111111abcdef8.cloudfront.net/docs/manual.pdf?page=4&Policy=eyJzdGF0ZW1lbnQiOltdfQ__&Signature=cfSig999&Key-Pair-Id=APKAIEXAMPLE';
    const md = pbpLibAskExport({
      id: 'cf-s1',
      url: signed,
      title: 'Signed PDF',
      records: [{
        id: 'cf-r1',
        q: 'What is on page 4?',
        a: 'Summary [P1].',
        ts: 1796147000000,
        model: 'test-model',
        evidence: [{ p: 1, quote: 'Revenue grew.', state: 'matched', deepUrl: signed + '#p=4', sourceUrl: signed }]
      }]
    });
    return { md, reopenUrl: pbpLibAskExternalUrl(signed) };
  });
  check('Library Ask export strips CloudFront signature params from session and citation URLs while keeping internal reopen URL intact',
    !cfExport.md.includes('cfSig999') && !cfExport.md.includes('APKAIEXAMPLE') &&
    cfExport.md.includes('https://d111111abcdef8.cloudfront.net/docs/manual.pdf?page=4') &&
    cfExport.reopenUrl.includes('Signature=cfSig999'), cfExport);
  await checkNotesReader(base);
  check('no browser exceptions', errors.length === 0, errors);
  console.log(JSON.stringify({ checks: checks.length, ok: true, out }));
} catch (error) {
  const page = context?.pages().find(page => page.url().includes('library.html'));
  try {
    if (page) { await page.screenshot({ path: out + '/failure.png' }); console.error(await page.evaluate(() => [...document.querySelectorAll('.confirm-popover, .confirm-no, .ask-library-delete')].map(el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return { html: el.outerHTML, rect: { x: r.x, y: r.y, width: r.width, height: r.height }, z: s.zIndex, pointer: s.pointerEvents, hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.outerHTML.slice(0, 150) }; }))); }
  } catch (diagnostic) { console.error('Could not capture failure details:', diagnostic.message); }
  throw error;
} finally {
  try { await context?.close(); }
  finally { cleanupProfile(); }
}
