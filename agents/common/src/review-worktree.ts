import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hostname } from 'node:os';
import type { ReviewerConfig } from './config.js';
import { KILL_GRACE_MS, spawnRunProcess, unbindScopes } from './process-scope.js';

export function reviewCachePath(config: ReviewerConfig, repo: string): string {
  return resolve(config.review.workspaceDir, '.review-cache', `${Buffer.from(repo).toString('base64url')}.git`);
}
const runsDir = (config: ReviewerConfig) => resolve(config.review.workspaceDir, '.review-runs');
/**
 * Git options every review git command runs with. Automatic maintenance (`git gc
 * --auto`, which fetch starts) otherwise daemonizes into a session of its own and
 * keeps running after the command returns; in the foreground it ends with it.
 */
export const REVIEW_GIT_OPTIONS = ['-c', 'gc.autoDetach=false', '-c', 'maintenance.autoDetach=false'] as const;

export async function reviewGit(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; discard?: boolean } = {}): Promise<string> {
  opts.signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...opts.env };
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
  // In a scope of its own (process-scope.ts), so nothing it starts outlives it.
  const git = await spawnRunProcess('git', [...REVIEW_GIT_OPTIONS, ...args], { label: 'git', cwd: opts.cwd, env,
    stdio: ['ignore', opts.discard ? 'ignore' : 'pipe', 'pipe'] });
  const child = git.child;
  try {
    return await new Promise<string>((resolveGit, reject) => {
      let output = '', errors = '', timeout: ReturnType<typeof setTimeout> | undefined;
      const abort = () => { git.signal('SIGTERM'); timeout = setTimeout(() => git.signal('SIGKILL'), KILL_GRACE_MS); };
      opts.signal?.addEventListener('abort', abort, { once: true });
      child.stdout?.setEncoding('utf8'); child.stdout?.on('data', s => { output += s; });
      child.stderr!.setEncoding('utf8'); child.stderr!.on('data', (s: string) => { errors += s.slice(0, Math.max(0, 16000-errors.length)); });
      child.on('error', error => { opts.signal?.removeEventListener('abort', abort); reject(error); });
      child.on('close', code => {
        opts.signal?.removeEventListener('abort', abort); if (timeout) clearTimeout(timeout);
        if (opts.signal?.aborted) reject(opts.signal.reason);
        else if (code !== 0) reject(new Error(`git ${args[0]} failed (${code}): ${errors}`));
        else resolveGit(output);
      });
      if (opts.signal?.aborted) abort();
    });
  } finally {
    await git.reap();
  }
}

interface Owner { repo: string; pid: number; host: string; workspace: string; cache: string; }
async function removeOwned(config: ReviewerConfig, owner: Owner, manifest: string): Promise<void> {
  if (dirname(owner.workspace) !== runsDir(config) || owner.cache !== reviewCachePath(config, owner.repo)) throw new Error('Refusing an invalid review worktree manifest');
  if (existsSync(join(owner.cache, 'HEAD'))) {
    const registered = await reviewGit(['worktree', 'list', '--porcelain'], { cwd: owner.cache });
    if (registered.split('\n').includes(`worktree ${owner.workspace}`)) {
      await reviewGit(['worktree', 'remove', '--force', owner.workspace], { cwd: owner.cache });
    }
  }
  await rm(owner.workspace, { recursive: true, force: true });
  await rm(manifest, { force: true });
}

/** Only this namespace's dead-owner manifests are eligible for crash recovery. */
export async function reapReviewWorktrees(config: ReviewerConfig): Promise<number> {
  const dir = runsDir(config); if (!existsSync(dir)) return 0;
  let removed = 0;
  for (const file of await readdir(dir)) {
    const incomplete = /^pr-\d+-(\d+)-[A-Za-z0-9]+$/.exec(file);
    if (incomplete && !existsSync(join(dir, `${file}.owner.json`))) {
      try { process.kill(Number(incomplete[1]), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
        const workspace = join(dir, file);
        try {
          if ((await readdir(workspace)).length > 0) continue;
          await rm(workspace, { recursive: true });
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw readError;
        }
        await rm(`${workspace}.owner.json.tmp`, { force: true });
        removed++;
      }
      continue;
    }
    if (!file.endsWith('.owner.json')) continue;
    const manifest = join(dir, file);
    let owner: Owner;
    try {
      owner = JSON.parse(await readFile(manifest, 'utf8'));
    } catch (error) {
      // A review admitted during startup can finish after readdir lists its manifest.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (owner.host !== hostname()) continue;
    try { process.kill(owner.pid, 0); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
    await removeOwned(config, owner, manifest); removed++;
  }
  return removed;
}

const active = new Set<{ controller: AbortController; done: Promise<void> }>();
let handlersInstalled = false;
let stopping = false;
function installShutdown(): void {
  if (handlersInstalled) return; handlersInstalled = true;
  for (const [signal, code] of [['SIGINT',130],['SIGTERM',143]] as const) {
    process.on(signal, () => {
      if (stopping) return; stopping = true;
      // The daemon's unit may be stopping now: cleanup git must start unbound.
      unbindScopes();
      for (const entry of active) entry.controller.abort(new Error(`Review cancelled by ${signal}`));
      const forceExit = setTimeout(() => process.exit(code), 15000);
      Promise.allSettled([...active].map(e => e.done)).then(() => { clearTimeout(forceExit); process.exit(code); });
    });
  }
}

export async function withReviewWorktree<T>(config: ReviewerConfig, repo: string, pr: number,
  work: (workspace: string, cache: string, signal: AbortSignal) => Promise<T>, parentSignal?: AbortSignal): Promise<T> {
  if (stopping) throw new Error('Reviewer is shutting down');
  parentSignal?.throwIfAborted(); installShutdown();
  const controller = new AbortController(); const abort = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener('abort', abort, { once: true });
  let finish!: () => void; const entry = { controller, done: new Promise<void>(resolveDone => { finish = resolveDone; }) };
  active.add(entry);
  let owner: Owner | undefined, manifest = '';
  try {
    const dir = runsDir(config); await mkdir(dir, { recursive: true, mode: 0o700 });
    const workspace = await mkdtemp(join(dir, `pr-${pr}-${process.pid}-`)); manifest = `${workspace}.owner.json`;
    owner = { repo, pid: process.pid, host: hostname(), workspace, cache: reviewCachePath(config, repo) };
    await writeFile(`${manifest}.tmp`, JSON.stringify(owner), { mode: 0o600, flag: 'wx' });
    await rename(`${manifest}.tmp`, manifest);
    if (parentSignal?.aborted) abort(); controller.signal.throwIfAborted();
    return await work(workspace, owner.cache, controller.signal);
  } finally {
    // A cleanup failure never replaces the run's own result or error: by then a review
    // may already be posted, and the caller must see that outcome. A worktree left
    // behind keeps its manifest, so `reapReviewWorktrees` removes it once this process is gone.
    try { if (owner) { await removeOwned(config, owner, manifest); await rm(`${manifest}.tmp`, { force: true }); } }
    catch (cleanupErr) { console.error(`[review] ${repo}#${pr}: could not remove the review worktree: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`); }
    finally { parentSignal?.removeEventListener('abort', abort); active.delete(entry); finish(); }
  }
}
