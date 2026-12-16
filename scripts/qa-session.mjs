// Local, process-lifetime QA coordination. Never cache a test verdict.
// No browser, plan, or disk activity just from importing this module.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const root = dirname(dirname(self));
const base = join(homedir(), '.local/share/pbp-qa-report');
const lock = join(homedir(), '.local/state/pbp-qa/heavy.lock');

export function isInside(dir, repo) {
  // Follow symlinks even if the leaf hasn't been created yet.
  let parent = resolve(dir);
  while (!existsSync(parent)) parent = dirname(parent);
  const full = join(realpathSync(parent), resolve(dir).slice(parent.length));
  const r = realpathSync(repo);
  return full === r || full.startsWith(r + '/');
}

function acquire() {
  if (process.platform !== 'linux') return; // WSL/Linux use util-linux flock.
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const fd = openSync(lock, 'a', 0o600);
  // The inherited descriptor refers to the same open file description.
  // Keep it open in this process until exit, including on uncaught errors.
  const result = spawnSync('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
  if (result.status !== 0) {
    closeSync(fd);
    if (result.status === 75) {
      console.error('[qa] Another local QA job is running. Wait for it to finish before retrying.');
      process.exit(75);
    }
    throw result.error || new Error('Could not lock ' + lock);
  }
  process.env.PBP_QA_OWNER = process.pid + '/' + fd;
}

function sourceState() {
  const git = (...args) => spawnSync('git', args, {
    cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  const rev = git('rev-parse', '--verify', 'HEAD');
  const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all');
  const diff = git('diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD');
  return {
    root, commit: rev.status === 0 ? rev.stdout.trim() : null,
    changes: status.status === 0 ? status.stdout.split('\0').filter(Boolean) : null,
    trackedDiffSha256: diff.status === 0 ? createHash('sha256').update(diff.stdout).digest('hex') : null,
  };
}

export function pageJobs(env = process.env) {
  const n = env.PBP_PAGE_JOBS;
  const fallback = env.GITHUB_ACTIONS === 'true' ? Math.max(1, Math.min(4, cpus().length)) : 1;
  if (!n) return fallback;
  if (/^\d+$/.test(n) && Number.isSafeInteger(Number(n)) && Number(n) > 0) return Number(n);
  console.error('[browser] ignoring invalid PBP_PAGE_JOBS="' + n + '" (must be a positive integer); using ' + fallback);
  return fallback;
}

export function recordPhase(phase, result) {
  appendFileSync(join(process.env.PBP_QA_RUN_DIR, 'phases.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), phase, ...result }) + '\n', { mode: 0o600 });
}

const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

export function isIsolatedXvfb(env = process.env) {
  return env.PBP_XVFB_ISOLATED === '1' || /(?:^|\/)xvfb-run\./.test(env.XAUTHORITY || '');
}

export function sanitizeDisplayEnv(env = process.env) {
  if (process.platform !== 'linux' || !env.WAYLAND_DISPLAY) return env;
  const missingSocket = !env.XDG_RUNTIME_DIR || !existsSync(join(env.XDG_RUNTIME_DIR, env.WAYLAND_DISPLAY));
  if (isIsolatedXvfb(env) || missingSocket) delete env.WAYLAND_DISPLAY;
  return env;
}

function hasXvfbRun(env = process.env) {
  return (env.PATH || '').split(':').filter(Boolean).some(dir => existsSync(join(dir, 'xvfb-run')));
}

export function needsIsolatedDisplay(kind, details = {}, env = process.env) {
  if (process.platform !== 'linux' || env.PBP_QA_OWNER || env.PBP_REAL_DISPLAY === '1' || isIsolatedXvfb(env)) return false;
  if (!hasXvfbRun(env)) return false;
  const playwrightBase = kind === 'ecdict' ? process.cwd() : root;
  if (!existsSync(join(playwrightBase, '.qa-scan/node_modules/playwright/package.json'))) return false;
  if (kind === 'verify') return Array.isArray(details.groups) && details.groups.some(g => g === 'all' || g === 'render' || g === 'journeys');
  if (kind === 'audit') return !!details.headed;
  if (kind === 'drive' || kind === 'cold') return !details.headless;
  if (kind === 'research') return details.driver === 'upgrade-path-tests.mjs';
  return kind === 'ask-history' || kind === 'render' || kind === 'ecdict';
}

export function withIsolatedDisplay(command, args, env = process.env) {
  const nextEnv = sanitizeDisplayEnv({ ...env, PBP_XVFB_ISOLATED: '1' });
  return {
    command: 'xvfb-run',
    args: ['-a', 'sh', '-c', 'exec "$@" 2>&3', 'sh', command, ...args],
    options: { stdio: ['inherit', 'inherit', 'inherit', 2], env: nextEnv },
  };
}

export async function isolateQaDisplay(kind, details = {}) {
  const env = sanitizeDisplayEnv(process.env);
  if (!needsIsolatedDisplay(kind, details, env)) return;
  const launch = withIsolatedDisplay(process.execPath, [...process.execArgv, ...process.argv.slice(1)], env);
  const result = await runQaChild(launch.command, launch.args, launch.options);
  if (result.error) console.error('[qa] ' + result.error);
  process.exit(result.code ?? signals[result.signal] ?? 1);
}

export function startQa(kind, details = {}) {
  const env = sanitizeDisplayEnv(process.env);
  if (env.PBP_QA_OWNER) {
    if (!/^\d+\/\d+$/.test(env.PBP_QA_OWNER)) throw new Error('Invalid inherited QA session');
    const [pid, fd] = env.PBP_QA_OWNER.split('/');
    if (realpathSync('/proc/' + pid + '/fd/' + fd) !== realpathSync(lock)) throw new Error('Stale QA session');
    recordPhase(kind, details);
    return env.PBP_QA_RUN_DIR;
  }
  const explicit = env.PBP_QA_REPORT_DIR && resolve(env.PBP_QA_REPORT_DIR);
  const tree = basename(root) + '-' + createHash('sha256').update(root).digest('hex').slice(0, 10);
  const parent = explicit || join(base, tree);
  if (isInside(parent, root)) throw new Error('[qa] Choose a report directory outside the repo');
  const staticOnly = kind === 'verify' && details.groups.length === 1 && details.groups[0] === 'static';
  if (!staticOnly) acquire();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const run = mkdtempSync(join(parent, kind + '-'));
  // Direct qa-drive uses its label as task ID, with a one-generation -prev comparison.
  env.PBP_QA_REPORT_DIR = explicit || (kind === 'drive' ? join(parent, 'drive') : run);
  env.PBP_QA_RUN_DIR = run;
  const file = join(run, 'summary.json');
  const pkg = join(root, '.qa-scan/node_modules/playwright/package.json');
  const summary = { kind, details, ...sourceState(), node: process.version, started: new Date().toISOString(),
    reportDir: env.PBP_QA_REPORT_DIR, platform: process.platform,
    playwright: existsSync(pkg) ? JSON.parse(readFileSync(pkg, 'utf8')).version : null,
    pageJobs: env.PBP_PAGE_JOBS || (env.GITHUB_ACTIONS === 'true' ? 'auto' : 1),
    renderShards: env.PBP_RENDER_SHARDS || (env.GITHUB_ACTIONS === 'true' ? 'auto' : 1) };
  const started = performance.now();
  const record = (exitCode) => writeFileSync(file, JSON.stringify({
    ...summary, exitCode, durationMs: Math.round(performance.now() - started),
  }, null, 2) + '\n', { mode: 0o600 });
  record(null); // Interrupted runs never acquire a successful exit code.
  process.once('exit', record);
  console.error('[qa] ' + file);
  return run;
}

// Playwright owns graceful browser shutdown. On SIGINT it can call process.exit()
// without resuming an async finally. Keep a synchronous fallback until close completes.
export function guardProfile(dir, keep = false) {
  let interrupted = 0;
  function onSignal(sig) {
    interrupted ||= signals[sig];
    process.exitCode = interrupted;
    if (process.listenerCount(sig) === 1) process.exit(interrupted);
  }
  function remove() {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
  process.once('exit', remove);
  for (const sig of Object.keys(signals)) process.on(sig, onSignal);
  return () => {
    for (const sig of Object.keys(signals)) process.off(sig, onSignal);
    process.off('exit', remove);
    remove();
    if (interrupted) process.exit(interrupted); // Do not start the next sample.
  };
}

// The lock owner must outlive the active job. Isolate the group so Ctrl-C reaches
// it once, via TERM (a background sh job can inherit SIGINT ignored).
export async function runQaChild(command, args, options = {}) {
  const grouped = process.platform === 'linux';
  const child = spawn(command, args, { stdio: 'inherit', ...options, detached: grouped });
  let interrupted = 0, error, stderr = '';
  if (child.stderr) child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  function groupSignal(signal) {
    try { return process.kill(-child.pid, signal); }
    catch (err) { if (err.code !== 'ESRCH') throw err; return false; }
  }
  function stop(sig) {
    if (interrupted || !child.pid) return;
    interrupted = signals[sig];
    if (grouped) groupSignal('SIGTERM');
    else child.kill(sig);
  }
  for (const sig of Object.keys(signals)) process.on(sig, stop);
  child.once('error', err => { error = err.message; });
  const result = await new Promise(resolveResult => {
    child.once('close', (code, signal) => resolveResult({ code, signal }));
  });
  if (grouped && interrupted) {
    // verify waits for its shards. A one-off driver may have exited before its workers.
    const deadline = Date.now() + 5000;
    while (groupSignal(0)) {
      if (Date.now() >= deadline) {
        console.error('[qa] The interrupted group still exists. Check its workers before restarting.');
        break;
      }
      await new Promise(r => setTimeout(r, 50));
    }
  }
  for (const sig of Object.keys(signals)) process.off(sig, stop);
  return { ...result, ...(error && { error }), ...(interrupted && { interrupted, code: interrupted }),
    ...(child.stderr && { stderr }) };
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  const [kind, ...args] = process.argv.slice(2);
  const verify = kind === 'verify';
  let details;
  if (verify) {
    const groups = args.flatMap(arg => arg.slice('--group='.length).split(','));
    details = { groups: groups.length ? [...new Set(groups)] : ['all'], retry: process.env.PBP_RETRY_FLAKY === '1' };
  } else if (kind === 'research' && args.length) {
    // One-off Node drivers share the lock. Never record arbitrary argv or environment.
    args[0] = resolve(args[0]);
    details = { driver: basename(args[0]) };
  } else {
    throw new Error('Usage: node scripts/qa-session.mjs research <driver.cjs> [args...]');
  }
  const isolate = needsIsolatedDisplay(kind, details, process.env);
  startQa(kind, details);
  const childCmd = verify ? 'sh' : process.execPath;
  const childArgs = verify ? [join(root, 'scripts/verify.sh'), ...args] : args;
  const childEnv = verify ? { ...process.env, PBP_VERIFY_CHILD: '1' } : process.env;
  const launch = isolate
    ? withIsolatedDisplay(childCmd, childArgs, childEnv)
    : { command: childCmd, args: childArgs, options: { env: childEnv } };
  const result = await runQaChild(launch.command, launch.args, launch.options);
  if (result.error) console.error('[qa] ' + result.error);
  process.exitCode = result.code ?? signals[result.signal] ?? 1;
}
