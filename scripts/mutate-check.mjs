#!/usr/bin/env node
// Development-time mutation check: does the test command notice a deliberate
// one-line break of the source? It never leaves the file broken:
//   - the old string must occur exactly once, else the mutation is refused;
//   - a backup is written beside each target before the first edit, and an
//     existing backup (a crashed earlier run) makes the tool refuse to start;
//   - the original is restored after every mutation, on failure, exception,
//     SIGINT/SIGTERM/SIGHUP and process exit.
// Only an uncatchable SIGKILL or power loss leaves the backup behind. Every
// backup is also listed in one registry directory (inside the .git of the first
// target's checkout when there is one, else the system temp dir) with the pid of
// the run that made it. A dead pid with its backup still there is a crash: the
// next run - on ANY file - refuses to start and prints the commands that put
// every stranded file back. The entry is claimed (hard-link, exclusive) before the
// backup is written, and a live pid counts as a run going from that moment: it is
// never judged by whether its backup exists yet. A live pid is a run still going: a run on the same
// file is refused ("wait", no restore commands); a run on other files proceeds.
//
//   node scripts/mutate-check.mjs [options] <file> <old> <new> -- <test command...>
//   node scripts/mutate-check.mjs [options] --json <mutations.json> [-- <test command...>]
//
// mutations.json: [{"file":"x.js","old":"a","new":"b","label":"optional","command":["node","t.mjs"]}]
// (a per-entry command overrides the shared one). Options: --timeout=<ms>
// (default 300000; a timeout counts as killed), --no-baseline (skip the
// unmutated run that must pass first), --verbose (show test output).
// Exit: 0 every mutation killed; 1 some survived; 2 refused or misused.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync, linkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, join, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BACKUP_SUFFIX = '.mutate-check.bak';
const backupOf = file => file + BACKUP_SUFFIX;

export class MutateRefusal extends Error {}

// No -p: cp onto an existing file keeps that file's own mode (an executable
// stays executable); -p would stamp the backup's 0644 over it.
export function restoreHint(file) {
  return `cp ${JSON.stringify(backupOf(file))} ${JSON.stringify(file)} && rm ${JSON.stringify(backupOf(file))}`;
}

// One tiny entry per in-flight backup: the target file plus the pid (and its
// start time, so a recycled pid is not mistaken for the owner) of the run that
// made it. A live owner means "a run is going on, wait"; a dead owner whose
// backup is still there means a crash that left the file mutated.
export function registryDir(cwd) {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (common) return join(isAbsolute(common) ? common : resolve(cwd, common), 'mutate-check-inflight');
  } catch { /* not a git checkout */ }
  return join(tmpdir(), 'pbp-mutate-check-inflight');
}
export const entryPath = (dir, file) => join(dir, createHash('sha1').update(file).digest('hex').slice(0, 16));
const HAS_PROC = existsSync('/proc/self/stat');
// Fields 3 (state) and 22 (starttime) of /proc/<pid>/stat; the command name
// (field 2) may hold spaces and parentheses, so count from the last ")".
// Zombies (Z) and tasks mid-reap (X/x, ENOENT, ESRCH) have already exited.
function inspectProcStat(stat) {
  const after = stat.lastIndexOf(')');
  if (after < 0) return { dead: false, start: null };
  const fields = stat.slice(after + 2).split(' ');
  const state = fields[0] || '';
  if (state === 'Z' || state === 'X' || state === 'x') return { dead: true, start: null };
  return { dead: false, start: fields[19] || null };
}
export function readProcStatus(pid, { hasProc = HAS_PROC, foreign = false, readStat = p => readFileSync(`/proc/${p}/stat`, 'utf8') } = {}) {
  if (!hasProc) return { dead: false, start: null };
  try {
    return inspectProcStat(readStat(pid));
  } catch (error) {
    if (error && (error.code === 'ESRCH' || (error.code === 'ENOENT' && !foreign))) return { dead: true, start: null };
    return { dead: false, start: null };
  }
}
function processStart(pid) {
  return readProcStatus(pid).start;
}
function ownerAlive({ pid, start }) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let foreign = false;
  try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') return false; foreign = true; }
  const proc = readProcStatus(pid, { foreign });
  if (proc.dead) return false;
  return !(start && proc.start && start !== proc.start);
}
function readEntry(path) {
  try {
    const entry = JSON.parse(readFileSync(path, 'utf8'));
    if (entry && typeof entry.file === 'string') return entry;
  } catch { /* unreadable or a legacy plain-path entry */ }
  return null;
}
// Sorts the registry into runs still going (file -> pid) and crash leftovers.
// The owner decides first: a live owner is a run in progress whether or not its
// backup is written yet (the entry is claimed before the backup). Only a dead
// owner is then judged by its backup: still there = a crash, gone = nothing
// left to restore, so the entry is dropped. A ".tmp" name is an entry still
// being written (see claim); it only gets cleaned up once its writer is dead.
function scanRegistry(dir) {
  const running = new Map(), stranded = [];
  let names = [];
  try { names = readdirSync(dir); } catch { return { running, stranded }; }
  for (const name of names) {
    const path = join(dir, name), entry = readEntry(path);
    if (name.endsWith('.tmp')) {
      const m = /\.(\d+)\.tmp$/.exec(name);
      const tmpPid = m ? Number(m[1]) : 0;
      const writer = entry || (Number.isInteger(tmpPid) && tmpPid > 0 ? { pid: tmpPid, start: null } : null);
      if (!writer || !ownerAlive(writer)) rmSync(path, { force: true });
      continue;
    }
    if (!entry) { rmSync(path, { force: true }); continue; }
    if (ownerAlive(entry)) running.set(entry.file, entry.pid);
    else if (existsSync(backupOf(entry.file))) stranded.push(entry.file);
    else rmSync(path, { force: true });
  }
  return { running, stranded };
}

// Exclusive and never half-written: the content goes into a private temp file,
// which is then hard-linked to the entry's name. link() fails with EEXIST when
// another run holds the name, and a reader can only ever see the whole entry.
function claim(registry, file) {
  const path = entryPath(registry, file), tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ file, pid: process.pid, start: processStart(process.pid) }));
  try { linkSync(tmp, path); }
  finally { rmSync(tmp, { force: true }); }
}

// Overlapping hits count: '==' appears twice inside '===' and is not a unique spot.
function occurrences(text, needle) {
  let count = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) count++;
  return count;
}

function killGroup(child) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

function runCommand(command, { timeoutMs, verbose, cwd, onChild }) {
  return new Promise(resolveRun => {
    let output = '', settled = false, timedOut = false, graceTimer = null;
    const done = result => { if (!settled) { settled = true; clearTimeout(timer); clearTimeout(graceTimer); onChild(null); resolveRun({ ...result, timedOut, output }); } };
    let child;
    // Own process group, so a timeout or signal ends grandchildren too (a
    // grandchild holding the pipes would otherwise keep 'close' away).
    try { child = spawn(command[0], command.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch (error) { resolveRun({ code: null, error: error.message, timedOut: false, output: '' }); return; }
    onChild(child);
    const collect = chunk => { output += chunk; if (output.length > 200000) output = output.slice(-100000); if (verbose) process.stdout.write(chunk); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
    child.once('error', error => done({ code: null, error: error.message }));
    child.once('close', (code, signal) => done({ code, signal }));
    // 'exit' is the verdict; leave the pipes a moment to drain, then stop waiting.
    child.once('exit', (code, signal) => { killGroup(child); graceTimer = setTimeout(() => done({ code, signal }), 300); });
  });
}

// mutations: [{file, old, new, label?, command?}] with absolute or cwd-relative files.
export async function runMutations(mutations, { command = null, timeoutMs = 300000, baseline = true, verbose = false, cwd = process.cwd(), log = console.log, warn = console.error, beforeClaim = null } = {}) {
  const files = [...new Set(mutations.map(m => resolve(cwd, m.file)))];
  const originals = new Map();
  const registry = registryDir(dirname(files[0]));
  const scan = scanRegistry(registry);
  const busy = files.filter(file => scan.running.has(file));
  if (busy.length) throw new MutateRefusal(`Another mutate-check run is still working on:\n${busy.map(file => `  ${file} (pid ${scan.running.get(file)})`).join('\n')}\nWait for it to finish, then run again. Nothing to restore: that run puts the file back itself.`);
  const stranded = [...new Set([...files.filter(file => existsSync(backupOf(file))), ...scan.stranded])];
  if (stranded.length) throw new MutateRefusal(`A backup from an earlier run exists:\n${stranded.map(file => '  ' + backupOf(file)).join('\n')}\nThe run that made it is gone and may have crashed with these files still mutated. Check them, then put each back with:\n${stranded.map(file => '  ' + restoreHint(file)).join('\n')}`);
  for (const file of files) {
    if (!existsSync(file)) throw new MutateRefusal(`No such file: ${file}`);
    originals.set(file, readFileSync(file));
  }
  const prepared = mutations.map((m, index) => {
    const file = resolve(cwd, m.file), text = originals.get(file).toString('utf8');
    if (typeof m.old !== 'string' || !m.old || typeof m.new !== 'string') throw new MutateRefusal(`Mutation ${index + 1}: old and new must be strings and old must not be empty`);
    if (m.old === m.new) throw new MutateRefusal(`Mutation ${index + 1}: old and new are identical`);
    const count = occurrences(text, m.old);
    if (count !== 1) throw new MutateRefusal(`Mutation ${index + 1}: the old string must occur exactly once in ${file}, found ${count}`);
    const cmd = m.command || command;
    if (!Array.isArray(cmd) || !cmd.length) throw new MutateRefusal(`Mutation ${index + 1}: no test command (give one after "--" or per entry)`);
    return { file, text, at: text.indexOf(m.old), old: m.old, new: m.new, label: m.label || `${m.file}: ${JSON.stringify(m.old.length > 50 ? m.old.slice(0, 47) + '...' : m.old)}`, command: cmd };
  });
  for (const file of files) {
    try {
      const status = execFileSync('git', ['status', '--porcelain', '--', file], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (status) warn(`warning: ${file} has uncommitted changes; they are kept (the file is restored to its present content), but commit or stash first if you can.`);
    } catch { /* not a git checkout: nothing to warn about */ }
  }

  let child = null, restored = true, armed = false;
  const restoreAll = () => {
    for (const [file, bytes] of originals) { try { writeFileSync(file, bytes); } catch (error) { warn(`CANNOT RESTORE ${file}: ${error.message}\nRestore with: ${restoreHint(file)}`); return false; } }
    for (const file of files) {
      try { rmSync(backupOf(file), { force: true }); } catch { /* the original is back; a stray backup is harmless */ }
      try { rmSync(entryPath(registry, file), { force: true }); } catch { /* a stale entry is ignored next run */ }
    }
    return true;
  };
  const onExit = () => { if (child) killGroup(child); if (!restored) restoreAll(); };
  const onSignal = signal => { if (child) killGroup(child); onExit(); restored = true; process.exit(128 + ({ SIGINT: 2, SIGHUP: 1, SIGTERM: 15 }[signal] || 0)); };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  process.on('exit', onExit);
  for (const signal of signals) process.on(signal, onSignal);
  const opts = { timeoutMs, verbose, cwd, onChild: c => { child = c; } };
  const results = [];
  try {
    mkdirSync(registry, { recursive: true });
    if (beforeClaim) beforeClaim({ registry }); // test seam: lets a test play the other run between the scan and the claim
    // Claim every file first, exclusively: a run that started in the same instant
    // loses here, before it has touched anything that restoreAll would write back.
    const claimed = [];
    try {
      for (const file of files) {
        claim(registry, file);
        claimed.push(file);
      }
    } catch (error) {
      for (const file of claimed) rmSync(entryPath(registry, file), { force: true });
      if (error.code === 'EEXIST') throw new MutateRefusal('Another mutate-check run claimed one of these files a moment ago; wait for it to finish, then run again.');
      throw error;
    }
    restored = false; armed = true;
    for (const file of files) {
      writeFileSync(backupOf(file), originals.get(file));
    }
    if (baseline) {
      const seen = new Set();
      for (const m of prepared) {
        const key = m.command.join('\0');
        if (seen.has(key)) continue;
        seen.add(key);
        const base = await runCommand(m.command, opts);
        if (base.code !== 0) throw new MutateRefusal(`The unmutated source already fails the test command (${m.command.join(' ')}); every mutation would look killed.\n${base.error || base.output.split('\n').slice(-15).join('\n')}`);
      }
    }
    for (const m of prepared) {
      writeFileSync(m.file, m.text.slice(0, m.at) + m.new + m.text.slice(m.at + m.old.length));
      let run;
      try { run = await runCommand(m.command, opts); }
      finally { writeFileSync(m.file, originals.get(m.file)); }
      const spawnFailed = run.code === null && run.error && !run.timedOut;
      if (spawnFailed) throw new MutateRefusal(`Could not run the test command ${m.command.join(' ')}: ${run.error}`);
      const status = run.code === 0 ? 'survived' : 'killed';
      results.push({ label: m.label, status, detail: run.timedOut ? 'timeout' : run.signal ? 'signal ' + run.signal : 'exit ' + run.code });
      log(`${status === 'killed' ? 'killed  ' : 'SURVIVED'}  ${m.label}  (${results.at(-1).detail})`);
      if (status === 'survived' && !verbose) log(run.output.split('\n').filter(Boolean).slice(-3).map(line => '    | ' + line.slice(0, 200)).join('\n'));
    }
  } finally {
    if (armed) restored = restoreAll();
    process.off('exit', onExit);
    for (const signal of signals) process.off(signal, onSignal);
  }
  const survived = results.filter(r => r.status === 'survived').length;
  log(`${results.length - survived}/${results.length} mutations killed, ${survived} survived`);
  return { results, survived };
}

function parseArgs(argv) {
  const dash = argv.indexOf('--');
  const head = dash < 0 ? argv : argv.slice(0, dash), command = dash < 0 ? null : argv.slice(dash + 1);
  const options = { timeoutMs: 300000, baseline: true, verbose: false, json: null }, positional = [];
  for (let i = 0; i < head.length; i++) {
    const arg = head[i];
    if (arg === '--no-baseline') options.baseline = false;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg.startsWith('--timeout=')) options.timeoutMs = Number(arg.slice(10));
    else if (arg === '--json') options.json = head[++i];
    else if (arg.startsWith('--json=')) options.json = arg.slice(7);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--')) throw new MutateRefusal('Unknown option: ' + arg);
    else positional.push(arg);
  }
  if (!(options.timeoutMs > 0)) throw new MutateRefusal('--timeout must be a positive number of milliseconds');
  return { options, positional, command: command && command.length ? command : null };
}

const USAGE = `Usage: node scripts/mutate-check.mjs [--timeout=ms] [--no-baseline] [--verbose] <file> <old> <new> -- <test command...>
       node scripts/mutate-check.mjs [options] --json <mutations.json> [-- <test command...>]
Breaks <old> (must occur exactly once) into <new>, runs the command, always restores the file.
Exit 0: all mutations killed. 1: some survived. 2: refused or misused.`;

export async function main(argv) {
  try {
    const { options, positional, command } = parseArgs(argv);
    if (options.help) { console.log(USAGE); return 0; }
    let mutations;
    if (options.json) {
      if (positional.length) throw new MutateRefusal('--json replaces the <file> <old> <new> arguments');
      mutations = JSON.parse(readFileSync(options.json, 'utf8'));
      if (!Array.isArray(mutations) || !mutations.length) throw new MutateRefusal('The JSON file must hold a non-empty array of mutations');
    } else {
      if (positional.length !== 3) throw new MutateRefusal(USAGE);
      mutations = [{ file: positional[0], old: positional[1], new: positional[2] }];
    }
    const { survived } = await runMutations(mutations, { command, timeoutMs: options.timeoutMs, baseline: options.baseline, verbose: options.verbose });
    return survived ? 1 : 0;
  } catch (error) {
    if (!(error instanceof MutateRefusal)) console.error('mutate-check: unexpected ' + (error?.stack || error));
    else console.error('mutate-check: ' + error.message);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
