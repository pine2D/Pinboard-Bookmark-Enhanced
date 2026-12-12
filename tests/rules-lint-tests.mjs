import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { lintRules, rulesForFile, globToRegex, objectKeysFromSource, CLAIMS } from '../scripts/rules-lint.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'rules-lint.mjs');

// ---- fixture repos: small trees in os.tmpdir(), never inside the repo ----
const made = [];
function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'rules-lint-'));
  made.push(root);
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), body);
  }
  return root;
}
test.after(() => { for (const r of made) rmSync(r, { recursive: true, force: true }); });

const rule = (paths, body = '# rule\n') => '---\ntrigger: glob\nglobs: "' + paths.join(', ') + '"\n---\n\n' + body;
const index = (...rows) => `# Proj\n\nintro\n\n## 规则与技能索引\n\n| 改这些文件 | 必读 |\n|---|---|\n${rows.join('\n')}\n`;
const row = (first, ref) => `| ${first} | \`${ref}\` |`;

// A tree that passes with no claims; tests break one thing at a time.
const base = (over = {}) => ({
  'AGENTS.md': index(row('a.js、b.js', '.agents/rules/alpha.md'), row('发版', '.agents/skills/rel/SKILL.md'), row('迁移', '.agents/registers/expiring-items.md')),
  '.agents/rules/alpha.md': rule(['a.js', 'b.js']),
  '.agents/skills/rel/SKILL.md': '---\nname: rel\n---\n\n# rel\n',
  '.agents/registers/expiring-items.md': '# items\n',
  'a.js': 'const x = 1;\n',
  'b.js': 'const y = 2;\n',
  ...over,
});
const run = (files, opts = {}) => {
  const root = repo(files);
  return lintRules(root, { claims: [], ...opts });
};
const has = (list, re) => list.some((m) => re.test(m));
const errorsOf = (files, opts) => run(files, opts).errors;

test('baseline fixture passes', () => {
  assert.deepEqual(errorsOf(base()), []);
});

// ---- A: index and rule files ----
test('A: index names a rule file that does not exist', () => {
  const e = errorsOf(base({ 'AGENTS.md': index(row('a.js', '.agents/rules/alpha.md'), row('c.js', '.agents/rules/ghost.md')) }));
  assert.ok(has(e, /ghost\.md.*不存在/), e.join('\n'));
});
test('A: a rule file missing from the index fails', () => {
  const e = errorsOf(base({ '.agents/rules/orphan.md': rule(['a.js']) }));
  assert.ok(has(e, /orphan\.md.*不在 AGENTS\.md 的索引表里/), e.join('\n'));
});
test('A: a file the row names but the frontmatter does not match fails', () => {
  const e = errorsOf(base({ '.agents/rules/alpha.md': rule(['a.js']) }));
  assert.ok(has(e, /b\.js.*不在它的 globs/), e.join('\n'));
});
test('A: a wildcard in the row expands and every match must be covered', () => {
  const files = base({
    'AGENTS.md': index(row('md-*.js', '.agents/rules/alpha.md')),
    '.agents/rules/alpha.md': rule(['md-one.js']),
    'md-one.js': '', 'md-two.js': '',
  });
  const e = errorsOf(files);
  assert.ok(has(e, /md-two\.js.*不在它的 globs/), e.join('\n'));
  assert.ok(!has(e, /md-one\.js/), e.join('\n'));
  // covering the second file turns it green
  assert.deepEqual(errorsOf({ ...files, '.agents/rules/alpha.md': rule(['md-*.js']) }), []);
});
test('A: a globs: entry that matches nothing fails; the allow-list excuses it', () => {
  const files = base({ '.agents/rules/alpha.md': rule(['a.js', 'b.js', 'nothing/**']) });
  assert.ok(has(errorsOf(files), /"nothing\/\*\*" 没有匹配任何已跟踪文件/));
  const ok = errorsOf(files, { allow: [{ file: '.agents/rules/alpha.md', token: 'nothing/**', reason: 'gitignored' }] });
  assert.deepEqual(ok, []);
});
test('A: invalid triggers, lists, empty patterns and duplicate fields are rejected by both entry points', () => {
  for (const header of ['trigger: manual\nglobs: "a.js"', 'globs: "a.js"', 'trigger: glob\nglobs: [a.js]', 'trigger: glob\nglobs: "a.js, ,b.js"', 'trigger: glob\nglobs: "a.js"\nglobs: "b.js"']) {
    const files = base({ '.agents/rules/alpha.md': '---\n' + header + '\n---\n' });
    assert.ok(has(errorsOf(files), /需要 trigger: glob/), header);
    assert.throws(() => rulesForFile(repo(files), 'a.js'), /globs/);
  }
});
test('A: lookup includes multiple matches and recursive patterns, even for new files', () => {
  const dir = repo(base({ '.agents/rules/beta.md': rule(['*.js', 'docs/**/*.md']) }));
  assert.deepEqual(rulesForFile(dir, 'b.js'), ['.agents/rules/alpha.md', '.agents/rules/beta.md']);
  for (const name of ['docs/new.md', 'docs/x/y/z.md']) assert.deepEqual(rulesForFile(dir, name), ['.agents/rules/beta.md']);
  assert.deepEqual(rulesForFile(dir, 'src/b.js'), []);
  assert.throws(() => rulesForFile(dir, '../oops.js'));
});
function initGit(dir) {
  // The outer pre-commit hook may have exported its own work tree and index.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  env.HOME = env.XDG_CONFIG_HOME = dir;
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '--quiet');
  assert.equal(realpathSync(git('rev-parse', '--show-toplevel')), realpathSync(dir));
  return git;
}
test('A: lookup covers unstaged additions and distinguishes missing rules from staged deletions', () => {
  const dir = repo(base());
  const git = initGit(dir);
  assert.deepEqual(rulesForFile(dir, 'a.js'), ['.agents/rules/alpha.md']); // no commits or index yet
  git('add', '--', 'AGENTS.md', '.agents/rules/alpha.md', 'a.js', 'b.js');
  const extra = '.agents/rules/extra.md';
  writeFileSync(join(dir, extra), rule(['a.js', 'src/**/*.js']));
  assert.equal(git('ls-files', '--', extra), '');
  assert.deepEqual(rulesForFile(dir, 'a.js'), ['.agents/rules/alpha.md', extra]);
  assert.deepEqual(rulesForFile(dir, 'src/new.js'), [extra]);
  writeFileSync(join(dir, extra), '# malformed\n');
  assert.throws(() => rulesForFile(dir, 'a.js'), /extra\.md.*globs/);
  writeFileSync(join(dir, extra), rule(['a.js', 'src/**/*.js']));
  git('add', '--', extra);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test: track both rules');
  assert.deepEqual(rulesForFile(dir, 'src/new.js'), [extra]);

  // A missing rule must not silently remove just one of several matches.
  rmSync(join(dir, extra));
  assert.throws(() => rulesForFile(dir, 'a.js'), /extra\.md.*缺失/);
  git('add', '-u', '--', extra);
  assert.deepEqual(rulesForFile(dir, 'a.js'), ['.agents/rules/alpha.md']);
  assert.deepEqual(rulesForFile(dir, 'src/new.js'), []);
  rmSync(join(dir, '.agents/rules/alpha.md'));
  assert.throws(() => rulesForFile(dir, 'a.js'), /alpha\.md.*缺失/);
  git('add', '-u', '--', '.agents/rules/alpha.md');
  assert.deepEqual(rulesForFile(dir, 'a.js'), []); // all deletions staged, index still exists
  rmSync(join(dir, '.git/index'));
  assert.throws(() => rulesForFile(dir, 'a.js'), /Git 索引.*缺失/);
});
test('A: lookup accepts git rm of the last rule even when Git removes the directories', () => {
  const file = '.agents/rules/alpha.md';
  for (const keepParent of [true, false]) {
    const dir = repo({ [file]: rule(['a.js']), ...(keepParent ? { '.agents/guide.md': '# guide\n' } : {}) });
    const git = initGit(dir);
    git('add', '--', file);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test: track last rule');
    rmSync(join(dir, '.agents/rules'), { recursive: true });
    assert.throws(() => rulesForFile(dir, 'a.js'), /alpha\.md.*缺失/);
    git('restore', '--', file);
    git('rm', '--', file);
    assert.equal(existsSync(join(dir, '.agents/rules')), false);
    assert.equal(existsSync(join(dir, '.agents')), keepParent);
    assert.deepEqual(rulesForFile(dir, 'a.js'), []);
    assert.equal(existsSync(join(dir, '.agents/rules')), false);
    rmSync(join(dir, '.git/index'));
    assert.throws(() => rulesForFile(dir, 'a.js'), /Git 索引.*缺失/);
  }
});
test('A: lookup rejects a missing directory without a staged rule deletion', () => {
  const file = '.agents/rules/notes.txt';
  const dir = repo({ [file]: 'other' });
  rmSync(join(dir, '.agents/rules'), { recursive: true });
  assert.throws(() => rulesForFile(dir, 'a.js'), /[.]agents\/rules.*缺失/);
  const git = initGit(dir);
  assert.throws(() => rulesForFile(dir, 'a.js'), /[.]agents\/rules.*缺失/);
  mkdirSync(join(dir, '.agents/rules'));
  writeFileSync(join(dir, file), 'other');
  git('add', '--', file);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'test: non-rule');
  git('rm', '--', file);
  assert.throws(() => rulesForFile(dir, 'a.js'), /[.]agents.*缺失/);
});
test('A: lookup fails if the repository index cannot be read', () => {
  const dir = repo(base({ '.git': 'invalid gitfile\n' }));
  assert.throws(() => rulesForFile(dir, 'a.js'), /Git 索引/);
});
test('A: lookup rejects linked rule directories and entries without reading their targets', () => {
  const dir = repo(base());
  const other = repo({ 'outside.md': rule(['*.js']) });
  symlinkSync(other, join(dir, '.agents/rules/linked.md'), 'junction');
  assert.throws(() => rulesForFile(dir, 'a.js'), /linked\.md/);
  const tree = repo({ '.agents/guide.md': 'ok' });
  symlinkSync(other, join(tree, '.agents/rules'), 'junction');
  assert.throws(() => rulesForFile(tree, 'a.js'), /[.]agents\/rules/);
});
test('A: a rule file without a glob header fails', () => {
  const e = errorsOf(base({ '.agents/rules/alpha.md': '# no frontmatter\n' }));
  assert.ok(has(e, /alpha\.md: 需要 trigger: glob/), e.join('\n'));
});
test('A: rows for registers and skills are accepted; the frontmatter check only runs for rules', () => {
  const files = base({
    'AGENTS.md': index(row('a.js、b.js', '.agents/rules/alpha.md'), row('裁决 c.js', '.agents/registers/decisions.md'), row('发版', '.agents/skills/rel/SKILL.md')),
    '.agents/registers/decisions.md': '# d\n', 'c.js': '',
  });
  assert.deepEqual(errorsOf(files), []);
  const missing = { ...files };
  delete missing['.agents/registers/decisions.md'];
  assert.ok(has(errorsOf(missing), /decisions\.md.*不存在/));
});
test('A: file names inside parentheses in the row are checked too', () => {
  const files = base({ 'AGENTS.md': index(row('a.js（运行时创建时也读 c.js）', '.agents/rules/alpha.md')), 'c.js': '' });
  assert.ok(has(errorsOf(files), /c\.js.*不在它的 globs/), 'c.js sits only in the parenthesis');
  assert.deepEqual(errorsOf({ ...files, '.agents/rules/alpha.md': rule(['a.js', 'b.js', 'c.js']) }), []);
});
test('A: a name the index cannot resolve is an error', () => {
  const rowFor = (first) => base({ 'AGENTS.md': index(row(first, '.agents/rules/alpha.md')) });
  // misspelt name with a known extension
  assert.ok(has(errorsOf(rowFor('a.js、md-higlight.js')), /md-higlight\.js.*找不到/));
  // old shorthand with slashes
  assert.ok(has(errorsOf(rowFor('a.js、popup/options/library.css')), /popup\/options\/library\.css.*找不到/));
  // a glob with an extension that matches nothing
  assert.ok(has(errorsOf(rowFor('a.js、old-*.js')), /old-\*\.js.*没有匹配/));
  // a glob ending in .* that matches nothing
  assert.ok(has(errorsOf(rowFor('a.js、gone.*')), /gone\.\*.*没有匹配/));
  // a name that resolves is fine, and a glob without an extension stays quiet
  assert.deepEqual(errorsOf({ ...rowFor('a.js、b.js、docs/**') }), []);
  // the allow-list excuses it
  const entry = { file: 'AGENTS.md', token: 'md-higlight.js', reason: 'test' };
  assert.deepEqual(errorsOf(rowFor('a.js、b.js、md-higlight.js'), { allow: [entry] }), []);
});
test('A: unresolved names are checked on register rows too', () => {
  const files = base({
    'AGENTS.md': index(row('a.js、b.js', '.agents/rules/alpha.md'), row('裁决 nope.js', '.agents/registers/decisions.md')),
    '.agents/registers/decisions.md': '# d\n',
  });
  assert.ok(has(errorsOf(files), /nope\.js.*找不到/));
});
test('A: a bare name shared by two tracked files asks for the path', () => {
  const files = base({
    'AGENTS.md': index(row('a.js、b.js、smoke.mjs', '.agents/rules/alpha.md')),
    '.agents/rules/alpha.md': rule(['a.js', 'b.js', 'scripts/smoke.mjs', 'tests/smoke.mjs']),
    'scripts/smoke.mjs': '', 'tests/smoke.mjs': '',
  });
  assert.ok(has(errorsOf(files), /smoke\.mjs.*2 个同名文件.*写出路径/), errorsOf(files).join('\n'));
  // with the path written out it passes
  assert.deepEqual(errorsOf({ ...files, 'AGENTS.md': index(row('a.js、b.js、scripts/smoke.mjs', '.agents/rules/alpha.md')) }), []);
});
test('A: a missing index table fails', () => {
  const e = errorsOf(base({ 'AGENTS.md': '# Proj\n' }));
  assert.ok(has(e, /找不到.*索引表/), e.join('\n'));
});
test('A: a row naming a bare file resolves by unique basename in a folder', () => {
  const files = base({
    'AGENTS.md': index(row('a.js、smoke.mjs', '.agents/rules/alpha.md')),
    '.agents/rules/alpha.md': rule(['a.js', 'scripts/smoke.mjs']),
    'scripts/smoke.mjs': '',
  });
  assert.deepEqual(errorsOf(files), []);
  assert.ok(has(errorsOf({ ...files, '.agents/rules/alpha.md': rule(['a.js']) }), /smoke\.mjs.*不在它的 globs/));
});

// ---- B: backtick references ----
const doc = (body) => base({ '.agents/rules/alpha.md': rule(['a.js', 'b.js'], body) });
test('B: a dangling path reference fails; an existing one passes', () => {
  assert.ok(has(errorsOf(doc('see `missing/file.js` here\n')), /alpha\.md:\d+:.*missing\/file\.js/));
  assert.deepEqual(errorsOf(doc('see `a.js` and `a.js:12` here\n')), []);
});
test('B: a directory ending in / and a wildcard need a match', () => {
  const files = base({ 'docs/x/one.md': '', '.agents/rules/alpha.md': rule(['a.js', 'b.js'], 'dir `docs/x/` glob `docs/x/*.md`\n') });
  assert.deepEqual(errorsOf(files), []);
  assert.ok(has(errorsOf(doc('dir `docs/y/` here\n')), /docs\/y\//));
  assert.ok(has(errorsOf(doc('glob `docs/y/*.md` here\n')), /docs\/y\/\*\.md/));
});
test('B: a path relative to docs/theme-surface/ resolves', () => {
  const files = base({ 'docs/theme-surface/tools/sync.mjs': '', '.agents/rules/alpha.md': rule(['a.js', 'b.js'], 'run `tools/sync.mjs`\n') });
  assert.deepEqual(errorsOf(files), []);
  assert.ok(has(errorsOf(doc('run `tools/sync.mjs`\n')), /tools\/sync\.mjs/), 'without the file it must fail');
});
test('B: a sibling file in the same folder resolves', () => {
  const files = base({ '.agents/rules/beta.md': rule(['b.js']), 'AGENTS.md': index(row('a.js', '.agents/rules/alpha.md'), row('b.js', '.agents/rules/beta.md')), '.agents/rules/alpha.md': rule(['a.js'], 'see `beta.md`\n') });
  assert.deepEqual(errorsOf(files), []);
  assert.ok(has(errorsOf(doc('see `gamma.md`\n')), /gamma\.md/));
});
test('B: a command-line flag must appear in scripts, tests or tools', () => {
  const body = 'use `node scripts/go.mjs --real-flag` or `--ghost-flag=1`\n';
  const files = doc(body);
  assert.ok(has(errorsOf({ ...files, 'scripts/go.mjs': '// --real-flag\n' }), /--ghost-flag/));
  assert.ok(!has(errorsOf({ ...files, 'scripts/go.mjs': '// --real-flag\n' }), /--real-flag/));
  assert.deepEqual(errorsOf({ ...files, 'scripts/go.mjs': '// --real-flag --ghost-flag\n' }), []);
  // a flag only mentioned in another doc does not count
  assert.ok(has(errorsOf({ ...files, 'scripts/go.mjs': '', 'notes.md': '--ghost-flag --real-flag' }), /--real-flag/));
});
test('B: a CSS custom property counts when a stylesheet defines it', () => {
  const body = 'token `--my-token`\n';
  assert.ok(has(errorsOf(doc(body)), /--my-token/));
  assert.deepEqual(errorsOf({ ...doc(body), 'x.css': ':root { --my-token: 1px; }' }), []);
});
test('B: an identifier must appear in a tracked code file', () => {
  const body = 'call `doTheThing` and `SOME_CONST`; `lowercase` is ignored\n';
  const e = errorsOf(doc(body));
  assert.ok(has(e, /doTheThing/) && has(e, /SOME_CONST/), e.join('\n'));
  assert.ok(!has(e, /lowercase/));
  assert.deepEqual(errorsOf({ ...doc(body), 'a.js': 'function doTheThing() {}\nconst SOME_CONST = 1;\n' }), []);
  // a doc that merely repeats the name is not code
  assert.ok(has(errorsOf({ ...doc(body), 'other.md': 'doTheThing SOME_CONST' }), /doTheThing/));
});
test('B: the allow-list file and the lint itself never count as evidence for a name', () => {
  const body = 'call `doTheThing`\n';
  const files = { ...doc(body), 'scripts/rules-lint-allow.json': '[{"token":"doTheThing"}]', 'scripts/rules-lint.mjs': '// doTheThing', 'tests/rules-lint-tests.mjs': '// doTheThing' };
  assert.ok(has(errorsOf(files), /doTheThing/));
});
test('B: a name family wildcard with no slash and no extension is not a path', () => {
  assert.deepEqual(errorsOf(doc('keys `pbp-*` and `field-*`\n')), []);
});
test('B: a name ending in .* is a path glob and needs a match', () => {
  assert.ok(has(errorsOf(doc('files `ghost.*` here\n')), /ghost\.\*/));
  assert.deepEqual(errorsOf({ ...doc('files `a.*` here\n') }), []);
  const entry = { file: '.agents/rules/alpha.md', token: 'ghost.*', reason: 'a variable' };
  assert.deepEqual(errorsOf(doc('files `ghost.*` here\n'), { allow: [entry] }), []);
});
test('B: fenced code blocks are not scanned', () => {
  assert.deepEqual(errorsOf(doc('```\n`missing/file.js`\n```\n')), []);
});
test('B: retired history lines in expiring-items.md are skipped, other lines are not', () => {
  const retired = '- 旧迁移（`gone/old.js` 已于 2026-01-01 退役）\n';
  assert.deepEqual(errorsOf(base({ '.agents/registers/expiring-items.md': retired })), []);
  const live = '- 迁移 `gone/old.js` 到期 2027-01-01\n';
  assert.ok(has(errorsOf(base({ '.agents/registers/expiring-items.md': live })), /expiring-items\.md:1:.*gone\/old\.js/));
  // the skip is for that line only
  assert.ok(has(errorsOf(base({ '.agents/registers/expiring-items.md': retired + live })), /expiring-items\.md:2:/));
});
test('B: the allow-list excuses a reference, and an unused entry is an error', () => {
  const files = doc('see `missing/file.js`\n');
  const entry = { file: '.agents/rules/alpha.md', token: 'missing/file.js', reason: 'gitignored' };
  assert.deepEqual(errorsOf(files, { allow: [entry] }), []);
  const stale = errorsOf(doc('nothing odd\n'), { allow: [entry] });
  assert.ok(has(stale, /用不上/), stale.join('\n'));
  // an entry for the wrong file does not excuse it
  assert.ok(has(errorsOf(files, { allow: [{ ...entry, file: 'AGENTS.md' }] }), /missing\/file\.js/));
});
test('B: an allow-list entry without a reason is an error', () => {
  const e = errorsOf(doc('see `missing/file.js`\n'), { allow: [{ file: '.agents/rules/alpha.md', token: 'missing/file.js' }] });
  assert.ok(has(e, /缺 file、token 或 reason/), e.join('\n'));
});
test('B: AGENTS.md and skills are in scope', () => {
  assert.ok(has(errorsOf(base({ '.agents/guide.md': 'see `nope/x.js`\n' })), /guide\.md:1:/));
  assert.ok(has(errorsOf(base({ 'AGENTS.md': 'see `nope/x.js`\n' })), /AGENTS\.md:1:/));
  assert.ok(has(errorsOf(base({ '.agents/skills/rel/SKILL.md': '---\nname: rel\n---\nsee `nope/x.js`\n' })), /SKILL\.md:4:/));
});

// ---- C: number claims ----
const claimOf = (n, mode = 'exact') => [{
  label: '测试页数', re: /(\d+)\+? 套页/g, mode, expect: { 'AGENTS.md': 1 },
  actual: (ctx) => ctx.files.filter((f) => /^tests\/.*-tests\.html$/.test(f)).length,
}];
const withClaim = (said, pages) => {
  const files = base();
  files['AGENTS.md'] += `\n共 ${said} 套页\n`;
  for (let i = 0; i < pages; i++) files[`tests/p${i}-tests.html`] = '';
  return files;
};
test('C: an exact claim passes when equal and fails when not', () => {
  assert.deepEqual(errorsOf(withClaim(3, 3), { claims: claimOf(3) }), []);
  assert.ok(has(errorsOf(withClaim(3, 4), { claims: claimOf(3) }), /写 3，实际是 4/));
  assert.ok(has(errorsOf(withClaim(3, 2), { claims: claimOf(3) }), /写 3，实际是 2/));
});
test('C: an "N+" claim fails only when the real value is below N', () => {
  assert.deepEqual(errorsOf(withClaim(3, 3), { claims: claimOf(3, 'min') }), []);
  assert.deepEqual(errorsOf(withClaim(3, 7), { claims: claimOf(3, 'min') }), []);
  assert.ok(has(errorsOf(withClaim(3, 2), { claims: claimOf(3, 'min') }), /写 3\+，实际是 2/));
});
test('C: every occurrence of a claim is checked', () => {
  const files = withClaim(3, 3);
  files['AGENTS.md'] += '\n又写 5 套页\n';
  const claims = [{ ...claimOf(3)[0], expect: { 'AGENTS.md': 2 } }];
  assert.ok(has(errorsOf(files, { claims }), /写 5，实际是 3/));
});
test('C: a second occurrence in another file is found and its number checked', () => {
  const files = withClaim(3, 3);
  files['.agents/rules/alpha.md'] = rule(['a.js', 'b.js'], '这里也写 5 套页\n');
  const claims = [{ ...claimOf(3)[0], expect: { 'AGENTS.md': 1, '.agents/rules/alpha.md': 1 } }];
  assert.ok(has(errorsOf(files, { claims }), /alpha\.md:\d+:.*写 5，实际是 3/));
  // the same file, when the claim table does not list it, is a count error
  const e = errorsOf(files, { claims: claimOf(3) });
  assert.ok(has(e, /alpha\.md.*找到 1 处（行 [^）]*），预期 0 处/), e.join('\n'));
});
test('C: an occurrence count that differs from the expected one is an error', () => {
  const files = withClaim(3, 3);
  // one occurrence reworded away: the other still matches, but the count is off
  const claims = [{ ...claimOf(3)[0], expect: { 'AGENTS.md': 2 } }];
  const e = errorsOf(files, { claims });
  assert.ok(has(e, /AGENTS\.md.*找到 1 处（行 [^）]*），预期 2 处/), e.join('\n'));
  // one extra occurrence
  const more = withClaim(3, 3);
  more['AGENTS.md'] += '\n再写 3 套页\n';
  assert.ok(has(errorsOf(more, { claims: claimOf(3) }), /找到 2 处（行 [^）]*），预期 1 处/));
});
test('C: a claim whose wording vanished from the doc is an error, not a silent skip', () => {
  const e = errorsOf(base(), { claims: claimOf(3) });
  assert.ok(has(e, /找到 0 处/), e.join('\n'));
  assert.ok(has(e, /找到 0 处（行 [^）]*），预期 1 处/), e.join('\n'));
  const e2 = errorsOf(base(), { claims: [{ ...claimOf(3)[0], expect: { 'NOPE.md': 1 } }] });
  assert.ok(has(e2, /NOPE\.md.*不存在/), e2.join('\n'));
});
const AI_SRC = `
const OPENAI_COMPAT_PROVIDERS = {
  openai: { base: "x" },
  "my-gw": { base: "y" },
  custom: { base: "" },
};
const _AI_BESPOKE_PROVIDERS = {
  gemini: {},
  ollama: {},
};
`;

// A tree that satisfies every default claim: 2 locales, 2 READMEs, 2 test pages
// (plus one helper page that must not count), 3 pilots, 4 provider ids.
function claimsTree() {
  const files = base({
    'AGENTS.md': base()['AGENTS.md'] + '\n3 套 pinboard.in 站点主题\n',
    '.agents/guide.md': '_locales/（2 locale）\n×2 locale\nREADME*.md ×2\nREADME×2\nHTML 测试页 2+ 套\n3 套站点主题\n',
    '.agents/rules/theme-factory.md': rule(['a.js'], '3 套 preset 渲染\n3 个站点主题\n3 套预设\n'),
    '.agents/rules/l10n.md': rule(['a.js'], '×2 locale 镜像；README ×2 结构\n'),
    '.agents/skills/release/SKILL.md': '---\nname: release\n---\n\nREADME×2\n',
    'PRODUCT.md': '- AI providers (4, plus OpenAI-compatible endpoints)\n- 3 themes for pinboard.in plus custom CSS\n',
    '.agents/rules/ui-fonts-icons.md': rule(['a.js'], '3/3 pilot 的字体栈\n'),
    'ai.js': AI_SRC,
    '_locales/en/messages.json': '{}', '_locales/ja/messages.json': '{}',
    'README.md': '', 'README.ja.md': '',
    'tests/a-tests.html': '', 'tests/b-tests.html': '', 'tests/helper.html': '',
    'docs/theme-surface/pilots/x.tokens.json': '{}', 'docs/theme-surface/pilots/y.tokens.json': '{}', 'docs/theme-surface/pilots/z.tokens.json': '{}',
  });
  files['AGENTS.md'] = files['AGENTS.md'].replace('| 迁移 |', '| 主题 | `.agents/rules/theme-factory.md` |\n| 文案 | `.agents/rules/l10n.md` |\n| 字体 | `.agents/rules/ui-fonts-icons.md` |\n| 发 | `.agents/skills/release/SKILL.md` |\n| 迁移 |');
  return files;
}
test('C: the default claim table counts locales, themes and test pages from the file list', () => {
  const files = claimsTree();
  assert.deepEqual(errorsOf(files, { claims: CLAIMS }), []);
  // one locale directory too many in the real tree: the claim goes red
  const e = errorsOf({ ...files, '_locales/fr/messages.json': '{}' }, { claims: CLAIMS });
  assert.ok(has(e, /locale 数.*写 2，实际是 3/), e.join('\n'));
  // one README more
  assert.ok(has(errorsOf({ ...files, 'README.fr.md': '' }, { claims: CLAIMS }), /README 数.*写 2，实际是 3/));
  // a pilot fewer: every theme occurrence (1 each in AGENTS.md and the guide, 3 in theme-factory.md, PRODUCT.md, ui-fonts-icons.md) goes red
  const f2 = { ...files };
  delete f2['docs/theme-surface/pilots/z.tokens.json'];
  const e2 = errorsOf(f2, { claims: CLAIMS });
  assert.equal(e2.filter((m) => /站点主题数.*写 3，实际是 2/.test(m)).length, 7, e2.join('\n'));
  // each wording is located: change one at a time in the other docs
  for (const [file, from, to] of [
    ['AGENTS.md', '3 套 pinboard.in 站点主题', '4 套 pinboard.in 站点主题'],
    ['.agents/rules/theme-factory.md', '3 个站点主题', '4 个站点主题'],
    ['.agents/rules/theme-factory.md', '3 套预设', '4 套预设'],
    ['PRODUCT.md', '3 themes for pinboard.in', '4 themes for pinboard.in'],
    ['.agents/rules/ui-fonts-icons.md', '3/3 pilot', '4/4 pilot'],
    ['.agents/guide.md', 'README×2', 'README×3'],
    ['.agents/rules/l10n.md', 'README ×2', 'README ×3'],
    ['.agents/skills/release/SKILL.md', 'README×2', 'README×3'],
    ['.agents/rules/l10n.md', '×2 locale', '×3 locale'],
  ]) {
    assert.ok(files[file].includes(from), `${file} lacks ${from}`);
    const e = errorsOf({ ...files, [file]: files[file].replace(from, to) }, { claims: CLAIMS });
    assert.ok(has(e, new RegExp(`${file.replace(/[.\/]/g, '\\$&')}:\\d+:.*写 [34]，实际是 [23]`)), `${from}: ${e.join('\n')}`);
  }
  // "2+" with only one test page: red; the helper page without -tests does not count
  const f3 = { ...files };
  delete f3['tests/b-tests.html'];
  assert.ok(has(errorsOf(f3, { claims: CLAIMS }), /测试页数.*写 2\+，实际是 1/));
  // a fifth provider id in ai.js makes the PRODUCT.md claim go red
  const f4 = { ...files, 'ai.js': AI_SRC.replace('gemini: {},', 'gemini: {}, extra: {},') };
  assert.ok(has(errorsOf(f4, { claims: CLAIMS }), /AI 服务商数.*写 4，实际是 5/));
});

test('C: the provider count comes from the ai.js AST and leaves out "custom"', () => {
  assert.deepEqual(objectKeysFromSource(AI_SRC, 'OPENAI_COMPAT_PROVIDERS'), ['openai', 'my-gw', 'custom']);
  const provider = CLAIMS.filter((c) => c.label === 'AI 服务商数');
  assert.equal(provider.length, 1);
  const files = (said) => ({ ...base(), 'PRODUCT.md': `- AI providers (${said}, plus OpenAI-compatible endpoints)\n`, 'ai.js': AI_SRC });
  assert.deepEqual(errorsOf(files(4), { claims: provider }), []);
  assert.ok(has(errorsOf(files(5), { claims: provider }), /AI 服务商数.*写 5，实际是 4/));
  // a provider id in a comment or a string is not an entry: only the AST counts
  const sneaky = AI_SRC.replace('openai: { base: "x" },', '// fake: {},\n  openai: { base: "x", note: "extra: 1" },');
  assert.deepEqual(errorsOf({ ...files(4), 'ai.js': sneaky }, { claims: provider }), []);
  // the table is gone from ai.js: an error, not a pass
  assert.ok(has(errorsOf({ ...files(4), 'ai.js': 'const other = {};\n' }, { claims: provider }), /没有在源码里找到/));
});

// ---- helpers and the CLI ----
test('globToRegex: * stays inside a folder, ** crosses folders', () => {
  assert.ok(globToRegex('md-*.js').test('md-a.js'));
  assert.ok(!globToRegex('md-*.js').test('x/md-a.js'));
  assert.ok(globToRegex('docs/**').test('docs/a/b.md'));
  assert.ok(globToRegex('scripts/audit*.mjs').test('scripts/audit-x.mjs'));
  assert.ok(!globToRegex('a.js').test('abjs'));
});
test('CLI: a good fixture exits 0 with PASS; a broken one exits 1', () => {
  const good = repo(claimsTree());
  const ok = spawnSync(process.execPath, [SCRIPT, '--root', good], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /PASS rules-lint/);
  const bad = repo({ ...claimsTree(), '.agents/rules/orphan.md': rule(['a.js']) });
  const r = spawnSync(process.execPath, [SCRIPT, '--root', bad], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /orphan\.md/);
});
test('CLI: PBP_RULES_LINT_ROOT works and an allow file beside the fixture is read', () => {
  const root = repo({ ...claimsTree(), '.agents/rules/alpha.md': rule(['a.js', 'b.js'], 'see `missing/file.js`\n'), 'scripts/rules-lint-allow.json': JSON.stringify([{ file: '.agents/rules/alpha.md', token: 'missing/file.js', reason: 'test' }]) });
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, PBP_RULES_LINT_ROOT: root } });
  assert.equal(r.status, 0, r.stderr);
});
test('CLI: a malformed allow file exits 1', () => {
  const root = repo({ ...claimsTree(), 'scripts/rules-lint-allow.json': '{not json' });
  const r = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.equal(r.status, 1);
});

test('C: an expect entry for a file outside the scanned scope is an error', () => {
  const files = { ...claimsTree(), 'docs/index.md': '3 套站点主题\n' };
  const claims = [{ label: 'x', re: /(\d+) 套站点主题/g, mode: 'exact', expect: { 'docs/index.md': 1 }, actual: () => 3 }];
  const e = errorsOf(files, { claims });
  assert.ok(has(e, /docs\/index\.md.*检查范围外/), e.join('\n'));
});
test('C: a count mismatch names the lines it found', () => {
  const files = claimsTree();
  files['PRODUCT.md'] += '3 themes for pinboard.in again\n';
  const e = errorsOf(files, { claims: CLAIMS });
  assert.ok(has(e, /PRODUCT\.md.*找到 2 处（行 2、3），预期 1 处/), e.join('\n'));
});

test('uncovered root runtime files produce a NOTE when omitted and zero NOTES on the live repository', () => {
  const withUncovered = run(base({ 'stray-runtime.js': 'const z = 1;\n' }));
  assert.deepEqual(withUncovered.errors, []);
  assert.ok(has(withUncovered.notes, /stray-runtime\.js/), withUncovered.notes.join('\n'));

  const liveRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const r = spawnSync(process.execPath, [SCRIPT, '--root', liveRoot], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /^NOTE /m, `live repository still has uncovered root runtime files:\n${r.stdout}`);
  assert.match(r.stdout, /PASS rules-lint/);
});
