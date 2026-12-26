import { guardProfile, isolateQaDisplay, startQa } from '../scripts/qa-session.mjs';
import {createRequire} from 'node:module';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installAskHistoryFixture} from '../scripts/audit-ask-history-fixture.mjs';
import jumpArticle from './fixtures/reader-samples/long.js';
import {cr, parseRgba} from '../docs/theme-surface/tools/contrast-audit.mjs';
const root=fileURLToPath(new URL('../',import.meta.url)).replace(/\/$/, '');
// Evidence goes under $PBP_QA_REPORT_DIR, outside the repo and the system temp dir.
await isolateQaDisplay('ask-history');
startQa('ask-history');
const reportBase = process.env.PBP_QA_REPORT_DIR;
mkdirSync(reportBase,{recursive:true});
const out=process.env.PBP_ASK_QA_OUT||mkdtempSync(join(reportBase,'ask-history-evidence-'));
mkdirSync(out,{recursive:true});
const {chromium}=createRequire(root+'/.qa-scan/package.json')('playwright');
const profile=mkdtempSync(join(tmpdir(),'pbp-ask-durable-'));
const cleanupProfile = guardProfile(profile);
// The official Xvfb run can verify which native window received focus.
const headed = process.argv.includes('--headed') || (!!process.env.DISPLAY && !process.argv.includes('--headless'));
let context;
const checks=[]; const errors=[];
function check(name,ok,detail){checks.push({name,ok,detail});writeFileSync(out+'/results.json',JSON.stringify({checks,errors},null,2));if(!ok)throw new Error(name+': '+JSON.stringify(detail));}

// Exercise real tabs and the SW on an already-granted origin. The request
// is fulfilled in-process and every other HTTP request remains blocked.
async function checkSourceRecovery(sw, base, fixture) {
 const path = 'https://pinboard.in/reader-recovery-fixture';
 const url = path + '#chapter';
 const slot = 'md_preview_data_recovery';
 const body = '<article><h1>Across the river</h1>' + Array.from({length: 12}, (_, i) =>
   '<p>Recovered section ' + i + '. We found a quiet place to read on the other bank. The last ferry had already left the landing, and the path to the village was still dry.</p>').join('') + '</article>';
 const respond = route => route.fulfill({contentType: 'text/html', body: '<!doctype html><title>Across the river</title>' + body});
 await context.route(path, respond);
 const reader = await context.newPage();
 reader.on('pageerror', error => errors.push(error.message));
 const sources = () => sw.evaluate(async url => (await chrome.tabs.query({url: 'https://pinboard.in/*'}))
   .filter(tab => tab.url === url), url);
 const record = () => sw.evaluate(async key => (await chrome.storage.local.get(key))[key], slot);
 // waitForFunction tests the Promise itself for truthiness. Poll the resolved
 // tab/storage state so a first false result cannot let a reload race ahead.
 async function until(label, ready) {
   const deadline = Date.now() + 30000;
   while (!await ready()) {
     if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + label);
     await new Promise(resolve => setTimeout(resolve, 50));
   }
 }
 const waitForRestore = () => until('reader restore record', async () => (await record())?.restore);
 async function loseSource() {
   // The small restore record is written before the article finishes booting.
   // Close a fully loaded source and wait for its tab to actually disappear.
   await reader.evaluate(() => _pbpReaderBoot);
   const original = context.pages().find(p => p.url() === url);
   if (!original) throw new Error('source fixture missing before close');
   await original.close();
   await until('source tab removal', async () => !(await sources()).length);
   await reader.reload();
   await reader.evaluate(() => _pbpReaderBoot);
   const saved = await record();
   check('reload waits for an explicit recovery action', !(await sources()).length && saved?.localSourceUnavailable &&
     await reader.locator('.es-error button.es-primary').isVisible(),
     {restore: saved?.restore, unavailable: saved?.localSourceUnavailable, state: await reader.locator('body').getAttribute('class')});
 }
 async function recovered() {
   await reader.locator('#rendered-view').getByText('Recovered section 11.').waitFor();
   await waitForRestore();
   const tabs = await sources(), saved = await record();
   check('re-extraction replaces the lost source without changing the reader or saving the body',
     tabs.length === 1 && saved.tabId === tabs[0].id && !saved.localSourceUnavailable &&
     saved.sourceTabUrl === url && !saved.markdown && !saved.contentHtml && saved.tags[0] === 'ferry' && saved.description === 'notes');
   return tabs[0];
 }
 try {
   await reader.setViewportSize({width: 1440, height: 860});
   const source = await context.newPage();
   await source.goto(url);
   const [original] = await sources();
   await sw.evaluate(({slot, payload}) => chrome.storage.local.set({[slot]: payload}),
     {slot, payload: {...fixture, url, sourceTabUrl: url, tabId: original.id, tags: ['ferry'], description: 'notes'}});
   await reader.goto(base + '/md-preview.html?k=recovery');
   await waitForRestore();
   await reader.bringToFront();
   await loseSource();
   // A tabs.create(URL) navigation starts before Playwright can route its
   // first request. Attach the offline route to a blank tab before navigation.
   const attached = new Promise(resolve => context.once('page', () => resolve()));
   await reader.exposeFunction('fixtureAttached', async () => {
     await attached;
     return (await record()).localSourceUnavailable;
   });
   await reader.evaluate(expected => {
     const create = chrome.tabs.create.bind(chrome.tabs);
     chrome.tabs.create = async opts => {
       if (opts.url !== expected || opts.active !== false) throw new Error('unexpected source tab');
       const tab = await create({...opts, url: 'about:blank'});
       if (await window.fixtureAttached()) throw new Error('history still treats a loading reader as failed');
       return chrome.tabs.update(tab.id, {url: opts.url});
     };
   }, url);
   await reader.locator('.es-error button.es-primary').click();
   check('retry opens the source in the background', !(await recovered()).active);

   await loseSource();
   const replacement = await context.newPage();
   await replacement.goto(url);
   const [existing] = await sources();
   await reader.bringToFront();
   await reader.locator('#rail-history-btn').click();
   await reader.locator('.rh-open[aria-current="true"]').click();
   check('current history row reuses the exact matching source', (await recovered()).id === existing.id);
 } finally {
   await reader.close();
   for (const tab of await sources()) await sw.evaluate(id => chrome.tabs.remove(id), tab.id);
   await context.unroute(path, respond);
 }
}

// Keep the first long jump cold: viewing the destination once materializes
// offscreen paragraphs and would mask the original overshoot.
async function checkArticleJumps(open, fixture) {
 const reader = await context.newPage();
 reader.on('pageerror', error => errors.push(error.message));
 // Register before the reader so we can deliver one late scroll after
 // Chrome has reflowed but before the reader handles the zoom reset.
 await reader.addInitScript(() => window.addEventListener('resize', () => {
   if (window.scrollBeforeReset) document.dispatchEvent(new Event('scroll'));
 }));
 const markdown = jumpArticle();
 async function fresh(name, width) {
   await reader.setViewportSize({width, height: 860});
   await reader.emulateMedia({reducedMotion: 'no-preference'});
   await open('', reader, name, {...fixture, markdown, url: 'https://example.com/' + name});
   await reader.waitForFunction(() => document.querySelector('#ask-panel').getBoundingClientRect().height > 0);
 }
 async function landed(name, selector, atStart = false) {
   // Read the rectangle in place. Locator actions on the destination
   // would scroll it into view on behalf of the reader.
   const result = await reader.evaluate(async ({selector, atStart}) => {
     const target = document.querySelector(selector);
     for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
     const panel = document.querySelector('#ask-panel');
     // Jump while the sheet is opening, then check against its actual resting
     // edge. Ten frames can be shorter than the slide on fast displays.
     await Promise.all(panel.getAnimations().filter(a => a.transitionProperty === 'transform').map(a => a.finished));
     const {top, bottom} = target.getBoundingClientRect();
     const free = innerWidth <= 1280 ? panel.getBoundingClientRect().top : innerHeight;
     const offset = atStart ? top : (top + bottom - free) / 2;
     return {top, bottom, free, offset, focused: document.activeElement === target,
       flash: CSS.highlights.has('pbp-flash')};
   }, {selector, atStart});
   check(name, result.focused && (atStart || result.flash) && result.top >= -1 &&
     result.bottom <= result.free + 1 && Math.abs(result.offset) <= 4, result);
 }
 try {
   await fresh('jump-citation', 1440);
   await reader.evaluate(() => {
     const answer = document.createElement('div');
     answer.textContent = 'The crossing [P' + document.getElementById('crossing').dataset.pb + ']';
     _pbpAskChipPass(answer, []);
     document.getElementById('ask-thread').append(answer);
   });
   await reader.locator('#ask-thread .ask-chip').click();
   await landed('first long citation reaches its paragraph', '#crossing');

   for (const source of ['toc', 'body']) {
     await fresh('jump-' + source, 1440);
     const destination = await reader.evaluate(async () => {
       const st = _pbpTrState;
       await st.workReady;
       const n = Number(document.getElementById('crossing').dataset.pb);
       for (const [id, text] of [[2, '[过河](#crossing)'], [n, '## 渡口']]) {
         _pbpTrFill(st, {n: id, rev: st.rev, shielded: {slots: []}}, text);
       }
       _pbpTrSetMode(st, 'translated', false);
       return '#crossing + .pb-tr';
     });
     const link = source === 'toc' ? '#toc-list a[data-slug="crossing"]' : '#rendered-view .pb-tr a[href="#crossing"]';
     await reader.locator(link).click();
     await landed('first translated heading jump from ' + source, destination, true);
     if (source === 'toc') {
       // Use Chrome's own zoom, which changes both viewport size and DPR.
       // A locator action after zoom could scroll the heading back for us.
       const zoom = factor => reader.evaluate(async factor => {
         const tab = await chrome.tabs.getCurrent();
         window.scrollBeforeReset = factor === 0;
         await chrome.tabs.setZoom(tab.id, factor);
       }, factor);
       const headingTop = () => reader.evaluate(async selector => {
         for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
         return document.querySelector(selector).getBoundingClientRect().top;
       }, destination);
       await reader.waitForFunction(() => !pbpArticleJumpActive());
       try {
         await zoom(2);
         await reader.waitForFunction(() => innerWidth === 720);
         const top = await headingTop();
         check('browser zoom retains the translated heading', Math.abs(top) <= 2, { top });
       } finally {
         await zoom(0);
         await reader.waitForFunction(() => innerWidth === 1440);
       }
       const back = await headingTop();
       check('resetting zoom with a pending scroll retains the translated heading', Math.abs(back) <= 2, { top: back });
     }
     if (source === 'body') {
       check('translated body link keeps its fragment', new URL(reader.url()).hash === '#crossing');
       await reader.goBack();
       await reader.waitForFunction(() => !location.hash && scrollY < innerHeight);
       check('Back returns to the link', await reader.locator(link).evaluate(a => a.getBoundingClientRect().bottom > 0));
     }
   }

   await fresh('jump-sheet', 1180);
   await reader.emulateMedia({reducedMotion: 'reduce'});
   await reader.evaluate(() => _pbpHlNotebookJump({id: 'sample', n: Number(document.getElementById('crossing').dataset.pb)}));
   await landed('notebook target clears Ask', '#crossing');
   await reader.locator('#reader-tab-dict').click();
   const ref = '#rendered-view a[href="#fn:1"]', back = '#rendered-view a[href="#fnref:1"]';
   await reader.locator(ref).evaluate(a => a.scrollIntoView({block: 'start', behavior: 'instant'}));
   await reader.locator(ref).click();
   await reader.locator('#fn-pop .fn-pop-jump').click();
   await landed('endnote clears the dictionary sheet', '#rendered-view li:has(a[href="#fnref:1"])');
   await reader.locator(back).click();
   await landed('footnote return clears the dictionary sheet', ref);
 } finally { await reader.close(); }
}

async function checkLibrarySearch(base) {
 const page = await context.newPage();
 page.on('pageerror', error => errors.push(error.message));
 try {
   await page.setViewportSize({width: 1180, height: 720});
   await page.goto(base + '/library.html#ask');
   await installAskHistoryFixture(page);
   const fixture = await page.evaluate(async () => {
     const owner = await _pbpLibAskCurrentOwner();
     const session = _libAskSessions.find(row => row.id === 'render-session-main');
     const input = {owner, sessionId: session.id, url: session.url, title: session.title};
     const [original, replacement] = session.records;
     const text = ('A paragraph with enough content to scroll.\n\n').repeat(8);
     const add = (q, a, ts, extra = {}) => pbpAskArchiveAppend({...input, ...extra,
       record: {q, a, ts, model: 'fixture', cites: [{p: 1, quote: 'Example passage.'}], evidence: [], blocksHash: ''}});
     await add('Another question', text, 1792800003000);
     const hit = await add('A later question', 'Before '.repeat(40) + '<b> LandingMark </b>    with some context. ' +
       text + '\n\n<details><summary>Reading note</summary>Extra context.</details>', 1792800004000);
     await add('Last question', text, 1792800005000);
     await add('Different article', 'A separate answer.', 1792800006000,
       {sessionId: 'a2-other-article', title: 'Other article', url: 'https://example.test/other'});
     await pbpLibAskRefresh();
     return {title: session.title, question: original.q, oldId: original.id, liveId: replacement.id, target: hit.id};
   });
   const search = page.locator('#ask-library-search'), row = page.locator('[data-session="render-session-main"].ask-library-hit');
   const count = page.locator('#ask-library-count');
   const countText = () => count.locator('.lib-count-item').allTextContents();
   const wanted = (conversations, articles) => page.evaluate(([c,a]) => [t('askHistoryConversations', c), t('askHistoryArticles', a)], [conversations,articles]);
   const all = await countText();
   check('Ask counts distinct articles and all conversations before pagination',
     JSON.stringify(all) === JSON.stringify(await wanted('3','2')), all);
   const match = await page.evaluate(() => {
     const main = _libAskSessions.find(row => row.id === 'render-session-main');
     return ['definitions', 'surrounding words', 'across languages', 'example.test/reading', 'Context helps readers distinguish meanings.']
       .map(query => pbpLibAskMatch(main, query)?.recordId ?? null);
   });
   check('matches prefer current rounds, then earlier versions, then article metadata; citation tails stay out',
     JSON.stringify(match) === JSON.stringify([fixture.liveId, fixture.oldId, '', '', null]), match);
   const unicode = await page.evaluate(() => {
     const session = {title: '', url: '', records: [{id: 'unicode', q: '', a: 'ﬃ'.repeat(100) + ' Ｌｅｎｓ\tNoTe ' + '𠀀'.repeat(90)}]};
     return pbpLibAskMatch(session, 'lens')?.excerpt;
   });
   check('length-changing Unicode folds locate the original glyphs and preserve case and surrogate pairs',
     unicode?.includes('ﬃ Ｌｅｎｓ NoTe') && unicode.isWellFormed() && [...unicode].length <= 100, unicode);
   await search.fill('ＬＡＮＤＩＮＧＭＡＲＫ');
   const snippet = row.locator('.ask-library-snippet');
   const preview = await snippet.evaluate(el => ({
     text: el.textContent, previous: el.previousElementSibling.textContent, next: el.nextElementSibling.className,
     children: el.childElementCount, lines: getComputedStyle(el).webkitLineClamp,
     height: el.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(el).lineHeight),
     ordered: el.previousElementSibling.getBoundingClientRect().bottom <= el.getBoundingClientRect().top &&
       el.getBoundingClientRect().bottom <= el.nextElementSibling.getBoundingClientRect().top,
     stops: document.querySelectorAll('.ask-library-hit[tabindex="0"]').length,
   }));
   check('a width-insensitive hit shows a bounded plain-text excerpt between the unchanged first question and time',
     preview.previous === fixture.question && preview.next === 'ask-library-stamp' && preview.children === 0 && preview.lines === '2' &&
     preview.text.includes('<b> LandingMark </b> with') && !/\s{2}/.test(preview.text) &&
     [...preview.text].length <= 100 && preview.stops === 1 && preview.ordered &&
     preview.height > 0 && preview.height <= 2 * preview.lineHeight + 1, preview);
   const filtered = await countText();
   check('search counts matching conversations and distinct articles against their respective totals',
     JSON.stringify(filtered) === JSON.stringify(await wanted('1 / 3','1 / 2')) &&
     (await count.getAttribute('title')) === filtered.join(' · '), filtered);
   const landing = id => page.evaluate(id => {
     const pane = document.getElementById('ask-library-detail-pane');
     const round = [...pane.querySelectorAll('.ask-library-round')].find(el => el.dataset.recordId === id);
     const heading = round.querySelector('h3').getBoundingClientRect(), bounds = pane.getBoundingClientRect();
     const padding = parseFloat(getComputedStyle(pane).scrollPaddingTop) || 0;
     return {inPane: heading.height > 0 && heading.top >= bounds.top + pane.clientTop + padding - 1 &&
       heading.bottom <= bounds.bottom, scroll: pane.scrollTop, padding, pageScroll: window.scrollY};
   }, id);
   await row.evaluate(el => { window.a2OriginalButton = el; });
   await row.click();
   const position = await landing(fixture.target);
   check('choosing a later answer scrolls the detail pane and retains the focused list button',
     position.inPane && position.scroll > 0 && position.pageScroll === 0 &&
     await row.evaluate(el => el === window.a2OriginalButton && el === document.activeElement), position);
   const colors = () => row.evaluate(el => [getComputedStyle(el.querySelector('.ask-library-snippet')).color, getComputedStyle(el).backgroundColor]);
   const contrast = ([fg, bg]) => cr(parseRgba(fg), parseRgba(bg));
   for (const preset of ['', 'platinum']) {
     for (const mode of ['light', 'dark']) {
       await page.evaluate(([mode, preset]) => pbpApplyOptionsEarlyTheme(mode, preset, true), [mode, preset]);
       await row.click();
       const landed = await landing(fixture.target);
       await page.mouse.move(0, 0);
       const current = contrast(await colors());
       await row.hover();
       const hovered = contrast(await colors());
       check((preset || 'default') + '-' + mode + ' keeps the matched heading visible and excerpt AA on both current fills',
         landed.inPane && (!preset || landed.padding > 0) && current >= 4.5 && hovered >= 4.5, {landed, current, hovered});
     }
   }
   const retained = await page.evaluate(async id => {
     const pane = document.getElementById('ask-library-detail-pane');
     const round = () => [...pane.querySelectorAll('.ask-library-round')].find(el => el.dataset.recordId === id);
     const disclosure = () => round().querySelector('.ask-library-answer details');
     disclosure().open = true;
     disclosure().querySelector('summary').focus({preventScroll: true});
     const before = pane.scrollTop;
     const main = _libAskSessions.find(row => row.id === 'render-session-main');
     await pbpAskArchiveAppend({owner: await _pbpLibAskCurrentOwner(), sessionId: main.id, title: main.title, url: main.url,
       record: {q: 'An earlier round just synced', a: 'A short answer.', ts: 1792800000750, model: 'fixture',
         cites: [{p: 1, quote: 'Earlier passage.'}], evidence: [], blocksHash: ''}});
     await pbpLibAskRefresh();
     return {before, after: pane.scrollTop, open: disclosure().open, evidence: round().querySelector(':scope > details').open,
       focus: document.activeElement === disclosure().querySelector('summary')};
   }, fixture.target);
   check('inserting an earlier round on refresh preserves focus and separate Markdown and evidence disclosures',
     retained.open && !retained.evidence && retained.focus && retained.before === retained.after, retained);
   await search.fill('surrounding words');
   await page.setViewportSize({width: 390, height: 640});
   await page.locator('.ask-library-back').click();
   await row.click();
   const versions = page.locator('#ask-library-detail details[data-ask-versions="1"]');
   const old = await landing(fixture.oldId);
   check('a narrow-screen earlier-version hit opens only the versions disclosure and lands on its round',
     await versions.evaluate(el => el.open) && await page.locator('.ask-library-round > .ask-library-evidence[open]').count() === 0 &&
     await page.locator('.ask-library-answer details[open]').count() === 1 &&
     old.inPane && old.scroll > 0 && await page.locator('.ask-library-back').evaluate(el => document.activeElement === el), old);
   const preserved = await page.evaluate(async () => {
     const pane = document.getElementById('ask-library-detail-pane');
     pane.querySelector('[data-ask-versions]').open = false;
     pane.scrollTop = 120;
     const before = pane.scrollTop;
     await pbpLibAskRefresh();
     return {before, after: pane.scrollTop, open: pane.querySelector('[data-ask-versions]').open};
   });
   check('background refresh respects the manually collapsed versions and reading position',
     preserved.before > 0 && preserved.before === preserved.after && !preserved.open, preserved);
   await page.locator('.ask-library-back').click();
   await search.fill('example.test/reading');
   await row.click();
   check('a URL-only hit opens at the article heading without expanding earlier versions',
     await page.locator('#ask-library-detail-pane').evaluate(pane => pane.scrollTop === 0) && !await versions.evaluate(el => el.open));
   await page.locator('.ask-library-back').click();
   await search.fill('nothing matches this phrase');
   const clear = page.locator('#ask-library-empty button.btn.btn-sm.ghost');
   const none = await countText();
   check('a search with no hits offers a clear button and announces zero results',
     await clear.isVisible() && JSON.stringify(none) === JSON.stringify(await wanted('0 / 3','0 / 2')), none);
   await clear.click();
   check('clearing the search restores all rows, the render cap and focus to search',
     await search.inputValue() === '' && await page.locator('.ask-library-hit').count() === 3 && await snippet.count() === 0 &&
     await search.evaluate(el => document.activeElement === el && _libAskRenderLimit === PBP_ASK_RENDER_BATCH));
   const names = await page.evaluate(() => {
     const naming = (title, q = '', url = '') => pbpLibAskFilename({title, records: [{q}], url});
     const cases = () => [
       naming('讀書/筆記:*?'), naming('', '下一題'), naming('', '', 'https://example.test/path'),
       naming('... '), naming('', '', 'file:///local'), naming('untitled'), naming('NUL .log'),
       naming('𠀀'.repeat(85)), naming('\uD800a\uDC00'), naming('CONIN$'),
     ];
     const shared = safeFilename, loaded = cases();
     try { globalThis.safeFilename = undefined; return {loaded, fallback: cases()}; }
     finally { globalThis.safeFilename = shared; }
   });
   const expected = ['讀書_筆記___.md', '下一題.md', 'https___example.test_path.md', 'questions-and-answers.md',
     'questions-and-answers.md', 'untitled.md', '_NUL .log.md', '𠀀'.repeat(60) + '.md', '_a_.md', '_CONIN$.md'];
   check('filenames have safe CJK, URL and fallback stems, reserved-name and byte limits, even without md-convert',
     JSON.stringify(names.loaded) === JSON.stringify(expected) && JSON.stringify(names.fallback) === JSON.stringify(expected), names);
   await row.click();
   const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#ask-library-detail .ask-library-actions button').nth(1).click()]);
   check('the actual Markdown download is named after the selected article',
     download.suggestedFilename() === fixture.title + '.md', download.suggestedFilename());
 } finally { await page.close(); }
}

async function checkLibraryRouting(reader, openReader, sw, base, first) {
 const askUrl = base + '/library.html#ask';
 const versionsUrl = base + '/library.html?askSession=' + encodeURIComponent(first.id) + '#ask';
 const vocabUrl = base + '/library.html#vocab';
 const tabsAt = url => sw.evaluate(async url => (await chrome.tabs.query({}))
   .filter(tab => (tab.pendingUrl || tab.url) === url).map(tab => tab.id), url);
 const newTabFrom = async (url, click) => {
   const [tab] = await Promise.all([context.waitForEvent('page'), click()]);
   await tab.waitForURL(url);
   return tab;
 };
 const waitForForeground = async page => {
   const id = await page.evaluate(async () => (await chrome.tabs.getCurrent()).id);
   const deadline = Date.now() + 5000;
   let state;
   do {
     state = await sw.evaluate(async tabId => {
       const [tab, front] = await Promise.all([chrome.tabs.get(tabId), chrome.windows.getLastFocused()]);
       return { active: tab.active, windowFocused: front.focused && front.id === tab.windowId };
     }, id);
     if (state.active && (!headed || state.windowFocused)) return;
     await new Promise(resolve => setTimeout(resolve, 50));
   } while (Date.now() < deadline);
   throw new Error('Expected active history or reader tab ' + id + ' in the foreground: ' + JSON.stringify({ headed, ...state }));
 };
 const peer = await context.newPage();
 await openReader('', peer, 'askpeer');
 const peerId = await peer.evaluate(async () => (await chrome.tabs.getCurrent()).id);
 // Dispatch both readers' real listeners in one turn, before either tab query can settle.
 const history = await newTabFrom(askUrl, () => reader.evaluate(id => {
   const [otherReader] = chrome.extension.getViews({ type: 'tab', tabId: id });
   const here = document.getElementById('ask-history');
   const there = otherReader.document.getElementById('ask-history');
   here.click(); there.click(); here.click(); there.click();
 }, peerId));
 const row = history.locator('.ask-library-hit');
 await row.waitFor();
 const historyTab = await history.evaluate(() => chrome.tabs.getCurrent());
 const historyDocument = await history.evaluate(() => performance.timeOrigin);
 check('rapid history clicks in two readers open one ordinary list',
   (await tabsAt(askUrl)).length === 1 && await row.getAttribute('data-session') === first.id && !await row.getAttribute('aria-current'));
 const search = history.locator('#ask-library-search');
 const question = first.records[0].q;
 await search.fill(question);

 await reader.bringToFront();
 const versions = await newTabFrom(versionsUrl, () => reader.locator('.ask-versions').click());
 const earlier = versions.locator('#ask-library-detail > details');
 await earlier.locator('summary').first().click();
 check('the reader versions button opens its own selected session and earlier answer',
   await versions.locator('.ask-library-hit[aria-current="true"]').getAttribute('data-session') === first.id &&
   await earlier.locator('.ask-library-question').innerText() === question);
 check('opening versions preserves the generic list and its search',
   history.url() === askUrl && await history.evaluate(() => performance.timeOrigin) === historyDocument &&
   !await row.getAttribute('aria-current') && await search.inputValue() === question);

 await history.bringToFront();
 await row.click();
 await search.focus();
 await versions.bringToFront(); // Leave the ordinary history inactive in this window.
 const peerWindow = await sw.evaluate(tabId => chrome.windows.create({ tabId, focused: true }), peerId);
 await waitForForeground(peer);
 check('the second reader is in a different window and its history target is inactive',
   peerWindow.id !== historyTab.windowId && !await sw.evaluate(async id => (await chrome.tabs.get(id)).active, historyTab.id));
 await peer.locator('#ask-history').click();
 await waitForForeground(history);
 check('cross-window history reuses the same document, selection and search',
   (await tabsAt(askUrl)).length === 1 && await history.evaluate(() => performance.timeOrigin) === historyDocument &&
   await row.getAttribute('aria-current') === 'true' && await search.inputValue() === question &&
   await search.evaluate(el => el === document.activeElement));
 check('reactivating ordinary history leaves the version disclosure open',
   versions.url() === versionsUrl && await earlier.evaluate(el => el.open));
 await peer.close();
 await history.close();
 await reader.bringToFront();
 const fromVersions = await newTabFrom(askUrl, () => reader.locator('#ask-history').click());
 await fromVersions.locator('.ask-library-hit').waitFor();
 check('a session-specific tab alone cannot take over the ordinary history list',
   versions.url() === versionsUrl && await earlier.evaluate(el => el.open) &&
   !await fromVersions.locator('.ask-library-hit').getAttribute('aria-current'));
 await fromVersions.close();

 // Edit a note saved by the real reader in the session-specific library.
 const quote = await reader.locator('#rendered-view p[data-pb]').first().evaluate(async paragraph => {
   const range = document.createRange();
   range.selectNodeContents(paragraph);
   if (!await pbpHlAttachNote({ range }, 'Original note')) throw new Error('Could not save the fixture note');
   return paragraph.textContent;
 });
 await versions.bringToFront();
 await versions.locator('#lib-tab-notes').click();
 await versions.locator('#notes-filter').fill(quote);
 await versions.locator('#notes-list .notes-hit-btn').filter({ hasText: quote }).click();
 await versions.locator('#notes-detail .notes-note-edit').click();
 const draft = versions.locator('#notes-detail textarea');
 const draftText = 'An unsaved note';
 await draft.fill(draftText);
 // A live highlights refresh may replace the textarea. Select from the
 // keyboard so the action reaches the editor the user is actually typing in.
 for (let i = 0; i < draftText.length; i++) await versions.keyboard.press('ArrowLeft');
 for (let i = 0; i < 6; i++) await versions.keyboard.press('ArrowRight');
 for (let i = 0; i < 4; i++) await versions.keyboard.press('Shift+ArrowLeft');
 const noteState = () => versions.evaluate(() => {
   const input = document.querySelector('#notes-detail textarea');
   return {
     url: location.href,
     document: performance.timeOrigin,
     filter: document.querySelector('#notes-filter')?.value,
     excerpt: document.querySelector('#notes-detail [aria-current="true"] .notes-excerpt-quote')?.innerText,
     text: input?.value,
     focused: !!input && document.activeElement === input,
     selection: input && [input.selectionStart, input.selectionEnd, input.selectionDirection],
   };
 });
 const before = await noteState();
 const expectedUrl = versionsUrl.replace('#ask', '#notes');
 const preservesDraft = state => state.url === expectedUrl && state.document === before.document
   && state.filter === quote && state.excerpt === quote && state.text === draftText
   && state.focused && state.selection?.[0] === 2 && state.selection[1] === 6 && state.selection[2] === 'backward';
 check('the Notes editor has the intended draft and selection before leaving', preservesDraft(before), before);
 const options = await context.newPage();
 await options.goto(base + '/options.html#vocab');
 const vocab = await newTabFrom(vocabUrl, () => options.locator('#vocab-open-library').click());
 await waitForForeground(vocab);
 const background = await noteState();
 check('settings vocabulary preserves the only library tab and its unsaved Notes edit',
   preservesDraft(background), { before, background });
 await versions.bringToFront();
 await waitForForeground(versions);
 await versions.locator('#notes-list[aria-busy="false"]').waitFor();
 const returned = await noteState();
 check('returning to Notes preserves the draft, focus and selected text',
   preservesDraft(returned), { before, background, returned });
 await versions.close();
 const vocabDocument = await vocab.evaluate(() => performance.timeOrigin);
 const vocabSearch = vocab.locator('#vocab-search');
 await vocabSearch.fill('unfinished search');
 await options.bringToFront();
 await options.locator('#vocab-open-library').click();
 await waitForForeground(vocab);
 check('settings reuses the exact vocabulary tab and keeps its search',
   (await tabsAt(vocabUrl)).length === 1 && await vocabSearch.inputValue() === 'unfinished search');
 await options.close();
 await reader.bringToFront();
 const reopened = await newTabFrom(askUrl, () => reader.locator('#ask-history').click());
 await reopened.locator('.ask-library-hit').waitFor();
 check('opening Ask with only the vocabulary library open preserves its document and filter',
   vocab.url() === vocabUrl && await vocab.evaluate(() => performance.timeOrigin) === vocabDocument &&
   await vocabSearch.inputValue() === 'unfinished search' && (await tabsAt(askUrl)).length === 1);
 await reopened.close();
 await vocab.close();
 await reader.bringToFront();
}
try{
 context=await chromium.launchPersistentContext(profile,{headless:!headed,executablePath:chromium.executablePath(),args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`,'--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
 await context.route(/^https?:/,route=>route.abort());
 const sw=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');const base='chrome-extension://'+new URL(sw.url()).hostname;
 await sw.evaluate(()=>chrome.storage.local.set({pinboardToken:'obf:'+btoa('ask-fixture:only-test'),optSyncEnabled:false,optLang:'zh_TW',previewAiEnabled:true,aiProvider:'openai',openaiApiKey:'fixture',md_preview_data_asktest:{markdown:'# A reading example\n\nThe surface of the table is scratched.\n\nA second paragraph supports discussion.',contentHtml:'',title:'Reading',url:'https://example.com/ask-history',baseUrl:'https://example.com/',account:'ask-fixture',tags:[],tokens:0,hasApiKey:true,source:'local',math:false,forum:false,ts:Date.now()}}));
 const previewFixture=await sw.evaluate(async()=> (await chrome.storage.local.get('md_preview_data_asktest')).md_preview_data_asktest);
 const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));page.on('console',message=>{if(message.type()==='warning'||message.type()==='error')console.log(message.type(),message.text());});await page.setViewportSize({width:1280,height:900});
 async function open(query='', reader=page, key='asktest', payload=previewFixture) {
   await sw.evaluate(({key, payload}) => chrome.storage.local.set({['md_preview_data_' + key]: payload}), {key, payload});
   await reader.goto(base + '/md-preview.html?k=' + key + query);
   await reader.waitForFunction(() => typeof _pbpAskState !== 'undefined' && !!_pbpAskState);
   await reader.evaluate(()=>{window.fixtureCalls=0;getOrCreateInflight=(_key,fn)=>fn();callAIStream=async(_s,_prompt,opts,stream)=>{await opts.beforeRequest?.();fixtureCalls++;const text='The table has visible scratches [P1].\n\nCITES:\nP1: "The surface of the table is scratched."';stream(text,text);return text;};pbpAskOpenPanel();});
   await reader.waitForFunction(() => !_pbpAskState.archiveLoading);
 }
 async function send(q){await page.locator('#ask-input').fill(q);await page.locator('#ask-send').click();await page.waitForFunction(()=>!_pbpAskState.running&&_pbpAskState.records.length>0);await page.waitForTimeout(50);}
 await page.emulateMedia({reducedMotion:'reduce'});
 await page.goto(base + '/md-preview.html?k=asktest');
 await page.waitForFunction(() => !!window.pbpAskOpenPanel && !!_pbpAskState);
 await page.evaluate(()=>{
   const read=pbpAskHistGet, ready=new Promise(resolve=>window.releaseRead=resolve);
   pbpAskHistGet=async(...args)=>{await ready;return read(...args)};
 });
 await page.locator('#rendered-view').focus();
 await page.keyboard.press('a');
 const activeId=()=>page.evaluate(()=>document.activeElement.id);
 check('reduced motion gives the loading title focus on first open',await activeId()==='ask-title');
 await page.evaluate(()=>window.releaseRead());
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading);
 check('the ready input inherits title focus',await activeId()==='ask-input');
 await page.keyboard.press('Escape');
 check('closing returns to the reading surface',await activeId()==='rendered-view');
 await page.emulateMedia({reducedMotion:'no-preference'});
 await checkArticleJumps(open, previewFixture);
 await checkSourceRecovery(sw, base, previewFixture);
 await open();await send('What happened?');
 const first=await page.evaluate(async()=>({id:_pbpAskState.sessionId,records:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')}))[0].records,calls:fixtureCalls,pending:_pbpAskUnpersisted.length}));
 check('completed answer saved with evidence',first.records.length===1&&first.records[0].evidence.length===1&&first.pending===0,first);
 await page.locator('.ask-regenerate').click();await page.waitForFunction(()=>!_pbpAskState.running);const version=await page.evaluate(async()=>({records:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')}))[0].records,visible:_pbpAskState.records.length,calls:fixtureCalls}));check('regeneration retains old version',version.records.length===2&&version.records.some(r=>r.replacesId)&&version.visible===1,version);
 await checkLibraryRouting(page, open, sw, base, first);
 await page.locator('#ask-new').click();await send('What is the subject?');const sessions=await page.evaluate(()=>pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')}));check('new conversation retains previous',sessions.length===2,sessions.map(s=>s.id));
 await page.evaluate(()=>{window.originalAppend=_pbpAskArchiveDefaultStore().append;_pbpAskArchiveDefaultStore().append=async()=>{throw new Error('fixture write failure');};});await send('Keep my paid answer');const failed=await page.evaluate(()=>({pending:_pbpAskUnpersisted.length,calls:fixtureCalls,status:document.getElementById('ask-storage').textContent}));check('write failure retains completed answer',failed.pending===1,failed);check('unsaved answer cannot regenerate before storage retry',await page.locator('.ask-regenerate').last().isDisabled());await page.evaluate(()=>{_pbpAskArchiveDefaultStore().append=originalAppend;});await page.locator('#ask-storage button').click();await page.waitForFunction(()=>_pbpAskUnpersisted.length===0);check('retry storage makes no AI request',await page.evaluate(()=>fixtureCalls)===failed.calls);
 // G7-02/03: a failed Regenerate, then Retry on its error bar.
 const beforeFail=await page.evaluate(async()=>({lastId:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).find(s=>s.id===_pbpAskState.sessionId).records.slice(-1)[0].id,archived:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).find(s=>s.id===_pbpAskState.sessionId).records.length,calls:fixtureCalls,visible:_pbpAskState.records.length,rounds:_pbpAskState.rounds.length,bubbles:document.querySelectorAll('#ask-thread .ask-a').length}));
 await page.evaluate(()=>{window.goodStream=callAIStream;callAIStream=async(_s,_p,opts)=>{await opts.beforeRequest?.();throw new Error('fixture 429');};});
 await page.locator('.ask-regenerate').last().click();await page.waitForSelector('#ask-thread .ask-a .ask-retry');
 check('failed regenerate keeps the old answer beside the error bar',await page.evaluate(()=>{const a=document.querySelector('#ask-thread .ask-a:last-of-type');return !!a.querySelector('.ask-err')&&a.querySelectorAll('.ask-regenerate').length===1&&!_pbpAskState.running;}));
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:false}));await page.waitForFunction(()=>!pbpAiAvailable(_pbpAskState.s));
 await page.locator('#ask-thread .ask-retry').click();
 check('retry with AI off leaves the error bar and no shimmer',await page.evaluate(()=>{const a=document.querySelector('#ask-thread .ask-a:last-of-type');return !!a.querySelector('.ask-err')&&!!a.querySelector('.ask-retry')&&!a.classList.contains('streaming')&&!a.hasAttribute('aria-busy');}));
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:true}));await page.waitForFunction(()=>pbpAiAvailable(_pbpAskState.s));
 await page.evaluate(()=>{window.lastPrompt='';callAIStream=(s,p,o,st)=>{window.lastPrompt=String(p);return goodStream(s,p,o,st);};});
 await page.locator('#ask-thread .ask-retry').click();await page.waitForFunction(()=>!_pbpAskState.running&&!document.querySelector('#ask-thread .ask-retry'));await page.waitForTimeout(100);
 const retried=await page.evaluate(async()=>{const s=(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).find(x=>x.id===_pbpAskState.sessionId);return {replaces:s.records[s.records.length-1].replacesId,promptHasOld:window.lastPrompt.includes('The table has visible scratches [P1]'),records:s.records,visible:_pbpAskState.records.length,rounds:_pbpAskState.rounds.length,pending:_pbpAskUnpersisted.length,bubbles:document.querySelectorAll('#ask-thread .ask-a').length,regen:document.querySelectorAll('#ask-thread .ask-a:last-of-type .ask-regenerate').length};});
 check('retry after failed regenerate replaces the round instead of appending',retried.records.length===beforeFail.archived+1&&!!retried.records[retried.records.length-1].replacesId&&retried.visible===beforeFail.visible&&retried.rounds===beforeFail.rounds&&retried.pending===0&&retried.replaces===beforeFail.lastId&&retried.bubbles===beforeFail.bubbles&&retried.regen===1,{beforeFail,retried:{...retried,records:retried.records.map(r=>({id:r.id,replacesId:r.replacesId}))}});

 // Review: failed Regenerate of Q1, then Q2, then Retry on Q1 must not replace Q2.
 await page.locator('#ask-new').click();
 await send('Round one question');
 await page.evaluate(()=>{window.goodStream=window.goodStream||callAIStream;callAIStream=async(_s,_p,opts)=>{await opts.beforeRequest?.();fixtureCalls++;throw new Error('fixture 429');};});
 await page.locator('.ask-regenerate').last().click();await page.waitForSelector('#ask-thread .ask-a .ask-retry');
 await page.evaluate(()=>{callAIStream=async(_s,_p,opts,stream)=>{await opts.beforeRequest?.();fixtureCalls++;const t='Second answer [P1].\n\nCITES:\nP1: "The surface of the table is scratched."';stream(t,t);return t;};});
 await page.locator('#ask-input').fill('Round two question');await page.locator('#ask-send').click();
 await page.waitForFunction(()=>!_pbpAskState.running&&_pbpAskState.records.length===2);await page.waitForTimeout(100);
 // A-01 (user ruling): starting the next question puts the failed Regenerate back to its old answer.
 const q2=await page.evaluate(async()=>{const bubbles=[...document.querySelectorAll('#ask-thread .ask-a')];const q1=bubbles[0];return {records:_pbpAskState.records.map(r=>r.q),rounds:_pbpAskState.rounds.map(r=>r.q),bubbles:bubbles.length,retry:document.querySelectorAll('#ask-thread .ask-retry').length,err:document.querySelectorAll('#ask-thread .ask-err').length,q1Old:!!q1&&q1.textContent.includes('The table has visible scratches')&&q1.querySelectorAll('.ask-regenerate').length===1,q1Busy:!!q1&&(q1.classList.contains('streaming')||q1.hasAttribute('aria-busy')),pendingMark:bubbles.some(b=>b._askPendingRestore),arch:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).find(s=>s.id===_pbpAskState.sessionId).records.map(r=>({q:r.q,replacesId:r.replacesId||''}))};});
 check('a new question restores the failed regenerate without its error bar',q2.bubbles===2&&q2.retry===0&&q2.err===0&&q2.q1Old&&!q2.q1Busy&&!q2.pendingMark,q2);
 check('restoring the failed regenerate leaves records and archive unchanged',JSON.stringify(q2.records)===JSON.stringify(['Round one question','Round two question'])&&JSON.stringify(q2.rounds)===JSON.stringify(q2.records)&&JSON.stringify(q2.arch)===JSON.stringify([{q:'Round one question',replacesId:''},{q:'Round two question',replacesId:''}]),q2);
 // A new question that never starts (AI off) keeps the error bar; Retry still replaces the last round.
 await page.locator('#ask-new').click();
 await send('Lone question');
 await page.evaluate(()=>{callAIStream=async(_s,_p,opts)=>{await opts.beforeRequest?.();fixtureCalls++;throw new Error('fixture 429');};});
 await page.locator('.ask-regenerate').last().click();await page.waitForSelector('#ask-thread .ask-a .ask-retry');
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:false}));await page.waitForFunction(()=>!pbpAiAvailable(_pbpAskState.s));
 await page.evaluate(async()=>{document.getElementById('ask-input').value='Never sent';await _pbpAskSend();});
 const blocked=await page.evaluate(()=>({bubbles:document.querySelectorAll('#ask-thread .ask-a').length,retry:document.querySelectorAll('#ask-thread .ask-retry').length,err:document.querySelectorAll('#ask-thread .ask-err').length}));
 check('a new question that never starts keeps the error bar and Retry',blocked.bubbles===1&&blocked.retry===1&&blocked.err===1,blocked);
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:true}));await page.waitForFunction(()=>pbpAiAvailable(_pbpAskState.s));
 await page.evaluate(()=>{callAIStream=window.goodStream;});
 const loneBefore=await page.evaluate(()=>fixtureCalls);
 await page.locator('#ask-thread .ask-retry').click();await page.waitForFunction(()=>!_pbpAskState.running&&!document.querySelector('#ask-thread .ask-retry'));await page.waitForTimeout(100);
 const lone=await page.evaluate(async()=>({records:_pbpAskState.records.map(r=>r.q),bubbles:document.querySelectorAll('#ask-thread .ask-a').length,calls:fixtureCalls,arch:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).find(s=>s.id===_pbpAskState.sessionId).records.map(r=>({q:r.q,replacesId:r.replacesId||''}))}));
 check('retry after a blocked new question still replaces the last round',lone.calls===loneBefore+1&&JSON.stringify(lone.records)===JSON.stringify(['Lone question'])&&lone.bubbles===1&&lone.arch.length===2&&!!lone.arch[1].replacesId,{loneBefore,lone});
 // Review must-fix: Regenerate (not Retry) on a failed Regenerate must drop the restore mark.
 await page.locator('#ask-new').click();
 await page.evaluate(()=>{window.answerStream=label=>async(_s,_p,opts,stream)=>{await opts.beforeRequest?.();fixtureCalls++;const t=label+' answer [P1].\n\nCITES:\nP1: "The surface of the table is scratched."';stream(t,t);return t;};window.failStream=async(_s,_p,opts)=>{await opts.beforeRequest?.();fixtureCalls++;throw new Error('fixture 429');};});
 await page.evaluate(()=>{callAIStream=answerStream('ORIGINAL');});await send('Mark one question');
 await page.evaluate(()=>{callAIStream=failStream;});
 await page.locator('.ask-regenerate').last().click();await page.waitForSelector('#ask-thread .ask-a .ask-retry');
 await page.evaluate(()=>{callAIStream=answerStream('REGENERATED');});
 await page.locator('#ask-thread .ask-a .ask-regenerate').last().click();await page.waitForFunction(()=>!_pbpAskState.running&&!document.querySelector('#ask-thread .ask-retry'));await page.waitForTimeout(100);
 const regenOk=await page.evaluate(()=>({mark:!!document.querySelector('#ask-thread .ask-a')._askPendingRestore,text:document.querySelector('#ask-thread .ask-a').textContent}));
 check('regenerate after a failed regenerate clears the restore mark',!regenOk.mark&&regenOk.text.includes('REGENERATED')&&!regenOk.text.includes('ORIGINAL'),regenOk);
 await page.locator('#ask-input').fill('Mark two question');await page.locator('#ask-send').click();
 await page.waitForFunction(()=>!_pbpAskState.running&&_pbpAskState.records.length===2);await page.waitForTimeout(100);
 const afterMark=await page.evaluate(()=>{const q1=document.querySelector('#ask-thread .ask-a');return {text:q1.textContent,rec:String(_pbpAskState.records[0].a||_pbpAskState.records[0].answer||'')};});
 check('a new question keeps the successful regenerate on screen',afterMark.text.includes('REGENERATED')&&!afterMark.text.includes('ORIGINAL')&&afterMark.rec.includes('REGENERATED'),afterMark);
 // Two failed Regenerates in a row, then a new question: no error bar or Retry may come back.
 await page.locator('#ask-new').click();
 await page.evaluate(()=>{callAIStream=answerStream('FIRST');});await send('Twice one question');
 await page.evaluate(()=>{callAIStream=failStream;});
 await page.locator('.ask-regenerate').last().click();await page.waitForSelector('#ask-thread .ask-a .ask-retry');
 await page.locator('#ask-thread .ask-a .ask-regenerate').last().click();await page.waitForFunction(()=>!_pbpAskState.running&&!!document.querySelector('#ask-thread .ask-retry'));await page.waitForTimeout(50);
 const twice=await page.evaluate(()=>({err:document.querySelectorAll('#ask-thread .ask-err').length,retry:document.querySelectorAll('#ask-thread .ask-retry').length}));
 check('a second failed regenerate shows a single error bar',twice.err===1&&twice.retry===1,twice);
 await page.evaluate(()=>{callAIStream=answerStream('LATER');});
 await page.locator('#ask-input').fill('Twice two question');await page.locator('#ask-send').click();
 await page.waitForFunction(()=>!_pbpAskState.running&&_pbpAskState.records.length===2);await page.waitForTimeout(100);
 const twiceAfter=await page.evaluate(()=>{const q1=document.querySelector('#ask-thread .ask-a');return {err:document.querySelectorAll('#ask-thread .ask-err').length,retry:document.querySelectorAll('#ask-thread .ask-retry').length,q1First:q1.textContent.includes('FIRST'),regen:q1.querySelectorAll('.ask-regenerate').length};});
 check('two failed regenerates then a new question leave no error bar or Retry',twice.err===1&&twiceAfter.err===0&&twiceAfter.retry===0&&twiceAfter.q1First&&twiceAfter.regen===1,twiceAfter);
 await page.evaluate(()=>{callAIStream=window.goodStream;});
 // A-02 (user ruling): Retry on a plain failed question that is no longer the last round moves the round to the end first.
 const askScreen=()=>page.evaluate(()=>[...document.querySelectorAll('#ask-thread .ask-q')].map(q=>q.textContent));
 const askOrder=()=>page.evaluate(async()=>{const s=(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).find(x=>x.id===_pbpAskState.sessionId);const ex=await pbpAskExportSnapshot({url:_pbpAskState.url,account:_pbpAskState.account});const kids=[...document.getElementById('ask-thread').children].filter(el=>el.matches('.ask-q,.ask-a'));return {screen:[...document.querySelectorAll('#ask-thread .ask-q')].map(q=>q.textContent),pairs:kids.every((el,i)=>i%2?el.matches('.ask-a')&&el.dataset.askQuestion===kids[i-1].textContent:el.matches('.ask-q')),records:_pbpAskState.records.map(r=>r.q),rounds:_pbpAskState.rounds.map(r=>r.q),archive:s?s.records.map(r=>r.q):[],exported:(ex.rounds||[]).map(r=>r.q),err:document.querySelectorAll('#ask-thread .ask-err').length,retry:document.querySelectorAll('#ask-thread .ask-retry').length};});
 await page.locator('#ask-new').click();
 await page.evaluate(()=>{callAIStream=failStream;});
 await page.locator('#ask-input').fill('Order one question');await page.locator('#ask-send').click();await page.waitForSelector('#ask-thread .ask-retry');await page.waitForFunction(()=>!_pbpAskState.running);
 await page.evaluate(()=>{callAIStream=answerStream('SECOND');});await send('Order two question');
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:false}));await page.waitForFunction(()=>!pbpAiAvailable(_pbpAskState.s));
 await page.locator('#ask-thread .ask-retry').click();await page.waitForTimeout(50);
 const gated=await askOrder();
 check('retry with AI off moves no round',JSON.stringify(gated.screen)===JSON.stringify(['Order one question','Order two question'])&&gated.retry===1&&gated.err===1,gated);
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:true}));await page.waitForFunction(()=>pbpAiAvailable(_pbpAskState.s));
 await page.evaluate(()=>{window.orderPrompts=[];const s=answerStream('FIRST');callAIStream=(a,p,o,st)=>{window.orderPrompts.push(String(p));return s(a,p,o,st);};});
 await page.locator('#ask-thread .ask-retry').focus();await page.keyboard.press('Enter');
 await page.waitForFunction(()=>!_pbpAskState.running&&!document.querySelector('#ask-thread .ask-retry'));await page.waitForTimeout(150);
 const moved=await askOrder();
 const movedFocus=await page.evaluate(()=>{const bubbles=document.querySelectorAll('#ask-thread .ask-a');const t=document.getElementById('ask-thread');return {inLast:bubbles[bubbles.length-1].contains(document.activeElement),pinned:t.scrollHeight-t.scrollTop-t.clientHeight<=2,promptHasSecond:window.orderPrompts.slice(-1)[0].includes('Order two question')};});
 const want=JSON.stringify(['Order two question','Order one question']);
 check('retry of an earlier failed question moves it to the end everywhere',JSON.stringify(moved.screen)===want&&moved.pairs&&JSON.stringify(moved.records)===want&&JSON.stringify(moved.rounds)===want&&JSON.stringify(moved.archive)===want&&JSON.stringify(moved.exported)===want&&moved.err===0&&moved.retry===0,moved);
 check('the moved round keeps focus and is scrolled into view',movedFocus.inLast&&movedFocus.pinned&&movedFocus.promptHasSecond,movedFocus);
 // Last round failing: Retry stays in place.
 await page.locator('#ask-new').click();
 await page.evaluate(()=>{callAIStream=answerStream('ONE');});await send('Tail one question');
 await page.evaluate(()=>{callAIStream=failStream;});
 await page.locator('#ask-input').fill('Tail two question');await page.locator('#ask-send').click();await page.waitForSelector('#ask-thread .ask-retry');await page.waitForFunction(()=>!_pbpAskState.running);
 await page.evaluate(()=>{callAIStream=answerStream('TWO');});
 await page.locator('#ask-thread .ask-retry').click();await page.waitForFunction(()=>!_pbpAskState.running&&!document.querySelector('#ask-thread .ask-retry'));await page.waitForTimeout(100);
 const tail=await askOrder();const tailWant=JSON.stringify(['Tail one question','Tail two question']);
 check('retry of the last failed question stays in place',JSON.stringify(tail.screen)===tailWant&&tail.pairs&&JSON.stringify(tail.records)===tailWant&&JSON.stringify(tail.archive)===tailWant,tail);
 // Q1 plain failure, Q2 ok, Q2 regenerate fails, Retry Q1: Q2 goes back to its old answer.
 await page.locator('#ask-new').click();
 await page.evaluate(()=>{callAIStream=failStream;});
 await page.locator('#ask-input').fill('Mix one question');await page.locator('#ask-send').click();await page.waitForSelector('#ask-thread .ask-retry');await page.waitForFunction(()=>!_pbpAskState.running);
 await page.evaluate(()=>{callAIStream=answerStream('MIXOLD');});await send('Mix two question');
 await page.evaluate(()=>{callAIStream=failStream;});
 await page.locator('#ask-thread .ask-a .ask-regenerate').last().click();await page.waitForFunction(()=>!_pbpAskState.running&&document.querySelectorAll('#ask-thread .ask-retry').length===2);
 await page.evaluate(()=>{callAIStream=answerStream('MIXONE');});
 await page.locator('#ask-thread .ask-a').first().locator('.ask-retry').click();
 await page.waitForFunction(()=>!_pbpAskState.running&&!document.querySelector('#ask-thread .ask-retry'));await page.waitForTimeout(100);
 const mix=await askOrder();
 const mixQ2=await page.evaluate(()=>{const a=document.querySelector('#ask-thread .ask-a');return {text:a.textContent,mark:!!a._askPendingRestore,busy:a.classList.contains('streaming')||a.hasAttribute('aria-busy')};});
 const mixWant=JSON.stringify(['Mix two question','Mix one question']);
 check('retrying an earlier question restores a failed regenerate on the round it passes',JSON.stringify(mix.screen)===mixWant&&mix.pairs&&JSON.stringify(mix.records)===mixWant&&JSON.stringify(mix.archive)===mixWant&&mix.err===0&&mix.retry===0&&mixQ2.text.includes('MIXOLD')&&!mixQ2.mark&&!mixQ2.busy,{mix,mixQ2});
 // Reopening the moved conversation keeps the same order.
 const orderSid=await page.evaluate(()=>_pbpAskState.sessionId);
 await open('&askSession='+orderSid);await page.waitForFunction(()=>document.querySelectorAll('#ask-thread .ask-q').length===2);
 check('reopened conversation keeps the moved order',JSON.stringify(await askScreen())===mixWant,await askScreen());
 // G7-01 end to end: raw model output with P0 cite, control chars; nothing may stay unsaved.
 await page.locator('#ask-new').click();
 await page.evaluate(()=>{callAIStream=async(_s,_p,opts,stream)=>{await opts.beforeRequest?.();const t='Body with\u000b control [P0] and [P1].\n\nCITES:\nP0: "The surface of the table is scratched."\nP1: "The surface of the table is scratched."';stream(t,t);return t;};});
 await send('Why\fnot');
 await page.waitForTimeout(150);
 const g701=await page.evaluate(async()=>{const s=(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).find(x=>x.id===_pbpAskState.sessionId);const r=s&&s.records[s.records.length-1];return {pending:_pbpAskUnpersisted.length,failedMsg:document.getElementById('ask-storage').textContent.includes(t('askSaveFailed')),saved:!!r,badP:r?[...(r.cites||[]),...(r.evidence||[])].some(c=>c.p===0):null,ctrl:r?/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(r.q+r.a):null};});
 check('raw P0 cite and control characters still save',g701.pending===0&&g701.saved&&g701.badP===false&&g701.ctrl===false&&!g701.failedMsg,g701);
 const sessionsBeforeTemp=(await page.evaluate(()=>pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')}))).length;
 await page.locator('#ask-new').click();await page.locator('#ask-temporary').focus();await page.keyboard.press('Space');
 check('temporary checkbox keeps native keyboard behavior without redundant help',await page.evaluate(()=>document.getElementById('ask-temporary').checked&&document.querySelector('#ask-temporary + svg')&&document.getElementById('ask-storage').textContent===''&&!document.getElementById('ask-temporary-label').hasAttribute('title')));
 await send('Temporary question');const temp=await page.evaluate(async()=>({sessions:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture')})).length,exported:(await pbpAskExportSnapshot({url:_pbpAskState.url,account:_pbpAskState.account})).count,pending:_pbpAskUnpersisted.length,status:document.getElementById('ask-storage').textContent}));check('temporary conversation stays memory-only and exportable without a saved-status label',temp.sessions===sessionsBeforeTemp&&temp.exported===1&&temp.pending===0&&temp.status==='',{...temp,sessionsBeforeTemp});
 // Use the real duplicate-title path: the first H1 starts at the very top.
 await open('&askSession='+first.id, page, 'asktest', {...previewFixture, title: 'A reading example'});
 check('explicit session restored',await page.evaluate(()=>_pbpAskState.sessionId)===first.id);await page.waitForFunction(()=>document.querySelectorAll('#ask-thread .ask-a').length===1);
 await page.setViewportSize({width:360,height:900});await page.screenshot({path:out+'/reader-zh-TW-360.png',animations:'disabled'});const geometry=await page.evaluate(()=>({width:innerWidth,overflow:document.documentElement.scrollWidth,buttons:[...document.querySelectorAll('#ask-panel .panel-head button')].map(el=>({id:el.id,x:el.getBoundingClientRect().x,right:el.getBoundingClientRect().right}))}));check('narrow toolbar stays in viewport',geometry.buttons.every(b=>b.x>=0&&b.right<=geometry.width),geometry);
 check('IME Escape leaves the image action and highlighter alone while composing in Ask', await page.evaluate(() => {
   const input = document.getElementById('ask-input');
   input.focus();
   return [_pbpExplainEnsureImgBtn(), _pbpHlEnsureBar()].every(pop => {
     pop.showPopover();
     try {
       const intact = [{ isComposing:true }, { keyCode:229 }].every(ime => {
         const event = new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true, ...ime});
         input.dispatchEvent(event);
         return !event.defaultPrevented && pop.matches(':popover-open') && !document.getElementById('ask-panel').hidden;
       });
       input.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}));
       return intact && !pop.matches(':popover-open') && !document.getElementById('ask-panel').hidden;
     } finally { if (pop.matches(':popover-open')) pop.hidePopover(); }
   });
 }));
 await page.locator('#ask-clear').click();
 await page.keyboard.press('Escape');
 check('Escape cancels deletion before closing Ask and returns to Clear', await page.evaluate(() =>
   !document.getElementById('ask-clear-confirm') && document.activeElement.id === 'ask-clear' &&
   !document.getElementById('ask-panel').hidden && _pbpAskState.records.length === 1));
 await page.locator('#ask-clear').click();
 await page.evaluate(() => { _pbpAskSetOpen(false); pbpAskOpenPanel(); });
 check('closing Ask drops the pending confirmation', await page.evaluate(() =>
   !document.getElementById('ask-clear-confirm') && _pbpAskState.records.length === 1));
 // Search shares the screen with a bottom sheet on phones and a side panel
 // on desktop. The reader controls and the query must stay operable together.
 await page.locator('#rail-toggle').focus();
 await page.keyboard.press('/');
 await page.locator('#search-input').fill('surface');
 await page.keyboard.press('Enter');
 check('the article has no separate heading to push its first hit down',
   await page.locator('#article-title').evaluate(el => el.hidden));
 for (const width of [320, 360, 380, 381, 1300]) {
   await page.setViewportSize({width, height:900});
   await page.locator('#search-input').fill('A reading example');
   await page.keyboard.press('Enter');
   await page.screenshot({path:out+'/reader-search-'+width+'.png', animations:'disabled'});
   const fit = await page.evaluate(() => {
     const rect = id => document.getElementById(id).getBoundingClientRect();
     const bar = rect('search-pop'), toggle = rect('rail-toggle'), panel = rect('ask-panel');
     const hit = _pbpSearchState.ranges[_pbpSearchState.idx]?.getBoundingClientRect();
     const controls = [...document.querySelectorAll('#search-pop > *')].map(el => el.getBoundingClientRect());
     return {
       first: hit?.top, barBottom: bar.bottom,
       left: bar.left, right: bar.right, toggle: toggle.right,
       edge: panel.left > innerWidth / 2 ? panel.left : document.documentElement.clientWidth,
       input: rect('search-input').width,
       gap: rect('search-regex').left - rect('search-input').right,
       inside: controls.every(r => r.width > 0 && r.left >= bar.left && r.right <= bar.right && r.top >= bar.top && r.bottom <= bar.bottom),
     };
   });
   check('the first heading clears search at '+width, fit.first >= fit.barBottom, fit);
   check('search clears the menu and Ask at '+width, fit.inside && fit.left >= fit.toggle && fit.right <= fit.edge && fit.input >= 64 && fit.gap >= 0 && fit.gap <= 8, fit);
 }
 await page.keyboard.press('Escape');
 check('Escape dismisses search before Ask', await page.evaluate(() =>
   !document.getElementById('search-pop').matches(':popover-open') && !document.getElementById('ask-panel').hidden));
 await page.locator('#rail-zen-btn').click();
 await page.locator('#zen-exit-btn').focus();
 await page.keyboard.press('/');
 await page.locator('#search-input').waitFor();
 for (const width of [1300, 681, 640, 620, 601, 320]) {
   await page.setViewportSize({width, height:900});
   await page.screenshot({path:out+'/reader-zen-search-'+width+'.png', animations:'disabled'});
   const gap = await page.evaluate(() => document.getElementById('zen-bar').getBoundingClientRect().left -
     document.getElementById('search-pop').getBoundingClientRect().right);
   check('search leaves the zen controls exposed at '+width, gap >= 4, gap);
 }
 await page.keyboard.press('Escape');
 await page.locator('#zen-exit-btn').press('Enter');
 await page.setViewportSize({width:360,height:900});
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:false}));await page.waitForFunction(()=>document.getElementById('ask-input').disabled);check('disabling AI updates open history immediately',await page.evaluate(()=>!pbpAiAvailable(_pbpAskState.s)&&document.querySelector('.ask-regenerate').disabled&&document.getElementById('ask-input').placeholder===t('askConfigureToContinue')));await open('&askSession='+first.id);await page.waitForFunction(()=>_pbpAskState.records.length>0);check('history readable with AI off',await page.evaluate(()=>_pbpAskState.records.length===1&&document.getElementById('ask-input').disabled));
 await page.evaluate(()=>_pbpAskRegenerate(document.querySelector('#ask-thread .ask-a')));check('regenerate cannot bypass AI off',await page.evaluate(()=>fixtureCalls===0&&document.querySelector('.ask-regenerate').disabled));
 await sw.evaluate(()=>chrome.storage.local.set({previewAiEnabled:true}));await page.waitForFunction(()=>!document.getElementById('ask-input').disabled);check('enabling AI restores controls and input hint without reload',await page.evaluate(()=>pbpAiAvailable(_pbpAskState.s)&&!document.querySelector('.ask-regenerate').disabled&&document.getElementById('ask-input').placeholder===t('askPlaceholder')));await open('&askSession=missing-session-id');check('missing session blocks paid request',await page.evaluate(()=>_pbpAskState.archiveMissing&&document.getElementById('ask-send').disabled&&fixtureCalls===0));
 await open('&askSession='+first.id);
 await page.evaluate(async id=>{for(let i=0;i<24;i++)await pbpAskArchiveAppend({owner:pbpDictOwnerScope('ask-fixture'),sessionId:id,url:_pbpAskState.url,title:'Reading',record:{q:'Archived question '+i,a:'Saved answer '+i,cites:[],ts:Date.now()+i,model:'original-model',blocksHash:'',evidence:[]}});},first.id);
 await open('&askSession='+first.id);await page.waitForFunction(()=>document.querySelectorAll('#ask-thread .ask-a').length===25);
 const full=await page.evaluate(async()=>({count:(await pbpAskExportSnapshot({url:_pbpAskState.url,account:_pbpAskState.account})).count,promptRounds:_pbpAskState.rounds.length}));check('archive and export exceed old 20-round cache limit',full.count===25&&full.promptRounds<=20,full);
 // Final R2 #5 + R3 #4 + R3 Adv 1: verify pre-paint prompt history includes prior answers and strips stale [P1] after article replacement while st.rounds is still unset.
 await page.evaluate(async id=>{const fp=pbpAiBlocksFingerprint();await pbpAskArchiveAppend({owner:pbpDictOwnerScope('ask-fixture'),sessionId:id,url:_pbpAskState.url,title:'Reading',record:{q:'Cited question',a:'Cited surface observation [P1].\n\nCITES:\nP1: "The surface of the table is scratched."',cites:[{p:1,quote:'The surface of the table is scratched.'}],ts:Date.now()+999,model:'original-model',blocksHash:fp,evidence:[]}});},first.id);
 const openHeld=async()=>{
   await sw.evaluate(({key, payload}) => chrome.storage.local.set({['md_preview_data_' + key]: payload}), {key:'asktest', payload: previewFixture});
   await page.goto(base + '/md-preview.html?k=asktest&askSession=' + first.id);
   await page.waitForFunction(() => typeof _pbpAskState !== 'undefined' && !!_pbpAskState);
   await page.evaluate(()=>{window._heldRafs=[];window._origRaf=window.requestAnimationFrame;window.requestAnimationFrame=(fn)=>{window._heldRafs.push(fn);return window._heldRafs.length;};window.lastPrompt='';getOrCreateInflight=(_k,fn)=>fn();callAIStream=async(_s,prompt,opts,stream)=>{await opts.beforeRequest?.();window.lastPrompt=String(prompt);const t='Pre-paint follow-up answer.';stream(t,t);return t;};pbpAskOpenPanel();});
   await page.waitForFunction(()=>!_pbpAskState.archiveLoading&&Array.isArray(_pbpAskState._histPromptRounds)&&_pbpAskState._histPromptRounds.length>0);
 };
 await openHeld();
 const prePaintNormal=await page.evaluate(async()=>{const bubblesBefore=document.querySelectorAll('#ask-thread .ask-a').length;const hadRoundsBefore=Array.isArray(_pbpAskState.rounds);document.getElementById('ask-input').value='Follow-up before paint';document.getElementById('ask-send').click();for(let i=0;i<40&&!window.lastPrompt;i++)await new Promise(r=>setTimeout(r,20));return {bubblesBefore,hadRoundsBefore,hasCited:window.lastPrompt.includes('Cited surface observation [P1]')};});
 check('pre-paint follow-up on reopened long archive carries prior prompt history',prePaintNormal.bubblesBefore===0&&!prePaintNormal.hadRoundsBefore&&prePaintNormal.hasCited,prePaintNormal);
 await openHeld();
 const prePaintReplaced=await page.evaluate(async()=>{const bubblesBefore=document.querySelectorAll('#ask-thread .ask-a').length;const hadRoundsBefore=Array.isArray(_pbpAskState.rounds);document.dispatchEvent(new CustomEvent('pbp:article-will-replace',{detail:{revision:99}}));document.dispatchEvent(new CustomEvent('pbp:article-replaced',{detail:{url:_pbpAskState.url,title:'Replaced Track'}}));document.getElementById('ask-input').value='Follow-up after track switch';document.getElementById('ask-send').click();for(let i=0;i<40&&!window.lastPrompt;i++)await new Promise(r=>setTimeout(r,20));return {bubblesBefore,hadRoundsBefore,hasProse:window.lastPrompt.includes('Cited surface observation'),hasStaleCite:window.lastPrompt.includes('Cited surface observation [P1]')};});
 check('pre-paint article replacement keeps archived prose while stripping stale [P1] citations',prePaintReplaced.bubblesBefore===0&&!prePaintReplaced.hadRoundsBefore&&prePaintReplaced.hasProse&&!prePaintReplaced.hasStaleCite,prePaintReplaced);
 await open('&askSession='+first.id);await page.waitForFunction(()=>document.querySelectorAll('#ask-thread .ask-a').length>=25);
 await page.locator('#ask-clear').click();await page.locator('.ask-clear-yes').click();await page.waitForFunction(()=>_pbpAskState.records.length===0);const gone=await page.evaluate(id=>pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture'),sessionId:id}),first.id);check('explicit delete persists',gone.length===0,gone);
 await sw.evaluate(payload=>chrome.storage.local.set({previewAiEnabled:false,md_preview_data_asknone:{...payload,url:'https://example.com/ask-no-history',ts:Date.now()}}),previewFixture);await page.goto(base+'/md-preview.html?k=asknone');await page.waitForSelector('#rendered-view [data-pb]');const noHistory=await page.evaluate(async()=>{await pbpAskInit({});return {state:!!_pbpAskState,entry:!!document.getElementById('ask-open')};});check('AI off without saved history shows no Ask entry',!noHistory.state&&!noHistory.entry,noHistory);
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asktest:payload}),previewFixture);await page.goto(base+'/md-preview.html?k=asktest');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState&&!!document.getElementById('ask-open'));check('AI off with saved history keeps a read-only Ask entry',await page.evaluate(()=>!pbpAiAvailable(_pbpAskState.s)));
 // Connected Drive in waiting_for_retry / offline backoff must NOT mark a healthy local Ask archive broken or disable #ask-input on a new article, while an explicit missing askSession still blocks.
 const warnLogs=[];page.on('console',m=>{if(m.type()==='warning')warnLogs.push(m.text());});
 await sw.evaluate(payload=>chrome.storage.local.set({previewAiEnabled:true,vocabDriveConnected:true,md_preview_data_askbackoff:{...payload,url:'https://example.com/ask-drive-backoff',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=askbackoff');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{const orig=chrome.runtime.sendMessage.bind(chrome.runtime);chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'?Promise.resolve({ok:false,connected:true,code:'waiting_for_retry'}):orig(msg,...rest);pbpAskOpenPanel();});
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading);
 const backoffState=await page.evaluate(()=>{const s=document.getElementById('ask-storage').textContent;return {archiveError:!!_pbpAskState.archiveError,archiveMissing:!!_pbpAskState.archiveMissing,inputDisabled:document.getElementById('ask-input').disabled,hasLoadFailed:s.includes(t('askHistoryLoadFailed')),storageText:s};});
 check('Drive waiting_for_retry leaves new-article Ask input enabled without archiveError or console warning',!backoffState.archiveError&&!backoffState.archiveMissing&&!backoffState.inputDisabled&&!backoffState.hasLoadFailed&&!warnLogs.some(w=>w.includes('archive restore failed')),{backoffState,warnLogs});
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_askbackoff:{...payload,url:'https://example.com/ask-drive-backoff',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=askbackoff&askSession=missing-cloud-session');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{const orig=chrome.runtime.sendMessage.bind(chrome.runtime);chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'?Promise.resolve({ok:false,connected:true,code:'waiting_for_retry'}):orig(msg,...rest);pbpAskOpenPanel();});
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading);
 check('explicit missing askSession still sets archiveMissing during Drive backoff',await page.evaluate(()=>_pbpAskState.archiveMissing&&!_pbpAskState.archiveError&&document.getElementById('ask-input').disabled));
 // Batch 4 regressions: non-blocking cloud prefetch on empty local articles, draft preservation on late sync,
 // account_changed non-poisoning of healthy local IDB, and #ask-new escape hatch during slow explicit-session restore.
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asknb1:{...payload,url:'https://example.com/ask-nonblocking-prefetch',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=asknb1');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   window._askRestoreCalls=0;
   window._resolveAskRestore=null;
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>{
     if(msg?.type==='PBP_ASK_ARCHIVE_RESTORE'){
       window._askRestoreCalls++;
       return new Promise(r=>{window._resolveAskRestore=r;});
     }
     return orig(msg,...rest);
   };
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading,null,{timeout:3000});
 const whileHeld=await page.evaluate(()=>({
   loading:!!_pbpAskState.archiveLoading,
   err:!!_pbpAskState.archiveError,
   inputDisabled:document.getElementById('ask-input').disabled,
   sendDisabled:document.getElementById('ask-send').disabled,
   newDisabled:document.getElementById('ask-new').disabled,
   tempDisabled:document.getElementById('ask-temporary').disabled,
   calls:window._askRestoreCalls
 }));
 check('empty local article unlocks Ask controls immediately while cloud prefetch is still in flight',
   !whileHeld.loading&&!whileHeld.err&&!whileHeld.inputDisabled&&!whileHeld.sendDisabled&&!whileHeld.newDisabled&&!whileHeld.tempDisabled&&whileHeld.calls===1,whileHeld);
 await page.locator('#ask-clear').evaluate(btn => { btn.hidden = false; btn.click(); });
 check('clear confirm opened before cloud prefetch resolves', await page.evaluate(() => !!document.getElementById('ask-clear-confirm')));
 await page.evaluate(async()=>{
   await pbpAskArchiveAppend({
     owner:pbpDictOwnerScope('ask-fixture'),
     sessionId:'cloud-pulled-session-1',
     url:_pbpAskState.url,
     title:'Reading',
     record:{q:'Cloud question',a:'Cloud answer [P1].\n\nCITES:\nP1: "The surface of the table is scratched."',cites:[{p:1,quote:'The surface of the table is scratched.'}],ts:Date.now(),model:'cloud-model',blocksHash:'',evidence:[]}
   });
   window._resolveAskRestore({ok:true,connected:true});
 });
 await page.waitForFunction(()=>document.querySelectorAll('#ask-thread .ask-a').length===1,null,{timeout:3000});
 const hydrated=await page.evaluate(()=>({sessionId:_pbpAskState.sessionId,calls:window._askRestoreCalls,err:!!_pbpAskState.archiveError,clearConfirm:!!document.getElementById('ask-clear-confirm')}));
 check('late cloud prefetch auto-hydrates an untouched blank Ask panel once, drops stale clear confirm, and never re-triggers prefetch',
   hydrated.sessionId==='cloud-pulled-session-1'&&hydrated.calls===1&&!hydrated.err&&!hydrated.clearConfirm,hydrated);

 // B1 (b4-skeptic R1): active voice recording/transcribing on #ask-mic counts as unsent draft activity so neither RESTORE nor SYNCED cancels dictation.
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_askvoice:{...payload,url:'https://example.com/ask-voice-dictation',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=askvoice');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   window._resolveVoiceRestore=null;
   window._voiceCancels=0;
   const origCancel=window.pbpSpeechCancelTarget;
   window.pbpSpeechCancelTarget=(id)=>{if(id==='ask')window._voiceCancels++;return origCancel?.(id);};
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'
     ?new Promise(r=>{window._resolveVoiceRestore=r;})
     :orig(msg,...rest);
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading,null,{timeout:3000});
 const voiceProtected=await page.evaluate(async()=>{
   const startSid=_pbpAskState.sessionId;
   const mic=document.getElementById('ask-mic');
   mic.hidden=false;
   window._voiceCancels=0;
   mic.dataset.voiceState='recording';
   await pbpAskArchiveAppend({
     owner:pbpDictOwnerScope('ask-fixture'),
     sessionId:'cloud-voice-session',
     url:_pbpAskState.url,
     title:'Reading',
     record:{q:'Remote question',a:'Remote answer.',cites:[],ts:Date.now(),model:'cloud-model',blocksHash:'',evidence:[]}
   });
   window._resolveVoiceRestore({ok:true,connected:true});
   return startSid;
 });
 await page.waitForFunction(()=>!!_pbpAskState.archiveStale&&!!document.querySelector('#ask-storage button'),null,{timeout:3000});
 const afterVoiceRestore=await page.evaluate(()=>{
   const mic=document.getElementById('ask-mic');
   const snap={cancels:window._voiceCancels,voiceState:mic.dataset.voiceState,sid:_pbpAskState.sessionId,stale:!!_pbpAskState.archiveStale};
   _pbpAskState.archiveStale=false;
   _pbpAskArchiveStatus();
   mic.dataset.voiceState='transcribing';
   return snap;
 });
 await sw.evaluate(owner=>chrome.runtime.sendMessage({type:'PBP_ASK_ARCHIVE_SYNCED',owner}).catch(()=>{}),await page.evaluate(()=>pbpDictOwnerScope('ask-fixture')));
 await page.waitForFunction(()=>!!_pbpAskState.archiveStale&&!!document.querySelector('#ask-storage button'),null,{timeout:3000});
 const afterVoiceSynced=await page.evaluate(()=>({
   cancels:window._voiceCancels,
   voiceState:document.getElementById('ask-mic').dataset.voiceState,
   sid:_pbpAskState.sessionId,
   stale:!!_pbpAskState.archiveStale,
   hasRefreshBtn:!!document.querySelector('#ask-storage button')
 }));
 check('active voice recording or transcribing prevents late RESTORE and SYNCED from cancelling dictation or switching session',
   !!voiceProtected&&afterVoiceRestore.cancels===0&&afterVoiceRestore.voiceState==='recording'&&
   afterVoiceRestore.sid===voiceProtected&&afterVoiceRestore.stale&&
   afterVoiceSynced.cancels===0&&afterVoiceSynced.voiceState==='transcribing'&&
   afterVoiceSynced.sid===voiceProtected&&afterVoiceSynced.stale&&afterVoiceSynced.hasRefreshBtn,
   {voiceProtected,afterVoiceRestore,afterVoiceSynced});

 // B2 (b4-skeptic R1): PBP_ASK_ARCHIVE_SYNCED starting a URL read while blank must re-verify temporary and autoBlank promotion after pbpAskArchiveRead resolves.
 const ownerScope=await page.evaluate(()=>pbpDictOwnerScope('ask-fixture'));
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asksyncedtemp:{...payload,url:'https://example.com/ask-synced-temp',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=asksyncedtemp');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'
     ?Promise.resolve({ok:true,connected:false})
     :orig(msg,...rest);
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading,null,{timeout:3000});
 const tempLocalSid=await page.evaluate(async()=>{
   await pbpAskArchiveAppend({
     owner:pbpDictOwnerScope('ask-fixture'),
     sessionId:'cloud-synced-temp-session',
     url:_pbpAskState.url,
     title:'Reading',
     record:{q:'Remote synced q',a:'Remote synced a.',cites:[],ts:Date.now(),model:'cloud-model',blocksHash:'',evidence:[]}
   });
   const store=_pbpAskArchiveDefaultStore();
   const origRead=store.read.bind(store);
   window._origAskReadTemp=origRead;
   window._holdNextUrlRead=true;
   window._resolveTempReadGate=null;
   window._tempReadEntered=false;
   const gate=new Promise(r=>{window._resolveTempReadGate=r;});
   store.read=async(q)=>{
     const res=await origRead(q);
     if(window._holdNextUrlRead&&q&&q.url){
       window._holdNextUrlRead=false;
       window._tempReadEntered=true;
       await gate;
     }
     return res;
   };
   return _pbpAskState.sessionId;
 });
 await sw.evaluate(owner=>chrome.runtime.sendMessage({type:'PBP_ASK_ARCHIVE_SYNCED',owner}).catch(()=>{}),ownerScope);
 await page.waitForFunction(()=>!!window._tempReadEntered,null,{timeout:3000});
 await page.locator('#ask-temporary').click();
 await page.evaluate(()=>{
   _pbpAskArchiveDefaultStore().read=window._origAskReadTemp;
   window._resolveTempReadGate();
 });
 await page.waitForTimeout(50);
 const afterTempSynced=await page.evaluate(()=>({
   temporary:!!_pbpAskState.temporary,
   sid:_pbpAskState.sessionId,
   stale:!!_pbpAskState.archiveStale,
   histRounds:_pbpAskState._histPromptRounds
 }));
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asksyncedsend:{...payload,url:'https://example.com/ask-synced-send',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=asksyncedsend');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   window._syncedSendRestores=0;
   getOrCreateInflight=(_k,fn)=>fn();
   callAIStream=async(_s,_p,opts)=>{await opts.beforeRequest?.();throw new Error('fixture 429');};
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>{
     if(msg?.type==='PBP_ASK_ARCHIVE_RESTORE'){window._syncedSendRestores++;return Promise.resolve({ok:true,connected:false});}
     return orig(msg,...rest);
   };
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading,null,{timeout:3000});
 const sendLocalSid=await page.evaluate(async()=>{
   await pbpAskArchiveAppend({
     owner:pbpDictOwnerScope('ask-fixture'),
     sessionId:'cloud-synced-send-session',
     url:_pbpAskState.url,
     title:'Reading',
     record:{q:'Remote synced q2',a:'Remote synced a2.',cites:[],ts:Date.now(),model:'cloud-model',blocksHash:'',evidence:[]}
   });
   const store=_pbpAskArchiveDefaultStore();
   const origRead=store.read.bind(store);
   window._origAskReadSend=origRead;
   window._holdSendUrlRead=true;
   window._resolveSendReadGate=null;
   window._sendReadEntered=false;
   const gate=new Promise(r=>{window._resolveSendReadGate=r;});
   store.read=async(q)=>{
     const res=await origRead(q);
     if(window._holdSendUrlRead&&q&&q.url){
       window._holdSendUrlRead=false;
       window._sendReadEntered=true;
       await gate;
     }
     return res;
   };
   return _pbpAskState.sessionId;
 });
 await sw.evaluate(owner=>chrome.runtime.sendMessage({type:'PBP_ASK_ARCHIVE_SYNCED',owner}).catch(()=>{}),ownerScope);
 await page.waitForFunction(()=>!!window._sendReadEntered,null,{timeout:3000});
 await page.locator('#ask-input').fill('First question fails before save');
 await page.locator('#ask-send').click();
 await page.waitForSelector('#ask-thread .ask-retry');
 await page.evaluate(()=>{
   _pbpAskArchiveDefaultStore().read=window._origAskReadSend;
   window._resolveSendReadGate();
 });
 await page.waitForTimeout(50);
 const afterSendSynced=await page.evaluate(()=>({
   sid:_pbpAskState.sessionId,
   stale:!!_pbpAskState.archiveStale,
   qCount:document.querySelectorAll('#ask-thread .ask-q').length,
   restores:window._syncedSendRestores
 }));
 check('in-flight SYNCED URL read discards stale autoBlank verdict if user toggled temporary or started first question meanwhile',
   afterTempSynced.temporary&&afterTempSynced.sid===tempLocalSid&&!afterTempSynced.stale&&afterTempSynced.histRounds===null&&
   afterSendSynced.sid===sendLocalSid&&!afterSendSynced.stale&&afterSendSynced.qCount===1&&afterSendSynced.restores===1,
   {afterTempSynced,afterSendSynced});


 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asknb2:{...payload,url:'https://example.com/ask-nonblocking-draft',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=asknb2');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   window._resolveDraftRestore=null;
   getOrCreateInflight=(_key,fn)=>fn();
   callAIStream=async(_s,_prompt,opts,stream)=>{await opts.beforeRequest?.();const text='Draft reply [P1].\n\nCITES:\nP1: "The surface of the table is scratched."';stream(text,text);return text;};
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'
     ?new Promise(r=>{window._resolveDraftRestore=r;})
     :orig(msg,...rest);
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading,null,{timeout:3000});
 await page.locator('#ask-input').fill('Unsent reader draft');
 await page.evaluate(async()=>{
   await pbpAskArchiveAppend({
     owner:pbpDictOwnerScope('ask-fixture'),
     sessionId:'cloud-pulled-session-2',
     url:_pbpAskState.url,
     title:'Reading',
     record:{q:'Other device question',a:'Other device answer.',cites:[],ts:Date.now(),model:'cloud-model',blocksHash:'',evidence:[]}
   });
   window._resolveDraftRestore({ok:true,connected:true});
 });
 await page.waitForFunction(()=>!!_pbpAskState.archiveStale,null,{timeout:3000});
 const draftKept=await page.evaluate(()=>({
   draft:document.getElementById('ask-input').value,
   stale:!!_pbpAskState.archiveStale,
   err:!!_pbpAskState.archiveError,
   hasRefreshBtn:!!document.querySelector('#ask-storage button')
 }));
 await page.locator('#ask-send').click();
 await page.waitForFunction(()=>!_pbpAskState.running&&_pbpAskState.records.length===1,null,{timeout:3000});
 const afterDraftSend=await page.evaluate(async()=>({
   stale:!!_pbpAskState.archiveStale,
   autoSessionId:_pbpAskState.autoSessionId,
   hasRefreshBtn:!!document.querySelector('#ask-storage button'),
   urlSessions:(await pbpAskArchiveRead({owner:pbpDictOwnerScope('ask-fixture'),url:_pbpAskState.url})).map(s=>s.id).sort()
 }));
 check('late cloud prefetch preserves an unsent draft in #ask-input, offers manual refresh, and commits cleanly as a separate conversation if sent',
   draftKept.draft==='Unsent reader draft'&&draftKept.stale&&!draftKept.err&&draftKept.hasRefreshBtn&&
   !afterDraftSend.stale&&afterDraftSend.autoSessionId===''&&!afterDraftSend.hasRefreshBtn&&
   afterDraftSend.urlSessions.length===2&&afterDraftSend.urlSessions.includes('cloud-pulled-session-2'),
   {draftKept,afterDraftSend});

 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asknb3:{...payload,url:'https://example.com/ask-epoch-bump',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=asknb3');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'
     ?Promise.resolve({ok:false,connected:true,code:'account_changed'})
     :orig(msg,...rest);
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading,null,{timeout:3000});
 await page.waitForTimeout(40);
 const acctChangedBlank=await page.evaluate(()=>({err:!!_pbpAskState.archiveError,inputDisabled:document.getElementById('ask-input').disabled}));
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asknb4:{...payload,url:'https://example.com/ask-slow-explicit',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=asknb4&askSession=missing-behind-slow-queue');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   window._resolveExplicitRestore=null;
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'
     ?new Promise(r=>{window._resolveExplicitRestore=r;})
     :orig(msg,...rest);
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!!window._resolveExplicitRestore,null,{timeout:3000});
 const explicitPending=await page.evaluate(()=>({
   loading:!!_pbpAskState.archiveLoading,
   inputDisabled:document.getElementById('ask-input').disabled,
   newDisabled:document.getElementById('ask-new').disabled
 }));
 await page.locator('#ask-new').click();
 await page.evaluate(()=>window._resolveExplicitRestore({ok:false,connected:true,code:'account_changed'}));
 await page.waitForTimeout(40);
 const afterEscapeNew=await page.evaluate(()=>({
   loading:!!_pbpAskState.archiveLoading,
   missing:!!_pbpAskState.archiveMissing,
   err:!!_pbpAskState.archiveError,
   inputDisabled:document.getElementById('ask-input').disabled
 }));
 check('cloud account_changed never poisons healthy local Ask state and #ask-new escapes a pending explicit-session restore',
   !acctChangedBlank.err&&!acctChangedBlank.inputDisabled&&
   explicitPending.loading&&explicitPending.inputDisabled&&!explicitPending.newDisabled&&
   !afterEscapeNew.loading&&!afterEscapeNew.missing&&!afterEscapeNew.err&&!afterEscapeNew.inputDisabled,
   {acctChangedBlank,explicitPending,afterEscapeNew});
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_asknb5:{...payload,url:'https://example.com/ask-explicit-acct-changed',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=asknb5&askSession=missing-explicit-acct-changed');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(()=>{
   const orig=chrome.runtime.sendMessage.bind(chrome.runtime);
   chrome.runtime.sendMessage=(msg,...rest)=>msg?.type==='PBP_ASK_ARCHIVE_RESTORE'
     ?Promise.resolve({ok:false,connected:true,code:'account_changed'})
     :orig(msg,...rest);
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading,null,{timeout:3000});
 const explicitAcctChanged=await page.evaluate(()=>({
   missing:!!_pbpAskState.archiveMissing,
   err:!!_pbpAskState.archiveError,
   sendDisabled:document.getElementById('ask-send').disabled,
   newDisabled:document.getElementById('ask-new').disabled
 }));
 check('explicit missing askSession receiving account_changed finishes as archiveMissing without archiveError and leaves #ask-new enabled',
   explicitAcctChanged.missing&&!explicitAcctChanged.err&&explicitAcctChanged.sendDisabled&&!explicitAcctChanged.newDisabled,
   explicitAcctChanged);

 // Follow-up N1: obsolete Account A read throwing after pbp:account-changed switched to Account B must NOT reset _pbpAskHistRestored or cancel Account B's bubble render.
 await sw.evaluate(payload=>chrome.storage.local.set({personalLibraryAccount:'personal:acct-b',md_preview_data_askcrossacct:{...payload,url:'https://example.com/ask-cross-acct-race',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=askcrossacct');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState&&_pbpAskState.account==='personal:acct-b');
 await page.evaluate(async()=>{
   await pbpAskArchiveAppend({
     owner:pbpDictOwnerScope('personal:acct-b'),
     sessionId:'acct-b-saved-session',
     url:_pbpAskState.url,
     title:'Reading',
     record:{q:'Account B question',a:'Account B answer [P1].\n\nCITES:\nP1: "The surface of the table is scratched."',cites:[{p:1,quote:'The surface of the table is scratched.'}],ts:Date.now(),model:'b-model',blocksHash:'',evidence:[]}
   });
 });
 await sw.evaluate(payload=>chrome.storage.local.set({personalLibraryAccount:'ask-fixture',md_preview_data_askcrossacct:{...payload,url:'https://example.com/ask-cross-acct-race',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=askcrossacct');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState&&_pbpAskState.account==='ask-fixture');
 await page.evaluate(()=>{
   const store=_pbpAskArchiveDefaultStore();
   const origRead=store.read.bind(store);
   window._origCrossAcctRead=origRead;
   window._rejectAcctARead=null;
   window._releaseAcctBRead=null;
   window._acctAReadEntered=false;
   window._acctBReadEntered=false;
   const acctAOwner=pbpDictOwnerScope('ask-fixture');
   const acctBOwner=pbpDictOwnerScope('personal:acct-b');
   store.read=async(q)=>{
     if(q?.owner===acctAOwner&&!window._acctAReadEntered){
       window._acctAReadEntered=true;
       return new Promise((_res,rej)=>{window._rejectAcctARead=rej;});
     }
     if(q?.owner===acctBOwner&&!window._acctBReadEntered){
       window._acctBReadEntered=true;
       await new Promise(r=>{window._releaseAcctBRead=r;});
     }
     return origRead(q);
   };
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!!window._acctAReadEntered,null,{timeout:3000});
 await sw.evaluate(()=>chrome.storage.local.set({personalLibraryAccount:'personal:acct-b'}));
 await page.waitForFunction(()=>!!window._acctBReadEntered,null,{timeout:3000});
 await page.evaluate(async()=>{
   window._rejectAcctARead(Object.assign(new Error('account_changed'),{code:'account_changed'}));
   await new Promise(r=>setTimeout(r,20));
   _pbpAskArchiveDefaultStore().read=window._origCrossAcctRead;
   window._releaseAcctBRead();
 });
 await page.waitForFunction(()=>document.querySelectorAll('#ask-thread .ask-a').length===1,null,{timeout:3000});
 const crossAcctResult=await page.evaluate(()=>({
   account:_pbpAskState.account,
   sessionId:_pbpAskState.sessionId,
   err:!!_pbpAskState.archiveError,
   bubbles:document.querySelectorAll('#ask-thread .ask-a').length,
   text:document.querySelector('#ask-thread .ask-a')?.textContent||''
 }));
 await page.locator('#ask-clear').click();
 await page.locator('#ask-clear-confirm .ask-clear-no').focus();
 for(const key of ['s','l','a','/','?','t','v','z']) {
   const escaped=await page.evaluate(key=>{
     let reached=false;
     const observe=()=>{reached=true};
     document.addEventListener('keydown',observe);
     try {document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}))}
     finally {document.removeEventListener('keydown',observe)}
     return reached||!document.activeElement.matches('#ask-clear-confirm .ask-clear-no');
   },key);
   check('clear confirmation shields the reader from '+key,!escaped);
 }
 await sw.evaluate(()=>chrome.storage.local.set({personalLibraryAccount:'ask-fixture'}));
 await page.waitForFunction(()=>_pbpAskState.account==='ask-fixture'&&!_pbpAskState.archiveLoading);
 check('switching libraries retires the old confirmation and restores the question field',
   await activeId()==='ask-input' && !await page.locator('#ask-clear-confirm').count());
 check('N1: obsolete previous-account read rejection never cancels the new account history render',
   crossAcctResult.account==='personal:acct-b'&&crossAcctResult.sessionId==='acct-b-saved-session'&&
   !crossAcctResult.err&&crossAcctResult.bubbles===1&&crossAcctResult.text.includes('Account B answer'),
   crossAcctResult);

 // Follow-up N2: between archiveLoading finishing (st.archiveSession selected) and rAF bubble commit (st.records populated), #ask-temporary is already hidden and disabled and ignores synthetic toggles.
 await sw.evaluate(payload=>chrome.storage.local.set({md_preview_data_askrafwin:{...payload,url:'https://example.com/ask-raf-temp-window',ts:Date.now()}}),previewFixture);
 await page.goto(base+'/md-preview.html?k=askrafwin');await page.waitForFunction(()=>typeof _pbpAskState!=='undefined'&&!!_pbpAskState);
 await page.evaluate(async()=>{
   await pbpAskArchiveAppend({
     owner:pbpDictOwnerScope('ask-fixture'),
     sessionId:'raf-existing-session',
     url:_pbpAskState.url,
     title:'Reading',
     record:{q:'Existing saved q',a:'Existing saved a.',cites:[],ts:Date.now(),model:'m',blocksHash:'',evidence:[]}
   });
   window._n2HeldRafs=[];
   window._n2OrigRaf=window.requestAnimationFrame;
   window.requestAnimationFrame=(fn)=>{window._n2HeldRafs.push(fn);return window._n2HeldRafs.length;};
   pbpAskOpenPanel();
 });
 await page.waitForFunction(()=>!_pbpAskState.archiveLoading&&!!_pbpAskState.archiveSession,null,{timeout:3000});
 const duringRafWindow=await page.evaluate(()=>{
   const cb=document.getElementById('ask-temporary');
   const lbl=document.getElementById('ask-temporary-label');
   const recordsLen=_pbpAskState.records.length;
   const disabledBefore=cb.disabled;
   const hiddenBefore=lbl.hidden;
   cb.checked=true;
   cb.dispatchEvent(new Event('change',{bubbles:true}));
   const tempAfterToggle=!!_pbpAskState.temporary;
   const checkedAfterToggle=cb.checked;
   window.requestAnimationFrame=window._n2OrigRaf;
   for(const fn of window._n2HeldRafs)fn(performance.now());
   return {recordsLen,disabledBefore,hiddenBefore,tempAfterToggle,checkedAfterToggle};
 });
 check('N2: #ask-temporary is hidden, disabled, and rejects toggles as soon as an archived session is selected before rAF bubble painting completes',
   duringRafWindow.recordsLen===0&&duringRafWindow.disabledBefore&&duringRafWindow.hiddenBefore&&
   !duringRafWindow.tempAfterToggle&&!duringRafWindow.checkedAfterToggle,
   duringRafWindow);
 await sw.evaluate(()=>chrome.storage.local.set({vocabDriveConnected:false}));
 await checkLibrarySearch(base);
 check('no browser exceptions',errors.length===0,errors);console.log(JSON.stringify({checks:checks.length,ok:true,out}));
} finally {
  try { await context?.close(); }
  finally { cleanupProfile(); }
}
