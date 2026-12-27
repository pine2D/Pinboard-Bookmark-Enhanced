import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAuditCatalog } from '../scripts/audit-catalog.mjs';
import { addedIconKeys, createAuditPlan, inferAuditImpact, parseAuditArgs } from '../scripts/audit-plan.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const catalog = getAuditCatalog();
const plan = (...args) => createAuditPlan(catalog, parseAuditArgs(args));
test('every declared surface supports meaningful scenario selection', () => {
  for (const surface of ['popup', 'options', 'library', 'reader', 'site', 'background']) {
    const p = plan('--surface=' + surface, '--plan');
    assert.ok(p.scenarios.length > 0, surface);
    assert.ok(p.jobs.length > 0, surface);
  }
});
test('popup and options narrow selection never schedule library or reader', () => {
  for (const id of ['qa.popup.login', 'qa.options.panel.ai']) {
    const p = plan('--scenario=' + id);
    assert.deepEqual(p.scenarios.map(s => s.id), [id]);
    assert.equal(p.jobs.length, 1);
    assert.equal(p.jobs[0].runner, 'qa');
  }
});
test('cross-surface flows keep declared dependencies and explain their ownership', () => {
  const p = plan('--scenario=qa.discovery.reader-setup');
  assert.ok(p.scenarios[0].surfaces.includes('options'));
  assert.ok(p.scenarios[0].surfaces.includes('reader'));
});
test('multidimensional plan passes only supported axes to each runner', () => {
  const p = plan('--scenario=help.options.field', '--locale=en', '--dpr=1.25', '--font=ci');
  assert.deepEqual(p.jobs[0].axes, { locale: ['en'], dpr: ['1.25'], font: ['ci'] });
  assert.equal(p.jobs[0].font, 'ci');
});
test('conflicting theme/scheme and unsupported axes fail before execution', () => {
  assert.throws(() => plan('--scenario=site.tag-cloud', '--theme=terminal', '--scheme=light'), /combination/i);
  assert.throws(() => plan('--scenario=qa.popup.login', '--locale=xx'), /Unsupported/);
  assert.throws(() => plan('--scenario=qa.themes.popup', '--theme=dracula', '--scheme=light'), /combination/i);
});
test('file influence follows module ownership and includes reasons', () => {
  const impact = inferAuditImpact(catalog, [{ path: 'listbox.js' }]);
  assert.ok(impact.ids.some(id => id.includes('options')));
  assert.ok(impact.ids.some(id => id.includes('library')));
  assert.ok(catalog.filter(r => impact.ids.includes(r.id) && ['qa', 'render', 'help'].includes(r.runner)).every(r => r.surfaces.every(s => ['options', 'library'].includes(s))));
  assert.ok(impact.reasons.every(r => r.reason));
});
test('explicit unknown scopes and empty plans cannot report green', () => {
  assert.throws(() => plan('--surface=popupp'), /Unknown/);
  assert.throws(() => plan('--scenario=help.options.field', '--surface=popup'), /No scenarios/);
  assert.throws(() => parseAuditArgs(['--surfaec=popup']), /Unknown/);
  assert.throws(() => parseAuditArgs([]), /Choose/);
  assert.throws(() => parseAuditArgs(['--all', '--surface=popup']), /cannot/);
});
test('dependency state runs once with its own setup defaults', () => {
  const p = plan('--scenario=render.library.sweep.notes-color-menu', '--state=notes-color-menu');
  assert.equal(p.jobs.length, 1);
  assert.deepEqual(p.jobs[0].scenarios, ['render.library.sweep.notes-detail', 'render.library.sweep.notes-color-menu']);
  assert.deepEqual(p.scenarios[0].selectedAxes, {});
});
test('new icon consumers do not cause unrelated browser surfaces', () => {
  const before = 'const PBP_ICONS = {\n  check: \'<svg></svg>\',\n};';
  const after = 'const PBP_ICONS = {\n  check: \'<svg></svg>\',\n  clock: \'<svg><path/></svg>\',\n};';
  assert.deepEqual(addedIconKeys(before, after), ['clock']);
  assert.equal(addedIconKeys(before, after + '\nfunction changed() {}'), null);
  const impact = inferAuditImpact(catalog, [{ path: 'shared.js', before, after }], { consumers: [{ path: 'md-preview.js', source: 'PBP_ICONS.clock' }] });
  const browserRows = catalog.filter(r => impact.ids.includes(r.id) && ['qa', 'render', 'help', 'site'].includes(r.runner));
  assert.ok(browserRows.length);
  assert.ok(browserRows.every(r => r.surfaces.every(s => ['reader', 'md-preview'].includes(s))));
});
test('surface recommendations retain cross-surface security gates and runner inputs', () => {
  assert.ok(inferAuditImpact(catalog, [{ path: 'options.js' }]).ids.includes('static.network-exits'));
  assert.ok(inferAuditImpact(catalog, [{ path: 'scripts/ui-render-audit.mjs' }]).ids.some(id => id.startsWith('render.')));
  assert.ok(plan('--surface=options').scenarios.some(row => row.id === 'test.tag-gov-layout'));
});
test('input, fixture and execution-tier classifications select registered scenarios', () => {
  assert.ok(plan('--input=keyboard').scenarios.some(row => row.id === 'qa.reader.controls.editor'));
  assert.deepEqual(plan('--data=saved-history').scenarios.map(row => row.id), ['qa.reader.controls.history']);
  assert.ok(plan('--surface=popup', '--tier=smoke').scenarios.some(row => row.id === 'qa.popup.login'));
});
test('full catalog and surface selections preserve all registered scenario identities', () => {
  const full = plan('--all');
  assert.equal(new Set(full.scenarios.map(s => s.id)).size, catalog.length);
  const union = new Set(['popup', 'options', 'library', 'reader', 'site', 'background', 'tooling'].flatMap(s => plan('--surface=' + s).scenarios.map(r => r.id)));
  assert.deepEqual([...union].sort(), catalog.map(s => s.id).sort());
});
test('shared AI dependencies include every actual library visual consumer', () => {
  const libraryRows = catalog.filter(row => row.surfaces.includes('library') && ['render', 'qa'].includes(row.runner));
  assert.ok(libraryRows.length > 0);
  for (const path of ['ai.js', 'ai-cache.js']) {
    const impact = inferAuditImpact(catalog, [{ path }]);
    for (const row of libraryRows) assert.ok(impact.ids.includes(row.id), `${path}: ${row.id}`);
  }
});
test('shared dictionary modules route by consumers rather than filename prefix', () => {
  const surfaces = ['reader', 'library', 'options'];
  const fixture = surfaces.map(surface => ({ id: 'dictionary.' + surface, runner: 'qa', surfaces: [surface], features: ['dictionary'] }));
  fixture.push({ id: 'library.unrelated', runner: 'qa', surfaces: ['library'], features: ['notes'] });
  for (const [path, expected] of [['md-dict.js', ['reader', 'library']], ['dict-entry.js', ['reader', 'library']], ['dict-pack.js', surfaces]]) {
    const impact = inferAuditImpact(fixture, [{ path }]);
    assert.deepEqual(impact.ids.sort(), expected.map(surface => 'dictionary.' + surface).sort(), path);
    assert.equal(impact.warnings.length, 0, path);
  }
});
test('dictionary feature plans retain the actual registered AI entry states on both surfaces', () => {
  const rows = catalog.filter(row => row.runner === 'render' && row.features?.includes('dictionary-entry'));
  const states = ['idle', 'busy', 'progress', 'result', 'details', 'usage-busy', 'usage-error', 'usage-result', 'cached', 'error'];
  for (const surface of ['library', 'md-preview']) for (const state of states) {
    assert.ok(rows.some(row => row.id === `render.${surface}.sweep.dict-entry-${state}`), `${surface}: ${state} must be registered`);
  }
  for (const surface of ['library', 'md-preview']) for (const state of ['dict-save-bar', 'dict-save-change-menu']) {
    assert.ok(rows.some(row => row.id === `render.${surface}.sweep.${state}`), `${surface}: ${state} must be registered`);
  }
  assert.ok(catalog.find(row => row.id === 'render.library.sweep.dict-save-change-menu')?.dependencies.includes('render.library.sweep.dict-save-bar'), 'the change list opens from the save bar');
  assert.ok(catalog.find(row => row.id === 'render.md-preview.sweep.dict-save-change-menu')?.dependencies.includes('render.md-preview.sweep.dict-save-bar'), 'the reader change list opens from the save bar');
  assert.equal(catalog.some(row => /dict-(assist|analyze)-/.test(row.id)), false, 'retired AI action states must not remain registered');
  // The sticky save bar and the paid buttons run at a phone and a desktop
  // width, and --viewport selects one of them (task 3b.2).
  for (const state of ['dict-save-bar', 'dict-entry-result', 'dict-entry-paid-negative', 'dict-entry-usage-result']) {
    const id = `render.library.sweep.${state}`;
    assert.deepEqual(catalog.find(row => row.id === id)?.axes.viewport, ['360', '1280'], id);
    const narrow = createAuditPlan(catalog, parseAuditArgs([`--scenario=${id}`, '--viewport=360', '--plan']));
    assert.ok(narrow.scenarios.some(selected => selected.id === id), `${id} --viewport=360`);
  }
  for (const surface of ['library', 'reader']) {
    assert.ok(rows.some(row => row.surfaces.some(value => value === surface || surface === 'reader' && value === 'md-preview')), surface);
  }
  for (const path of ['md-dict.js', 'dict-entry.js', 'dict-pack.js', 'ai.js', 'ai-cache.js']) {
    const impact = inferAuditImpact(catalog, [{ path }]);
    const result = createAuditPlan(catalog, parseAuditArgs(['--changed', '--feature=dictionary', '--plan']), impact);
    for (const row of rows) assert.ok(result.scenarios.some(selected => selected.id === row.id), `${path}: ${row.id}`);
  }
});

test('per-page html suite edits (including pbp-expected-count meta updates) recommend only those suites', () => {
  const impact = inferAuditImpact(catalog, [{ path: 'tests/wayback-tests.html' }]);
  assert.deepEqual(impact.ids, ['test.wayback']);
  assert.deepEqual(impact.warnings, []);
  const several = inferAuditImpact(catalog, [{ path: 'tests/wayback-tests.html' }, { path: 'tests/url-strip-tests.html' }]);
  assert.deepEqual([...several.ids].sort(), ['test.url-strip', 'test.wayback']);
  const p = createAuditPlan(catalog, parseAuditArgs(['--changed']), impact);
  assert.deepEqual(p.jobs.map(job => [job.runner, job.file]), [['html', 'tests/wayback-tests.html']]);
});
test('the project page exercises both extraction and the offline reader', () => {
  const impact = inferAuditImpact(catalog, [{ path: 'tests/fixtures/reader-samples/project.js' }]);
  assert.deepEqual([...impact.ids].sort(), ['test.md-convert', 'test.reader-samples']);
  for (const path of ['site-rules.js', 'vendor/defuddle.js']) {
    const extractor = inferAuditImpact(catalog, [{ path }]);
    for (const id of [...impact.ids, 'test.md-convert-property']) assert.ok(extractor.ids.includes(id), path + ' → ' + id);
    if (path === 'vendor/defuddle.js') assert.ok(extractor.ids.includes('test.ai-tags'));
  }
  assert.equal(plan('--scenario=test.reader-samples').jobs.length, 1);
  assert.deepEqual(plan('--scenario=test.reader-samples', '--font=native,ci').jobs.map(job => job.font), ['native', 'ci']);
});
test('any change to .qa-scan/run-test.mjs keeps the conservative recommendation', () => {
  const conservative = inferAuditImpact(catalog, [{ path: '.qa-scan/run-test.mjs' }]);
  assert.ok(conservative.ids.length > 50 && conservative.ids.includes('test.wayback'), 'baseline lost its breadth');
  const patched = inferAuditImpact(catalog, [{
    path: '.qa-scan/run-test.mjs',
    patch: 'diff --git a/.qa-scan/run-test.mjs b/.qa-scan/run-test.mjs\n@@ -30,1 +30,1 @@\n-const TEST_TIMEOUT_MS = 30000;\n+const TEST_TIMEOUT_MS = 40000;\n',
  }]);
  assert.deepEqual(patched.ids, conservative.ids);
});
test('every html test suite and coverage fixture declares a valid positive-integer pbp-expected-count meta tag', () => {
  const htmlPaths = [
    ...catalog.filter(row => row.runner === 'html').map(row => row.file),
    'tests/fixtures/coverage-fixture.html',
  ];
  assert.ok(htmlPaths.length >= 84, `expected >= 84 html pages, got ${htmlPaths.length}`);
  for (const rel of htmlPaths) {
    const raw = readFileSync(resolve(ROOT, rel), 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    const metas = [...raw.matchAll(/<meta\b[^>]*>/gi)]
      .map(m => m[0])
      .filter(tag => /\bname\s*=\s*(?:"pbp-expected-count"|'pbp-expected-count'|pbp-expected-count)(?=[\s/>])/i.test(tag));
    assert.equal(metas.length, 1, `${rel} must declare exactly one <meta name="pbp-expected-count">`);
    const cm = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/i.exec(metas[0]);
    const val = cm ? (cm[1] ?? cm[2] ?? cm[3] ?? '') : '';
    assert.match(val, /^[1-9]\d*$/, `${rel} pbp-expected-count must be a positive integer`);
  }
});
test('a change to the mutation check tool recommends only its own self-test', () => {
  const impact = inferAuditImpact(catalog, [{ path: 'scripts/mutate-check.mjs' }]);
  assert.deepEqual(impact.ids, ['test.mutate-check']);
  assert.equal(impact.warnings.length, 0);
});
test('platinum-controls.css routes to all four UI surfaces, render scenarios, and contrast/contract gates without unmapped warnings', () => {
  const impact = inferAuditImpact(catalog, [{ path: 'platinum-controls.css' }]);
  assert.equal(impact.warnings.length, 0);
  for (const id of ['test.ui-contract', 'test.md-preview-contrast', 'test.popup-autosize', 'render.popup.default', 'render.options.default', 'render.library.default', 'render.md-preview.sweep.reader']) {
    assert.ok(impact.ids.includes(id), `platinum-controls.css must schedule ${id}`);
  }
});
test('popup autosize runs headed for popup changes and supports CI fonts', () => {
  const row = catalog.find(s => s.id === 'test.popup-autosize');
  assert.equal(row.browser, true);
  const [job] = plan('--scenario=' + row.id, '--font=ci').jobs;
  assert.equal(job.headed, true);
  assert.equal(job.font, 'ci');
  for (const path of ['popup.css', 'popup.html']) {
    assert.ok(inferAuditImpact(catalog, [{ path }]).ids.includes(row.id));
  }
});
test('Platinum viewport rules belong to full pages only', () => {
  const path = 'platinum-responsive.css';
  const impact = inferAuditImpact(catalog, [{ path }]);
  assert.deepEqual(impact.warnings, []);
  for (const id of ['test.ui-contract', 'test.md-preview-contrast', 'render.options.default', 'render.library.default', 'render.md-preview.sweep.reader']) {
    assert.ok(impact.ids.includes(id), path + ' must schedule ' + id);
  }
  assert.ok(!impact.ids.includes('test.popup-autosize'));
  assert.ok(!impact.ids.includes('render.popup.default'));
});
