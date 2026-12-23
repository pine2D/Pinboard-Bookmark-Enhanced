// Real generated site CSS against independently hand-written native page shapes.
// Catches missing selectors, inline state colors and ancestor-opacity regressions
// that palette-pair assertions cannot see. No login or network is required.
import assert from 'node:assert/strict';
import { auditSelection } from '../scripts/audit-scope.mjs';
import { SITE_SCENARIOS, SITE_VARIANTS, SITE_WIDTHS, siteVariants } from '../scripts/audit-site-scenarios.mjs';
import { chromium } from '../.qa-scan/node_modules/playwright/index.mjs';

const audit = auditSelection({ runner: 'site', scenarios: SITE_SCENARIOS });
if (audit.maybePrintPlan()) process.exit(0);
if (process.env.FONTCONFIG_FILE) throw new Error('Site theme audit uses native fonts; CI font overrides belong to extension UI audits');
for (const scene of audit.selected) if (!siteVariants(audit, scene.id).length) throw new Error(`No valid theme/scheme combination for ${scene.id}`);
const variants = SITE_VARIANTS.filter(v => audit.selected.some(scene => siteVariants(audit, scene.id).some(x => x.key === v.key)));
const failures = [];
let checks = 0;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.route(/^https?:/, route => route.abort());
  await page.goto(new URL('./fixtures/pinboard-theme-pages.html', import.meta.url).href);
  await page.addStyleTag({ content: '* { transition: none !important; animation: none !important; }' });
  await page.evaluate(() => {
    const style = document.createElement('style');
    style.id = 'theme-under-test';
    document.head.append(style);
  });

  async function fixture(name) {
    await page.evaluate(name => {
      document.getElementById('content').replaceChildren(document.querySelector('template#' + name).content.cloneNode(true));
      // Real native structures, synthetic content. Stress size and wrapping;
      // these inputs must not be derived from the theme's CSS or token values.
      if (name === 'tag-list') {
        document.querySelectorAll('.tag_table tbody').forEach((body, column) => {
          for (let i = 0; i < 508; i++) {
            const cell = body.insertRow().insertCell();
            cell.setAttribute('width', '138'); cell.style.overflow = 'hidden';
            const link = document.createElement('a'); link.className = 'tag'; link.href = '#tag';
            link.textContent = `${column ? 'topic' : 'archive'}-${i}` + (i % 97 === 0 ? '-long-unbroken-标签名称'.repeat(3) : '');
            link.style.fontSize = i % 17 === 0 ? '110%' : '100%';
            cell.append(link);
          }
        });
      }
      if (name === 'toc-layout') {
        const list = document.querySelector('#left_toc ul');
        for (let i = 0; i < 65; i++) {
          const li = document.createElement('li'), link = document.createElement('a');
          link.href = '#answer'; link.textContent = `How do I manage my saved bookmarks and tags? (${i + 1})`;
          li.append(link); list.append(li);
        }
      }
      if (name === 'bundle-density') {
        const body = document.querySelector('form[name="sort"] tbody');
        for (let i = 0; i < 16; i++) {
          const row = body.insertRow();
          const input = document.createElement('input'); input.name = `id_${i}`; input.type = 'text'; input.value = String(i + 1);
          input.style.cssText = 'border:1px dotted #bbb;width:20px;margin-right:10px';
          row.insertCell().append(input);
          const nameCell = row.insertCell(); nameCell.setAttribute('style', 'text-align:right');
          const bundle = document.createElement('a'); bundle.className = 'bundle'; bundle.href = '#bundle';
          bundle.textContent = ['Main topic classifications', 'archive_reference_collection_2026', 'Reading'][i % 3]; nameCell.append(bundle);
          const tags = row.insertCell();
          for (let j = 0; j < [1, 6, 12, 4][i % 4]; j++) {
            const link = document.createElement('a'); link.className = 'tag'; link.href = '#tag';
            link.textContent = ['agriculture', 'cooking', 'literature', 'technology'][j % 4]; tags.append(link, ' ');
          }
          const edit = document.createElement('a'); edit.className = 'edit'; edit.href = '#edit'; edit.textContent = 'edit'; row.insertCell().append(edit);
          const destroy = document.createElement('a'); destroy.className = 'destroy'; destroy.href = '#delete'; destroy.textContent = 'delete';
          const actions = row.insertCell(); actions.setAttribute('width', '100'); actions.append(destroy);
        }
      }
    }, name);
    await page.mouse.move(1400, 950);
  }

  // Composite both the ink pixel and the background-only pixel from the leaf
  // outward. Each ancestor's opacity applies to the whole group, including its
  // own background; multiplying text alpha alone would miss nested surfaces.
  async function readable(key, selector, minimum = 4.5, requireHover = false) {
    // A palette change or pointer move can start a color transition. Measure
    // its settled state rather than an arbitrary intermediate animation frame.
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))));
    const rows = await (typeof selector === 'string' ? page.locator(selector) : selector).evaluateAll(nodes => {
      const rgba = value => {
        const parts = value.match(/[\d.]+/g).map(Number);
        return [...parts.slice(0, 3), parts[3] ?? 1];
      };
      const over = (a, b) => {
        const alpha = a[3] + b[3] * (1 - a[3]);
        return alpha ? [...[0, 1, 2].map(i => (a[i] * a[3] + b[i] * b[3] * (1 - a[3])) / alpha), alpha] : [0, 0, 0, 0];
      };
      const luminance = c => c.slice(0, 3).map(v => {
        v /= 255;
        return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
      }).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
      return nodes.map(node => {
        let ink = rgba(getComputedStyle(node).color), background = [0, 0, 0, 0];
        for (let el = node; el; el = el.parentElement) {
          const style = getComputedStyle(el), fill = rgba(style.backgroundColor);
          ink = over(ink, fill); background = over(background, fill);
          ink[3] *= Number(style.opacity); background[3] *= Number(style.opacity);
        }
        const a = luminance(over(ink, [255, 255, 255, 1]));
        const b = luminance(over(background, [255, 255, 255, 1]));
        return { element: node.tagName.toLowerCase() + (node.id ? '#' + node.id : '') + (node.className ? '.' + node.className.trim().replaceAll(' ', '.') : ''), ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05), visible: node.checkVisibility() && node.getBoundingClientRect().height > 0, hovered: node.matches(':hover') };
      });
    });
    assert.ok(rows.length, `fixture selector missing: ${selector}`);
    for (const row of rows) {
      checks++;
      if (!row.visible || row.ratio < minimum) failures.push(`${key} ${row.element}: ${row.ratio.toFixed(3)} < ${minimum}${row.visible ? '' : ' (hidden)'}`);
      if (requireHover && !row.hovered) failures.push(`${key} ${row.element}: requested hover state was lost`);
    }
  }

  for (const variant of variants) {
    await page.evaluate(({ css, dark }) => {
      document.getElementById('theme-under-test').textContent = css;
      document.documentElement.classList.toggle('pbp-dark', dark);
    }, variant);
    const { key } = variant;
    const run = async (name, body) => {
      const id = 'site.' + name;
      if (!audit.has(id) || !siteVariants(audit, id).some(v => v.key === key)) return;
      audit.start(id);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.mouse.move(1, 1);
      const before = checks;
      const viewports = [];
      await body(width => viewports.push(width));
      assert.ok(checks > before, `${id}: no assertions executed`);
      if (!SITE_WIDTHS[name]) viewports.push(1440);
      audit.complete(id, { theme: key, scheme: variant.scheme, font: 'native', viewports, checks: checks - before });
    };
    for (const [name, selector] of [
      ['note', 'blockquote.note, blockquote.note p, blockquote.note strong'],
      ['help', '#help_banner .logo, #help_content .tagNode'],
      ['howto', 'a.bookmarklet, code, tt, span.private, a.bundle.private'],
      ['editor', '#edit_bookmark_form p, #edit_bookmark_form label'],
      ['status', '#status_display'], ['token', '.api_token'],
      ['nav', '#sub_banner a.selected'], ['completion', '.pin-ac .active'],
    ]) {
      await run(name, async () => {
      await fixture(name);
      await readable(key, selector);
      if (name === 'help') {
        await page.locator('.tagSelected').hover();
        await readable(key + ':hover', '.tagSelected');
      }
      if (name === 'nav') {
        await page.locator('a.selected').hover();
        await readable(key + ':hover', 'a.selected');
      }
      if (name === 'editor' && key.startsWith('platinum-')) {
        const ptFormProbe = await page.evaluate(() => {
          const form = document.querySelector('#edit_bookmark_form');
          const cb = form.querySelector('input[type="checkbox"]');
          const restCs = getComputedStyle(cb);
          const restRadius = parseFloat(restCs.borderTopLeftRadius);
          cb.checked = true;
          const checkedBg = getComputedStyle(cb).backgroundColor;
          cb.checked = false;
          cb.indeterminate = true;
          const indetBg = getComputedStyle(cb).backgroundColor;
          const indetDash = parseFloat(getComputedStyle(cb, '::after').borderTopWidth);
          cb.indeterminate = false;

          // Verify [hidden] attribute immunity, real-color disabled contract, and select boundary rules
          const probeHost = document.createElement('div');
          probeHost.innerHTML = `
            <input type="checkbox" id="pt-hid-cb" hidden>
            <input type="radio" id="pt-hid-rd" hidden>
            <input type="checkbox" id="pt-dis-cb" checked disabled>
            <input type="submit" id="pt-dis-sub" value="Save" disabled>
            <select id="pt-single-sel" style="width:140px"><option>Gray</option></select>
            <select id="pt-dis-sel" disabled><option>Disabled</option></select>
            <select id="pt-aria-dis-sel" aria-disabled="true"><option>AriaDisabled</option></select>
            <select id="pt-multi-s1" multiple size="1"><option>One</option></select>
            <select id="pt-zero-sz" size="0"><option>Zero</option></select>
            <select id="pt-two-sz" size="2"><option>Two</option></select>
            <select id="pt-lead-two-sz" size="02"><option>LeadTwo</option></select>
          `;
          form.appendChild(probeHost);
          const hidCbRect = document.getElementById('pt-hid-cb').getBoundingClientRect();
          const hidRdRect = document.getElementById('pt-hid-rd').getBoundingClientRect();
          const disCb = document.getElementById('pt-dis-cb');
          const disCbCs = getComputedStyle(disCb);
          const disSub = document.getElementById('pt-dis-sub');
          const disSubCs = getComputedStyle(disSub);
          const disSel = document.getElementById('pt-dis-sel');
          const disSelCs = getComputedStyle(disSel);
          const ariaDisSelCs = getComputedStyle(document.getElementById('pt-aria-dis-sel'));
          const singleSelCs = getComputedStyle(document.getElementById('pt-single-sel'));
          const multiS1Cs = getComputedStyle(document.getElementById('pt-multi-s1'));
          const zeroSzCs = getComputedStyle(document.getElementById('pt-zero-sz'));
          const twoSzCs = getComputedStyle(document.getElementById('pt-two-sz'));
          const leadTwoSzCs = getComputedStyle(document.getElementById('pt-lead-two-sz'));
          const out = {
            restRadius,
            checkedBg,
            indetBg,
            indetDash,
            scrollbarColor: getComputedStyle(document.documentElement).scrollbarColor,
            hidCbW: hidCbRect.width,
            hidRdW: hidRdRect.width,
            disCbOpacity: disCbCs.opacity,
            disCbShadow: disCbCs.boxShadow,
            disCbBg: disCbCs.backgroundColor,
            disCbMark: getComputedStyle(disCb, '::after').borderBottomColor,
            disSubOpacity: disSubCs.opacity,
            disSubShadow: disSubCs.boxShadow,
            disSelOpacity: disSelCs.opacity,
            disSelShadow: disSelCs.boxShadow,
            ariaDisSelBg: ariaDisSelCs.backgroundColor,
            ariaDisSelShadow: ariaDisSelCs.boxShadow,
            singleSelPos: singleSelCs.backgroundPosition,
            multiS1App: multiS1Cs.appearance,
            multiS1Shadow: multiS1Cs.boxShadow,
            zeroSzApp: zeroSzCs.appearance,
            zeroSzShadow: zeroSzCs.boxShadow,
            twoSzApp: twoSzCs.appearance,
            twoSzShadow: twoSzCs.boxShadow,
            leadTwoApp: leadTwoSzCs.appearance,
            leadTwoShadow: leadTwoSzCs.boxShadow,
          };
          probeHost.remove();
          return out;
        });
        checks++;
        const wantPressedBg = key === 'platinum-dark' ? 'rgb(22, 22, 22)' : 'rgb(102, 102, 102)';
        const wantDisBg = key === 'platinum-dark' ? 'rgb(44, 44, 44)' : 'rgb(204, 204, 204)';
        const wantDisFg = key === 'platinum-dark' ? 'rgb(194, 194, 194)' : 'rgb(77, 77, 77)';
        if (ptFormProbe.scrollbarColor !== 'auto' || ptFormProbe.restRadius !== 0 ||
            ptFormProbe.checkedBg !== wantPressedBg || ptFormProbe.indetBg !== wantPressedBg ||
            ptFormProbe.indetDash !== 2 ||
            ptFormProbe.hidCbW !== 0 || ptFormProbe.hidRdW !== 0 ||
            ptFormProbe.disCbOpacity !== '1' || ptFormProbe.disCbShadow !== 'none' ||
            ptFormProbe.disCbBg !== wantDisBg || ptFormProbe.disCbMark !== wantDisFg ||
            ptFormProbe.disSubOpacity !== '1' || ptFormProbe.disSubShadow !== 'none' ||
            ptFormProbe.disSelOpacity !== '1' || ptFormProbe.disSelShadow !== 'none' ||
            ptFormProbe.ariaDisSelBg !== wantDisBg || ptFormProbe.ariaDisSelShadow !== 'none' ||
            !(/right 6px|calc\(100% - 6px\)/).test(ptFormProbe.singleSelPos) ||
            !(/right 17px|calc\(100% - 17px\)/).test(ptFormProbe.singleSelPos) ||
            ptFormProbe.multiS1App === 'base-select' || ptFormProbe.multiS1Shadow === 'none' ||
            ptFormProbe.zeroSzApp !== 'base-select' || ptFormProbe.zeroSzShadow === 'none' ||
            ptFormProbe.twoSzApp === 'base-select' || ptFormProbe.twoSzShadow === 'none' ||
            ptFormProbe.leadTwoApp === 'base-select' || ptFormProbe.leadTwoShadow === 'none') {
          failures.push(`${key} Platinum scrollbar/checkbox/hidden/disabled/select invariant failed: ${JSON.stringify(ptFormProbe)}`);
        }

        // Verify forced-colors: active radio/checkbox (enabled & disabled), disabled text/submit, #search_query_field & #fulltext keyboard focus, and #sub_banner a.selected:hover
        for (const fcScheme of ['light', 'dark']) {
          await page.emulateMedia({ forcedColors: 'active', colorScheme: fcScheme });
          await page.evaluate(() => {
            const host = document.createElement('div');
            host.id = 'pt-fc-probe';
            host.style.cssText = 'padding:8px;display:inline-flex;gap:8px;align-items:center';
            host.innerHTML = `<input type="radio" id="pt-fc-r"><input type="checkbox" id="pt-fc-c"><input type="radio" id="pt-fc-dr" disabled><input type="checkbox" id="pt-fc-dc" disabled><input type="text" id="pt-fc-dt" value="disabled" disabled><input type="submit" id="pt-fc-ds" value="Save" disabled>`;
            document.querySelector('#edit_bookmark_form form').appendChild(host);
          });
          const rLoc = page.locator('#pt-fc-r');
          const cLoc = page.locator('#pt-fc-c');
          const drLoc = page.locator('#pt-fc-dr');
          const dcLoc = page.locator('#pt-fc-dc');
          const rUnchecked = await rLoc.screenshot();
          const cUnchecked = await cLoc.screenshot();
          const drUnchecked = await drLoc.screenshot();
          const dcUnchecked = await dcLoc.screenshot();
          await page.evaluate(() => {
            document.getElementById('pt-fc-r').checked = true;
            document.getElementById('pt-fc-c').checked = true;
            document.getElementById('pt-fc-dr').checked = true;
            document.getElementById('pt-fc-dc').checked = true;
          });
          const rChecked = await rLoc.screenshot();
          const cChecked = await cLoc.screenshot();
          const drChecked = await drLoc.screenshot();
          const dcChecked = await dcLoc.screenshot();
          const fcDisColors = await page.evaluate(() => {
            const dr = document.getElementById('pt-fc-dr');
            const dt = document.getElementById('pt-fc-dt');
            const ds = document.getElementById('pt-fc-ds');
            const shHost = document.createElement('div');
            const sh = shHost.attachShadow({ mode: 'open' });
            const canvasRef = document.createElement('span');
            canvasRef.style.cssText = 'background:Canvas;color:GrayText;forced-color-adjust:none';
            sh.appendChild(canvasRef);
            document.body.appendChild(shHost);
            const refCs = getComputedStyle(canvasRef);
            const drCs = getComputedStyle(dr);
            const dtCs = getComputedStyle(dt);
            const dsCs = getComputedStyle(ds);
            const dotBg = getComputedStyle(dr, '::after').backgroundColor;
            const out = {
              drBg: drCs.backgroundColor, dotBg,
              dtBg: dtCs.backgroundColor, dtFg: dtCs.color,
              dsBg: dsCs.backgroundColor, dsFg: dsCs.color,
              sysCanvas: refCs.backgroundColor, sysGray: refCs.color,
            };
            shHost.remove();
            document.getElementById('pt-fc-probe')?.remove();
            return out;
          });
          await fixture('search-sidebar');
          await page.keyboard.press('Tab');
          const searchFocus = await page.evaluate(() => {
            const shHost = document.createElement('div');
            const sh = shHost.attachShadow({ mode: 'open' });
            const outRef = document.createElement('span');
            outRef.style.cssText = 'outline:2px solid Highlight;forced-color-adjust:none';
            sh.appendChild(outRef);
            document.body.appendChild(shHost);
            const sysHiOutline = getComputedStyle(outRef).outlineColor;
            const q = document.getElementById('search_query_field');
            q.focus();
            const qCs = getComputedStyle(q);
            const qStyle = qCs.outlineStyle;
            const qWidth = parseFloat(qCs.outlineWidth) || 0;
            const qColor = qCs.outlineColor;
            const ft = document.getElementById('fulltext');
            ft.focus();
            const ftCs = getComputedStyle(ft);
            const ftStyle = ftCs.outlineStyle;
            const ftWidth = parseFloat(ftCs.outlineWidth) || 0;
            const ftColor = ftCs.outlineColor;
            shHost.remove();
            return { qStyle, qWidth, qColor, ftStyle, ftWidth, ftColor, sysHiOutline };
          });
          await fixture('nav');
          const navSelLoc = page.locator('#sub_banner a.selected');
          await navSelLoc.hover();
          const navHover = await page.evaluate(() => {
            const a = document.querySelector('#sub_banner a.selected');
            const shHost = document.createElement('div');
            const sh = shHost.attachShadow({ mode: 'open' });
            const hiRef = document.createElement('span');
            hiRef.style.cssText = 'background:Highlight;color:HighlightText;forced-color-adjust:none';
            sh.appendChild(hiRef);
            document.body.appendChild(shHost);
            const refCs = getComputedStyle(hiRef);
            const cs = getComputedStyle(a);
            const out = { bg: cs.backgroundColor, fg: cs.color, sysHi: refCs.backgroundColor, sysHiFg: refCs.color };
            shHost.remove();
            return out;
          });
          await fixture('editor');
          checks++;
          if (Buffer.compare(rUnchecked, rChecked) === 0 || Buffer.compare(cUnchecked, cChecked) === 0 ||
              Buffer.compare(drUnchecked, drChecked) === 0 || Buffer.compare(dcUnchecked, dcChecked) === 0 ||
              fcDisColors.drBg !== fcDisColors.sysCanvas || fcDisColors.dotBg !== fcDisColors.sysGray ||
              fcDisColors.dtBg !== fcDisColors.sysCanvas || fcDisColors.dtFg !== fcDisColors.sysGray ||
              fcDisColors.dsBg !== fcDisColors.sysCanvas || fcDisColors.dsFg !== fcDisColors.sysGray ||
              searchFocus.qStyle === 'none' || searchFocus.qWidth < 2 || searchFocus.qColor !== searchFocus.sysHiOutline ||
              searchFocus.ftStyle === 'none' || searchFocus.ftWidth < 2 || searchFocus.ftColor !== searchFocus.sysHiOutline ||
              navHover.bg !== navHover.sysHi || navHover.fg !== navHover.sysHiFg) {
            failures.push(`${key} forced-colors (${fcScheme}) failed: radioSame=${Buffer.compare(rUnchecked, rChecked) === 0}, disRadioSame=${Buffer.compare(drUnchecked, drChecked) === 0}, disColors=${JSON.stringify(fcDisColors)}, searchFocus=${JSON.stringify(searchFocus)}, navHover=${JSON.stringify(navHover)}`);
          }
        }
        await page.emulateMedia({ forcedColors: 'none', colorScheme: key === 'platinum-dark' ? 'dark' : 'light' });
      }
      });
    }
    await run('bulk', async () => {
    await fixture('bulk');
    // The native toggle writes these two states, not a class on the link.
    for (const color of ['#aaa', '#fff']) {
      await page.locator('#bulk_edit').evaluate((node, color) => { node.style.cssText = `background:${color};color:#fff;border:1px solid #999`; }, color);
      await readable(`${key}:bulk-${color}`, '#bulk_edit');
    }
    });
    // Native sidebar/Tweets submit labels must stay readable after all dark
    // mode and literal overrides, not just in the derived palette pairs.
    for (const name of ['search-sidebar', 'search-tweets']) {
      await run(name, async () => {
      await fixture(name);
      const selector = '#right_bar input[type="submit"]';
      await readable(`${key}:${name}`, selector);
      const buttons = page.locator(selector);
      for (let i = 0; i < await buttons.count(); i++) {
        await buttons.nth(i).hover();
        await readable(`${key}:${name}:hover`, `${selector}:hover`);
      }
      });
    }
    await run('bookmarks', async recordWidth => {
    await fixture('bookmarks');
    await readable(key, '.description, .description blockquote');
    await readable(key, '.star span', 3);
    await page.locator('.private .star').hover();
    await readable(key + ':hover', '.private .star span', 3);
    if (key.startsWith('platinum-')) {
      const ptSiteProbe = await page.evaluate(() => {
        const main = document.getElementById('main_column');
        const tbl = document.createElement('table');
        tbl.setAttribute('cellspacing', '0');
        tbl.innerHTML = '<thead><tr><th>Tab</th><th>URL</th></tr></thead><tbody><tr><td>Saved</td><td>https://example.com</td></tr></tbody>';
        main.append(tbl);
        const parsePx = v => parseFloat(v) || 0;
        const cells = [...tbl.querySelectorAll('th, td')].map(c => {
          const cs = getComputedStyle(c);
          return { pl: parsePx(cs.paddingLeft), pr: parsePx(cs.paddingRight), bt: parsePx(cs.borderTopWidth), bb: parsePx(cs.borderBottomWidth) };
        });
        const pillLeaks = [...document.querySelectorAll('input:not([type="radio"]), button, select, a.tag, a.url_link')].filter(el => {
          const cs = getComputedStyle(el);
          return Math.max(parsePx(cs.borderTopLeftRadius), parsePx(cs.borderTopRightRadius), parsePx(cs.borderBottomRightRadius), parsePx(cs.borderBottomLeftRadius)) >= 8;
        }).length;
        tbl.remove();
        return { cells, pillLeaks };
      });
      checks++;
      if (ptSiteProbe.pillLeaks > 0 || ptSiteProbe.cells.some(c => c.pl < 6 || c.pr < 6 || c.bb < 1) || ptSiteProbe.cells[0].bt < 1) {
        failures.push(`${key} Platinum residual pill or table[cellspacing] padding/border failed: ${JSON.stringify(ptSiteProbe)}`);
      }
    }
    await page.evaluate(() => {
      for (const body of document.querySelectorAll('#bookmarks .bookmark .display')) {
        const title = document.createElement('a'), count = document.createElement('a');
        title.href = '#title'; title.className = 'bookmark_title'; title.textContent = 'Leseliste · Öffentlichkeitsarbeitsmaterialien';
        count.href = '#count'; count.className = 'url_link'; count.textContent = '24 others';
        body.prepend(title, ' ', count);
        body.querySelector('.description').prepend('한국어 中文 日本語 Lesezeichen ');
      }
    });
    for (const width of audit.values('site.bookmarks', 'viewport', SITE_WIDTHS.bookmarks)) {
      await page.setViewportSize({ width, height: 1000 });
      await page.mouse.move(1, 1);
      const layout = await page.evaluate(() => {
        const main = document.getElementById('main_column');
        const labels = [...main.querySelectorAll('.bookmark_title, .url_link, .description')];
        const counts = main.querySelectorAll('.bookmark .url_link');
        return { rows: counts.length, split: [...counts].some(a => a.getClientRects().length > 1), page: document.documentElement.scrollWidth, column: main.offsetWidth,
          clipped: labels.filter(n => !n.checkVisibility() || n.getBoundingClientRect().right > innerWidth + 1).length };
      });
      checks++;
      if (!layout.rows || (!key.startsWith('platinum-') && layout.split) || layout.page > width + 1 || layout.clipped || (width === 1440 && layout.column !== 700)) {
        failures.push(`${key} bookmarks at ${width}px: ${JSON.stringify(layout)}`);
      }
      recordWidth(width);
    }
    });
    for (const [name, selector] of [['subscriptions', 'a.delete'], ['bundles', 'a.edit, a.destroy']]) {
      await run(name, async () => {
      await fixture(name);
      await readable(key, selector);
      await page.locator('tr').hover();
      await readable(key + ':row-hover', selector);
      });
    }
    await run('tag-nav', async () => {
    await fixture('tag-nav');
    await readable(key, '#tag_cloud_header a');
    const sizes = await page.locator('#tag_cloud_header a').evaluateAll(nodes => nodes.map(n => parseFloat(getComputedStyle(n).fontSize)));
    for (const size of sizes) {
      checks++;
      if (size < 11) failures.push(`${key} tag navigation text shrank to ${size}px`);
    }
    });
    await run('tag-list', async () => {
    await fixture('tag-list');
    const tagLayout = await page.evaluate(() => {
      const columns = [...document.querySelectorAll('.tag_table')].map(n => n.getBoundingClientRect().toJSON());
      const clipped = [...document.querySelectorAll('.tag_table td')].filter(n => n.scrollWidth > n.clientWidth + 1).length;
      return { columns, clipped, count: document.querySelectorAll('.tag_table a.tag').length };
    });
    checks++;
    if (tagLayout.count !== 1016 || Math.abs(tagLayout.columns[0].y - tagLayout.columns[1].y) > 1 || tagLayout.columns[1].x < tagLayout.columns[0].right || tagLayout.clipped) {
      failures.push(`${key} tag list loses columns or clips labels: ${JSON.stringify(tagLayout)}`);
    }
    });
    await run('tag-cloud', async () => {
    await fixture('tag-cloud');
    const cloud = await page.locator('#tag_cloud a.tag').evaluateAll(nodes => nodes.map(n => ({ size: parseFloat(getComputedStyle(n).fontSize), display: getComputedStyle(n).display })));
    checks++;
    if (cloud.some(n => n.display !== 'inline') || cloud[1].size / cloud[0].size < 2) failures.push(`${key} frequency-sized inline cloud was flattened`);
    });
    await run('sidebar-tag-frequency', async () => {
    {
      await fixture('sidebar-tag-frequency');
      const selector = '#tag_cloud a.tag:not(.selected)';
      await readable(`${key}:low-frequency`, selector);
      const frequency = await page.locator(selector).evaluateAll(nodes => nodes.map(n => {
        const s = getComputedStyle(n), r = n.getBoundingClientRect();
        return { opacity: s.opacity, size: parseFloat(s.fontSize), width: r.width, height: r.height };
      }));
      checks++;
      if (frequency.map(n => n.opacity).join('|') !== '0.7|0.83|1|0.71|0.91' || frequency[2].size / frequency[0].size < 2) failures.push(`${key} native frequency tiers changed`);
      const tags = page.locator(selector);
      for (let i = 0; i < await tags.count(); i++) {
        // Exercise the faint Latin/CJK boundary. The reduced native table's
        // fixed line-height can overlap a large tag with the row above it.
        if (Number(frequency[i].opacity) > .71) continue;
        await tags.nth(i).hover();
        await readable(`${key}:low-frequency:hover`, `${selector}:hover`);
        const size = await tags.nth(i).evaluate(n => { const r = n.getBoundingClientRect(); return { width: r.width, height: r.height, opacity: getComputedStyle(n).opacity }; });
        checks++;
        if (size.width !== frequency[i].width || size.height !== frequency[i].height || size.opacity !== frequency[i].opacity) failures.push(`${key} tag hover changes size or frequency opacity`);
      }
      await page.mouse.move(1400, 950);
      const scope = await page.evaluate(() => {
        const ink = selector => getComputedStyle(document.querySelector(selector)).color;
        return { selected: ink('#tag_cloud .selected'), control: ink('.bookmark .selected'), outside: ink('#right_bar > a.tag'), body: ink('.bookmark a.tag:not(.selected)') };
      });
      checks++;
      if (scope.selected !== scope.control || scope.outside !== scope.body) failures.push(`${key} sidebar tag colors leak outside the unselected cloud`);
      const selectedHover = [];
      for (const selected of ['#tag_cloud .selected', '.bookmark .selected']) {
        await page.locator(selected).hover();
        selectedHover.push(await page.locator(selected).evaluate(n => getComputedStyle(n).color));
      }
      checks++;
      if (selectedHover[0] !== selectedHover[1]) failures.push(`${key} sidebar selected-tag hover was recolored`);
    }
    });
    await run('bundle-editor', async (recordViewport) => {
    await fixture('bundle-editor');
    await readable(`${key}:bundle-editor`, '#tagpicker .tagNode, #bundle .tagNode, #save_changes_marker, #tagPickerSelectLinks span');
    // Native arrow glyphs are graphical controls, like the star above; their
    // 3:1 floor is separate from save/filter/tag text's 4.5:1 floor.
    await readable(`${key}:bundle-move`, '#tagPickerNav input[type="button"]', 3);
    const pickerTags = page.locator('#tagpicker .tagNode, #bundle .tagNode');
    for (let i = 0; i < await pickerTags.count(); i++) {
      const tag = pickerTags.nth(i);
      const before = await tag.evaluate(n => {
        const r = n.getBoundingClientRect(), s = getComputedStyle(n);
        return { x: r.x, y: r.y, width: r.width, height: r.height, fontSize: s.fontSize, opacity: s.opacity };
      });
      for (const selected of [false, true]) {
        await page.mouse.move(1400, 950);
        await tag.evaluate((n, selected) => n.classList.toggle('tagSelected', selected), selected);
        if (selected) await readable(`${key}:bundle-editor:selected`, tag);
        await tag.hover();
        await readable(`${key}:bundle-editor:${selected ? 'selected-hover' : 'hover'}`, tag, 4.5, true);
        const after = await tag.evaluate(n => {
          const r = n.getBoundingClientRect(), s = getComputedStyle(n);
          return { x: r.x, y: r.y, width: r.width, height: r.height, fontSize: s.fontSize, opacity: s.opacity };
        });
        checks++;
        if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`${key} bundle tag ${selected ? 'selected-hover' : 'hover'} shifts native geometry or frequency: ${JSON.stringify({ before, after })}`);
      }
      await tag.evaluate(n => n.classList.remove('tagSelected'));
    }
    // TagPicker's hilight()/unhilight() write inline yellow/white fills.
    // Exercise both links in both states rather than pinning one current ID.
    const filterLinks = page.locator('#tagPickerSelectLinks a[id]');
    for (const active of [0, 1]) {
      await page.mouse.move(1400, 950);
      await filterLinks.evaluateAll((nodes, active) => nodes.forEach((n, i) => { n.style.backgroundColor = i === active ? '#ffffaa' : '#fff'; }), active);
      await readable(`${key}:bundle-filter`, '#tagPickerSelectLinks a[id]');
      for (let i = 0; i < await filterLinks.count(); i++) {
        await filterLinks.nth(i).hover();
        await readable(`${key}:bundle-filter:hover`, '#tagPickerSelectLinks a[id]:hover');
      }
    }
    for (const [selector, minimum] of [['#save_changes_marker', 4.5], ['#tagPickerNav input[type="button"]', 3]]) {
      for (let i = 0; i < await page.locator(selector).count(); i++) {
        await page.locator(selector).nth(i).hover();
        await readable(`${key}:bundle-action:hover`, `${selector}:hover`, minimum);
      }
    }
    for (const width of audit.values('site.bundle-editor', 'viewport', SITE_WIDTHS['bundle-editor'])) {
      await page.setViewportSize({ width, height: 1000 });
      await page.mouse.move(1, 1);
      const layout = await page.evaluate(() => {
        const rect = n => { const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
        const toolbar = document.getElementById('tagPickerNav');
        const row = document.querySelector('#bundle_column > form > div:first-of-type');
        const column = document.getElementById('bundle_column');
        const bundle = document.getElementById('bundle');
        const rowParts = [...row.children].map(rect);
        return { toolbar: rect(toolbar), toolbarControls: [...toolbar.querySelectorAll('input, a')].map(rect), row: rect(row), rowParts, rowControls: [...row.querySelectorAll('input, a')].map(rect), column: rect(column), bundle: rect(bundle), table: rect(column.querySelector('table')) };
      });
      // Native bundle columns can overflow a phone viewport. Protect controls
      // inside their own native-sized rows, without redesigning that model.
      const within = (child, parent) => child.width > 0 && child.height > 0 && child.x >= parent.x - 1 && child.right <= parent.right + 1 && child.y >= parent.y - 1 && child.bottom <= parent.bottom + 1;
      const controlsOverlap = controls => controls.some((a, i) => controls.slice(i + 1).some(b => Math.min(a.right, b.right) - Math.max(a.x, b.x) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 1));
      checks++;
      if (!layout.toolbarControls.every(r => within(r, layout.toolbar)) || controlsOverlap(layout.toolbarControls)) failures.push(`${key} bundle toolbar controls escape their row or overlap@${width}: ${JSON.stringify(layout)}`);
      checks++;
      if (!layout.rowControls.every(r => within(r, layout.row)) || layout.rowParts[0].right > layout.rowParts[1].x + 1 || layout.rowParts[0].y >= layout.rowParts[1].bottom || layout.rowParts[1].y >= layout.rowParts[0].bottom) failures.push(`${key} bundle name/save controls wrap or overlap@${width}: ${JSON.stringify(layout)}`);
      checks++;
      if (layout.table.width < layout.column.width - 2 || layout.bundle.right > layout.column.right + 1) failures.push(`${key} bundle table shrinks or overflows its column@${width}: ${JSON.stringify(layout)}`);
      recordViewport(width);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    });
    await run('bundle-density', async () => {
    await fixture('bundle-density');
    const bundleLayout = await page.evaluate(() => {
      const table = document.querySelector('form[name="sort"] > table');
      const style = document.getElementById('theme-under-test'), css = style.textContent;
      // Compare native table geometry in the SAME font family: a monospace
      // theme naturally wraps sooner than native Arial. No theme spacing,
      // widths or line-height rules are used to construct the reference.
      const family = getComputedStyle(table.querySelector('td')).fontFamily;
      style.textContent = ''; document.body.style.fontFamily = family;
      const native = table.getBoundingClientRect().toJSON();
      document.body.style.fontFamily = ''; style.textContent = css;
      return { native, themed: table.getBoundingClientRect().toJSON() };
    });
    checks++;
    if (bundleLayout.themed.width < bundleLayout.native.width - 1 || bundleLayout.themed.height > bundleLayout.native.height * 1.35) failures.push(`${key} bundle density: ${JSON.stringify(bundleLayout)}`);
    });
    for (const name of ['import-layout', 'toc-layout']) {
      await run(name, async (recordViewport) => {
      await fixture(name);
      for (const width of audit.values('site.' + name, 'viewport', SITE_WIDTHS[name])) {
        await page.setViewportSize({ width, height: 1000 });
        const layout = await page.evaluate(() => {
          const rect = id => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.x, right: r.right, y: r.y, bottom: r.bottom }; };
          const history = document.getElementById('import_history_table');
          const image = document.querySelector('#content_column img');
          const imageStyle = image && getComputedStyle(image);
          const imageRatio = image && (image.getBoundingClientRect().width - parseFloat(imageStyle.borderLeftWidth) - parseFloat(imageStyle.borderRightWidth)) / (image.getBoundingClientRect().height - parseFloat(imageStyle.borderTopWidth) - parseFloat(imageStyle.borderBottomWidth));
          return { width: document.documentElement.scrollWidth, firstVisible: (history || document.getElementById('left_toc')).checkVisibility(), first: rect(history ? 'settings_panel' : 'left_toc'), second: rect(history ? 'import_history_table' : 'content_column'), imageRatio };
        });
        checks++;
        if (layout.width > width || layout.second.right > width) failures.push(`${key} ${name}@${width}: horizontal overflow ${JSON.stringify(layout)}`);
        if (name === 'toc-layout') {
          if (layout.second.y > 100 || (width > 640 && (!layout.firstVisible || layout.second.x < layout.first.right))) failures.push(`${key} TOC blocks the article@${width}: ${JSON.stringify(layout)}`);
          if (width <= 640 && layout.firstVisible) failures.push(`${key} native phone TOC visibility changed`);
          if (Math.abs(layout.imageRatio - 2) > .02) failures.push(`${key} tour image lost its aspect ratio@${width}`);
        } else if (width >= 1080) {
          if (layout.second.x < layout.first.right || layout.second.y > 100) failures.push(`${key} import history moved below a form that fits@${width}: ${JSON.stringify(layout)}`);
        } else if (layout.second.y < layout.first.bottom) failures.push(`${key} narrow import columns overlap@${width}: ${JSON.stringify(layout)}`);
        recordViewport(width);
      }
      });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await run('profile-layout', async (recordViewport) => {
    await fixture('profile-layout');
    for (const width of audit.values('site.profile-layout', 'viewport', SITE_WIDTHS['profile-layout'])) {
      await page.setViewportSize({ width, height: 1000 });
      const profile = await page.evaluate(() => {
        const rect = n => { const r = n.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, width: r.width }; };
        const main = document.getElementById('profile_main_column');
        const left = document.getElementById('profile_left_column');
        const right = document.getElementById('profile_right_column');
        const read = () => ({ main: rect(main), left: rect(left), right: rect(right), scroll: document.documentElement.scrollWidth, content: rect(document.getElementById('content')), margin: parseFloat(getComputedStyle(left).marginRight) });
        const actual = read();
        // Restore only the independently captured native column constraints.
        // Retain the theme's font, boxes and colours so text metrics agree.
        const native = document.createElement('style');
        native.textContent = 'html:root #profile_main_column { max-width:1200px !important; box-sizing:content-box !important; } html:root #profile_left_column { margin-right:0 !important; } html:root #profile_right_column { width:auto !important; max-width:450px !important; box-sizing:content-box !important; }';
        document.head.append(native);
        const reference = read();
        native.remove();
        return { actual, reference };
      });
      const { actual, reference } = profile;
      checks++;
      if (width <= 640) {
        // The native 350px left float may itself overflow a 320px phone.
        // Do not redesign it: reject only the theme's extra overflow and
        // require the main/right boxes to respect their containing width.
        if (actual.main.width > actual.content.width + 1 || actual.right.right > actual.main.right + 1 || actual.scroll > Math.max(width, reference.scroll) + 1) failures.push(`${key} profile adds phone overflow@${width}: ${JSON.stringify(profile)}`);
      } else {
        // Preserve the shipped desktop balance: native 350+450 becomes
        // 350+20px gap+430, keeping the same envelope and float wrapping.
        const sameRow = Math.abs(reference.left.y - reference.right.y) < 1;
        if (Math.abs(actual.main.width - reference.main.width) > 1 || Math.abs(actual.left.width - reference.left.width) > 1 || Math.abs(actual.right.width + actual.margin - reference.right.width) > 1 || Math.abs(actual.margin - 20) > 1 || Math.abs((actual.right.y - actual.left.y) - (reference.right.y - reference.left.y)) > 1 || Math.abs((actual.right.x - actual.main.x) - (reference.right.x - reference.main.x) - (sameRow ? actual.margin : 0)) > 1) failures.push(`${key} profile desktop columns changed@${width}: ${JSON.stringify(profile)}`);
      }
      recordViewport(width);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    });
    await run('widget', async () => {
    await fixture('widget');
    for (const state of ['rest', 'hover']) {
      if (state === 'hover') await page.locator('#right_column > div a').first().hover();
      const colors = await page.locator('#right_column > div a').evaluateAll(nodes => nodes.map(n => getComputedStyle(n).color));
      checks++;
      if (colors.join('|') !== 'rgb(162, 97, 49)|rgb(140, 84, 42)') failures.push(`${key} widget:${state} replaced preview colors: ${colors}`);
    }
    await readable(key, '#right_column > p a');
    });
    await run('blog-sidebar', async () => {
      await fixture('blog-sidebar');
      await readable(key, '#right_column a');
    });
  }
} finally {
  await browser.close();
}
audit.finish();
if (failures.length) console.error(failures.slice(0, 45).join('\n'));
assert.equal(failures.length, 0, `${failures.length}/${checks} Pinboard render checks failed`);
console.log(`Pinboard theme render: ${checks} checks passed across ${variants.length} theme states`);
