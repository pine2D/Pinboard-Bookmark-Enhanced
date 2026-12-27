// One catalog for planning and execution. Runtime assertions remain in their
// existing, independent test files; this layer only assigns ownership/inputs.
import { readdirSync } from 'node:fs';
import { RENDER_SCENARIOS } from './audit-render-scenarios.mjs';
import { QA_SCENARIOS } from './audit-qa-scenarios.mjs';
import { SITE_SCENARIOS } from './audit-site-scenarios.mjs';
import { HELP_SCENARIOS } from './audit-help-scenarios.mjs';
import { DATA_LAYER_FILES } from './typecheck-data-layer.mjs';

export const AUDIT_SURFACES = Object.freeze(['popup', 'options', 'library', 'md-preview', 'pinboard', 'background', 'tooling']);
const ui = ['popup', 'options', 'library', 'md-preview'];
function ownership(name) {
  if (name === 'bookmark-live-preflight') return ['tooling'];
  if (name === 'diag-errors') return ['background', 'options'];
  if (name === 'deepseek-speech') return ['background', 'library', 'options', 'md-preview'];
  if (/^dict-(?:entry|usage|evidence|archive)$/.test(name)) return ['library', 'md-preview'];
  if (name === 'ask-history') return ['md-preview'];
  if (/^ask-archive(?:-|$)/.test(name)) return ['background', 'library', 'md-preview'];
  if (name === 'restore-points') return ['background', 'library', 'options'];
  if (name === 'upgrade-path') return ['background', 'library', 'options', 'popup'];
  if (name === 'tag-gov-layout') return ['options'];
  if (name === 'save-pipeline' || name === 'reader-history' || name.startsWith('bookmark-service')) return ['background', 'popup', 'md-preview'];
  if (['icon-state', 'wayback', 'url-strip'].includes(name)) return ['background'];
  if (/^audit-|^registers-lint|^doctor|^link-check|^sentinel-report|^rules-lint|^hard-rules-lint|^eslint-silent-catch|^eslint-baseline|^slice-anchor-lint|^coverage-report|^chrome-mock|^verify-groups|^mutate-check|^run-test-print-counts|^ui-contract-scan/.test(name)) return ['tooling'];
  if (/^popup-|^ai-tags|^tag-gov|^union-tags|^offline-queue|^batch-/.test(name)) return ['popup'];
  if (name === 'settings-schema') return ['background', 'options', 'tooling'];
  if (/^options-|^settings-/.test(name)) return ['options'];
  if (/^library-/.test(name)) return ['library'];
  if (/^md-|^reader-|^bili-|^frame-|^dict-/.test(name)) return ['md-preview'];
  if (/^pinboard-/.test(name)) return ['pinboard'];
  if (name === 'theme-platinum-render') return ui;
  if (/^theme-/.test(name)) return ['popup', 'options', 'library', 'pinboard'];
  if (/^ui-|^i18n-|^a11y|^contrast|^confirm-layout|^escape-html|^focus-return/.test(name)) return ui;
  if (/^vocab-|^notes-|^drive-|^anki-|^eudic-/.test(name)) return ['background', 'library', 'options', 'md-preview'];
  if (name === 'ai-providers-source') return ['background', 'popup', 'options', 'tooling'];
  if (name === 'typecheck-data-layer') return ['background', 'popup', 'options', 'library', 'md-preview', 'tooling'];
  if (name === 'runtime-messages') return ['background', 'popup', 'options', 'library', 'md-preview', 'pinboard', 'tooling'];
  if (/^ai-|^export-|^jina-/.test(name)) return ['background', 'popup', 'options', 'md-preview'];
  if (/^background-/.test(name)) return ['background'];
  throw new Error(`Audit suite has no surface owner: ${name}; register it in audit-catalog.mjs`);
}
function features(name) {
  const out = name.split('-');
  for (const [pattern, feature] of [[/bookmark|save|draft/, 'bookmark'], [/ask|ai-/, 'ai'], [/dict|vocab/, 'vocabulary'], [/notes|highlight/, 'notes'], [/tags|tag-/, 'tags'], [/gdrive|sync/, 'sync'], [/auth|account|save-pipeline/, 'account']]) {
    if (pattern.test(name)) out.push(feature);
  }
  return [...new Set(out)];
}
const sourcePatterns = {
  popup: ['popup*.js', 'popup.html', 'popup.css', 'platinum-controls.css'], options: ['options*.js', 'options.html', 'options.css', 'platinum-controls.css', 'platinum-responsive.css'],
  library: ['library*.js', 'library.html', 'library.css', 'platinum-controls.css', 'platinum-responsive.css'], 'md-preview': ['md-*.js', 'md-preview.html', 'md-preview.css', 'platinum-controls.css', 'platinum-responsive.css'],
  pinboard: ['pinboard-*.js'], background: ['background.js', 'shared.js', 'manifest.json'],
  tooling: ['scripts/audit*.mjs', 'tests/audit*-tests.mjs'],
};
const testFiles = readdirSync(new URL('../tests/', import.meta.url)).filter(name => /-tests\.(?:html|mjs)$/.test(name));
export const TEST_SCENARIOS = testFiles.filter(name => name !== 'pinboard-theme-render-tests.mjs').map(name => {
  const base = name.replace(/-tests\.(html|mjs)$/, '');
  const surfaces = ownership(base);
  const file = 'tests/' + name;
  if (base === 'popup-autosize') return {
    id: 'test.popup-autosize', runner: 'node', file, surfaces, features: features(base),
    kinds: ['layout', 'contract'], browser: true, headed: true, axes: { font: ['native', 'ci'] },
    files: [file, ...sourcePatterns.popup, 'tests/bookmark-live-pinboard-mock.mjs', 'scripts/qa-session.mjs'],
    dependencies: [],
  };
  return {
    id: 'test.' + base, runner: name.endsWith('.html') ? 'html' : 'node', file,
    surfaces, features: features(base), kinds: ['popup-label-fit', 'confirm-layout'].includes(base) ? ['layout', 'i18n'] : base === 'theme-platinum-render' ? ['layout', 'contract'] : [name.endsWith('.html') || ['ask-history', 'library-ask-history', 'bookmark-service-runtime', 'upgrade-path'].includes(base) ? 'logic' : 'contract'],
    browser: ['popup-label-fit', 'confirm-layout', 'focus-return', 'theme-platinum-render', 'ask-history', 'library-ask-history', 'reader-samples', 'bookmark-service-runtime', 'bookmark-live-preflight', 'upgrade-path'].includes(base),
    files: [file, base + '.js', ...surfaces.flatMap(s => sourcePatterns[s] || []),
      ...(base === 'reader-samples' ? ['scripts/reader-samples.mjs', 'tests/reader-samples-perf.mjs', 'tests/fixtures/reader-samples/*', 'tests/fixtures/chrome-mock.js'] : []),
      ...(base === 'ask-history' ? ['tests/fixtures/reader-samples/long.js'] : []),
      ...(base === 'md-convert' ? ['tests/fixtures/reader-samples/project.js'] : []),
      ...(['md-convert', 'md-convert-property', 'reader-samples'].includes(base) ? ['site-rules.js', 'vendor/defuddle.js'] : []),
      ...(base === 'ai-tags' ? ['vendor/defuddle.js'] : []),
      ...(base === 'audit-qa-session' ? ['scripts/qa-session.mjs', 'scripts/verify.sh', 'scripts/run-html-suites.mjs', 'scripts/ecdict-import-perf.mjs', 'scripts/perf-cold-sample.mjs', 'scripts/coverage-report.mjs'] : []), ...(base === 'ai-providers-source' ? ['scripts/ai-providers-source.mjs', 'scripts/sync-ai-providers.mjs'] : []), ...(base === 'settings-schema' ? ['scripts/settings-schema.mjs', 'scripts/sync-settings-schema.mjs'] : []), ...(base === 'typecheck-data-layer' ? ['scripts/typecheck-data-layer.mjs', 'scripts/jsconfig.data-layer.json', 'scripts/types/data-layer-globals.d.ts', ...DATA_LAYER_FILES] : []), ...(base === 'runtime-messages' ? ['scripts/runtime-messages-source.mjs', 'scripts/sync-runtime-messages.mjs'] : []), ...(base === 'hard-rules-lint' ? ['scripts/hard-rules-lint.mjs', 'scripts/commit-msg-lint.mjs', 'scripts/commit-msg-hook.sh'] : []), ...(base === 'bookmark-live-preflight' ? ['scripts/bookmark-service-live.mjs'] : []), ...(base === 'mutate-check' ? ['scripts/mutate-check.mjs'] : []), ...(base === 'upgrade-path' ? ['restore-points.js', 'vocab-store.js', 'notes-sync.js', 'dict-archive.js', 'ask-archive.js', '.agents/registers/store-ledger.md'] : []), ...(/^dict-(?:entry|usage|evidence|archive)$/.test(base) ? ['dict-entry.js', 'dict-evidence.js', 'dict-archive.js'] : []), ...(base === 'confirm-layout' ? ['shared.js'] : []), ...(base === 'focus-return' ? ['shared.js', 'listbox.js'] : []), ...(base.startsWith('theme-') ? ['docs/theme-surface/**'] : [])],
    dependencies: [], axes: base === 'reader-samples' ? { font: ['native', 'ci'] } : {},
  };
});
const staticRow = (id, file, surfaces, inputs, kinds = ['contract'], args = []) => ({
  id: 'static.' + id, runner: 'node', file, args, surfaces, features: [id], kinds, files: [file, ...inputs], dependencies: [], axes: {},
});
export const STATIC_SCENARIOS = [
  staticRow('script-graph', 'scripts/script-graph-lint.mjs', ['background', ...ui], ['*.js'], ['syntax', 'security']),
  staticRow('typecheck-data-layer', 'scripts/typecheck-data-layer.mjs', ['background', ...ui], ['scripts/jsconfig.data-layer.json', 'scripts/types/data-layer-globals.d.ts', ...DATA_LAYER_FILES], ['syntax', 'contract']),
  staticRow('ui-vocabulary', 'scripts/ui-vocabulary-lint.mjs', ui, ['*.html', '*.js', 'docs/theme-surface/ui-vocabulary.json']),
  staticRow('layout', 'docs/theme-surface/tools/layout-lint.mjs', ui, ['*.html', '*.css'], ['layout', 'contract']),
  staticRow('network-exits', 'scripts/network-exits-check.mjs', ['background'], ['manifest.json', 'docs/network-exits.json', 'docs/privacy.md', '*.js'], ['security']),
  staticRow('vendor-lock', 'scripts/vendor-lock-check.mjs', ['tooling'], ['vendor/**']),
  staticRow('docs', 'scripts/docs-lint.mjs', ['tooling'], ['README*.md', 'SECURITY.md', '.agents/registers/expiring-items.md', 'docs/index.md', 'docs/privacy.md', 'docs/troubleshooting.md', 'docs/data-format.md'], ['docs']),
  staticRow('store-copy', 'scripts/sync-store-descriptions.mjs', ['tooling'], ['README*.md', 'docs/cws-assets/**'], ['docs'], ['--check']),
  staticRow('ai-providers', 'scripts/sync-ai-providers.mjs', ['background', 'popup', 'options'], ['scripts/ai-providers-source.mjs', 'ai.js', 'shared.js', 'popup-ai.js', 'options.html', 'options.js', 'options-connectivity.js'], ['generation', 'contract'], ['--check']),
  staticRow('settings-schema', 'scripts/sync-settings-schema.mjs', ['background', 'options'], ['scripts/settings-schema.mjs', 'scripts/ai-providers-source.mjs', 'shared.js', 'options-backup.js', 'options.html', 'options.js'], ['generation', 'contract'], ['--check']),
  staticRow('runtime-messages', 'scripts/sync-runtime-messages.mjs', ['background', ...ui, 'pinboard'], ['scripts/runtime-messages-source.mjs', '*.js'], ['generation', 'contract', 'security'], ['--check']),
  staticRow('hard-rules', 'scripts/hard-rules-lint.mjs', ['background', ...ui], ['*.js', 'scripts/settings-schema.mjs', 'scripts/ai-providers-source.mjs'], ['security', 'contract']),
  staticRow('theme-sync', 'docs/theme-surface/tools/sync-all.mjs', ['popup', 'options', 'library', 'pinboard'], ['docs/theme-surface/**', 'pinboard-themes.js', 'popup.css', 'options.css', 'library.css'], ['generation'], ['--check']),
  ...['token-coverage', 'cascade-lint', 'override-drift', 'handedit-audit'].map(name => staticRow(name, `docs/theme-surface/tools/${name}.mjs`, ['popup', 'options', 'library', 'pinboard'], ['docs/theme-surface/**', 'pinboard-themes.js'], ['generation'])),
];
export function getAuditCatalog() {
  const inputs = {
    render: ['scripts/ui-render-audit.mjs', 'scripts/audit-render-scenarios.mjs', 'scripts/render-audit-ledger.mjs', 'tests/render-audit-checklist.mjs', 'tests/render-audit-known-failures.json'],
    qa: ['scripts/qa-drive.mjs', 'scripts/audit-qa-scenarios.mjs'],
    site: ['tests/pinboard-theme-render-tests.mjs', 'scripts/audit-site-scenarios.mjs'],
    help: ['scripts/options-help-render-audit.mjs', 'scripts/audit-help-scenarios.mjs'],
  };
  return [...RENDER_SCENARIOS, ...QA_SCENARIOS, ...SITE_SCENARIOS, ...HELP_SCENARIOS, ...TEST_SCENARIOS, ...STATIC_SCENARIOS].map(row => ({ ...row,
    files: [...row.files, ...(inputs[row.runner] || []), 'scripts/audit-scope.mjs', 'scripts/audit-plan.mjs', 'scripts/audit.mjs'],
  }));
}
