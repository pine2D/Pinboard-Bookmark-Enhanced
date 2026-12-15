// Local, process-lifetime QA coordination. Never cache a test verdict.
// No browser, plan, or disk activity just from importing this module.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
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

export function startQa(kind, details = {}) {
  const env = process.env;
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

if (process.argv[1] && resolve(process.argv[1]) === self) {
  const [kind, ...args] = process.argv.slice(2);
  const verify = kind === 'verify';
  if (verify) {
    const groups = args.flatMap(arg => arg.slice('--group='.length).split(','));
    startQa(kind, { groups: groups.length ? [...new Set(groups)] : ['all'], retry: process.env.PBP_RETRY_FLAKY === '1' });
  } else if (kind === 'research' && args.length) {
    // One-off Node drivers share the lock. Never record arbitrary argv or environment.
    args[0] = resolve(args[0]);
    startQa(kind, { driver: basename(args[0]) });
  } else {
    throw new Error('Usage: node scripts/qa-session.mjs research <driver.cjs> [args...]');
  }
  // Forward cancellation to the whole group, including in-flight render shards.
  const grouped = process.platform === 'linux';
  const child = spawn(verify ? 'sh' : process.execPath, verify ? [join(root, 'scripts/verify.sh'), ...args] : args, {
    stdio: 'inherit', detached: grouped, env: verify ? { ...process.env, PBP_VERIFY_CHILD: '1' } : process.env,
  });
  let interrupted = 0;
  for (const [sig, status] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.once(sig, () => {
    interrupted = status;
    if (grouped) process.kill(-child.pid, sig);
    else child.kill(sig);
  });
  child.once('exit', (code, signal) => { process.exitCode = interrupted || (code ?? (signal === 'SIGINT' ? 130 : 143)); });
}
