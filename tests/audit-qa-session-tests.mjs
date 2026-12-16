// Exercise real entry points in child processes. No browser, real CSV or shared HOME.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isIsolatedXvfb, needsIsolatedDisplay, pageJobs, sanitizeDisplayEnv, withIsolatedDisplay } from '../scripts/qa-session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const session = new URL('../scripts/qa-session.mjs', import.meta.url).href;
const load = file => JSON.parse(readFileSync(file, 'utf8'));
function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'pbp-session-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, TMPDIR: home };
  for (const key of Object.keys(env)) if (/^(PBP_|GIT_|XAUTHORITY$|WAYLAND_DISPLAY$|DISPLAY$)/.test(key)) delete env[key];
  const run = (args, extra = {}) => spawnSync(process.execPath, args, {
    cwd: home, env: { ...env, ...extra }, encoding: 'utf8', timeout: 10000,
  });
  const enter = (code, extra) => run(['--input-type=module', '-e',
    'import { startQa } from ' + JSON.stringify(session) + '; const dir = startQa("test", { scope: "one" }); ' + code], extra);
  return { home, env, run, enter };
}

test('local page limit also constrains the print-counts pool', () => {
  assert.equal(pageJobs({}), 1);
  assert.equal(pageJobs({ GITHUB_ACTIONS: 'true' }), Math.max(1, Math.min(4, cpus().length)));
  assert.equal(pageJobs({ PBP_PAGE_JOBS: '1' }), 1);
  assert.equal(pageJobs({ PBP_PAGE_JOBS: '2' }), 2);
  assert.equal(pageJobs({ GITHUB_ACTIONS: 'true', PBP_PAGE_JOBS: '3' }), 3);
});

test('separate default runs, preserve an explicit report root and a failed verdict', t => {
  const { home, enter } = sandbox(t);
  const first = enter('console.log(dir); process.exitCode = 8;');
  assert.equal(first.status, 8, first.stderr);
  const summary = load(join(first.stdout.trim(), 'summary.json'));
  assert.equal(summary.exitCode, 8);
  assert.equal(summary.reportDir, first.stdout.trim());
  assert.equal(summary.details.scope, 'one');
  assert.match(summary.trackedDiffSha256, /^[a-f0-9]{64}$/);
  const second = enter('console.log(dir)');
  assert.equal(second.status, 0, second.stderr);
  assert.notEqual(first.stdout, second.stdout);
  const custom = join(home, 'explicit');
  const job = enter('console.log(process.env.PBP_QA_REPORT_DIR)', { PBP_QA_REPORT_DIR: custom });
  assert.equal(job.status, 0, job.stderr);
  assert.equal(job.stdout.trim(), custom);
  symlinkSync(root, join(home, 'link'));
  const bad = enter('', { PBP_QA_REPORT_DIR: join(home, 'link', 'unwritten') });
  assert.match(bad.stderr, /outside the repo/);
  assert.notEqual(bad.status, 0);
});

test('nested job joins; another task with a different report path cannot start or write',
  { skip: process.platform !== 'linux' }, t => {
    const { home, enter } = sandbox(t);
    const blocked = join(home, 'blocked');
    const job = enter([
      'import { spawnSync } from "node:child_process";',
      'const code = ' + JSON.stringify('import { startQa } from ' + JSON.stringify(session) + '; console.log(startQa("child"));') + ';',
      'const child = env => spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", env });',
      'const joined = child(process.env);',
      'const other = child({ ...process.env, PBP_QA_OWNER: "", PBP_QA_REPORT_DIR: process.env.OTHER });',
      'console.log(JSON.stringify([joined.status, joined.stdout.trim() === dir, other.status]));',
    ].join('\n'), { OTHER: blocked });
    assert.equal(job.status, 0, job.stderr);
    assert.deepEqual(JSON.parse(job.stdout), [0, true, 75]);
    assert.ok(!existsSync(blocked));
  });

test('research drivers share the session, preserve errors and omit their arguments', t => {
  const { home, run } = sandbox(t);
  const script = join(home, 'sample.cjs');
  writeFileSync(script, 'console.log(process.env.PBP_QA_RUN_DIR); process.exitCode = 7;');
  const result = run([join(root, 'scripts/qa-session.mjs'), 'research', script, 'private-argument']);
  assert.equal(result.status, 7, result.stderr);
  const summary = load(join(result.stdout.trim(), 'summary.json'));
  assert.equal(summary.details.driver, 'sample.cjs');
  assert.equal(summary.exitCode, 7);
  assert.ok(!JSON.stringify(summary).includes('private-argument'));
});

test('profile cleanup survives a browser driver exiting before finally and honors keep', t => {
  const { home, run } = sandbox(t);
  const profile = join(home, 'profile');
  mkdirSync(profile);
  for (const keep of [true, false]) {
    const code = 'import { guardProfile } from ' + JSON.stringify(session) +
      '; guardProfile("profile", ' + keep + '); process.exit(130);';
    assert.equal(run(['--input-type=module', '-e', code]).status, 130);
    assert.equal(existsSync(profile), keep);
  }
});

test('plans count launches without reading fixtures or creating reports', t => {
  const { home, run } = sandbox(t);
  const perf = join(root, 'scripts/ecdict-import-perf.mjs');
  const plan = (...args) => {
    const result = run([perf, '--plan', ...args]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const all = plan();
  assert.equal(all.browserStarts, 13);
  assert.equal(all.freshProfiles, 7);
  assert.deepEqual(all.fixtures.map(f => f.expectedEntries), [220000, 1966]);
  assert.equal(plan('--csv', 'missing.csv', '--runs', '1').browserStarts, 7);
  assert.equal(plan('--fixture', 'quota').browserStarts, 1);
  for (const args of [['--runs', '0'], ['--runs'], ['--fixture', 'real'], ['--fixture', 'unknown']]) {
    assert.notEqual(run([perf, '--plan', ...args]).status, 0);
  }
  const cold = run([join(root, 'scripts/perf-cold-sample.mjs'), '--plan', '--runs', '2', '--scenarios', 'sw,worker,preview']);
  assert.equal(cold.status, 0, cold.stderr);
  const data = JSON.parse(cold.stdout);
  assert.deepEqual([data.browserStarts, data.templateCopies, data.coldSamples, data.warmSamples], [5, 4, 4, 4]);
  const coverage = run([join(root, 'scripts/coverage-report.mjs'), '--plan', 'tests/escape-html-tests.html', 'tests/escape-html-tests.html']);
  assert.equal(coverage.status, 0, coverage.stderr);
  assert.equal(JSON.parse(coverage.stdout).browserStarts, 1);
  const missing = run([join(root, 'scripts/coverage-report.mjs'), 'tests/missing-qa-page-tests.html']);
  assert.equal(missing.status, 2, missing.stderr);
  assert.deepEqual(readdirSync(home), []);
});

test('ECDICT stops heap polling and removes the profile on launch, import or close failure', t => {
  const { home, run } = sandbox(t);
  const pkg = join(home, '.qa-scan/node_modules/playwright');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(home, 'tiny.csv'), 'word,translation\nabc,test');
  writeFileSync(join(pkg, 'index.js'), [
    'const { appendFileSync } = require("node:fs");',
    'exports.chromium = { async launchPersistentContext() {',
    '  if (process.env.FAIL === "launch") throw new Error("launch failed");',
    '  const page = { goto() {}, waitForTimeout() {}, evaluate(fn, arg) { if (arg === "R1") throw new Error("import failed"); } };',
    '  return { serviceWorkers: () => [{ url: () => "chrome-extension://local/worker" }], newPage: () => page,',
    '    newCDPSession: () => ({ send: () => ({}) }),',
    '    close() { appendFileSync("closed", "x"); if (process.env.FAIL === "close") throw new Error("close failed"); } };',
    '} };',
  ].join('\n'));
  const perf = join(root, 'scripts/ecdict-import-perf.mjs');
  for (const fail of ['launch', 'import', 'close']) {
    const args = fail === 'launch' ? ['--fixture', 'quota'] : ['--fixture', 'real', '--csv', 'tiny.csv', '--runs', '1'];
    const result = run([perf, ...args], { FAIL: fail });
    assert.equal(result.error, undefined, 'leaked sampler or process: ' + result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout + result.stderr, new RegExp(fail + ' failed'));
    assert.ok(!readdirSync(home).some(name => name.startsWith('ecdict-')));
  }
  assert.equal(readFileSync(join(home, 'closed'), 'utf8'), 'xx');
});

test('display isolation strips unusable or Xvfb-conflicting WAYLAND_DISPLAY and preserves stderr',
  { skip: process.platform !== 'linux' }, t => {
    const { home } = sandbox(t);
    const sockDir = join(home, 'runtime');
    mkdirSync(sockDir);
    writeFileSync(join(sockDir, 'wayland-0'), '');

    const missingRuntime = sanitizeDisplayEnv({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' });
    assert.equal('WAYLAND_DISPLAY' in missingRuntime, false);

    const underXvfbAuth = sanitizeDisplayEnv({
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_RUNTIME_DIR: sockDir,
      XAUTHORITY: '/tmp/xvfb-run.abc123/Xauthority',
      DISPLAY: ':99',
    });
    assert.equal(isIsolatedXvfb(underXvfbAuth), true);
    assert.equal('WAYLAND_DISPLAY' in underXvfbAuth, false);

    const liveDesktop = sanitizeDisplayEnv({
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_RUNTIME_DIR: sockDir,
      DISPLAY: ':0',
    });
    assert.equal(liveDesktop.WAYLAND_DISPLAY, 'wayland-0');

    const fakeBin = join(home, 'bin');
    mkdirSync(fakeBin);
    const fakeXvfb = join(fakeBin, 'xvfb-run');
    writeFileSync(fakeXvfb, '#!/bin/sh\nshift\nDISPLAY=:109 XAUTHORITY=/tmp/xvfb-run.fake/Xauthority "$@" 2>&1\n', { mode: 0o755 });
    const baseEnv = { PATH: `${fakeBin}:${process.env.PATH}`, DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_RUNTIME_DIR: sockDir };
    assert.equal(needsIsolatedDisplay('ask-history', {}, baseEnv), true);
    assert.equal(needsIsolatedDisplay('ask-history', {}, { ...baseEnv, PBP_REAL_DISPLAY: '1' }), false);
    assert.equal(needsIsolatedDisplay('ask-history', {}, { ...baseEnv, XAUTHORITY: '/tmp/xvfb-run.fake/Xauthority' }), false);
    assert.equal(needsIsolatedDisplay('verify', { groups: ['static', 'pages'] }, baseEnv), false);
    assert.equal(needsIsolatedDisplay('verify', { groups: ['journeys'] }, baseEnv), true);
    assert.equal(needsIsolatedDisplay('verify', { groups: ['render'] }, baseEnv), true);
    assert.equal(needsIsolatedDisplay('verify', { groups: ['all'] }, baseEnv), true);
    assert.equal(needsIsolatedDisplay('drive', { headless: true }, baseEnv), false);
    assert.equal(needsIsolatedDisplay('drive', { headless: false }, baseEnv), true);

    const wrapped = withIsolatedDisplay(process.execPath, ['-e', 'console.log("OUT:" + process.env.DISPLAY + ":" + (process.env.WAYLAND_DISPLAY || "none")); console.error("ERR:kept");'], baseEnv);
    const proc = spawnSync(wrapped.command, wrapped.args, {
      env: wrapped.options.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.equal(proc.stdout, 'OUT::109:none\n');
    assert.equal(proc.output[3], 'ERR:kept\n');
  });

test('direct isolateQaDisplay forwards PID-targeted SIGTERM and SIGINT without running parent body twice',
  { skip: process.platform !== 'linux' }, async t => {
    const { home, env } = sandbox(t);
    const fakeBin = join(home, 'bin');
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, 'xvfb-run'), [
      '#!/bin/sh',
      'shift',
      'DISPLAY=:119 XAUTHORITY=/tmp/xvfb-run.fake/Xauthority exec "$@" 2>&1',
    ].join('\n') + '\n', { mode: 0o755 });
    const driver = join(home, 'direct-headed.mjs');
    writeFileSync(driver, [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      'import { isolateQaDisplay, startQa } from ' + JSON.stringify(session) + ';',
      'await isolateQaDisplay("ask-history");',
      'startQa("ask-history");',
      'appendFileSync(process.env.BODY_LOG, process.env.DISPLAY + "\\n");',
      'process.on("SIGTERM", () => { writeFileSync(process.env.STOP_LOG, "stopped"); process.exit(143); });',
      'writeFileSync(process.env.READY_LOG, String(process.pid));',
      'setTimeout(() => process.exit(2), 8000);',
    ].join('\n'));

    for (const [sig, expectedCode] of [['SIGTERM', 143], ['SIGINT', 130]]) {
      const readyLog = join(home, 'ready-' + sig);
      const stopLog = join(home, 'stop-' + sig);
      const bodyLog = join(home, 'body-' + sig);
      const child = spawn(process.execPath, [driver], {
        cwd: home,
        env: {
          ...env,
          PATH: `${fakeBin}:${env.PATH || ''}`,
          DISPLAY: ':0',
          WAYLAND_DISPLAY: 'wayland-0',
          READY_LOG: readyLog,
          STOP_LOG: stopLog,
          BODY_LOG: bodyLog,
        },
        stdio: 'ignore',
      });
      const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
      let innerPid = 0;
      let waitTimer = 0;
      let settled = false;
      try {
        const deadline = Date.now() + 5000;
        while (!existsSync(readyLog) && child.exitCode === null && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 20));
        }
        assert.ok(existsSync(readyLog), 'isolated child reached ready state for ' + sig);
        innerPid = Number(readFileSync(readyLog, 'utf8').trim());
        assert.notEqual(innerPid, child.pid);
        child.kill(sig);
        const outcome = await Promise.race([
          exited,
          new Promise((_, reject) => { waitTimer = setTimeout(() => reject(new Error(sig + ' wait timed out')), 5000); }),
        ]);
        assert.equal(outcome.code, expectedCode, sig + ' exit code');
        assert.ok(existsSync(stopLog), 'inner child received forwarded TERM on ' + sig);
        assert.equal(readFileSync(bodyLog, 'utf8'), ':119\n');
        settled = true;
      } finally {
        clearTimeout(waitTimer);
        if (!settled) {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGKILL'); } catch {}
          }
          if (innerPid && innerPid !== child.pid) {
            try { process.kill(innerPid, 'SIGKILL'); } catch {}
          }
        }
      }
    }
  });
