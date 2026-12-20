// Self-test of scripts/mutate-check.mjs (Node only, temp directories, no browser):
// the file always comes back, the old string must be unique, and a crashed
// run's backup blocks the next one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runMutations, MutateRefusal, BACKUP_SUFFIX, restoreHint, registryDir, entryPath, readProcStatus } from '../scripts/mutate-check.mjs';

const CLI = fileURLToPath(new URL('../scripts/mutate-check.mjs', import.meta.url));
const ORIGINAL = 'const a = "GOOD";\nconst b = 1;\nconst c = 1;\n';
// Exit 0 while the file still says GOOD; with it broken, either fail or hang a few seconds.
const checker = (mode = 'fail') => [process.execPath, '-e', `const t=require('fs').readFileSync(process.argv[1],'utf8');if(t.includes('GOOD'))process.exit(0);${mode === 'hang' ? 'setTimeout(()=>process.exit(1),4000)' : 'process.exit(1)'}`];
// Each sandbox is its own git repository, so its in-flight registry lives in its own
// .git and runs in different sandboxes (or two copies of this very test) never see
// each other. { git: false } keeps the system-temp registry branch reachable.
const sandbox = ({ git = true } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'pbp-mutate-'));
  const file = join(dir, 'target.js');
  writeFileSync(file, ORIGINAL);
  if (git) execFileSync('git', ['init', '-q'], { cwd: dir });
  return { dir, file, done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) };
};
const quiet = { log: () => {}, warn: () => {} };
const withFile = (file, command) => command.map((part, i) => i === command.length - 1 ? part : part).concat(file);

test('a killed mutation is reported and the file is restored byte for byte', async () => {
  const s = sandbox();
  try {
    const { results, survived } = await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker()), ...quiet });
    assert.deepEqual(results.map(r => r.status), ['killed']);
    assert.equal(survived, 0);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), false, 'the backup outlived a clean run');
  } finally { s.done(); }
});

test('a surviving mutation is reported as survived and the file is still restored', async () => {
  const s = sandbox();
  try {
    // "const b" is not what the checker looks at, so breaking it goes unnoticed.
    const { results, survived } = await runMutations([{ file: s.file, old: 'const b = 1', new: 'const b = 2' }], { command: withFile(s.file, checker()), ...quiet });
    assert.deepEqual(results.map(r => r.status), ['survived']);
    assert.equal(survived, 1);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('several mutations are judged one at a time, each from the original', async () => {
  const s = sandbox();
  try {
    const { results } = await runMutations([
      { file: s.file, old: 'const b = 1', new: 'const b = 2', label: 'unobserved' },
      { file: s.file, old: 'GOOD', new: 'BAD', label: 'observed' },
    ], { command: withFile(s.file, checker()), ...quiet });
    assert.deepEqual(results.map(r => [r.label, r.status]), [['unobserved', 'survived'], ['observed', 'killed']]);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('a mutation never leaks into the next one, even in another file', async () => {
  const s = sandbox();
  try {
    const other = join(s.dir, 'other.js');
    writeFileSync(other, ORIGINAL);
    // The checker only looks at target.js. Breaking it is caught; breaking other.js afterwards
    // must then go unnoticed, which fails if target.js were still broken from the first run.
    const { results } = await runMutations([
      { file: s.file, old: 'GOOD', new: 'BAD', label: 'first' },
      { file: other, old: 'const b = 1', new: 'const b = 2', label: 'second' },
    ], { command: withFile(s.file, checker()), ...quiet });
    assert.deepEqual(results.map(r => [r.label, r.status]), [['first', 'killed'], ['second', 'survived']]);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
    assert.equal(readFileSync(other, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('the old string must occur exactly once: none or several is refused before anything runs', async () => {
  const s = sandbox();
  try {
    const marker = join(s.dir, 'ran');
    const command = [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`];
    // Occurrences that overlap themselves count too: '==' sits twice inside '==='.
    writeFileSync(s.file, ORIGINAL + 'if (a === b) {}\nconst run = aaa;\n');
    for (const old of ['absent', 'const c = 1;\n'.slice(0, 5), 'const', '==', 'aa']) {
      await assert.rejects(runMutations([{ file: s.file, old, new: 'x' }], { command, ...quiet }), error => error instanceof MutateRefusal && /exactly once/.test(error.message));
    }
    assert.equal(existsSync(marker), false, 'the test command ran for a refused mutation');
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL + 'if (a === b) {}\nconst run = aaa;\n');
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
    writeFileSync(s.file, ORIGINAL);
    // One bad entry refuses the whole batch, even when an earlier entry is fine.
    await assert.rejects(runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }, { file: s.file, old: 'absent', new: 'x' }], { command, ...quiet }), MutateRefusal);
    assert.equal(existsSync(marker), false);
  } finally { s.done(); }
});

test('an exception while running restores the file: a command that cannot start, a failing baseline', async () => {
  const s = sandbox();
  try {
    await assert.rejects(runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: ['pbp-no-such-command-xyz'], baseline: false, ...quiet }), MutateRefusal);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
    // The unmutated source must pass first, otherwise "killed" means nothing.
    writeFileSync(s.file, ORIGINAL.replace('GOOD', 'BROKEN'));
    await assert.rejects(runMutations([{ file: s.file, old: 'BROKEN', new: 'WORSE' }], { command: withFile(s.file, checker()), ...quiet }), /already fails/);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL.replace('GOOD', 'BROKEN'));
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
  } finally { s.done(); }
});

test('a timeout counts as killed and still restores', async () => {
  const s = sandbox();
  try {
    const { results } = await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker('hang')), timeoutMs: 400, baseline: false, ...quiet });
    assert.deepEqual(results.map(r => [r.status, r.detail]), [['killed', 'timeout']]);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('a backup left by a crashed run blocks the next run and says how to restore', async () => {
  const s = sandbox();
  try {
    writeFileSync(s.file, ORIGINAL.replace('GOOD', 'BAD'));
    writeFileSync(s.file + BACKUP_SUFFIX, ORIGINAL);
    await assert.rejects(runMutations([{ file: s.file, old: 'BAD', new: 'GOOD' }], { command: withFile(s.file, checker()), ...quiet }),
      error => error instanceof MutateRefusal && error.message.includes(restoreHint(s.file)) && error.message.includes(s.file + BACKUP_SUFFIX));
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL.replace('GOOD', 'BAD'), 'a refused run touched the file');
    assert.equal(readFileSync(s.file + BACKUP_SUFFIX, 'utf8'), ORIGINAL, 'a refused run touched the backup');
    // The printed command really restores it.
    execFileSync('sh', ['-c', restoreHint(s.file)]);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
  } finally { s.done(); }
});

// The CLI as a user runs it. The test command exits at once while the file is
// intact (the baseline) and sits for four seconds once it is mutated.
const startCli = (file, extra = []) => spawn(process.execPath, [CLI, ...extra, file, 'GOOD', 'BAD', '--', ...checker('hang'), file], { stdio: ['ignore', 'pipe', 'pipe'] });
const waitMutated = async (file, child = null) => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (readFileSync(file, 'utf8').includes('BAD')) return;
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`the CLI exited (code=${child.exitCode}, signal=${child.signalCode}) before mutating the file`);
    }
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('the CLI never mutated the file');
};
const exited = child => new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));

test('SIGINT in the middle of a run restores the file and removes the backup', async () => {
  const s = sandbox();
  try {
    const child = startCli(s.file), closed = exited(child);
    await waitMutated(s.file);
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), true, 'no backup was written before mutating');
    child.kill('SIGINT');
    const { code } = await closed;
    assert.equal(code, 130);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
  } finally { s.done(); }
});

test('SIGKILL cannot be caught: the backup stays, the next run refuses, the printed command recovers', async () => {
  const s = sandbox();
  try {
    const child = startCli(s.file), closed = exited(child);
    await waitMutated(s.file);
    child.kill('SIGKILL');
    await closed;
    assert.equal(readFileSync(s.file, 'utf8').includes('BAD'), true);
    assert.equal(readFileSync(s.file + BACKUP_SUFFIX, 'utf8'), ORIGINAL);
    const second = spawn(process.execPath, [CLI, s.file, 'BAD', 'GOOD', '--', ...checker(), s.file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    second.stderr.on('data', chunk => { stderr += chunk; });
    const { code } = await exited(second);
    assert.equal(code, 2);
    assert.ok(stderr.includes(restoreHint(s.file)), stderr);
    execFileSync('sh', ['-c', restoreHint(s.file)]);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

for (const [signal, expected] of [['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`${signal} in the middle of a run restores the file and removes the backup`, async () => {
    const s = sandbox();
    try {
      const child = startCli(s.file), closed = exited(child);
      await waitMutated(s.file);
      child.kill(signal);
      const { code } = await closed;
      assert.equal(code, expected);
      assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
      assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
    } finally { s.done(); }
  });
}

// Which processes does a test command leave behind? It records its own pid and a
// grandchild's, then sits; with the file intact (the baseline) it exits at once.
const pidAlive = (pid, opts) => {
  try { process.kill(pid, 0); } catch { return false; }
  return !readProcStatus(pid, opts).dead;
};
const lingering = file => ['sh', '-c', 'if grep -q GOOD "$1"; then exit 0; fi; sleep 30 & printf "%s\\n%s\\n" "$$" "$!" > "$2.tmp" && mv "$2.tmp" "$2"; wait', 'sh', file];
const waitPids = async (pidFile, child = null) => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const pids = existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : [];
    if (pids.length === 2 && pids.every(p => Number.isInteger(p) && p > 0)) return pids;
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`the process exited (code=${child.exitCode}, signal=${child.signalCode}) before recording pids`);
    }
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('the test command never recorded its pids');
};
const gone = async pids => {
  let left = pids.filter(p => pidAlive(p));
  const deadline = Date.now() + 2000;
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 20));
    left = left.filter(p => pidAlive(p));
  }
  return left;
};

// An exit that no signal handler sees: an uncaught exception or a bare process.exit
// while the file is mutated and the test command (with its grandchild) is still running.
for (const [name, trigger] of [['an uncaught exception', "throw new Error('boom')"], ['process.exit()', 'process.exit(3)']]) {
  test(`${name} while mutated still restores the file`, async () => {
    const s = sandbox({ git: false });
    let child = null, pids = [];
    try {
      const pidFile = join(s.dir, 'pids');
      const driver = `import { runMutations } from ${JSON.stringify(new URL('../scripts/mutate-check.mjs', import.meta.url).href)};
        process.stdin.resume();
        process.stdin.once('end', () => { ${trigger}; });
        await runMutations([{ file: ${JSON.stringify(s.file)}, old: 'GOOD', new: 'BAD' }], { command: ${JSON.stringify(lingering(s.file).concat(pidFile))}, baseline: false, cwd: ${JSON.stringify(s.dir)}, log() {}, warn() {} });`;
      child = spawn(process.execPath, ['--input-type=module', '-e', driver], { stdio: ['pipe', 'ignore', 'ignore'] });
      const closed = exited(child);
      pids = await waitPids(pidFile, child);
      await waitMutated(s.file, child);
      child.stdin.end();
      const { code } = await closed;
      assert.notEqual(code, 0);
      assert.deepEqual(await gone(pids), [], 'the test command or its grandchild outlived the crash');
      assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
      assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      s.done();
    }
  });
}

test('a backup stranded for one file blocks a run on another file and lists the way back', async () => {
  const s = sandbox();
  try {
    const other = join(s.dir, 'other.js');
    writeFileSync(other, ORIGINAL);
    const child = startCli(s.file), closed = exited(child);
    await waitMutated(s.file);
    child.kill('SIGKILL');
    await closed;
    const second = spawn(process.execPath, [CLI, other, 'GOOD', 'BAD', '--', ...checker(), other], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    second.stderr.on('data', chunk => { stderr += chunk; });
    assert.equal((await exited(second)).code, 2);
    assert.ok(stderr.includes(restoreHint(s.file)), stderr);
    assert.equal(readFileSync(other, 'utf8'), ORIGINAL, 'the refused run touched an unrelated file');
    execFileSync('sh', ['-c', restoreHint(s.file)]);
    // With the stranded file put back, the same run goes through.
    const third = await runMutations([{ file: other, old: 'GOOD', new: 'BAD' }], { command: withFile(other, checker()), cwd: s.dir, ...quiet });
    assert.equal(third.survived, 0);
  } finally { s.done(); }
});

test('the printed restore command keeps an executable file executable', async () => {
  const s = sandbox();
  try {
    chmodSync(s.file, 0o755);
    const child = startCli(s.file), closed = exited(child);
    await waitMutated(s.file);
    child.kill('SIGKILL');
    await closed;
    execFileSync('sh', ['-c', restoreHint(s.file)]);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
    assert.equal(statSync(s.file).mode & 0o777, 0o755);
  } finally { s.done(); }
});

test('a timeout also ends grandchildren that hold the output pipes', async () => {
  const s = sandbox();
  try {
    const started = Date.now(), pidFile = join(s.dir, 'grandchild.pid');
    const command = ['sh', '-c', `sleep 6 & echo $! > ${JSON.stringify(pidFile)}; wait`];
    const { results } = await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command, timeoutMs: 400, baseline: false, ...quiet });
    assert.deepEqual(results.map(r => [r.status, r.detail]), [['killed', 'timeout']]);
    assert.ok(Date.now() - started < 3000, 'the timeout waited for the grandchild');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await new Promise(r => setTimeout(r, 200));
    const alive = pidAlive(pid);
    if (alive) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    assert.equal(alive, false, 'the grandchild outlived the timeout');
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('exit codes: all killed 0, any survivor 1, refusal 2; --json carries several mutations', async () => {
  const s = sandbox();
  try {
    const run = args => new Promise(resolve => {
      const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', c => { out += c; });
      child.once('close', code => resolve({ code, out }));
    });
    assert.equal((await run([s.file, 'GOOD', 'BAD', '--', ...checker(), s.file])).code, 0);
    const survivor = await run([s.file, 'const b = 1', 'const b = 2', '--', ...checker(), s.file]);
    assert.equal(survivor.code, 1);
    assert.match(survivor.out, /SURVIVED/);
    assert.equal((await run([s.file, 'nowhere', 'x', '--', ...checker(), s.file])).code, 2);
    const json = join(s.dir, 'mutations.json');
    writeFileSync(json, JSON.stringify([{ file: s.file, old: 'GOOD', new: 'BAD', command: checker().concat(s.file) }, { file: s.file, old: 'const c = 1', new: 'const c = 2', command: checker().concat(s.file) }]));
    const many = await run(['--json', json]);
    assert.equal(many.code, 1);
    assert.match(many.out, /1\/2 mutations killed, 1 survived/);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('uncommitted changes in the target are warned about and kept', async () => {
  const s = sandbox();
  try {
    try { execFileSync('git', ['init', '-q'], { cwd: s.dir }); } catch { return; }
    const git = (...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: s.dir, stdio: 'ignore' });
    git('add', 'target.js'); git('commit', '-qm', 'base');
    writeFileSync(s.file, ORIGINAL + '// local edit\n');
    const warnings = [];
    await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker()), cwd: s.dir, log: () => {}, warn: message => warnings.push(message) });
    assert.ok(warnings.some(w => /uncommitted/.test(w)), 'no warning for a dirty target');
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL + '// local edit\n', 'the uncommitted edit was lost');
    warnings.length = 0;
    git('commit', '-qam', 'edit');
    await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker()), cwd: s.dir, log: () => {}, warn: message => warnings.push(message) });
    assert.deepEqual(warnings, []);
  } finally { s.done(); }
});

for (const [signal, expected] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`${signal} also ends the test command and its grandchild, not just the tool`, async () => {
    const s = sandbox();
    let pids = [];
    try {
      const pidFile = join(s.dir, 'pids');
      const child = spawn(process.execPath, [CLI, s.file, 'GOOD', 'BAD', '--', ...lingering(s.file).concat(pidFile)], { stdio: ['ignore', 'pipe', 'pipe'] });
      const closed = exited(child);
      pids = await waitPids(pidFile, child);
      child.kill(signal);
      assert.equal((await closed).code, expected);
      const left = await gone(pids);
      for (const pid of left) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      assert.deepEqual(left, [], 'the test command or its grandchild outlived the tool');
      assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
    } finally { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } s.done(); }
  });
}

test('a test command that exits while a background child keeps running returns at once', async () => {
  const s = sandbox({ git: false });
  let leftover = null;
  try {
    const marker = join(s.dir, 'bg.pid');
    const command = ['sh', '-c', 'if grep -q GOOD "$1"; then exit 0; fi; sleep 8 & echo $! > "$2"; exit 1', 'sh', s.file, marker];
    const started = Date.now();
    const { results } = await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command, baseline: false, cwd: s.dir, ...quiet });
    assert.ok(Date.now() - started < 3500, `waited ${Date.now() - started}ms for the background child`);
    assert.deepEqual(results.map(r => [r.status, r.detail]), [['killed', 'exit 1']]);
    leftover = Number(readFileSync(marker, 'utf8'));
    assert.deepEqual(await gone([leftover]), [], 'the background child outlived the run');
  } finally { if (leftover) { try { process.kill(leftover, 'SIGKILL'); } catch { /* gone */ } } s.done(); }
});

// Runs: a run that is still going is not a crash.
test('a run in progress does not block a run on another file and is never told to restore', async () => {
  const s = sandbox();
  try {
    const other = join(s.dir, 'other.js');
    writeFileSync(other, ORIGINAL);
    const child = startCli(s.file), closed = exited(child);
    await waitMutated(s.file);
    const second = spawn(process.execPath, [CLI, other, 'GOOD', 'BAD', '--', ...checker(), other], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    second.stdout.on('data', c => { out += c; }); second.stderr.on('data', c => { out += c; });
    const second_ = await exited(second);
    assert.equal(second_.code, 0, out);
    assert.ok(!out.includes('cp '), 'a live run was offered a restore command: ' + out);
    assert.equal(readFileSync(other, 'utf8'), ORIGINAL);
    assert.equal(readFileSync(s.file, 'utf8').includes('BAD'), true, 'the first run lost its mutation');
    child.kill('SIGINT');
    await closed;
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('a run on the same file while another is going is refused with "wait", not a restore command', async () => {
  const s = sandbox();
  try {
    const child = startCli(s.file), closed = exited(child);
    await waitMutated(s.file);
    const second = spawn(process.execPath, [CLI, s.file, 'BAD', 'GOOD', '--', ...checker(), s.file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    second.stderr.on('data', c => { err += c; });
    assert.equal((await exited(second)).code, 2);
    assert.match(err, /still working/);
    assert.ok(!err.includes('cp '), err);
    assert.ok(err.includes(String(child.pid)), 'the message does not name the running pid');
    assert.equal(readFileSync(s.file, 'utf8').includes('BAD'), true, 'the refused run touched the first run\'s file');
    child.kill('SIGINT');
    await closed;
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('an entry whose pid now belongs to a different process (pid reuse) counts as a crash', async () => {
  const s = sandbox();
  try {
    writeFileSync(s.file, ORIGINAL.replace('GOOD', 'BAD'));
    writeFileSync(s.file + BACKUP_SUFFIX, ORIGINAL);
    const dir = join(s.dir, '.git', 'mutate-check-inflight');
    mkdirSync(dir, { recursive: true });
    // This test process is alive, but it did not start at tick 1.
    writeFileSync(join(dir, 'entry'), JSON.stringify({ file: s.file, pid: process.pid, start: '1' }));
    await assert.rejects(runMutations([{ file: s.file, old: 'BAD', new: 'GOOD' }], { command: withFile(s.file, checker()), ...quiet }),
      error => error instanceof MutateRefusal && error.message.includes(restoreHint(s.file)));
  } finally { s.done(); }
});

// This process's own start time, read from /proc/self/stat field 22 on purpose without
// the tool's code: an entry written with it must match what the tool reads back.
const ownStart = () => readFileSync('/proc/self/stat', 'utf8').replace(/^.*\) /s, '').split(' ')[19];
const hasProc = existsSync('/proc/self/stat');

test('a live owner counts as running even before its backup is written, and its entry survives the refusal', { skip: !hasProc && 'no /proc' }, async () => {
  const s = sandbox();
  try {
    const dir = registryDir(s.dir);
    mkdirSync(dir, { recursive: true });
    const entry = entryPath(dir, s.file);
    // The window between a run claiming the file and writing its backup: entry, live pid, no backup yet.
    writeFileSync(entry, JSON.stringify({ file: s.file, pid: process.pid, start: ownStart() }));
    await assert.rejects(runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker()), ...quiet }),
      error => error instanceof MutateRefusal && /still working/.test(error.message) && !error.message.includes('cp ') && error.message.includes(String(process.pid)));
    assert.equal(existsSync(entry), true, 'the refused run deleted a live run\'s entry');
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('a dead owner without a backup leaves nothing to restore: its entry is dropped and the run proceeds', async () => {
  const s = sandbox();
  try {
    const dir = registryDir(s.dir);
    mkdirSync(dir, { recursive: true });
    const gonePid = (() => { const r = spawn(process.execPath, ['-e', '']); return r.pid; })();
    await new Promise(r => setTimeout(r, 300));
    const entry = entryPath(dir, s.file);
    writeFileSync(entry, JSON.stringify({ file: s.file, pid: gonePid, start: '1' }));
    const { survived } = await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker()), ...quiet });
    assert.equal(survived, 0);
    assert.equal(existsSync(entry), false);
  } finally { s.done(); }
});

test('losing the claim to a run that got in after the scan refuses, keeps that run\'s entry and file, and drops only our own claims', { skip: !hasProc && 'no /proc' }, async () => {
  const s = sandbox();
  try {
    const other = join(s.dir, 'other.js');
    writeFileSync(other, ORIGINAL);
    let theirEntry = null;
    const beforeClaim = ({ registry }) => {
      // The other run claims other.js and mutates it between our scan and our claim.
      theirEntry = entryPath(registry, other);
      writeFileSync(theirEntry, JSON.stringify({ file: other, pid: process.pid, start: ownStart() }));
      writeFileSync(other, ORIGINAL.replace('GOOD', 'BAD'));
    };
    await assert.rejects(runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }, { file: other, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker()), beforeClaim, ...quiet }),
      error => error instanceof MutateRefusal && /claimed/.test(error.message));
    assert.equal(existsSync(theirEntry), true, 'the loser deleted the winner\'s entry');
    assert.equal(readFileSync(other, 'utf8'), ORIGINAL.replace('GOOD', 'BAD'), 'the loser wrote its copy over the winner\'s file');
    assert.equal(existsSync(entryPath(registryDir(s.dir), s.file)), false, 'the loser left its claim on the first file behind');
    assert.equal(existsSync(s.file + BACKUP_SUFFIX), false);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

test('procfs reaping transitions (Z, X/x, ENOENT, ESRCH) count as dead while non-procfs hosts fall back cleanly', () => {
  const fakeStat = (comm, state, start = '12345') => {
    const rest = Array.from({ length: 25 }, (_, i) => i === 0 ? state : i === 19 ? start : '0').join(' ');
    return `42 (${comm}) ${rest}\n`;
  };
  const errWithCode = code => () => { throw Object.assign(new Error(code), { code }); };
  for (const state of ['Z', 'X', 'x']) {
    assert.deepEqual(readProcStatus(process.pid, { hasProc: true, readStat: () => fakeStat('sh (sub) 1', state) }), { dead: true, start: null });
    assert.equal(pidAlive(process.pid, { hasProc: true, readStat: () => fakeStat('sh (sub) 1', state) }), false);
  }
  for (const code of ['ENOENT', 'ESRCH']) {
    assert.deepEqual(readProcStatus(process.pid, { hasProc: true, readStat: errWithCode(code) }), { dead: true, start: null });
    assert.equal(pidAlive(process.pid, { hasProc: true, readStat: errWithCode(code) }), false);
  }
  assert.deepEqual(readProcStatus(process.pid, { hasProc: true, readStat: () => fakeStat('node (worker)', 'S', '98765') }), { dead: false, start: '98765' });
  assert.equal(pidAlive(process.pid, { hasProc: true, readStat: () => fakeStat('node (worker)', 'S', '98765') }), true);
  assert.deepEqual(readProcStatus(process.pid, { hasProc: true, readStat: errWithCode('EACCES') }), { dead: false, start: null });
  assert.deepEqual(readProcStatus(process.pid, { hasProc: true, foreign: true, readStat: errWithCode('ENOENT') }), { dead: false, start: null });
  assert.equal(pidAlive(process.pid, { hasProc: false, readStat: errWithCode('ENOENT') }), true);
});

test('an unreaped zombie owner with a backup counts as crashed, not still working', { skip: !hasProc && 'no /proc' }, async () => {
  const s = sandbox();
  let holder = null, holderClosed = null;
  try {
    writeFileSync(s.file, ORIGINAL.replace('GOOD', 'BAD'));
    writeFileSync(s.file + BACKUP_SUFFIX, ORIGINAL);
    holder = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const { readFileSync, readSync, writeSync } = require('node:fs');
      const sab = new Int32Array(new SharedArrayBuffer(4));
      const z = spawn('sh', ['-c', ':']);
      let ready = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const st = readFileSync('/proc/' + z.pid + '/stat', 'utf8');
        const fields = st.slice(st.lastIndexOf(')') + 2).split(' ');
        if (fields[0] === 'Z') {
          writeSync(1, z.pid + ' ' + fields[19] + '\\n');
          ready = true;
          break;
        }
        Atomics.wait(sab, 0, 0, 5);
      }
      if (!ready) {
        writeSync(2, 'timed out waiting for zombie state\\n');
        process.exit(2);
      }
      try { readSync(0, Buffer.alloc(1), 0, 1, null); } catch {}
    `], { stdio: ['pipe', 'pipe', 'pipe'] });
    holderClosed = exited(holder);
    let stderr = '';
    holder.stderr.on('data', d => { stderr += d; });
    const line = await new Promise((resolve, reject) => {
      let out = '';
      holder.stdout.on('data', d => {
        out += d;
        if (out.includes('\n')) resolve(out.trim());
      });
      holderClosed.then(({ code, signal }) => reject(new Error(`zombie holder exited early (code=${code}, signal=${signal}): ${stderr.trim()}`)));
    });
    const [zpidStr, start] = line.split(' ');
    const dir = registryDir(s.dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(entryPath(dir, s.file), JSON.stringify({ file: s.file, pid: Number(zpidStr), start }));
    await assert.rejects(runMutations([{ file: s.file, old: 'BAD', new: 'GOOD' }], { command: withFile(s.file, checker()), ...quiet }),
      error => error instanceof MutateRefusal && error.message.includes(restoreHint(s.file)) && !/still working/.test(error.message));
  } finally {
    if (holder) {
      try { holder.stdin.end(); } catch { /* gone */ }
      const killTimer = setTimeout(() => {
        if (holder.exitCode === null && holder.signalCode === null) { try { holder.kill('SIGKILL'); } catch { /* gone */ } }
      }, 500);
      try { await holderClosed; } finally { clearTimeout(killTimer); }
    }
    s.done();
  }
});

test('an empty in-flight .tmp claim from a live writer is kept while a dead writer\'s .tmp is cleaned up', async () => {
  const s = sandbox();
  try {
    const other = join(s.dir, 'other.js');
    writeFileSync(other, ORIGINAL);
    const dir = registryDir(s.dir);
    mkdirSync(dir, { recursive: true });
    const goneChild = spawn(process.execPath, ['-e', '']);
    await exited(goneChild);
    const liveTmp = `${entryPath(dir, s.file)}.${process.pid}.tmp`;
    const deadTmp = `${entryPath(dir, s.file)}.${goneChild.pid}.tmp`;
    writeFileSync(liveTmp, '');
    writeFileSync(deadTmp, '');
    const { survived } = await runMutations([{ file: other, old: 'GOOD', new: 'BAD' }], { command: withFile(other, checker()), cwd: s.dir, ...quiet });
    assert.equal(survived, 0);
    assert.equal(existsSync(liveTmp), true, 'scanRegistry deleted a live writer\'s 0-byte .tmp file');
    assert.equal(existsSync(deadTmp), false, 'scanRegistry left a dead writer\'s 0-byte .tmp file behind');
  } finally { s.done(); }
});

test('without a git checkout the system-temp registry works the same way', async () => {
  const s = sandbox({ git: false });
  try {
    const { survived } = await runMutations([{ file: s.file, old: 'GOOD', new: 'BAD' }], { command: withFile(s.file, checker()), ...quiet });
    assert.equal(survived, 0);
    assert.equal(readFileSync(s.file, 'utf8'), ORIGINAL);
  } finally { s.done(); }
});

// Two copies of this whole file at once, as two verify.sh runs on one machine would do.
// Under `node --test` the child would inherit NODE_TEST_CONTEXT and skip itself with
// exit 0, so that is removed, and a run that executed no test cannot count as a pass.
if (!process.env.PBP_MUTATE_SELFTEST_INNER) {
  test('two copies of this self-test can run at the same time and both pass', async () => {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const copy = () => new Promise(resolve => {
      const child = spawn(process.execPath, ['--test', fileURLToPath(import.meta.url)], { env: { ...env, PBP_MUTATE_SELFTEST_INNER: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { out += c; });
      child.once('close', code => resolve({ code, out }));
    });
    for (let round = 0; round < 3; round++) {
      const [a, b] = await Promise.all([copy(), copy()]);
      for (const r of [a, b]) {
        const failIdx = r.out.indexOf('✖ failing tests:');
        const tail = failIdx >= 0 ? r.out.slice(failIdx).trim() : r.out.trim().split('\n').slice(-40).join('\n');
        assert.equal(r.code, 0, `round ${round + 1}:\n${tail}`);
        const passed = Number(/^\S*\s*pass (\d+)/m.exec(r.out)?.[1]);
        assert.ok(passed > 0, `round ${round + 1}: the inner run executed no test:\n${r.out.slice(-400)}`);
        assert.match(r.out, /^\S*\s*fail 0$/m, r.out.slice(-400));
      }
    }
  });
}
